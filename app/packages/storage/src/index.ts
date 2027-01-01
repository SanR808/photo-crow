import type { PaletteColor, PixelSample } from '@photo-crow/shared-types'
import { createPaletteService, readPalette } from './palette'
import { createPhashService } from './phash'
import { createVideoProxy } from './video-proxy'
import { createVideoFrameService } from './video-cover'
import { createExactService } from './exact'
import { createMergeService } from './merge'
import { createSimilarSearch } from './similar'
import { createPixelSampler } from './pixel'
import { createSmartFolderRepo } from './smart-folders'
import type { ClipboardImagePayload } from './clipboard-image'
import type {
  ClipImport,
  ClipStatus,
  DuplicateChoice,
  DuplicateItem,
  DuplicatePreviewResult,
  EaglePreview,
  AddSourceResult,
  AppEvent,
  AssetDetail,
  AssetMetaPatch,
  AssetPage,
  AssetPageCursor,
  AssetQuery,
  AssetQueryCursor,
  AssetQueryPage,
  CollectionExportResult,
  ConflictResolution,
  CreateFolderInput,
  DiagnosticsSnapshot,
  DragGrant,
  DragItem,
  FolderDeletePreview,
  FolderItem,
  FsConflictItem,
  ImportBatchItemDetail,
  ImportBatchProgress,
  ImportBatchResult,
  ImportBatchSummary,
  ImportItemSummary,
  MaintenanceResult,
  MediaGrant,
  MoveTrashCandidate,
  OsFolderExportMultiMode,
  OsFolderExportResult,
  VideoFrameRequest,
  VideoProxyRequest,
  VideoProxyStatus,
  MetadataExportResult,
  PurgeAttentionAction,
  PurgeDispatchGrant,
  PurgePreview,
  PurgeResult,
  ReconcileMode,
  ReconcileReport,
  RestoreReturnedTrashResult,
  RevealGrant,
  SnapshotEntry,
  SnapshotKind,
  SourceInput,
  SourceUpdateInput,
  SmartFolder,
  SavedQuery,
  TagGroup,
  TagItem,
  TaxonomySnapshot,
  ThumbProgress,
  ThumbSize,
  UndoResult,
  UndoState,
  VaultSnapshot,
} from '@photo-crow/shared-types'
import { createThumbnailService } from './thumbs'
import { BackgroundScheduler } from './background'
import { createMediaSlots } from './media-slots'
import type { ImportMethod } from './import'
import { openCoreVault, openReadOnlySnapshotVault } from './vault'

export { schema } from './catalog'
export { pathKey, safeName, safePath } from './path'
export { isCandidateImageExt, probeImage } from './media-probe'
export { thumbRelPath, thumbShard } from './thumbs'
export { normalizeTagName, rebuildAllFts, searchFold, verifyFtsConsistency } from './fts'
export { listSnapshots, restoreSnapshotToCopy, verifySnapshotFile, SNAPSHOT_NAME_RE } from './backup'
export { PENDING_TRASH_REL_RE } from './files'
export { trashVerifiedImportSources } from './move-import'
export { extractEmbeddedMetadata, parseExifBuffer, parseIptcBuffer, parsePngTextChunks, parseXmpBuffer } from './embedded-meta'
export { exportLibraryToOsFolders, safeOsFolderSegment } from './export'
export type { ClipboardImagePayload } from './clipboard-image'
export type { ImportMethod } from './import'

export type OpenVaultOptions = {
  encoderPath?: string
  expectedVaultId?: string
  allowCreate?: boolean
  lastWalCheckpointOk?: boolean | null
  method?: ImportMethod
  vaultName?: string
  readOnlySnapshot?: string
  onEvent?: (event: AppEvent) => void
}

