import type { TagAssignment, MergeChoice, MergePreview, MergeResult, SimilarComparison, SimilarPair, SimilarPage, PaletteColor, PixelSample } from '@photo-crow/shared-types'
import { MessageChannelMain, utilityProcess } from 'electron'
import { join } from 'node:path'
import {
  SAFE_ERROR_CODES,
  type AddSourceResult,
  type AppEvent,
  type AssetDetail,
  type AssetMetaPatch,
  type AssetPage,
  type AssetPageCursor,
  type AssetQuery,
  type AssetQueryCursor,
  type AssetQueryPage,
  type CollectionExportResult,
  type ClipImport,
  type ClipStatus,
  type DuplicateRule,
  type ExactChoice,
  type ExactPreview,
  type VideoProxyRequest,
  type VideoFrameRequest,
  type VideoProxyStatus,
  type DuplicateChoice,
  type DuplicateItem,
  type DuplicatePreviewResult,
  type ConflictResolution,
  type CreateFolderInput,
  type DiagnosticsSnapshot,
  type DragGrant,
  type DragItem,
  type FolderDeletePreview,
  type FolderItem,
  type FsConflictItem,
  type ImportBatchItemDetail,
  type ImportBatchResult,
  type EaglePreview,
  type ImportBatchSummary,
  type ImportDropOptions,
  type ImportItemSummary,
  type MaintenanceResult,
  type MediaGrant,
  type MetadataExportResult,
  type MoveTrashCandidate,
  type OsFolderExportMultiMode,
  type OsFolderExportResult,
  type PurgeAttentionAction,
  type PurgeDispatchGrant,
  type PurgePreview,
  type PurgeResult,
  type ReconcileMode,
  type ReconcileReport,
  type RestoreReturnedTrashResult,
  type RestoreReport,
  type RevealGrant,
  type SafeErrorCode,
  type SnapshotEntry,
  type SnapshotKind,
  type SourceInput,
  type SourceUpdateInput,
  type SmartFolder,
  type SavedQuery,
  type TagGroup,
  type TagItem,
  type TaxonomySnapshot,
  type ThumbProgress,
  type ThumbSize,
  type UndoResult,
  type UndoState,
  type VaultSnapshot,
} from '@photo-crow/shared-types'

export type Locations = {
  root: string
  expectedVaultId?: string
  allowCreate?: boolean
  lastWalCheckpointOk?: boolean | null
  readOnlySnapshot?: string
  vaultName?: string
}

