import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { MAX_DROP_ENTRIES, MAX_PASTE_BYTES } from '@photo-crow/shared-types'
import type {
  SavedQuery,
  ViewHistoryAction,
  AppEvent,
  AssetMetaPatch,
  AssetPageCursor,
  AssetQuery,
  AssetQueryCursor,
  ConflictResolution,
  CreateFolderInput,
  DragItem,
  ImportDropOptions,
  OsFolderExportOptions,
  PhotoAPI,
  PurgeAttentionAction,
  ReconcileMode,
  SnapshotKind,
  SourceInput,
  SourceUpdateInput,
  ThumbSize,
  VaultSnapshot,
} from '@photo-crow/shared-types'
import {
  addAssetSourceChannel,
  addTagByNameChannel,
  cancelAttentionOpChannel,
  createFolderChannel,
  createSnapshotChannel,
  clearSearchHistoryChannel,
  listSearchHistoryChannel,
  rememberSearchChannel,
  listSmartFoldersChannel,
  getSmartFolderChannel,
  createSmartFolderChannel,
  renameSmartFolderChannel,
  deleteSmartFolderChannel,
  createTagGroupChannel,
  renameTagGroupChannel,
  deleteTagGroupChannel,
  setTagGroupChannel,
  createTagChannel,
  createVaultChannel,
  deleteFolderChannel,
  deleteTagChannel,
  eventChannel,
  exportFolderCollectionChannel,
  exportMetadataJsonChannel,
  exportOsFoldersChannel,
  cancelOsFolderExportChannel,
  getAssetDetailChannel,
  getDiagnosticsChannel,
  getImportBatchItemsChannel,
  getTaxonomyChannel,
  getUndoStateChannel,
  importFilesChannel,
  clipChannels,
  parseVideoFrameArgs,
  importDropChannel,
  importFolderChannel,
  eagleChannel,
  importPngChannel,
  listAssetsChannel,
  listConflictsChannel,
  listImportHistoryChannel,
  listVaultsChannel,
  moveFolderChannel,
  openExistingVaultChannel,
  openReadOnlySnapshotChannel,
  prepareDragChannel,
  previewDeleteFolderChannel,
  previewPurgeChannel,
  prioritizeThumbsChannel,
  purgeAssetsChannel,
  purgeMissingAssetsChannel,
  queryAssetsChannel,
  similarPageChannel,
  cancelSimilarChannel,
  inspectSimilarChannel,
  previewMergeChannel,
  confirmMergeChannel,
  cancelMergeChannel,
  getPaletteChannel,
  samplePixelChannel,
  copyHexChannel,
  compactViewerChannel,
  getPreferencesChannel,
  setPreferencesChannel,
  openExternalLinkChannel,
  getFolderStylesChannel,
  setFolderStyleChannel,
  parseFolderStyleArgs,
  viewHistoryChannel,
  reconcileChannel,
  redoChannel,
  regenThumbsChannel,
  relinkMissingAssetChannel,
  removeAssetSourceChannel,
  removeVaultFromListChannel,
  renameFolderChannel,
  renameTagChannel,
  resolveConflictChannel,
  resolvePurgeAttentionChannel,
  restoreAssetsChannel,
  restoreReturnedTrashChannel,
  restoreSnapshotChannel,
  retryAttentionOpChannel,
  revealAssetChannel,
  copyAssetImageChannel,
  pasteClipboardFilesChannel,
  runMaintenanceChannel,
  setAssetsFolderChannel,
  setAssetsRatingChannel,
  appendAssetNotesChannel,
  setAssetsReviewedChannel,
  assignTagChannel,
  setAssetsTagChannel,
  startDragChannel,
  statusChannel,
  switchVaultChannel,
  upgradeVaultChannel,
  trashAssetsChannel,
  undoChannel,
  updateAssetMetaChannel,
  updateAssetSourceChannel,
} from '../main/ipc'