export type VaultHandle = ReturnType<typeof createExactService> & ReturnType<typeof createSimilarSearch> & ReturnType<typeof createMergeService> & {
  root: string
  vaultId: string
  vaultName: string
  sessionId: string
  readOnly: boolean
  snapshot(): VaultSnapshot
  listAssets(cursor?: AssetPageCursor | null, limit?: number): AssetPage
  importFiles(paths: string[], opts?: { batchId?: string; method?: ImportMethod; keepCopies?: boolean; viewed?: import('./files').ViewedStamp; onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void }): Promise<ImportBatchResult>
  importClip(input: ClipImport): Promise<ClipStatus>
  acquireMediaSlot(opId: string): Promise<void>
  releaseMediaSlot(opId: string): void
  clipStatus(opId: string, pairingId: string, fingerprint?: string): ClipStatus
  listDuplicates(): DuplicateItem[]
  renderDuplicatePreview(session: string, opId: string): Promise<DuplicatePreviewResult>
  resolveDuplicate(choice: DuplicateChoice): ClipStatus
  importPng(bytes: Uint8Array): Promise<ImportBatchResult>
  importFolder(folderPath: string, opts?: { batchId?: string; method?: ImportMethod; keepCopies?: boolean; onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void }): Promise<ImportBatchResult>
  previewEagle(library: string): Promise<EaglePreview>
  importEagle(batchId: string): Promise<ImportBatchResult>
  cancelEagle(): void
  importDrop(paths: string[], opts: { sessionId: string; targetFolderId?: string | null; keepCopies?: boolean; batchId?: string; method?: ImportMethod; onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void }): Promise<ImportBatchResult>
  getPalette(sessionId: string, id: string, rev: number): Promise<PaletteColor[]>
  samplePixel(sessionId: string, id: string, rev: number, x: number, y: number): Promise<PixelSample | null>
  regenerateThumbnails(): Promise<ThumbProgress>
  prioritizeThumbnails(assetIds: string[], size: ThumbSize): void
  authorizeThumb(session: string, id: string, rev: number, size: ThumbSize, recipe: string): Promise<MediaGrant>
  videoProxy(session: string, request: VideoProxyRequest): VideoProxyStatus
  videoFrame(session: string, request: VideoFrameRequest): Promise<Uint8Array | null>
  authorizeProxy(session: string, id: string, rev: number, gen: number, recipe: string): MediaGrant
  authorizeAsset(session: string, id: string, rev: number, kind: 'asset' | 'original'): MediaGrant
  authorizeReveal(session: string, assetId: string): RevealGrant
  copyAssetImage(session: string, assetId: string): Promise<ClipboardImagePayload>
  authorizeDrag(session: string, items: DragItem[]): DragGrant[]
  cancelAttention(opId: string): ImportItemSummary
  retryAttention(opId: string): ImportItemSummary
  getThumbDiagnostics(): { iccFallbacks: number; lastError: string | null }

  queryAssets(query: AssetQuery, cursor?: AssetQueryCursor | null, limit?: number): AssetQueryPage
  getTaxonomy(): TaxonomySnapshot
  getAssetDetail(assetId: string): AssetDetail | null
  updateAssetMeta(assetId: string, patch: AssetMetaPatch): AssetDetail
  setAssetsRating(assetIds: string[], rating: number, undoGroupId?: string): void
  appendAssetNotes(assetIds: string[], text: string, undoGroupId?: string): void
  setAssetsReviewed(assetIds: string[], reviewed: boolean, undoGroupId?: string): void
  addAssetSource(assetId: string, input: SourceInput): AddSourceResult
  updateAssetSource(sourceId: string, patch: SourceUpdateInput): AssetDetail
  removeAssetSource(sourceId: string): AssetDetail
  createFolder(input: CreateFolderInput): FolderItem
  renameFolder(folderId: string, name: string): FolderItem
  moveFolder(folderId: string, newParentId: string | null): FolderItem
  previewDeleteFolder(folderId: string): FolderDeletePreview
  deleteFolder(folderId: string): void
  setAssetsFolder(assetIds: string[], folderId: string, assign: boolean, undoGroupId?: string): void
  listSmartFolders(): SmartFolder[]
  getSmartFolder(id: string): SmartFolder
  createSmartFolder(name: string, query: SavedQuery): SmartFolder
  renameSmartFolder(id: string, name: string): SmartFolder
  deleteSmartFolder(id: string): void
  createTagGroup(name: string): TagGroup
  renameTagGroup(id: string, name: string): TagGroup
  deleteTagGroup(id: string): void
  setTagGroup(tagId: string, groupId: string | null): void
  createTag(name: string): TagItem
  renameTag(tagId: string, name: string): TagItem
  deleteTag(tagId: string): void
  setAssetsTag(assetIds: string[], tagId: string, assign: boolean, undoGroupId?: string): void
  addTagByNameToAssets(assetIds: string[], name: string, undoGroupId?: string): TagItem

  // v0.0.4
  reconcile(mode: ReconcileMode): Promise<ReconcileReport>
  listConflicts(): FsConflictItem[]
  resolveConflict(conflictId: string, resolution: ConflictResolution): Promise<void>
  relinkMissingAsset(assetId: string, absPath: string): Promise<AssetDetail>
  trashAssets(assetIds: string[], undoGroupId?: string): void
  restoreAssets(assetIds: string[], undoGroupId?: string): void
  previewPurge(assetIds?: string[]): PurgePreview
  purgeMissingAssets(assetIds: string[]): PurgeResult
  stagePurge(assetIds: string[]): PurgeDispatchGrant[]
  completePurgeDispatch(opId: string, ok: boolean): PurgeResult
  resolvePurgeAttention(opId: string, action: PurgeAttentionAction): { result: PurgeResult; dispatchGrant?: PurgeDispatchGrant }
  restoreReturnedTrash(opId: string): RestoreReturnedTrashResult
  getUndoState(): UndoState
  undo(): UndoResult
  redo(): UndoResult
  listImportHistory(limit?: number): ImportBatchSummary[]
  getImportBatchItems(batchId: string): ImportBatchItemDetail[]
  getDiagnostics(): DiagnosticsSnapshot
  createSnapshot(kind?: SnapshotKind): SnapshotEntry
  runMaintenance(opts: { rebuildFts?: boolean; vacuum?: boolean }): MaintenanceResult
  exportMetadataJson(destPath: string): MetadataExportResult
  exportFolderCollection(folderId: string, destDir: string): CollectionExportResult
  exportLibraryToOsFolders(opts: { destDir: string; multiFolderMode: OsFolderExportMultiMode; unfolderedFolderName?: string }): Promise<OsFolderExportResult>
  cancelOsFolderExport(): void
  drainProxies(): Promise<void>
  close(): boolean | null
}