export type Command =
  | { type: 'restore-copy'; snapshotFileName: string; destDir: string; asNewClone: boolean }
  | { type: 'upgrade-copy'; destDir: string }
  | { type: 'verify-dispatch'; grant: PurgeDispatchGrant }
  | { type: 'status' }
  | { type: 'list-assets'; cursor: AssetPageCursor | null; limit: number }
  | { type: 'import-files'; paths: string[]; keepCopies?: boolean; moveSources?: boolean }
  | { type: 'import-viewed'; path: string; stamp: import('../../../../packages/storage/src/files').ViewedStamp }
  | { type: 'import-clip'; input: ClipImport }
  | { type: 'acquire-media-slot' | 'release-media-slot'; opId: string }
  | { type: 'clip-status'; opId: string; pairingId: string; fingerprint?: string }
  | { type: 'list-duplicates' }
  | { type: 'render-duplicate-preview'; session: string; opId: string }
  | { type: 'resolve-duplicate'; choice: DuplicateChoice }
  | { type: 'import-png'; bytes: Uint8Array }
  | { type: 'authorize-drag'; session: string; items: DragItem[] }
  | { type: 'preview-eagle'; library: string }
  | { type: 'import-eagle'; batchId: string }
  | { type: 'cancel-eagle' }
  | { type: 'import-folder'; folderPath: string; keepCopies?: boolean; moveSources?: boolean }
  | { type: 'import-drop'; paths: string[]; sessionId: string; targetFolderId?: string | null; keepCopies?: boolean; moveSources?: boolean }
  | { type: 'regen-thumbs' }
  | { type: 'prioritize-thumbs'; assetIds: string[]; size: ThumbSize }
  | { type: 'authorize-thumb'; session: string; id: string; rev: number; size: ThumbSize; recipe: string }
  | { type: 'authorize-proxy'; session: string; id: string; rev: number; gen: number; recipe: string }
  | { type: 'authorize-asset'; session: string; id: string; rev: number; kind: 'asset' | 'original' }
  | { type: 'similar-page'; session: string; threshold: number; cursor: string | null }
  | { type: 'cancel-similar'; session: string; cursor: string }
  | { type: 'inspect-similar'; session: string; pair: SimilarPair }
  | { type: 'get-duplicate-rule'; session: string }
  | { type: 'set-duplicate-rule'; session: string; rule: DuplicateRule }
  | { type: 'preview-exact'; session: string; choice: ExactChoice }
  | { type: 'cancel-exact'; session: string; token: string }
  | { type: 'confirm-exact'; session: string; token: string }
  | { type: 'video-proxy'; session: string; request: VideoProxyRequest }
  | { type: 'video-frame'; session: string; request: VideoFrameRequest }
  | { type: 'preview-merge'; session: string; choice: MergeChoice }
  | { type: 'confirm-merge'; session: string; token: string }
  | { type: 'cancel-merge'; session: string; token: string }
  | { type: 'get-palette'; session: string; id: string; rev: number }
  | { type: 'sample-pixel'; session: string; id: string; rev: number; x: number; y: number }
  | { type: 'query-assets'; query: AssetQuery; cursor: AssetQueryCursor | null; limit: number }
  | { type: 'get-taxonomy' }
  | { type: 'get-asset-detail'; assetId: string }
  | { type: 'update-asset-meta'; assetId: string; patch: AssetMetaPatch }
  | { type: 'set-assets-rating'; assetIds: string[]; rating: number; undoGroupId?: string }
  | { type: 'append-asset-notes'; assetIds: string[]; text: string; undoGroupId?: string }
  | { type: 'set-assets-reviewed'; assetIds: string[]; reviewed: boolean; undoGroupId?: string }
  | { type: 'add-asset-source'; assetId: string; input: SourceInput }
  | { type: 'update-asset-source'; sourceId: string; patch: SourceUpdateInput }
  | { type: 'remove-asset-source'; sourceId: string }
  | { type: 'create-folder'; input: CreateFolderInput }
  | { type: 'rename-folder'; folderId: string; name: string }
  | { type: 'move-folder'; folderId: string; newParentId: string | null }
  | { type: 'preview-delete-folder'; folderId: string }
  | { type: 'delete-folder'; folderId: string }
  | { type: 'set-assets-folder'; assetIds: string[]; folderId: string; assign: boolean; undoGroupId?: string }
  | { type: 'list-smart-folders' }
  | { type: 'get-smart-folder'; id: string }
  | { type: 'create-smart-folder'; name: string; query: SavedQuery }
  | { type: 'rename-smart-folder'; id: string; name: string }
  | { type: 'delete-smart-folder'; id: string }
  | { type: 'create-tag-group'; name: string }
  | { type: 'rename-tag-group'; id: string; name: string }
  | { type: 'delete-tag-group'; id: string }
  | { type: 'set-tag-group'; tagId: string; groupId: string | null }
  | { type: 'create-tag'; name: string }
  | { type: 'rename-tag'; tagId: string; name: string }
  | { type: 'delete-tag'; tagId: string }
  | { type: 'assign-tag'; request: TagAssignment }
  | { type: 'set-assets-tag'; assetIds: string[]; tagId: string; assign: boolean; undoGroupId?: string }
  | { type: 'add-tag-by-name'; assetIds: string[]; name: string; undoGroupId?: string }
  | { type: 'authorize-reveal'; session: string; assetId: string }
  | { type: 'copy-asset-image'; session: string; assetId: string }
  | { type: 'reconcile'; mode: ReconcileMode }
  | { type: 'list-conflicts' }
  | { type: 'resolve-conflict'; conflictId: string; resolution: ConflictResolution }
  | { type: 'relink-missing'; assetId: string; absPath: string }
  | { type: 'trash-assets'; assetIds: string[]; undoGroupId?: string }
  | { type: 'restore-assets'; assetIds: string[]; undoGroupId?: string }
  | { type: 'preview-purge'; assetIds?: string[] }
  | { type: 'purge-missing'; assetIds: string[] }
  | { type: 'stage-purge'; assetIds: string[] }
  | { type: 'complete-purge-dispatch'; opId: string; ok: boolean }
  | { type: 'resolve-purge-attention'; opId: string; action: PurgeAttentionAction }
  | { type: 'restore-returned-trash'; opId: string }
  | { type: 'get-undo-state' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'list-import-history'; limit?: number }
  | { type: 'get-import-batch-items'; batchId: string }
  | { type: 'retry-attention'; opId: string }
  | { type: 'cancel-attention'; opId: string }
  | { type: 'get-diagnostics' }
  | { type: 'create-snapshot'; kind?: SnapshotKind }
  | { type: 'run-maintenance'; opts: { rebuildFts?: boolean; vacuum?: boolean } }
  | { type: 'export-metadata'; destPath: string }
  | { type: 'export-folder'; folderId: string; destDir: string }
  | { type: 'export-os-folders'; destDir: string; multiFolderMode: OsFolderExportMultiMode; unfolderedFolderName: string }
  | { type: 'cancel-os-folder-export' }
  | { type: 'close' }

export type RequestMessage = { seq: number; command: Command }