if (process.isMainFrame) {
  const applyPlatform = () => {
    if (document.documentElement) {
      document.documentElement.dataset.platform = process.platform
    }
  }
  applyPlatform()
  window.addEventListener('DOMContentLoaded', applyPlatform, { once: true })

  // Keep the actual browser event inside this isolated world. A renderer
  // dispatchEvent(), a later timer or a second call cannot start a native drag.
  let gesture: { event: DragEvent; id: string } | null = null
  window.addEventListener('dragstart', event => {
    gesture = null
    if (!event.isTrusted || !(event.target instanceof Element)) return
    const id = event.target.closest<HTMLElement>('article[data-testid="asset-card"]')?.dataset.assetId
    if (!id) return
    gesture = { event, id }
    window.setTimeout(() => {
      if (gesture?.event === event) gesture = null
    }, 0)
  }, true)

  // Bind the first window entry, before React handles any folder or Inbox target.
  // Child dragenter events during a Vault switch must not renew this gesture.
  let sessionId: string | null = null
  let incoming: { session: string | null } | null = null
  let pendingDrop: { event: DragEvent; paths: string[]; session: string } | null = null
  ipcRenderer.on(eventChannel, (_event, payload: AppEvent) => {
    if (payload.type === 'vault:switched') sessionId = payload.sessionId
  })
  function external(event: DragEvent): boolean {
    const types = event.dataTransfer?.types
    return event.isTrusted && !!types?.includes('Files') &&
      !types.includes('application/x-photocrow-cards') &&
      !types.includes('application/x-photocrow-folder')
  }
  function rejectDrop(event: DragEvent) {
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
  }
  window.addEventListener('dragenter', event => {
    if (!external(event)) return
    incoming ??= { session: sessionId }
    if (!sessionId || incoming.session !== sessionId) rejectDrop(event)
  }, true)
  window.addEventListener('dragover', event => {
    if (external(event) && (!sessionId || incoming?.session !== sessionId)) rejectDrop(event)
  }, true)
  window.addEventListener('dragleave', event => {
    if (event.isTrusted && event.relatedTarget === null) incoming = null
  }, true)
  window.addEventListener('dragend', event => {
    if (event.isTrusted) incoming = null
  }, true)
  window.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape' && incoming) incoming.session = null
  }, true)

  // Resolve paths only for a live drop. The renderer gets a single synchronous use.
  window.addEventListener('drop', event => {
    pendingDrop = null
    if (!event.isTrusted) return
    const start = incoming
    incoming = null
    if (!external(event) || !event.dataTransfer) return
    if (!sessionId || start?.session !== sessionId) return rejectDrop(event)
    const seen = new Set<string>()
    const paths: string[] = []
    for (const file of Array.from(event.dataTransfer.files ?? [])) {
      if (paths.length >= MAX_DROP_ENTRIES) break
      let filePath = ''
      try {
        filePath = webUtils.getPathForFile(file)
      } catch {
        continue
      }
      if (typeof filePath === 'string' && filePath.length > 0 && !seen.has(filePath)) {
        seen.add(filePath)
        paths.push(filePath)
      }
    }
    if (paths.length === 0) return
    pendingDrop = { event, paths, session: sessionId }
    window.setTimeout(() => {
      if (pendingDrop?.event === event) pendingDrop = null
    }, 0)
  }, true)

  const api: PhotoAPI = {
    status() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(statusChannel).then((snapshot: VaultSnapshot) => {
        sessionId = snapshot.sessionId
        return snapshot
      })
    },
    listAssets(cursor?: AssetPageCursor | null, limit?: number) {
      if (arguments.length > 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(listAssetsChannel, cursor ?? null, limit)
    },
    importFiles(keepCopies = false) {
      if (arguments.length > 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(importFilesChannel, keepCopies)
    },
    importUrl(url, sessionId) {
      return ipcRenderer.invoke(clipChannels.importUrl, url, sessionId)
    },
    mediaTool: action => ipcRenderer.invoke(clipChannels.mediaTool, action),
    downloadMedia: (url, sessionId, opId) => ipcRenderer.invoke(clipChannels.downloadMedia, url, sessionId, opId),
    mediaProgress: (sessionId, opId) => ipcRenderer.invoke(clipChannels.mediaProgress, sessionId, opId),
    cancelMedia: (sessionId, opId) => ipcRenderer.invoke(clipChannels.cancelMedia, sessionId, opId),
    cancelDownload() {
      return ipcRenderer.invoke(clipChannels.cancel)
    },
    getDuplicateRule(session) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.getDuplicateRule, session)
    },
    setDuplicateRule(session, rule) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.setDuplicateRule, session, rule)
    },
    previewExact(session, choice) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.previewExact, session, choice)
    },
    cancelExact(session, token) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.cancelExact, session, token)
    },
    confirmExact(session, token) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.confirmExact, session, token)
    },
    async videoFrame(session, request) {
      if (arguments.length !== 2) throw new Error('IPC_DENIED')
      return ipcRenderer.invoke(clipChannels.videoFrame, ...parseVideoFrameArgs([session, request]))
    },
    videoProxy(session, request) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.videoProxy, session, request)
    },
    listDuplicates() {
      return ipcRenderer.invoke(clipChannels.duplicates)
    },
    resolveDuplicate(choice) {
      return ipcRenderer.invoke(clipChannels.resolve, choice)
    },
    bridge(action) {
      return ipcRenderer.invoke(clipChannels.bridge, action)
    },
    openVideoExternally(assetId, contentRev) {
      return ipcRenderer.invoke(clipChannels.openVideo, assetId, contentRev)
    },
    copyExtensionPath() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.copyExtensionPath)
    },
    openExtensionFolder() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clipChannels.openExtensionFolder)
    },
    getPreferences() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getPreferencesChannel)
    },
    setPreferences(patch) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(setPreferencesChannel, patch)
    },
    async getFolderStyles(session) {
      if (arguments.length !== 1) throw new Error('IPC_DENIED')
      return ipcRenderer.invoke(getFolderStylesChannel, session)
    },
    async setFolderStyle(session, folderId, style) {
      if (arguments.length !== 3) throw new Error('IPC_DENIED')
      return ipcRenderer.invoke(setFolderStyleChannel, ...parseFolderStyleArgs([session, folderId, style]))
    },
    importPng(bytes: Uint8Array) {
      if (arguments.length !== 1 || !(bytes instanceof Uint8Array) || !bytes.byteLength ||
        bytes.buffer.byteLength > MAX_PASTE_BYTES) return Promise.reject(new Error('IPC_INVALID_ARGS'))
      return ipcRenderer.invoke(importPngChannel, bytes)
    },
    prepareDrag(items: DragItem[]) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(prepareDragChannel, items)
    },
    startDrag(items: DragItem[]) {
      if (arguments.length !== 1) throw new Error('IPC_DENIED')
      const current = gesture
      gesture = null
      if (!current || current.event.eventPhase === Event.NONE ||
        !Array.isArray(items) || !items.some(item => item?.id === current.id)) return
      ipcRenderer.send(startDragChannel, items)
    },
    previewEagle(sessionId) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(eagleChannel, 'preview', sessionId)
    },
    importEagle(sessionId, token) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(eagleChannel, 'import', sessionId, token)
    },
    cancelEagle(sessionId) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(eagleChannel, 'cancel', sessionId)
    },
    importFolder(keepCopies = false) {
      if (arguments.length > 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(importFolderChannel, keepCopies)
    },
    importDropped(options: ImportDropOptions) {
      if (
        arguments.length !== 1 ||
        options === null ||
        typeof options !== 'object' ||
        Array.isArray(options)
      ) {
        return Promise.reject(new Error('IPC_DENIED'))
      }
      const current = pendingDrop
      pendingDrop = null
      if (!current || current.event.eventPhase === Event.NONE || current.paths.length === 0) {
        return Promise.reject(new Error('IPC_DENIED'))
      }
      if (options.sessionId !== current.session) return Promise.reject(new Error('VAULT_CHANGED'))
      return ipcRenderer.invoke(importDropChannel, current.paths, options)
    },
    regenerateThumbnails() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(regenThumbsChannel)
    },
    prioritizeThumbnails(assetIds: string[], size: ThumbSize) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(prioritizeThumbsChannel, assetIds, size)
    },
    onEvent(listener: (event: AppEvent) => void) {
      if (typeof listener !== 'function') {
        throw new Error('IPC_DENIED')
      }
      const handler = (_ipcEvent: IpcRendererEvent, payload: AppEvent) => listener(payload)
      ipcRenderer.on(eventChannel, handler)
      return () => {
        ipcRenderer.removeListener(eventChannel, handler)
      }
    },
    similarPage(session: string, threshold: number, cursor: string | null) {
      if (arguments.length !== 3) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(similarPageChannel, session, threshold, cursor)
    },
    cancelSimilar(session: string, cursor: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(cancelSimilarChannel, session, cursor)
    },
    inspectSimilar(session: string, pair: import('@photo-crow/shared-types').SimilarPair) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(inspectSimilarChannel, session, pair)
    },
    previewMerge(session: string, choice: import('@photo-crow/shared-types').MergeChoice) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(previewMergeChannel, session, choice)
    },
    confirmMerge(session: string, token: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(confirmMergeChannel, session, token)
    },
    cancelMerge(session: string, token: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(cancelMergeChannel, session, token)
    },
    getPalette(sessionId: string, id: string, contentRev: number) {
      if (arguments.length !== 3) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getPaletteChannel, sessionId, id, contentRev)
    },
    samplePixel(sessionId: string, id: string, contentRev: number, x: number, y: number) {
      if (arguments.length !== 5) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(samplePixelChannel, sessionId, id, contentRev, x, y)
    },
    copyHex(hex: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(copyHexChannel, hex)
    },
    viewHistory(sessionId: string, action: ViewHistoryAction, assetId?: string) {
      if (arguments.length !== (action === 'record' ? 3 : 2)) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(viewHistoryChannel, sessionId, action, ...(action === 'record' ? [assetId] : []))
    },
    compactViewer(enabled: boolean) {
      if (arguments.length !== 1 || typeof enabled !== 'boolean') return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(compactViewerChannel, enabled)
    },
    queryAssets(query: AssetQuery, cursor?: AssetQueryCursor | null, limit?: number) {
      if (arguments.length < 1 || arguments.length > 3) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(queryAssetsChannel, query, cursor ?? null, limit)
    },
    getTaxonomy() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getTaxonomyChannel)
    },
    getAssetDetail(assetId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getAssetDetailChannel, assetId)
    },
    updateAssetMeta(assetId: string, patch: AssetMetaPatch) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(updateAssetMetaChannel, assetId, patch)
    },
    appendAssetNotes(assetIds: string[], text: string, undoGroupId?: string) {
      if (arguments.length < 2 || arguments.length > 3) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(appendAssetNotesChannel, assetIds, text, undoGroupId)
    },
    setAssetsRating(assetIds: string[], rating: number, undoGroupId?: string) {
      if (arguments.length < 2 || arguments.length > 3) return Promise.reject(new Error('IPC_DENIED'))
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(setAssetsRatingChannel, assetIds, rating, undoGroupId)
        : ipcRenderer.invoke(setAssetsRatingChannel, assetIds, rating)
    },
    setAssetsReviewed(assetIds: string[], reviewed: boolean, undoGroupId?: string) {
      if (arguments.length < 2 || arguments.length > 3) return Promise.reject(new Error('IPC_DENIED'))
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(setAssetsReviewedChannel, assetIds, reviewed, undoGroupId)
        : ipcRenderer.invoke(setAssetsReviewedChannel, assetIds, reviewed)
    },
    addAssetSource(assetId: string, input: SourceInput) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(addAssetSourceChannel, assetId, input)
    },
    updateAssetSource(sourceId: string, patch: SourceUpdateInput) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(updateAssetSourceChannel, sourceId, patch)
    },
    removeAssetSource(sourceId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(removeAssetSourceChannel, sourceId)
    },
    createFolder(input: CreateFolderInput) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(createFolderChannel, input)
    },
    renameFolder(folderId: string, name: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(renameFolderChannel, folderId, name)
    },
    moveFolder(folderId: string, newParentId: string | null) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(moveFolderChannel, folderId, newParentId)
    },
    previewDeleteFolder(folderId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(previewDeleteFolderChannel, folderId)
    },
    deleteFolder(folderId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(deleteFolderChannel, folderId)
    },
    setAssetsFolder(assetIds: string[], folderId: string, assign: boolean, undoGroupId?: string, sessionId?: string) {
      if (arguments.length < 3 || arguments.length > 5) return Promise.reject(new Error('IPC_DENIED'))
      if (arguments.length === 5) return ipcRenderer.invoke(setAssetsFolderChannel, assetIds, folderId, assign, undoGroupId, sessionId)
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(setAssetsFolderChannel, assetIds, folderId, assign, undoGroupId)
        : ipcRenderer.invoke(setAssetsFolderChannel, assetIds, folderId, assign)
    },
    listSearchHistory() {
      if (arguments.length !== 0) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(listSearchHistoryChannel)
    },
    rememberSearch(query: SavedQuery) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(rememberSearchChannel, query)
    },
    clearSearchHistory() {
      if (arguments.length !== 0) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(clearSearchHistoryChannel)
    },
    listSmartFolders() {
      if (arguments.length !== 0) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(listSmartFoldersChannel)
    },
    getSmartFolder(id: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getSmartFolderChannel, id)
    },
    createSmartFolder(name: string, query: SavedQuery) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(createSmartFolderChannel, name, query)
    },
    renameSmartFolder(id: string, name: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(renameSmartFolderChannel, id, name)
    },
    deleteSmartFolder(id: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(deleteSmartFolderChannel, id)
    },
    createTagGroup(name: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(createTagGroupChannel, name)
    },
    renameTagGroup(id: string, name: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(renameTagGroupChannel, id, name)
    },
    deleteTagGroup(id: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(deleteTagGroupChannel, id)
    },
    setTagGroup(tagId: string, groupId: string | null) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(setTagGroupChannel, tagId, groupId)
    },
    createTag(name: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(createTagChannel, name)
    },
    renameTag(tagId: string, name: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(renameTagChannel, tagId, name)
    },
    deleteTag(tagId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(deleteTagChannel, tagId)
    },
    assignTag(request: import('@photo-crow/shared-types').TagAssignment) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(assignTagChannel, request)
    },
    setAssetsTag(assetIds: string[], tagId: string, assign: boolean, undoGroupId?: string) {
      if (arguments.length < 3 || arguments.length > 4) return Promise.reject(new Error('IPC_DENIED'))
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(setAssetsTagChannel, assetIds, tagId, assign, undoGroupId)
        : ipcRenderer.invoke(setAssetsTagChannel, assetIds, tagId, assign)
    },
    addTagByNameToAssets(assetIds: string[], name: string, undoGroupId?: string) {
      if (arguments.length < 2 || arguments.length > 3) return Promise.reject(new Error('IPC_DENIED'))
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(addTagByNameChannel, assetIds, name, undoGroupId)
        : ipcRenderer.invoke(addTagByNameChannel, assetIds, name)
    },
    revealAssetInFolder(assetId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(revealAssetChannel, assetId)
    },
    copyAssetImage(sessionId: string, assetId: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(copyAssetImageChannel, sessionId, assetId)
    },
    pasteClipboardFiles(sessionId: string, targetFolderId?: string | null) {
      if (arguments.length < 1 || arguments.length > 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(pasteClipboardFilesChannel, sessionId, targetFolderId ?? null)
    },

    // v0.0.4: Reconciliation & conflicts
    reconcile(mode: ReconcileMode) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(reconcileChannel, mode)
    },
    listConflicts() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(listConflictsChannel)
    },
    resolveConflict(conflictId: string, resolution: ConflictResolution) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(resolveConflictChannel, conflictId, resolution)
    },
    relinkMissingAsset(assetId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(relinkMissingAssetChannel, assetId)
    },

    // v0.0.4: Internal Trash, Purge & Recycle Bin return
    trashAssets(assetIds: string[], undoGroupId?: string) {
      if (arguments.length < 1 || arguments.length > 2) return Promise.reject(new Error('IPC_DENIED'))
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(trashAssetsChannel, assetIds, undoGroupId)
        : ipcRenderer.invoke(trashAssetsChannel, assetIds)
    },
    restoreAssets(assetIds: string[], undoGroupId?: string) {
      if (arguments.length < 1 || arguments.length > 2) return Promise.reject(new Error('IPC_DENIED'))
      return undoGroupId !== undefined
        ? ipcRenderer.invoke(restoreAssetsChannel, assetIds, undoGroupId)
        : ipcRenderer.invoke(restoreAssetsChannel, assetIds)
    },
    previewPurge(assetIds?: string[]) {
      if (arguments.length > 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(previewPurgeChannel, assetIds)
    },
    purgeAssets(assetIds: string[]) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(purgeAssetsChannel, assetIds)
    },
    purgeMissingAssets(assetIds: string[]) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(purgeMissingAssetsChannel, assetIds)
    },
    resolvePurgeAttention(opId: string, action: PurgeAttentionAction) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(resolvePurgeAttentionChannel, opId, action)
    },
    restoreReturnedTrash(opId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(restoreReturnedTrashChannel, opId)
    },

    // v0.0.4: Undo / Redo
    getUndoState() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getUndoStateChannel)
    },
    undo() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(undoChannel)
    },
    redo() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(redoChannel)
    },

    // v0.0.4: Import history & attention
    listImportHistory(limit?: number) {
      if (arguments.length > 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(listImportHistoryChannel, limit)
    },
    getImportBatchItems(batchId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getImportBatchItemsChannel, batchId)
    },
    retryAttentionOp(opId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(retryAttentionOpChannel, opId)
    },
    cancelAttentionOp(opId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(cancelAttentionOpChannel, opId)
    },

    // v0.0.4: Diagnostics, snapshots, maintenance & export
    getDiagnostics() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(getDiagnosticsChannel)
    },
    createSnapshot(kind?: SnapshotKind) {
      if (arguments.length > 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(createSnapshotChannel, kind)
    },
    runMaintenance(opts: { rebuildFts?: boolean; vacuum?: boolean }) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(runMaintenanceChannel, opts)
    },
    exportMetadataJson() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(exportMetadataJsonChannel)
    },
    exportFolderCollection(folderId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(exportFolderCollectionChannel, folderId)
    },
    exportLibraryToOsFolders(options: OsFolderExportOptions) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(exportOsFoldersChannel, options)
    },
    cancelOsFolderExport() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(cancelOsFolderExportChannel)
    },
    openExternalLink(url: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(openExternalLinkChannel, url)
    },

    // v0.0.4: Multi-Vault & recovery
    listVaults() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(listVaultsChannel)
    },
    switchVault(vaultEntryId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(switchVaultChannel, vaultEntryId)
    },
    upgradeVault(sessionId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(upgradeVaultChannel, sessionId)
    },
    createVault() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(createVaultChannel)
    },
    openExistingVault() {
      if (arguments.length) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(openExistingVaultChannel)
    },
    removeVaultFromList(vaultEntryId: string) {
      if (arguments.length !== 1) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(removeVaultFromListChannel, vaultEntryId)
    },
    openReadOnlySnapshot(vaultEntryId: string, snapshotFileName: string) {
      if (arguments.length !== 2) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(openReadOnlySnapshotChannel, vaultEntryId, snapshotFileName)
    },
    restoreSnapshot(vaultEntryId: string, snapshotFileName: string, asNewClone?: boolean) {
      if (arguments.length < 2 || arguments.length > 3) return Promise.reject(new Error('IPC_DENIED'))
      return ipcRenderer.invoke(restoreSnapshotChannel, vaultEntryId, snapshotFileName, asNewClone)
    },
  }
  contextBridge.exposeInMainWorld('photoCrow', api)
}