function readOnlyError(): never {
  throw Object.assign(new Error('Vault is opened read-only'), { code: 'READ_ONLY' })
}

export function openVault(root: string, opts?: OpenVaultOptions): VaultHandle {
  const emit = (event: AppEvent) => {
    try {
      opts?.onEvent?.(event)
    } catch {
      // Never let event listeners break storage operations.
    }
  }

  if (opts?.readOnlySnapshot) {
    const ro = openReadOnlySnapshotVault(root, opts.readOnlySnapshot, opts.expectedVaultId)
    const smart = createSmartFolderRepo(ro.db)
    const emptyUndo: UndoState = { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, undoCount: 0, redoCount: 0 }
    let roClosed = false
    let roExportRunning = false
    let roExportCancelled = false
    return {
      root: ro.root,
      vaultId: ro.vaultId,
      vaultName: ro.vaultName,
      sessionId: ro.sessionId,
      readOnly: true,
      ...createSimilarSearch(ro, () => 0),
      ...createExactService(ro),
      ...createMergeService(ro),
      snapshot: () => ro.snapshot(0),
      listAssets: (c, l) => ro.listAssets(c, l),
      importFiles: async () => readOnlyError(),
      importClip: async () => readOnlyError(),
      acquireMediaSlot: async () => readOnlyError(),
      releaseMediaSlot: () => readOnlyError(),
      clipStatus: () => readOnlyError(),
      listDuplicates: () => [],
      renderDuplicatePreview: async (_session, opId) => ({
        ok: false,
        kind: 'duplicate-preview',
        opId,
        reason: 'STALE',
      }),
      resolveDuplicate: () => readOnlyError(),
      importPng: async () => readOnlyError(),
      importFolder: async () => readOnlyError(),
      previewEagle: async () => readOnlyError(),
      importEagle: async () => readOnlyError(),
      cancelEagle: () => readOnlyError(),
      importDrop: async () => readOnlyError(),
      regenerateThumbnails: async () => readOnlyError(),
      getPalette: async (session, id, rev) => session === ro.sessionId ? readPalette(ro.db, id, rev) : [],
      samplePixel: async () => readOnlyError(),
      prioritizeThumbnails: () => {},
      authorizeThumb: async () => readOnlyError(),
      videoProxy: () => readOnlyError(),
      videoFrame: async () => readOnlyError(),
      authorizeProxy: () => readOnlyError(),
      authorizeAsset: () => readOnlyError(),
      authorizeReveal: () => readOnlyError(),
      copyAssetImage: (session, assetId) => ro.copyAssetImage(session, assetId),
      authorizeDrag: () => readOnlyError(),
      cancelAttention: () => readOnlyError(),
      retryAttention: () => readOnlyError(),
      getThumbDiagnostics: () => ({ iccFallbacks: 0, lastError: null }),
      queryAssets: (q, c, l) => ro.queryAssets(q, c, l),
      getTaxonomy: () => ro.getTaxonomy(),
      getAssetDetail: id => ro.getAssetDetail(id),
      updateAssetMeta: () => readOnlyError(),
      setAssetsRating: () => readOnlyError(),
      appendAssetNotes: () => readOnlyError(),
      setAssetsReviewed: () => readOnlyError(),
      addAssetSource: () => readOnlyError(),
      updateAssetSource: () => readOnlyError(),
      removeAssetSource: () => readOnlyError(),
      createFolder: () => readOnlyError(),
      renameFolder: () => readOnlyError(),
      moveFolder: () => readOnlyError(),
      previewDeleteFolder: () => readOnlyError(),
      deleteFolder: () => readOnlyError(),
      setAssetsFolder: () => readOnlyError(),
      listSmartFolders: smart.listSmartFolders,
      getSmartFolder: smart.getSmartFolder,
      createSmartFolder: () => readOnlyError(),
      renameSmartFolder: () => readOnlyError(),
      deleteSmartFolder: () => readOnlyError(),
      createTagGroup: () => readOnlyError(),
      renameTagGroup: () => readOnlyError(),
      deleteTagGroup: () => readOnlyError(),
      setTagGroup: () => readOnlyError(),
      createTag: () => readOnlyError(),
      renameTag: () => readOnlyError(),
      deleteTag: () => readOnlyError(),
      setAssetsTag: () => readOnlyError(),
      addTagByNameToAssets: () => readOnlyError(),
      reconcile: async () => readOnlyError(),
      listConflicts: () => [],
      resolveConflict: async () => readOnlyError(),
      relinkMissingAsset: async () => readOnlyError(),
      trashAssets: () => readOnlyError(),
      restoreAssets: () => readOnlyError(),
      previewPurge: () => ({ totalCount: 0, okCount: 0, missingCount: 0, blockedCount: 0, totalBytes: 0, okIds: [], missingIds: [], missingItems: [] }),
      purgeMissingAssets: () => readOnlyError(),
      stagePurge: () => readOnlyError(),
      completePurgeDispatch: () => readOnlyError(),
      resolvePurgeAttention: () => readOnlyError(),
      restoreReturnedTrash: () => readOnlyError(),
      getUndoState: () => emptyUndo,
      undo: () => readOnlyError(),
      redo: () => readOnlyError(),
      listImportHistory: limit => ro.listImportHistory(limit),
      getImportBatchItems: batchId => ro.getImportBatchItems(batchId),
      getDiagnostics: () => ro.getDiagnostics({ iccFallbacks: 0, lastError: null }),
      createSnapshot: () => readOnlyError(),
      runMaintenance: () => readOnlyError(),
      exportMetadataJson: () => readOnlyError(),
      exportFolderCollection: () => readOnlyError(),
      async exportLibraryToOsFolders(exportOpts) {
        if (roExportRunning) throw Object.assign(new Error('Export already in progress'), { code: 'HAS_ACTIVE_OP' })
        roExportRunning = true
        roExportCancelled = false
        try {
          return await ro.exportLibraryToOsFolders({
            ...exportOpts,
            onProgress: progress => emit({ type: 'export:progress', progress }),
            shouldCancel: () => roClosed || roExportCancelled,
          })
        } finally {
          roExportRunning = false
        }
      },
      cancelOsFolderExport: () => { roExportCancelled = true },
      drainProxies: async () => {},
      close: () => { roClosed = true; roExportCancelled = true; ro.close(); return null },
    }
  }

  let closed = false
  let osExportRunning = false
  let osExportCancelled = false

  const onImportProgress = (progress: ImportBatchProgress) => {
    emit({ type: 'import:progress', progress })
  }

  const core = openCoreVault(root, {
    expectedVaultId: opts?.expectedVaultId,
    allowCreate: opts?.allowCreate,
    lastWalCheckpointOk: opts?.lastWalCheckpointOk,
    method: opts?.method,
    vaultName: opts?.vaultName,
    onImportProgress,
    onUndoChange: state => emit({ type: 'undo:changed', state }),
    onAssetModified: (id, rev) => {
      if (!closed) {
        proxies.invalidate([id])
        enqueueImages([{ id, contentRev: rev }], true)
        emitVaultChanged()
      }
    },
    shouldAbortImport: () => closed,
  })

  const smart = createSmartFolderRepo(core.db)
  const background = new BackgroundScheduler(core)
  const proxies = createVideoProxy(core, background, opts?.encoderPath)
  const thumbs = createThumbnailService({
    root: core.root,
    vaultId: core.vaultId,
    sessionId: core.sessionId,
    getAssetForThumb: core.getAssetForThumb,
    listAllImageAssets: core.listAllImageAssets,
    onProgress: progress => emit({ type: 'thumb:progress', progress }),
  }, background)

  let paletteTimer: ReturnType<typeof setTimeout> | undefined
  const pixels = createPixelSampler(core, background)
  function notifyPalette() {
    if (closed || paletteTimer) return
    paletteTimer = setTimeout(() => {
      paletteTimer = undefined
      if (!closed) emit({ type: 'palette:changed', sessionId: core.sessionId })
    }, 500)
  }

  let phashes: ReturnType<typeof createPhashService>
  let palettes: ReturnType<typeof createPaletteService>
  try {
    phashes = createPhashService(core, background)
    palettes = createPaletteService(core, background, notifyPalette)
  } catch (error) {
    background.stop()
    core.close()
    throw error
  }

  function enqueueImages(items: { id: string; contentRev: number }[], urgent = false) {
    thumbs.enqueue(items, urgent)
    palettes.enqueue(items)
    phashes.enqueue(items)
  }

  const restored = core.db.prepare<[string], { contentRev: number }>(
    "SELECT content_rev AS contentRev FROM assets WHERE id=? AND is_trashed=0 AND status='ok' AND media_kind!='video'"
  )
  function resumeDerived(ids: string[]) {
    const items = ids.flatMap(id => {
      const row = restored.get(id)
      return row ? [{ id, contentRev: row.contentRev }] : []
    })
    palettes.enqueue(items)
    phashes.enqueue(items)
  }

  function emitVaultChanged(revokeThumbs?: string[]): void {
    if (closed) return
    if (revokeThumbs?.length) {
      proxies.invalidate(revokeThumbs)
      thumbs.cancelAssets(revokeThumbs)
      palettes.cancelAssets(revokeThumbs)
      phashes.cancelAssets(revokeThumbs)
      pixels.cancel(new Set(revokeThumbs))
    }
    // A purge emits one change per item. Avoid scanning the entire pending-trash tree for each.
    emit({ type: 'vault:changed', assetCount: core.assetCount(), thumbGen: thumbs.getGeneration(), revokeThumbs })
  }

  function enqueueImported(result: ImportBatchResult): void {
    const items = result.items
      .filter(item => item.outcome === 'imported' && item.assetId)
      .map(item => ({ id: item.assetId!, contentRev: 1 }))
    // The thumbnail service admits the next page only after this one settles.
    // Leave priority slots for visible cards requested while the import runs.
    if (items.length) enqueueImages(items)
    emitVaultChanged()
  }

  const exact = createExactService(core)

  function notifyDecision(result: ClipStatus): ClipStatus {
    if (result.outcome === 'imported' && result.assetId && core.getAssetForThumb(result.assetId, 1)) {
      enqueueImages([{ id: result.assetId, contentRev: 1 }], true)
    }
    emitVaultChanged()
    return result
  }

  // Kick off background generation for any existing image assets whose thumbnails are missing.
  const existingImages = core.listAllImageAssets()
  if (existingImages.length > 0) {
    enqueueImages(existingImages)
  }

  function close(): boolean | null {
    if (closed) return core.close()
    closed = true
    try {
      clearTimeout(paletteTimer)
      palettes.stop()
      phashes.stop()
      thumbs.stop()
      background.stop()
    } catch (err) {
      core.close()
      throw err
    }
    return core.close()
  }

  return {
    root: core.root,
    vaultId: core.vaultId,
    vaultName: core.vaultName,
    sessionId: core.sessionId,
    readOnly: false,
    ...createMediaSlots(background),
    ...createSimilarSearch(core, () => phashes.pending),
    ...exact,
    confirmExact: (session, token) => notifyDecision(exact.confirmExact(session, token)),
    ...createMergeService(core),
    snapshot: () => core.snapshot(thumbs.getGeneration()),
    listAssets: (cursor, limit) => core.listAssets(cursor, limit),
    async importClip(input) {
      return notifyDecision(await core.importClip(input))
    },
    clipStatus: core.clipStatus,
    listDuplicates: core.listDuplicates,
    renderDuplicatePreview: (session, opId) => core.renderDuplicatePreview(session, opId),
    resolveDuplicate: choice => notifyDecision(core.resolveDuplicate(choice)),
    async importFiles(paths, importOpts) {
      const result = await core.importFiles(paths, {
        ...importOpts,
        onProgress: onImportProgress,
      })
      enqueueImported(result)
      return result
    },
    async importPng(bytes) {
      const result = await core.importPng(bytes)
      enqueueImported(result)
      return result
    },
    async importFolder(folderPath, importOpts) {
      const result = await core.importFolder(folderPath, {
        ...importOpts,
        onProgress: onImportProgress,
      })
      enqueueImported(result)
      return result
    },
    previewEagle: core.previewEagle,
    cancelEagle: core.cancelEagle,
    async importEagle(batchId) {
      const result = await core.importEagle(batchId)
      enqueueImported(result)
      return result
    },
    async importDrop(paths, importOpts) {
      const result = await core.importDrop(paths, {
        ...importOpts,
        onProgress: onImportProgress,
      })
      enqueueImported(result)
      return result
    },
    async getPalette(session, id, rev) {
      if (closed || session !== core.sessionId) return []
      return palettes.get(id, rev)
    },
    async samplePixel(session, id, rev, x, y) {
      if (closed || session !== core.sessionId) return null
      return pixels.sample(id, rev, x, y)
    },
    async regenerateThumbnails() {
      const progress = await thumbs.regenerateAll()
      emitVaultChanged()
      return progress
    },
    prioritizeThumbnails: (assetIds, size) => thumbs.prioritize(assetIds, size),
    authorizeThumb: (session, id, rev, size, recipe) => thumbs.authorizeThumb(session, id, rev, size, recipe),
    drainProxies: proxies.drain,
    videoProxy: proxies.videoProxy,
    videoFrame: createVideoFrameService(core),
    authorizeProxy: proxies.authorizeProxy,
    authorizeAsset: (session, id, rev, kind) => core.authorizeAsset(session, id, rev, kind),
    authorizeReveal: (session, assetId) => core.authorizeReveal(session, assetId),
    copyAssetImage: (session, assetId) => core.copyAssetImage(session, assetId),
    authorizeDrag: (session, items) => core.authorizeDrag(session, items),
    cancelAttention: opId => {
      const res = core.cancelAttention(opId)
      emitVaultChanged()
      return res
    },
    retryAttention: opId => {
      const res = core.retryAttention(opId)
      if (res.outcome === 'imported' && res.assetId) {
        enqueueImages([{ id: res.assetId, contentRev: 1 }], true)
      }
      emitVaultChanged()
      return res
    },
    getThumbDiagnostics: () => thumbs.getDiagnostics(),

    queryAssets: (q, cursor, limit) => core.queryAssets(q, cursor, limit),
    getTaxonomy: () => core.getTaxonomy(),
    getAssetDetail: assetId => core.getAssetDetail(assetId),
    updateAssetMeta: (assetId, patch) => core.updateAssetMeta(assetId, patch),
    setAssetsRating: (assetIds, rating, undoGroupId) => core.setAssetsRating(assetIds, rating, undoGroupId),
    appendAssetNotes: core.appendAssetNotes,
    setAssetsReviewed: (assetIds, reviewed, undoGroupId) => core.setAssetsReviewed(assetIds, reviewed, undoGroupId),
    addAssetSource: (assetId, input) => core.addAssetSource(assetId, input),
    updateAssetSource: (sourceId, patch) => core.updateAssetSource(sourceId, patch),
    removeAssetSource: sourceId => core.removeAssetSource(sourceId),
    createFolder: input => core.createFolder(input),
    renameFolder(folderId, name) {
      const result = core.renameFolder(folderId, name)
      emit({ type: 'folders:changed', sessionId: core.sessionId })
      return result
    },
    moveFolder(folderId, newParentId) {
      const result = core.moveFolder(folderId, newParentId)
      emit({ type: 'folders:changed', sessionId: core.sessionId })
      return result
    },
    previewDeleteFolder: folderId => core.previewDeleteFolder(folderId),
    deleteFolder(folderId) {
      core.deleteFolder(folderId)
      emit({ type: 'folders:changed', sessionId: core.sessionId })
    },
    setAssetsFolder: (assetIds, folderId, assign, undoGroupId) => core.setAssetsFolder(assetIds, folderId, assign, undoGroupId),
    listSmartFolders: smart.listSmartFolders,
    getSmartFolder: smart.getSmartFolder,
    createSmartFolder: smart.createSmartFolder,
    renameSmartFolder: smart.renameSmartFolder,
    deleteSmartFolder: smart.deleteSmartFolder,
    createTagGroup: core.createTagGroup,
    renameTagGroup: core.renameTagGroup,
    deleteTagGroup: core.deleteTagGroup,
    setTagGroup: core.setTagGroup,
    createTag: name => core.createTag(name),
    renameTag: (tagId, name) => core.renameTag(tagId, name),
    deleteTag: tagId => core.deleteTag(tagId),
    setAssetsTag: (assetIds, tagId, assign, undoGroupId) => core.setAssetsTag(assetIds, tagId, assign, undoGroupId),
    addTagByNameToAssets: (assetIds, name, undoGroupId) => core.addTagByNameToAssets(assetIds, name, undoGroupId),

    // v0.0.4
    async reconcile(mode) {
      const report = await core.reconcile(mode)
      if (!closed) {
        if (report.adopted > 0 || report.updatedContent > 0 || report.swapped > 0 || report.rebound > 0) {
          const imgs = core.listAllImageAssets()
          if (imgs.length > 0) enqueueImages(imgs)
        }
        proxies.refresh()
        emit({ type: 'reconcile:done', report })
        emitVaultChanged()
      }
      return report
    },
    listConflicts: () => core.listConflicts(),
    async resolveConflict(conflictId, resolution) {
      await core.resolveConflict(conflictId, resolution)
      proxies.refresh()
      emitVaultChanged()
    },
    async relinkMissingAsset(assetId, absPath) {
      const detail = await core.relinkMissingAsset(assetId, absPath)
      proxies.invalidate([assetId])
      enqueueImages([{ id: detail.id, contentRev: detail.contentRev }], true)
      emitVaultChanged()
      return detail
    },
    trashAssets(ids, undoGroupId) {
      core.trashAssets(ids, undoGroupId)
      emitVaultChanged(ids)
    },
    restoreAssets(ids, undoGroupId) {
      core.restoreAssets(ids, undoGroupId)
      resumeDerived(ids)
      emitVaultChanged()
    },
    previewPurge: ids => core.previewPurge(ids),
    purgeMissingAssets(ids) {
      const res = core.purgeMissingAssets(ids)
      emitVaultChanged()
      return res
    },
    stagePurge: ids => core.stagePurge(ids),
    completePurgeDispatch(opId, ok) {
      const res = core.completePurgeDispatch(opId, ok)
      emitVaultChanged()
      return res
    },
    resolvePurgeAttention(opId, action) {
      const res = core.resolvePurgeAttention(opId, action)
      emitVaultChanged()
      return res
    },
    restoreReturnedTrash(opId) {
      const res = core.restoreReturnedTrash(opId)
      emitVaultChanged()
      return res
    },
    getUndoState: () => core.getUndoState(),
    undo() {
      const res = core.undo()
      emitVaultChanged(res.affectedAssetIds)
      if (res.affectedAssetIds?.length) resumeDerived(res.affectedAssetIds)
      return res
    },
    redo() {
      const res = core.redo()
      emitVaultChanged(res.affectedAssetIds)
      if (res.affectedAssetIds?.length) resumeDerived(res.affectedAssetIds)
      return res
    },
    listImportHistory: limit => core.listImportHistory(limit),
    getImportBatchItems: batchId => core.getImportBatchItems(batchId),
    getDiagnostics: () => core.getDiagnostics(thumbs.getDiagnostics()),
    createSnapshot: kind => core.createSnapshot(kind),
    runMaintenance: mOpts => core.runMaintenance(mOpts),
    exportMetadataJson: destPath => core.exportMetadataJson(destPath),
    exportFolderCollection: (folderId, destDir) => core.exportFolderCollection(folderId, destDir),
    async exportLibraryToOsFolders(exportOpts) {
      if (osExportRunning) throw Object.assign(new Error('Export already in progress'), { code: 'HAS_ACTIVE_OP' })
      osExportRunning = true
      osExportCancelled = false
      try {
        return await core.exportLibraryToOsFolders({
          ...exportOpts,
          onProgress: progress => emit({ type: 'export:progress', progress }),
          shouldCancel: () => closed || osExportCancelled,
        })
      } finally {
        osExportRunning = false
      }
    },
    cancelOsFolderExport: () => { osExportCancelled = true },
    close,
  }
}
