import { createTagAssignmentHandler } from './tag-assignment'
import { mediaToolPath } from './media-tools'
import { openVault, restoreSnapshotToCopy, type VaultHandle } from '../../../../packages/storage/src/index'
import { verifyPendingDispatch } from '../../../../packages/storage/src/files'
import { verifySnapshotFile } from '../../../../packages/storage/src/backup'
import { privatePath } from '../../../../packages/storage/src/ownership'
import { upgradeVaultCopy } from '../../../../packages/storage/src/migration'
import { SAFE_ERROR_CODES, type MoveTrashCandidate, type SafeErrorCode } from '@photo-crow/shared-types'
import type { Locations, Reply, RequestMessage, WorkerMessage } from './data-port'

const safeErrorSet = new Set<string>(SAFE_ERROR_CODES)

// Only Main transfers this port and supplies Vault root. Renderer input
// never selects a Vault or passes arbitrary filesystem paths.
process.parentPort.once('message', ({ ports: [port], data }) => {
  const { root, readOnlySnapshot, vaultName, expectedVaultId, allowCreate, lastWalCheckpointOk }: Locations = data
  let vault: VaultHandle | undefined
  let opening: Promise<void> | undefined
  let stopping = false
  const assignTag = createTagAssignmentHandler()

  function sendEvent(message: WorkerMessage) {
    if (!stopping) {
      port.postMessage(message)
    }
  }

  async function ensureOpen(): Promise<VaultHandle> {
    if (!vault) {
      vault = openVault(root, {
        encoderPath: mediaToolPath(process.resourcesPath, 'ffmpeg'),
        expectedVaultId,
        allowCreate,
        lastWalCheckpointOk,
        readOnlySnapshot,
        vaultName,
        onEvent: event => { if (!opening) sendEvent({ kind: 'event', event }) },
      })
      if (!vault.readOnly) {
        opening = vault.reconcile('quick').then(() => { opening = undefined })
      }
    }
    await opening
    return vault
  }

  async function stop() {
    if (stopping) return
    stopping = true
    try {
      const result = vault?.close()
      // F1 has aborted the encoder. Wait for its exit and private-file cleanup.
      await vault?.drainProxies()
      // No open writer (3), clean checkpoint (0), or unconfirmed transfer (2).
      process.exit(result == null ? 3 : result ? 0 : 2)
    } catch {
      process.exit(1)
    }
  }

  port.once('close', stop)
  port.on('message', async ({ data: msg }: { data: RequestMessage }) => {
    if (stopping) return
    const { seq, command } = msg
    if (command.type === 'close') return stop()
    let reply: Reply
    try {
      if (command.type === 'upgrade-copy' && !vault && !readOnlySnapshot && expectedVaultId && !allowCreate) {
        upgradeVaultCopy({ root, vaultId: expectedVaultId, destDir: command.destDir })
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'restore-copy' && !vault) {
        if (expectedVaultId) {
          verifySnapshotFile(privatePath(root, 'backups/' + command.snapshotFileName), expectedVaultId)
        }
        const report = restoreSnapshotToCopy({
          sourceVaultRoot: root,
          snapshotFileName: command.snapshotFileName,
          destDir: command.destDir,
          asNewClone: command.asNewClone,
          expectedVaultId,
        })
        reply = { kind: 'reply', seq, type: 'restore-copy', report }
      } else if (command.type === 'status') {
        const handle = await ensureOpen()
        reply = { kind: 'reply', seq, type: 'status', snapshot: handle.snapshot() }
      } else if (!vault || opening) {
        reply = { kind: 'reply', seq, type: 'error' }
      } else if (command.type === 'list-assets') {
        reply = { kind: 'reply', seq, type: 'list-assets', page: vault.listAssets(command.cursor, command.limit) }
      } else if (command.type === 'import-clip') {
        reply = { kind: 'reply', seq, type: 'clip-status', result: await vault.importClip(command.input) }
      } else if (command.type === 'acquire-media-slot') {
        await vault.acquireMediaSlot(command.opId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'release-media-slot') {
        vault.releaseMediaSlot(command.opId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'clip-status') {
        reply = { kind: 'reply', seq, type: 'clip-status', result: vault.clipStatus(command.opId, command.pairingId, command.fingerprint) }
      } else if (command.type === 'list-duplicates') {
        reply = { kind: 'reply', seq, type: 'duplicates', items: vault.listDuplicates() }
      } else if (command.type === 'render-duplicate-preview') {
        reply = {
          kind: 'reply',
          seq,
          type: 'duplicate-preview',
          result: await vault.renderDuplicatePreview(command.session, command.opId),
        }
      } else if (command.type === 'resolve-duplicate') {
        reply = { kind: 'reply', seq, type: 'clip-status', result: vault.resolveDuplicate(command.choice) }
      } else if (command.type === 'import-files') {
        const trashCandidates: MoveTrashCandidate[] = []
        const result = await vault.importFiles(command.paths, {
          keepCopies: command.keepCopies,
          onCommittedMoveSource: command.moveSources ? c => trashCandidates.push(c) : undefined,
        })
        reply = { kind: 'reply', seq, type: 'import-result', result, ...(trashCandidates.length ? { trashCandidates } : {}) }
      } else if (command.type === 'import-viewed') {
        const result = await vault.importFiles([command.path], { viewed: command.stamp })
        reply = { kind: 'reply', seq, type: 'import-result', result }
      } else if (command.type === 'import-png') {
        const result = await vault.importPng(command.bytes)
        reply = { kind: 'reply', seq, type: 'import-result', result }
      } else if (command.type === 'authorize-drag') {
        const grants = vault.authorizeDrag(command.session, command.items)
        reply = { kind: 'reply', seq, type: 'authorize-drag', grants }
      } else if (command.type === 'preview-eagle') {
        reply = { kind: 'reply', seq, type: command.type, preview: await vault.previewEagle(command.library) }
      } else if (command.type === 'import-eagle') {
        reply = { kind: 'reply', seq, type: 'import-result', result: await vault.importEagle(command.batchId) }
      } else if (command.type === 'cancel-eagle') {
        vault.cancelEagle()
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'import-folder') {
        const trashCandidates: MoveTrashCandidate[] = []
        const result = await vault.importFolder(command.folderPath, {
          keepCopies: command.keepCopies,
          onCommittedMoveSource: command.moveSources ? c => trashCandidates.push(c) : undefined,
        })
        reply = { kind: 'reply', seq, type: 'import-result', result, ...(trashCandidates.length ? { trashCandidates } : {}) }
      } else if (command.type === 'import-drop') {
        const trashCandidates: MoveTrashCandidate[] = []
        const result = await vault.importDrop(command.paths, {
          sessionId: command.sessionId,
          targetFolderId: command.targetFolderId,
          keepCopies: command.keepCopies,
          onCommittedMoveSource: command.moveSources ? c => trashCandidates.push(c) : undefined,
        })
        reply = { kind: 'reply', seq, type: 'import-result', result, ...(trashCandidates.length ? { trashCandidates } : {}) }
      } else if (command.type === 'regen-thumbs') {
        const progress = await vault.regenerateThumbnails()
        reply = { kind: 'reply', seq, type: 'regen-thumbs', progress }
      } else if (command.type === 'prioritize-thumbs') {
        vault.prioritizeThumbnails(command.assetIds, command.size)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'authorize-thumb') {
        const grant = await vault.authorizeThumb(command.session, command.id, command.rev, command.size, command.recipe)
        reply = { kind: 'reply', seq, type: 'authorize', grant }
      } else if (command.type === 'authorize-proxy') {
        const grant = vault.authorizeProxy(command.session, command.id, command.rev, command.gen, command.recipe)
        reply = { kind: 'reply', seq, type: 'authorize', grant }
      } else if (command.type === 'authorize-asset') {
        const grant = vault.authorizeAsset(command.session, command.id, command.rev, command.kind)
        reply = { kind: 'reply', seq, type: 'authorize', grant }
      } else if (command.type === 'similar-page') {
        const result = vault.similarPage(command.session, command.threshold, command.cursor)
        reply = { kind: 'reply', seq, type: 'similar-page', result }
      } else if (command.type === 'cancel-similar') {
        const result = vault.cancelSimilar(command.session, command.cursor)
        reply = { kind: 'reply', seq, type: 'cancel-similar', result }
      } else if (command.type === 'inspect-similar') {
        const result = vault.inspectSimilar(command.session, command.pair)
        reply = { kind: 'reply', seq, type: 'inspect-similar', result }
      } else if (command.type === 'get-duplicate-rule') {
        const result = vault.getDuplicateRule(command.session)
        reply = { kind: 'reply', seq, type: 'get-duplicate-rule', result }
      } else if (command.type === 'set-duplicate-rule') {
        const result = vault.setDuplicateRule(command.session, command.rule)
        reply = { kind: 'reply', seq, type: 'set-duplicate-rule', result }
      } else if (command.type === 'preview-exact') {
        const result = vault.previewExact(command.session, command.choice)
        reply = { kind: 'reply', seq, type: 'preview-exact', result }
      } else if (command.type === 'cancel-exact') {
        const result = vault.cancelExact(command.session, command.token)
        reply = { kind: 'reply', seq, type: 'cancel-exact', result }
      } else if (command.type === 'confirm-exact') {
        const result = vault.confirmExact(command.session, command.token)
        reply = { kind: 'reply', seq, type: 'confirm-exact', result }
      } else if (command.type === 'video-frame') {
        const result = await vault.videoFrame(command.session, command.request)
        reply = { kind: 'reply', seq, type: 'video-frame', result }
      } else if (command.type === 'video-proxy') {
        const result = vault.videoProxy(command.session, command.request)
        reply = { kind: 'reply', seq, type: 'video-proxy', result }
      } else if (command.type === 'preview-merge') {
        const result = vault.previewMerge(command.session, command.choice)
        reply = { kind: 'reply', seq, type: 'preview-merge', result }
      } else if (command.type === 'confirm-merge') {
        const result = vault.confirmMerge(command.session, command.token)
        reply = { kind: 'reply', seq, type: 'confirm-merge', result }
      } else if (command.type === 'cancel-merge') {
        const result = vault.cancelMerge(command.session, command.token)
        reply = { kind: 'reply', seq, type: 'cancel-merge', result }
      } else if (command.type === 'get-palette') {
        const colors = await vault.getPalette(command.session, command.id, command.rev)
        reply = { kind: 'reply', seq, type: 'get-palette', colors }
      } else if (command.type === 'sample-pixel') {
        const pixel = await vault.samplePixel(command.session, command.id, command.rev, command.x, command.y)
        reply = { kind: 'reply', seq, type: 'sample-pixel', pixel }
      } else if (command.type === 'query-assets') {
        const started = performance.now()
        const page = vault.queryAssets(command.query, command.cursor, command.limit)
        page.engineMs = performance.now() - started
        reply = { kind: 'reply', seq, type: 'query-assets', page }
      } else if (command.type === 'get-taxonomy') {
        reply = { kind: 'reply', seq, type: 'taxonomy', snapshot: vault.getTaxonomy() }
      } else if (command.type === 'get-asset-detail') {
        reply = { kind: 'reply', seq, type: 'asset-detail', detail: vault.getAssetDetail(command.assetId) }
      } else if (command.type === 'update-asset-meta') {
        reply = {
          kind: 'reply',
          seq,
          type: 'asset-detail-required',
          detail: vault.updateAssetMeta(command.assetId, command.patch),
        }
      } else if (command.type === 'append-asset-notes') {
        vault.appendAssetNotes(command.assetIds, command.text, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'set-assets-rating') {
        vault.setAssetsRating(command.assetIds, command.rating, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'set-assets-reviewed') {
        vault.setAssetsReviewed(command.assetIds, command.reviewed, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'add-asset-source') {
        reply = {
          kind: 'reply',
          seq,
          type: 'add-source-result',
          result: vault.addAssetSource(command.assetId, command.input),
        }
      } else if (command.type === 'update-asset-source') {
        reply = {
          kind: 'reply',
          seq,
          type: 'asset-detail-required',
          detail: vault.updateAssetSource(command.sourceId, command.patch),
        }
      } else if (command.type === 'remove-asset-source') {
        reply = {
          kind: 'reply',
          seq,
          type: 'asset-detail-required',
          detail: vault.removeAssetSource(command.sourceId),
        }
      } else if (command.type === 'create-folder') {
        reply = { kind: 'reply', seq, type: 'folder', folder: vault.createFolder(command.input) }
      } else if (command.type === 'rename-folder') {
        reply = {
          kind: 'reply',
          seq,
          type: 'folder',
          folder: vault.renameFolder(command.folderId, command.name),
        }
      } else if (command.type === 'move-folder') {
        reply = {
          kind: 'reply',
          seq,
          type: 'folder',
          folder: vault.moveFolder(command.folderId, command.newParentId),
        }
      } else if (command.type === 'preview-delete-folder') {
        reply = {
          kind: 'reply',
          seq,
          type: 'folder-delete-preview',
          preview: vault.previewDeleteFolder(command.folderId),
        }
      } else if (command.type === 'delete-folder') {
        vault.deleteFolder(command.folderId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'set-assets-folder') {
        vault.setAssetsFolder(command.assetIds, command.folderId, command.assign, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'list-smart-folders') {
        reply = { kind: 'reply', seq, type: 'smart-folders', folders: vault.listSmartFolders() }
      } else if (command.type === 'get-smart-folder') {
        reply = { kind: 'reply', seq, type: 'smart-folder', folder: vault.getSmartFolder(command.id) }
      } else if (command.type === 'create-smart-folder') {
        reply = { kind: 'reply', seq, type: 'smart-folder', folder: vault.createSmartFolder(command.name, command.query) }
      } else if (command.type === 'rename-smart-folder') {
        reply = { kind: 'reply', seq, type: 'smart-folder', folder: vault.renameSmartFolder(command.id, command.name) }
      } else if (command.type === 'delete-smart-folder') {
        vault.deleteSmartFolder(command.id)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'create-tag-group') {
        reply = { kind: 'reply', seq, type: 'tag-group', group: vault.createTagGroup(command.name) }
      } else if (command.type === 'rename-tag-group') {
        reply = { kind: 'reply', seq, type: 'tag-group', group: vault.renameTagGroup(command.id, command.name) }
      } else if (command.type === 'delete-tag-group') {
        vault.deleteTagGroup(command.id)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'set-tag-group') {
        vault.setTagGroup(command.tagId, command.groupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'create-tag') {
        reply = { kind: 'reply', seq, type: 'tag', tag: vault.createTag(command.name) }
      } else if (command.type === 'rename-tag') {
        reply = { kind: 'reply', seq, type: 'tag', tag: vault.renameTag(command.tagId, command.name) }
      } else if (command.type === 'delete-tag') {
        vault.deleteTag(command.tagId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'assign-tag') {
        assignTag(vault, command.request)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'set-assets-tag') {
        vault.setAssetsTag(command.assetIds, command.tagId, command.assign, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'add-tag-by-name') {
        reply = {
          kind: 'reply',
          seq,
          type: 'tag',
          tag: vault.addTagByNameToAssets(command.assetIds, command.name, command.undoGroupId),
        }
      } else if (command.type === 'authorize-reveal') {
        const grant = vault.authorizeReveal(command.session, command.assetId)
        reply = { kind: 'reply', seq, type: 'authorize-reveal', grant }
      } else if (command.type === 'copy-asset-image') {
        const result = await vault.copyAssetImage(command.session, command.assetId)
        reply = { kind: 'reply', seq, type: 'copy-asset-image', result }
      } else if (command.type === 'reconcile') {
        const report = await vault.reconcile(command.mode)
        reply = { kind: 'reply', seq, type: 'reconcile-report', report }
      } else if (command.type === 'list-conflicts') {
        reply = { kind: 'reply', seq, type: 'conflicts', conflicts: vault.listConflicts() }
      } else if (command.type === 'resolve-conflict') {
        await vault.resolveConflict(command.conflictId, command.resolution)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'relink-missing') {
        const detail = await vault.relinkMissingAsset(command.assetId, command.absPath)
        reply = { kind: 'reply', seq, type: 'asset-detail-required', detail }
      } else if (command.type === 'trash-assets') {
        vault.trashAssets(command.assetIds, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'restore-assets') {
        vault.restoreAssets(command.assetIds, command.undoGroupId)
        reply = { kind: 'reply', seq, type: 'ok' }
      } else if (command.type === 'preview-purge') {
        reply = { kind: 'reply', seq, type: 'purge-preview', preview: vault.previewPurge(command.assetIds) }
      } else if (command.type === 'purge-missing') {
        reply = { kind: 'reply', seq, type: 'purge-result', result: vault.purgeMissingAssets(command.assetIds) }
      } else if (command.type === 'stage-purge') {
        reply = { kind: 'reply', seq, type: 'stage-purge', grants: vault.stagePurge(command.assetIds) }
      } else if (command.type === 'verify-dispatch') {
        reply = { kind: 'reply', seq, type: 'verify-dispatch', stamp: verifyPendingDispatch(root, command.grant) }
      } else if (command.type === 'complete-purge-dispatch') {
        reply = {
          kind: 'reply',
          seq,
          type: 'purge-result',
          result: vault.completePurgeDispatch(command.opId, command.ok),
        }
      } else if (command.type === 'resolve-purge-attention') {
        const { result, dispatchGrant } = vault.resolvePurgeAttention(command.opId, command.action)
        reply = { kind: 'reply', seq, type: 'resolve-purge-attention', result, dispatchGrant }
      } else if (command.type === 'restore-returned-trash') {
        reply = {
          kind: 'reply',
          seq,
          type: 'restore-returned-trash',
          result: vault.restoreReturnedTrash(command.opId),
        }
      } else if (command.type === 'get-undo-state') {
        reply = { kind: 'reply', seq, type: 'undo-state', state: vault.getUndoState() }
      } else if (command.type === 'undo') {
        reply = { kind: 'reply', seq, type: 'undo-result', result: vault.undo() }
      } else if (command.type === 'redo') {
        reply = { kind: 'reply', seq, type: 'undo-result', result: vault.redo() }
      } else if (command.type === 'list-import-history') {
        reply = { kind: 'reply', seq, type: 'import-history', items: vault.listImportHistory(command.limit) }
      } else if (command.type === 'get-import-batch-items') {
        reply = { kind: 'reply', seq, type: 'import-batch-items', items: vault.getImportBatchItems(command.batchId) }
      } else if (command.type === 'retry-attention') {
        reply = { kind: 'reply', seq, type: 'attention-result', result: vault.retryAttention(command.opId) }
      } else if (command.type === 'cancel-attention') {
        reply = { kind: 'reply', seq, type: 'attention-result', result: vault.cancelAttention(command.opId) }
      } else if (command.type === 'get-diagnostics') {
        reply = { kind: 'reply', seq, type: 'diagnostics', snapshot: vault.getDiagnostics() }
      } else if (command.type === 'create-snapshot') {
        reply = { kind: 'reply', seq, type: 'snapshot-entry', entry: vault.createSnapshot(command.kind) }
      } else if (command.type === 'run-maintenance') {
        reply = { kind: 'reply', seq, type: 'maintenance-result', result: vault.runMaintenance(command.opts) }
      } else if (command.type === 'export-metadata') {
        reply = {
          kind: 'reply',
          seq,
          type: 'metadata-export',
          result: vault.exportMetadataJson(command.destPath),
        }
      } else if (command.type === 'export-folder') {
        reply = {
          kind: 'reply',
          seq,
          type: 'collection-export',
          result: vault.exportFolderCollection(command.folderId, command.destDir),
        }
      } else if (command.type === 'export-os-folders') {
        reply = {
          kind: 'reply',
          seq,
          type: 'os-folders-export',
          result: await vault.exportLibraryToOsFolders({
            destDir: command.destDir,
            multiFolderMode: command.multiFolderMode,
            unfolderedFolderName: command.unfolderedFolderName,
          }),
        }
      } else if (command.type === 'cancel-os-folder-export') {
        vault.cancelOsFolderExport()
        reply = { kind: 'reply', seq, type: 'ok' }
      } else {
        reply = { kind: 'reply', seq, type: 'error' }
      }
    } catch (err) {
      const maybeCode =
        err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined
      const code =
        typeof maybeCode === 'string' && safeErrorSet.has(maybeCode)
          ? (maybeCode as SafeErrorCode)
          : undefined
      // Do not leak native driver messages or absolute paths to the UI.
      reply = code
        ? { kind: 'reply', seq, type: 'error', code }
        : { kind: 'reply', seq, type: 'error' }
    }
    if (!stopping) port.postMessage(reply)
  })
  port.start()
})