export type Reply =
  | { kind: 'reply'; seq: number; type: 'restore-copy'; report: RestoreReport }
  | { kind: 'reply'; seq: number; type: 'verify-dispatch'; stamp: { mtimeNs: string; ctimeNs: string } }
  | { kind: 'reply'; seq: number; type: 'status'; snapshot: VaultSnapshot }
  | { kind: 'reply'; seq: number; type: 'list-assets'; page: AssetPage }
  | { kind: 'reply'; seq: number; type: 'preview-eagle'; preview: EaglePreview }
  | { kind: 'reply'; seq: number; type: 'import-result'; result: ImportBatchResult; trashCandidates?: MoveTrashCandidate[] }
  | { kind: 'reply'; seq: number; type: 'clip-status'; result: ClipStatus }
  | { kind: 'reply'; seq: number; type: 'duplicates'; items: DuplicateItem[] }
  | { kind: 'reply'; seq: number; type: 'duplicate-preview'; result: DuplicatePreviewResult }
  | { kind: 'reply'; seq: number; type: 'regen-thumbs'; progress: ThumbProgress }
  | { kind: 'reply'; seq: number; type: 'ok' }
  | { kind: 'reply'; seq: number; type: 'authorize'; grant: MediaGrant }
  | { kind: 'reply'; seq: number; type: 'similar-page'; result: SimilarPage }
  | { kind: 'reply'; seq: number; type: 'cancel-similar'; result: void }
  | { kind: 'reply'; seq: number; type: 'inspect-similar'; result: SimilarComparison }
  | { kind: 'reply'; seq: number; type: 'get-duplicate-rule'; result: DuplicateRule }
  | { kind: 'reply'; seq: number; type: 'set-duplicate-rule'; result: DuplicateRule }
  | { kind: 'reply'; seq: number; type: 'preview-exact'; result: ExactPreview }
  | { kind: 'reply'; seq: number; type: 'cancel-exact'; result: void }
  | { kind: 'reply'; seq: number; type: 'confirm-exact'; result: ClipStatus }
  | { kind: 'reply'; seq: number; type: 'video-proxy'; result: VideoProxyStatus }
  | { kind: 'reply'; seq: number; type: 'video-frame'; result: Uint8Array | null }
  | { kind: 'reply'; seq: number; type: 'preview-merge'; result: MergePreview }
  | { kind: 'reply'; seq: number; type: 'confirm-merge'; result: MergeResult }
  | { kind: 'reply'; seq: number; type: 'cancel-merge'; result: void }
  | { kind: 'reply'; seq: number; type: 'get-palette'; colors: PaletteColor[] }
  | { kind: 'reply'; seq: number; type: 'sample-pixel'; pixel: PixelSample | null }
  | { kind: 'reply'; seq: number; type: 'query-assets'; page: AssetQueryPage }
  | { kind: 'reply'; seq: number; type: 'taxonomy'; snapshot: TaxonomySnapshot }
  | { kind: 'reply'; seq: number; type: 'asset-detail'; detail: AssetDetail | null }
  | { kind: 'reply'; seq: number; type: 'asset-detail-required'; detail: AssetDetail }
  | { kind: 'reply'; seq: number; type: 'add-source-result'; result: AddSourceResult }
  | { kind: 'reply'; seq: number; type: 'folder'; folder: FolderItem }
  | { kind: 'reply'; seq: number; type: 'folder-delete-preview'; preview: FolderDeletePreview }
  | { kind: 'reply'; seq: number; type: 'smart-folders'; folders: SmartFolder[] }
  | { kind: 'reply'; seq: number; type: 'smart-folder'; folder: SmartFolder }
  | { kind: 'reply'; seq: number; type: 'tag-group'; group: TagGroup }
  | { kind: 'reply'; seq: number; type: 'tag'; tag: TagItem }
  | { kind: 'reply'; seq: number; type: 'authorize-reveal'; grant: RevealGrant }
  | { kind: 'reply'; seq: number; type: 'copy-asset-image'; result: import('../../../../packages/storage/src/clipboard-image').ClipboardImagePayload }
  | { kind: 'reply'; seq: number; type: 'authorize-drag'; grants: DragGrant[] }
  | { kind: 'reply'; seq: number; type: 'reconcile-report'; report: ReconcileReport }
  | { kind: 'reply'; seq: number; type: 'conflicts'; conflicts: FsConflictItem[] }
  | { kind: 'reply'; seq: number; type: 'purge-preview'; preview: PurgePreview }
  | { kind: 'reply'; seq: number; type: 'purge-result'; result: PurgeResult }
  | { kind: 'reply'; seq: number; type: 'stage-purge'; grants: PurgeDispatchGrant[] }
  | { kind: 'reply'; seq: number; type: 'resolve-purge-attention'; result: PurgeResult; dispatchGrant?: PurgeDispatchGrant }
  | { kind: 'reply'; seq: number; type: 'restore-returned-trash'; result: RestoreReturnedTrashResult }
  | { kind: 'reply'; seq: number; type: 'undo-state'; state: UndoState }
  | { kind: 'reply'; seq: number; type: 'undo-result'; result: UndoResult }
  | { kind: 'reply'; seq: number; type: 'import-history'; items: ImportBatchSummary[] }
  | { kind: 'reply'; seq: number; type: 'import-batch-items'; items: ImportBatchItemDetail[] }
  | { kind: 'reply'; seq: number; type: 'attention-result'; result: ImportItemSummary }
  | { kind: 'reply'; seq: number; type: 'diagnostics'; snapshot: DiagnosticsSnapshot }
  | { kind: 'reply'; seq: number; type: 'snapshot-entry'; entry: SnapshotEntry }
  | { kind: 'reply'; seq: number; type: 'maintenance-result'; result: MaintenanceResult }
  | { kind: 'reply'; seq: number; type: 'metadata-export'; result: MetadataExportResult }
  | { kind: 'reply'; seq: number; type: 'collection-export'; result: CollectionExportResult }
  | { kind: 'reply'; seq: number; type: 'os-folders-export'; result: OsFolderExportResult }
  | { kind: 'reply'; seq: number; type: 'error'; code?: SafeErrorCode }

export type WorkerMessage = Reply | { kind: 'event'; event: AppEvent }

const LONG_COMMANDS = new Set<Command['type']>([
  'status',
  'stage-purge',
  'verify-dispatch',
  'import-files',
  'import-clip',
  'acquire-media-slot',
  'resolve-duplicate',
  'preview-exact',
  'import-folder',
  'import-drop',
  'import-png',
  'copy-asset-image',
  'regen-thumbs',
  'reconcile',
  'relink-missing',
  'create-snapshot',
  'run-maintenance',
  'export-metadata',
  'export-folder',
])
const safeErrorSet = new Set<string>(SAFE_ERROR_CODES)

export function connectData(
  locations: Locations,
  onExit: (exitCode: number) => void,
  onEvent: (event: AppEvent) => void,
) {
  const child = utilityProcess.fork(join(__dirname, 'data.js'), [], {
    serviceName: 'Photo Crow Storage',
  })
  const { port1, port2 } = new MessageChannelMain()
  const pending = new Map<number, (reply: Reply) => void>()
  let next = 0
  let stopping = false
  let exited = false
  let killTimer: NodeJS.Timeout | undefined
  let resolveExit!: () => void
  const exitPromise = new Promise<void>(resolve => {
    resolveExit = resolve
  })

  child.on('error', () => console.error('Storage process failed'))
  child.once('exit', (exitCode) => {
    clearTimeout(killTimer)
    stopping = true
    exited = true
    port1.close()
    for (const [seq, finish] of pending) finish({ kind: 'reply', seq, type: 'error' })
    pending.clear()
    resolveExit()
    onExit(exitCode)
  })
  port1.on('message', ({ data }: { data: WorkerMessage }) => {
    if (!data) return
    if (data.kind === 'event') {
      onEvent(data.event)
    } else if (data.kind === 'reply') {
      pending.get(data.seq)?.(data)
    }
  })
  port1.start()
  child.postMessage(locations, [port2])

  function send(command: Command): Promise<Reply> {
    // A full port must still be able to release an existing F1 reservation.
    if (stopping || (pending.size >= 256 && command.type !== 'release-media-slot')) {
      return Promise.reject(new Error('STORAGE_UNAVAILABLE'))
    }
    const seq = ++next
    const timeoutMs = LONG_COMMANDS.has(command.type) ? 300_000 : 30_000
    return new Promise((resolve, reject) => {
      // Losing a timeout race cannot cancel a pending COMMIT. Keep ownership
      // until the writer replies or exits, even on a slow volume.
      const ownsTarget = command.type === 'preview-eagle' || command.type === 'import-eagle' ||
        command.type === 'import-viewed' || command.type === 'restore-copy' || command.type === 'upgrade-copy' || command.type === 'confirm-merge' ||
        command.type === 'confirm-exact' || command.type === 'set-duplicate-rule' ||
        command.type === 'assign-tag' || command.type === 'set-assets-folder' ||
        command.type === 'export-os-folders'
      const timer = ownsTarget ? undefined : setTimeout(() => {
        pending.delete(seq)
        reject(new Error('STORAGE_TIMEOUT'))
      }, timeoutMs)
      pending.set(seq, reply => {
        clearTimeout(timer)
        pending.delete(seq)
        resolve(reply)
      })
      port1.postMessage({ seq, command } satisfies RequestMessage)
    })
  }

  function unwrapReply<T extends Reply['type']>(
    reply: Reply,
    expected: T,
    fallback = 'STORAGE_UNAVAILABLE',
  ): Extract<Reply, { type: T }> {
    if (stopping) throw new Error(fallback)
    if (reply.type === 'error') {
      const code = reply.code && safeErrorSet.has(reply.code) ? reply.code : fallback
      const err = new Error(code)
      if (reply.code && safeErrorSet.has(reply.code)) {
        (err as { code?: string }).code = reply.code
      }
      throw err
    }
    if (reply.type !== expected) throw new Error(fallback)
    return reply as Extract<Reply, { type: T }>
  }

  function close() {
    if (stopping) return
    stopping = true
    killTimer = setTimeout(() => child.kill(), 15_000)
    try {
      port1.postMessage({ seq: ++next, command: { type: 'close' } } satisfies RequestMessage)
    } catch {
      child.kill()
    }
  }

  return {
    async restoreCopy(snapshotFileName: string, destDir: string, asNewClone: boolean) {
      const reply = await send({ type: 'restore-copy', snapshotFileName, destDir, asNewClone })
      return unwrapReply(reply, 'restore-copy').report
    },
    async upgradeCopy(destDir: string) {
      unwrapReply(await send({ type: 'upgrade-copy', destDir }), 'ok')
    },
    async verifyDispatch(grant: PurgeDispatchGrant) {
      const reply = await send({ type: 'verify-dispatch', grant })
      return unwrapReply(reply, 'verify-dispatch').stamp
    },
    async status() {
      const reply = await send({ type: 'status' })
      return unwrapReply(reply, 'status').snapshot
    },
    async listAssets(cursor: AssetPageCursor | null, limit: number) {
      const reply = await send({ type: 'list-assets', cursor, limit })
      return unwrapReply(reply, 'list-assets').page
    },
    async importClip(input: ClipImport) {
      return unwrapReply(await send({ type: 'import-clip', input }), 'clip-status').result
    },
    async acquireMediaSlot(opId: string) {
      unwrapReply(await send({ type: 'acquire-media-slot', opId }), 'ok')
    },
    async releaseMediaSlot(opId: string) {
      unwrapReply(await send({ type: 'release-media-slot', opId }), 'ok')
    },
    async clipStatus(opId: string, pairingId: string, fingerprint?: string) {
      return unwrapReply(await send({ type: 'clip-status', opId, pairingId, fingerprint }), 'clip-status').result
    },
    async listDuplicates() {
      return unwrapReply(await send({ type: 'list-duplicates' }), 'duplicates').items
    },
    async renderDuplicatePreview(session: string, opId: string) {
      return unwrapReply(await send({ type: 'render-duplicate-preview', session, opId }), 'duplicate-preview').result
    },
    async resolveDuplicate(choice: DuplicateChoice) {
      return unwrapReply(await send({ type: 'resolve-duplicate', choice }), 'clip-status').result
    },
    async importFiles(paths: string[], keepCopies?: boolean, moveSources?: boolean) {
      const reply = await send({ type: 'import-files', paths, keepCopies, moveSources })
      const unwrapped = unwrapReply(reply, 'import-result')
      return { result: unwrapped.result, trashCandidates: unwrapped.trashCandidates ?? [] }
    },
    async importViewed(path: string, stamp: import('../../../../packages/storage/src/files').ViewedStamp) {
      const reply = await send({ type: 'import-viewed', path, stamp })
      return unwrapReply(reply, 'import-result').result
    },
    async importPng(bytes: Uint8Array) {
      const reply = await send({ type: 'import-png', bytes })
      return unwrapReply(reply, 'import-result').result
    },
    async authorizeDrag(session: string, items: DragItem[]) {
      const reply = await send({ type: 'authorize-drag', session, items })
      return unwrapReply(reply, 'authorize-drag', 'FILE_UNAVAILABLE').grants
    },
    async previewEagle(library: string) {
      return unwrapReply(await send({ type: 'preview-eagle', library }), 'preview-eagle').preview
    },
    async importEagle(batchId: string) {
      return unwrapReply(await send({ type: 'import-eagle', batchId }), 'import-result').result
    },
    async cancelEagle() {
      unwrapReply(await send({ type: 'cancel-eagle' }), 'ok')
    },
    async importFolder(folderPath: string, keepCopies?: boolean, moveSources?: boolean) {
      const reply = await send({ type: 'import-folder', folderPath, keepCopies, moveSources })
      const unwrapped = unwrapReply(reply, 'import-result')
      return { result: unwrapped.result, trashCandidates: unwrapped.trashCandidates ?? [] }
    },
    async importDrop(paths: string[], options: ImportDropOptions, moveSources?: boolean) {
      const reply = await send({
        type: 'import-drop',
        paths,
        sessionId: options.sessionId,
        targetFolderId: options.targetFolderId,
        keepCopies: options.keepCopies,
        moveSources,
      })
      const unwrapped = unwrapReply(reply, 'import-result')
      return { result: unwrapped.result, trashCandidates: unwrapped.trashCandidates ?? [] }
    },
    async regenerateThumbnails() {
      const reply = await send({ type: 'regen-thumbs' })
      return unwrapReply(reply, 'regen-thumbs').progress
    },
    async prioritizeThumbnails(assetIds: string[], size: ThumbSize) {
      const reply = await send({ type: 'prioritize-thumbs', assetIds, size })
      unwrapReply(reply, 'ok')
    },
    async authorizeThumb(session: string, id: string, rev: number, size: ThumbSize, recipe: string) {
      const reply = await send({ type: 'authorize-thumb', session, id, rev, size, recipe })
      return unwrapReply(reply, 'authorize', 'MEDIA_DENIED').grant
    },
    async authorizeProxy(session: string, id: string, rev: number, gen: number, recipe: string) {
      const reply = await send({ type: 'authorize-proxy', session, id, rev, gen, recipe })
      return unwrapReply(reply, 'authorize', 'MEDIA_DENIED').grant
    },
    async authorizeAsset(session: string, id: string, rev: number, kind: 'asset' | 'original') {
      const reply = await send({ type: 'authorize-asset', session, id, rev, kind })
      return unwrapReply(reply, 'authorize', 'MEDIA_DENIED').grant
    },
    async similarPage(session: string, threshold: number, cursor: string | null) {
      return unwrapReply(await send({ type: 'similar-page', session, threshold, cursor }), 'similar-page').result
    },
    async cancelSimilar(session: string, cursor: string) {
      return unwrapReply(await send({ type: 'cancel-similar', session, cursor }), 'cancel-similar').result
    },
    async inspectSimilar(session: string, pair: SimilarPair) {
      return unwrapReply(await send({ type: 'inspect-similar', session, pair }), 'inspect-similar').result
    },
    async getDuplicateRule(session: string) {
      return unwrapReply(await send({ type: 'get-duplicate-rule', session }), 'get-duplicate-rule').result
    },
    async setDuplicateRule(session: string, rule: DuplicateRule) {
      return unwrapReply(await send({ type: 'set-duplicate-rule', session, rule }), 'set-duplicate-rule').result
    },
    async previewExact(session: string, choice: ExactChoice) {
      return unwrapReply(await send({ type: 'preview-exact', session, choice }), 'preview-exact').result
    },
    async cancelExact(session: string, token: string) {
      return unwrapReply(await send({ type: 'cancel-exact', session, token }), 'cancel-exact').result
    },
    async confirmExact(session: string, token: string) {
      return unwrapReply(await send({ type: 'confirm-exact', session, token }), 'confirm-exact').result
    },
    async videoFrame(session: string, request: VideoFrameRequest) {
      return unwrapReply(await send({ type: 'video-frame', session, request }), 'video-frame').result
    },
    async videoProxy(session: string, request: VideoProxyRequest) {
      return unwrapReply(await send({ type: 'video-proxy', session, request }), 'video-proxy').result
    },
    async previewMerge(session: string, choice: MergeChoice) {
      return unwrapReply(await send({ type: 'preview-merge', session, choice }), 'preview-merge').result
    },
    async confirmMerge(session: string, token: string) {
      return unwrapReply(await send({ type: 'confirm-merge', session, token }), 'confirm-merge').result
    },
    async cancelMerge(session: string, token: string) {
      return unwrapReply(await send({ type: 'cancel-merge', session, token }), 'cancel-merge').result
    },
    async getPalette(session: string, id: string, rev: number) {
      return unwrapReply(await send({ type: 'get-palette', session, id, rev }), 'get-palette').colors
    },
    async samplePixel(session: string, id: string, rev: number, x: number, y: number) {
      return unwrapReply(await send({ type: 'sample-pixel', session, id, rev, x, y }), 'sample-pixel').pixel
    },
    async queryAssets(query: AssetQuery, cursor: AssetQueryCursor | null, limit: number) {
      const reply = await send({ type: 'query-assets', query, cursor, limit })
      return unwrapReply(reply, 'query-assets').page
    },
    async getTaxonomy() {
      const reply = await send({ type: 'get-taxonomy' })
      return unwrapReply(reply, 'taxonomy').snapshot
    },
    async getAssetDetail(assetId: string) {
      const reply = await send({ type: 'get-asset-detail', assetId })
      return unwrapReply(reply, 'asset-detail').detail
    },
    async updateAssetMeta(assetId: string, patch: AssetMetaPatch) {
      const reply = await send({ type: 'update-asset-meta', assetId, patch })
      return unwrapReply(reply, 'asset-detail-required').detail
    },
    async appendAssetNotes(assetIds: string[], text: string, undoGroupId?: string) {
      unwrapReply(await send({ type: 'append-asset-notes', assetIds, text, undoGroupId }), 'ok')
    },
    async setAssetsRating(assetIds: string[], rating: number, undoGroupId?: string) {
      const reply = await send({ type: 'set-assets-rating', assetIds, rating, undoGroupId })
      unwrapReply(reply, 'ok')
    },
    async setAssetsReviewed(assetIds: string[], reviewed: boolean, undoGroupId?: string) {
      const reply = await send({ type: 'set-assets-reviewed', assetIds, reviewed, undoGroupId })
      unwrapReply(reply, 'ok')
    },
    async addAssetSource(assetId: string, input: SourceInput) {
      const reply = await send({ type: 'add-asset-source', assetId, input })
      return unwrapReply(reply, 'add-source-result').result
    },
    async updateAssetSource(sourceId: string, patch: SourceUpdateInput) {
      const reply = await send({ type: 'update-asset-source', sourceId, patch })
      return unwrapReply(reply, 'asset-detail-required').detail
    },
    async removeAssetSource(sourceId: string) {
      const reply = await send({ type: 'remove-asset-source', sourceId })
      return unwrapReply(reply, 'asset-detail-required').detail
    },
    async createFolder(input: CreateFolderInput) {
      const reply = await send({ type: 'create-folder', input })
      return unwrapReply(reply, 'folder').folder
    },
    async renameFolder(folderId: string, name: string) {
      const reply = await send({ type: 'rename-folder', folderId, name })
      return unwrapReply(reply, 'folder').folder
    },
    async moveFolder(folderId: string, newParentId: string | null) {
      const reply = await send({ type: 'move-folder', folderId, newParentId })
      return unwrapReply(reply, 'folder').folder
    },
    async previewDeleteFolder(folderId: string) {
      const reply = await send({ type: 'preview-delete-folder', folderId })
      return unwrapReply(reply, 'folder-delete-preview').preview
    },
    async deleteFolder(folderId: string) {
      const reply = await send({ type: 'delete-folder', folderId })
      unwrapReply(reply, 'ok')
    },
    async setAssetsFolder(assetIds: string[], folderId: string, assign: boolean, undoGroupId?: string) {
      const reply = await send({ type: 'set-assets-folder', assetIds, folderId, assign, undoGroupId })
      unwrapReply(reply, 'ok')
    },
    async listSmartFolders() {
      const reply = await send({ type: 'list-smart-folders' })
      return unwrapReply(reply, 'smart-folders').folders
    },
    async getSmartFolder(id: string) {
      const reply = await send({ type: 'get-smart-folder', id })
      return unwrapReply(reply, 'smart-folder').folder
    },
    async createSmartFolder(name: string, query: SavedQuery) {
      const reply = await send({ type: 'create-smart-folder', name, query })
      return unwrapReply(reply, 'smart-folder').folder
    },
    async renameSmartFolder(id: string, name: string) {
      const reply = await send({ type: 'rename-smart-folder', id, name })
      return unwrapReply(reply, 'smart-folder').folder
    },
    async deleteSmartFolder(id: string) {
      const reply = await send({ type: 'delete-smart-folder', id })
      unwrapReply(reply, 'ok')
    },
    async createTagGroup(name: string) {
      const reply = await send({ type: 'create-tag-group', name })
      return unwrapReply(reply, 'tag-group').group
    },
    async renameTagGroup(id: string, name: string) {
      const reply = await send({ type: 'rename-tag-group', id, name })
      return unwrapReply(reply, 'tag-group').group
    },
    async deleteTagGroup(id: string) {
      const reply = await send({ type: 'delete-tag-group', id })
      unwrapReply(reply, 'ok')
    },
    async setTagGroup(tagId: string, groupId: string | null) {
      const reply = await send({ type: 'set-tag-group', tagId, groupId })
      unwrapReply(reply, 'ok')
    },
    async createTag(name: string) {
      const reply = await send({ type: 'create-tag', name })
      return unwrapReply(reply, 'tag').tag
    },
    async renameTag(tagId: string, name: string) {
      const reply = await send({ type: 'rename-tag', tagId, name })
      return unwrapReply(reply, 'tag').tag
    },
    async deleteTag(tagId: string) {
      const reply = await send({ type: 'delete-tag', tagId })
      unwrapReply(reply, 'ok')
    },
    async assignTag(request: TagAssignment) {
      unwrapReply(await send({ type: 'assign-tag', request }), 'ok')
    },
    async setAssetsTag(assetIds: string[], tagId: string, assign: boolean, undoGroupId?: string) {
      const reply = await send({ type: 'set-assets-tag', assetIds, tagId, assign, undoGroupId })
      unwrapReply(reply, 'ok')
    },
    async addTagByNameToAssets(assetIds: string[], name: string, undoGroupId?: string) {
      const reply = await send({ type: 'add-tag-by-name', assetIds, name, undoGroupId })
      return unwrapReply(reply, 'tag').tag
    },
    async authorizeReveal(session: string, assetId: string) {
      const reply = await send({ type: 'authorize-reveal', session, assetId })
      return unwrapReply(reply, 'authorize-reveal', 'FILE_UNAVAILABLE').grant
    },
    async copyAssetImage(session: string, assetId: string) {
      const reply = await send({ type: 'copy-asset-image', session, assetId })
      return unwrapReply(reply, 'copy-asset-image', 'FILE_UNAVAILABLE').result
    },

    // v0.0.4
    async reconcile(mode: ReconcileMode) {
      const reply = await send({ type: 'reconcile', mode })
      return unwrapReply(reply, 'reconcile-report').report
    },
    async listConflicts() {
      const reply = await send({ type: 'list-conflicts' })
      return unwrapReply(reply, 'conflicts').conflicts
    },
    async resolveConflict(conflictId: string, resolution: ConflictResolution) {
      const reply = await send({ type: 'resolve-conflict', conflictId, resolution })
      unwrapReply(reply, 'ok')
    },
    async relinkMissingAsset(assetId: string, absPath: string) {
      const reply = await send({ type: 'relink-missing', assetId, absPath })
      return unwrapReply(reply, 'asset-detail-required').detail
    },
    async trashAssets(assetIds: string[], undoGroupId?: string) {
      const reply = await send({ type: 'trash-assets', assetIds, undoGroupId })
      unwrapReply(reply, 'ok')
    },
    async restoreAssets(assetIds: string[], undoGroupId?: string) {
      const reply = await send({ type: 'restore-assets', assetIds, undoGroupId })
      unwrapReply(reply, 'ok')
    },
    async previewPurge(assetIds?: string[]) {
      const reply = await send({ type: 'preview-purge', assetIds })
      return unwrapReply(reply, 'purge-preview').preview
    },
    async purgeMissingAssets(assetIds: string[]) {
      const reply = await send({ type: 'purge-missing', assetIds })
      return unwrapReply(reply, 'purge-result').result
    },
    async stagePurge(assetIds: string[]) {
      const reply = await send({ type: 'stage-purge', assetIds })
      return unwrapReply(reply, 'stage-purge').grants
    },
    async completePurgeDispatch(opId: string, ok: boolean) {
      const reply = await send({ type: 'complete-purge-dispatch', opId, ok })
      return unwrapReply(reply, 'purge-result').result
    },
    async resolvePurgeAttention(opId: string, action: PurgeAttentionAction) {
      const reply = await send({ type: 'resolve-purge-attention', opId, action })
      const unwrapped = unwrapReply(reply, 'resolve-purge-attention')
      return { result: unwrapped.result, dispatchGrant: unwrapped.dispatchGrant }
    },
    async restoreReturnedTrash(opId: string) {
      const reply = await send({ type: 'restore-returned-trash', opId })
      return unwrapReply(reply, 'restore-returned-trash').result
    },
    async getUndoState() {
      const reply = await send({ type: 'get-undo-state' })
      return unwrapReply(reply, 'undo-state').state
    },
    async undo() {
      const reply = await send({ type: 'undo' })
      return unwrapReply(reply, 'undo-result').result
    },
    async redo() {
      const reply = await send({ type: 'redo' })
      return unwrapReply(reply, 'undo-result').result
    },
    async listImportHistory(limit?: number) {
      const reply = await send({ type: 'list-import-history', limit })
      return unwrapReply(reply, 'import-history').items
    },
    async getImportBatchItems(batchId: string) {
      const reply = await send({ type: 'get-import-batch-items', batchId })
      return unwrapReply(reply, 'import-batch-items').items
    },
    async retryAttentionOp(opId: string) {
      const reply = await send({ type: 'retry-attention', opId })
      return unwrapReply(reply, 'attention-result').result
    },
    async cancelAttentionOp(opId: string) {
      const reply = await send({ type: 'cancel-attention', opId })
      return unwrapReply(reply, 'attention-result').result
    },
    async getDiagnostics() {
      const reply = await send({ type: 'get-diagnostics' })
      return unwrapReply(reply, 'diagnostics').snapshot
    },
    async createSnapshot(kind?: SnapshotKind) {
      const reply = await send({ type: 'create-snapshot', kind })
      return unwrapReply(reply, 'snapshot-entry').entry
    },
    async runMaintenance(opts: { rebuildFts?: boolean; vacuum?: boolean }) {
      const reply = await send({ type: 'run-maintenance', opts })
      return unwrapReply(reply, 'maintenance-result').result
    },
    async exportMetadataJson(destPath: string) {
      const reply = await send({ type: 'export-metadata', destPath })
      return unwrapReply(reply, 'metadata-export').result
    },
    async exportFolderCollection(folderId: string, destDir: string) {
      const reply = await send({ type: 'export-folder', folderId, destDir })
      return unwrapReply(reply, 'collection-export').result
    },
    async exportLibraryToOsFolders(destDir: string, multiFolderMode: OsFolderExportMultiMode, unfolderedFolderName: string) {
      const reply = await send({ type: 'export-os-folders', destDir, multiFolderMode, unfolderedFolderName })
      return unwrapReply(reply, 'os-folders-export').result
    },
    async cancelOsFolderExport() {
      const reply = await send({ type: 'cancel-os-folder-export' })
      unwrapReply(reply, 'ok')
    },

    close,
    closeAndWait(): Promise<void> {
      if (exited) return exitPromise
      close()
      return exitPromise
    },
  }
}
