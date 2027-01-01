import { getT } from '../preferences-store'
import type { MessageKey } from '../i18n'
import type { GridPosition } from '../masonry'
import type { QueryCompileResult, SavedQuery } from '../query-model'
import type { NavigationEntry } from '../navigation'
import type { CardDragPayload } from '../card-drag'
import type { FolderDragPayload } from '../folder-drag'
import type {
  AddSourceResult,
  AppEvent,
  AssetDetail,
  AssetItem,
  AssetMetaPatch,
  MergeResult,
  ClipStatus,
  AssetQuery,
  AssetQueryCursor,
  AssetScope,
  AssetSort,
  ConflictResolution,
  DiagnosticsSnapshot,
  EaglePreview,
  FolderDeletePreview,
  FolderItem,
  ImportBatchItemDetail,
  ImportBatchProgress,
  ImportBatchResult,
  ImportBatchSummary,
  MaintenanceResult,
  MediaKind,
  OsFolderExportProgress,
  PhotoAPI,
  PurgeAttentionAction,
  PurgePreview,
  RatingFilter,
  ReconcileMode,
  ReconcileReport,
  SnapshotKind,
  SmartFolder,
  SourceInput,
  SourceUpdateInput,
  TagGroup,
  TagItem,
  TaxonomySnapshot,
  ThumbProgress,
  ThumbSize,
  UndoState,
  VaultListEntry,
  VaultOpenFailure,
  VaultSnapshot,
} from '@photo-crow/shared-types'

declare global {
  interface Window {
    photoCrow: PhotoAPI
  }
}

export const CARD_WIDTH_MIN = 120
export const CARD_WIDTH_MAX = 420
export const CARD_WIDTH_DEFAULT = 220
export const PAGE_LIMIT = 100
export const MAX_IPC_LIMIT = 500

export type SessionState = 'opening' | 'ready' | 'failed'

export type NoticeAction = {
  label: string
  labelKey?: MessageKey
  undoTrashGroupId?: string
  missingQueryReference?: true
  run: () => void
}

export type TagGroupEditor =
  | { type: 'tag-group'; mode: 'create' }
  | { type: 'tag-group'; mode: 'members' | 'rename' | 'delete'; group: TagGroup }

export type TagGroupChange =
  | { action: 'create'; name: string }
  | { action: 'rename'; id: string; name: string }
  | { action: 'delete'; id: string }
  | { action: 'assign'; tagId: string; groupId: string | null }

export type ActiveDialog =
  | null
  | TagGroupEditor
  | { type: 'capture'; tab: 'url' | 'chrome' | 'duplicates'; url?: string }
  | { type: 'settings'; tab?: 'general' | 'appearance' | 'shortcuts' | 'viewer' | 'clipper' }
  | { type: 'folder-picker' }
  | { type: 'tag-picker' }
  | { type: 'create-folder'; parentId: string | null }
  | { type: 'rename-folder'; folder: FolderItem }
  | { type: 'move-folder'; folder: FolderItem }
  | { type: 'delete-folder'; preview: FolderDeletePreview }
  | { type: 'create-tag' }
  | { type: 'rename-tag'; tag: TagItem }
  | { type: 'delete-tag'; tag: TagItem }
  | { type: 'diagnostics' }
  | { type: 'export-os-folders' }
  | { type: 'import-history' }
  | { type: 'eagle'; preview?: EaglePreview & { token: string }; invalid?: true }
  | { type: 'purge-confirm'; preview: PurgePreview }
  | { type: 'purge-missing-confirm'; preview: PurgePreview }
  | { type: 'command-palette' }
  | { type: 'folder-jump' }
  | { type: 'similar' }
  | { type: 'discovery' }
  | { type: 'more-filters' }
  | { type: 'search-history' }
  | { type: 'create-smart'; query: SavedQuery }
  | { type: 'rename-smart' | 'delete-smart'; folder: SmartFolder }

export const DEFAULT_QUERY: AssetQuery = {
  scope: 'all',
  folderId: null,
  batchId: null,
  includeSubfolders: true,
  tagIds: [],
  ratingFilter: 'any',
  mediaKind: null,
  search: '',
  sort: 'added_desc',
}

export const EMPTY_TAXONOMY: TaxonomySnapshot = {
  counts: { all: 0, inbox: 0, untagged: 0, unfoldered: 0, missing: 0, trash: 0 },
  folders: [],
  tags: [],
}

export const EMPTY_UNDO_STATE: UndoState = {
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,
  undoCount: 0,
  redoCount: 0,
}

export function isSameSession(a: VaultSnapshot | null, b: VaultSnapshot | null): boolean {
  if (!a || !b) return false
  return a === b || (a.vaultId === b.vaultId && a.sessionId === b.sessionId)
}

export function undoStateFromSnapshot(snapshot: VaultSnapshot): UndoState {
  return {
    canUndo: Boolean(snapshot.canUndo),
    canRedo: Boolean(snapshot.canRedo),
    undoLabel: snapshot.undoLabel ?? null,
    redoLabel: snapshot.redoLabel ?? null,
    undoCount: snapshot.canUndo ? 1 : 0,
    redoCount: snapshot.canRedo ? 1 : 0,
  }
}

// Keep plain-text snapshots for store consumers. The UI resolves the same
// messages on each render so switching languages also updates visible banners.
export type Translator = ReturnType<typeof getT>
export type Banner = MessageKey | ((t: Translator) => string)

export function bannerText(banner: Banner, t: Translator): string {
  return typeof banner === 'function' ? banner(t) : t(banner)
}

export function errorBanner(errorText: Banner | null) {
  return { errorText, errorMessage: errorText && bannerText(errorText, getT()) }
}

export function noticeBanner(noticeText: Banner | null) {
  return { noticeText, noticeMessage: noticeText && bannerText(noticeText, getT()) }
}

export function actionLabel(labelKey: MessageKey) {
  return { labelKey, label: getT()(labelKey) }
}

export function errorMessageFromCode(error: unknown, fallback: MessageKey): MessageKey {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  if (raw.includes('TAG_GROUP_ALREADY_EXISTS')) return 'shell.conflictGroup'
  if (raw.includes('INVALID_TAG_GROUP_NAME')) return 'shell.groupName'
  if (raw.includes('INVALID_TAG_GROUP_ID') || raw.includes('INVALID_TAG_ID')) return 'shell.tagUnavailable'
  if (raw.includes('TAG_ALREADY_EXISTS')) return 'shell.conflictTag'
  if (raw.includes('INVALID_TAG_NAME')) return 'shell.tagName'
  if (raw.includes('FOLDER_CYCLE')) return 'shell.folderCycle'
  if (raw.includes('INVALID_FOLDER_NAME')) return 'shell.folderName'
  if (raw.includes('SOURCE_DUPLICATE')) return 'shell.duplicateSource'
  if (raw.includes('INVALID_URL')) return 'shell.invalidUrl'
  if (raw.includes('OP_CONFLICT')) return 'shell.opConflict'
  if (raw.includes('VAULT_CHANGED')) return 'shell.vaultChanged'
  if (raw.includes('NOT_FOUND')) return 'shell.notFound'
  if (raw.includes('FILE_UNAVAILABLE')) return 'shell.unavailable'
  if (raw.includes('VAULT_BUSY')) return 'shell.busy'
  if (raw.includes('ENOSPC')) return 'shell.space'
  if (raw.includes('CONFLICT_STALE')) return 'shell.staleConflict'
  if (raw.includes('HAS_ACTIVE_OP')) return 'shell.activeOperation'
  if (raw.includes('READ_ONLY')) return 'shell.readOnly'
  if (raw.includes('INVALID_BACKUP')) return 'shell.invalidBackup'
  if (raw.includes('EXPORT_NOT_EMPTY')) return 'shell.exportNotEmpty'
  if (raw.includes('EXPORT_ACCESS_DENIED')) return 'shell.exportDenied'
  if (raw.includes('EXPORT_FAILED')) return 'shell.exportFailed'
  if (raw.includes('RESTORE_FAILED')) return 'shell.restoreFailed'
  return fallback
}

export function clampCardWidth(width: number): number {
  if (!Number.isFinite(width)) return CARD_WIDTH_DEFAULT
  return Math.min(CARD_WIDTH_MAX, Math.max(CARD_WIDTH_MIN, Math.round(width)))
}

export function hasQueryFilters(query: AssetQuery): boolean {
  return query.scope !== 'all' || Boolean(query.search?.trim() || query.tagIds?.length ||
    (query.ratingFilter ?? 'any') !== 'any' || query.mediaKind || query.orientation || query.domain || query.format || query.color || query.advanced || query.discovery)
}

export function isDefaultAddedDesc(query: AssetQuery): boolean {
  return !hasQueryFilters(query) && (!query.sort || query.sort === 'added_desc' || query.sort === 'relevance')
}

export function buildQueryKey(query: AssetQuery): string {
  return JSON.stringify([
    query.scope,
    query.folderId ?? null,
    query.batchId ?? null,
    query.includeSubfolders !== false,
    query.tagIds ?? [],
    query.ratingFilter ?? 'any',
    query.mediaKind ?? null,
    query.orientation ?? null,
    query.domain ?? '',
    query.format ?? '',
    query.color?.hex,
    query.color?.tolerance,
    query.advanced,
    query.discovery,
    (query.search ?? '').trim(),
    query.sort ?? 'added_desc',
  ])
}

export type SelectionSnapshot = {
  queryToken: number
  revision: number
  loaded: number
  total: number
  selectedIds: string[]
  activeId: string | null
  selectionAnchorId: string | null
  position: GridPosition
}

export interface AppStoreState {
  session: SessionState
  snapshot: VaultSnapshot | null
  assets: AssetItem[]
  total: number
  nextCursor: AssetQueryCursor | null
  query: AssetQuery
  fromSavedQuery: boolean
  queryKey: string
  queryToken: number
  effectiveSort: AssetSort
  taxonomy: TaxonomySnapshot
  loadingMore: boolean
  queryLoading: boolean
  importing: boolean
  regenerating: boolean
  reconciling: boolean
  purging: boolean
  cardWidth: number
  thumbGen: number
  vaultChange: number
  importProgress: ImportBatchProgress | null
  osExportProgress: OsFolderExportProgress | null
  thumbProgress: ThumbProgress | null
  lastImportResult: ImportBatchResult | null
  lastReconcile: ReconcileReport | null
  errorMessage: string | null
  errorText: Banner | null
  noticeText: Banner | null
  noticeMessage: string | null
  noticeAction: NoticeAction | null
  eventUnsub: (() => void) | null

  vaults: VaultListEntry[]
  vaultFailure: VaultOpenFailure | null
  undoState: UndoState
  diagnostics: DiagnosticsSnapshot | null
  importHistory: ImportBatchSummary[]
  selectedBatchId: string | null
  batchItems: ImportBatchItemDetail[]

  selectedIds: string[]
  selectingAll: boolean
  cardDrag: CardDragPayload | null
  folderDrag: FolderDragPayload | null
  readPosition: () => GridPosition
  restorePosition: GridPosition
  lastTagId: string | null
  lastFolderId: string | null
  repeatAssignment: (kind: 'tag' | 'folder') => Promise<void>
  recentFolderIds: string[]
  navBackStack: NavigationEntry[]
  navForwardStack: NavigationEntry[]
  pendingNavigation: NavigationEntry | null
  navigationRevision: number
  activeId: string | null
  selectionAnchorId: string | null
  activeDetail: AssetDetail | null
  detailLoading: boolean
  activeDialog: ActiveDialog

  open: () => Promise<void>
  dispose: () => void
  clearError: () => void
  clearNotice: () => void
  clearLastImportResult: () => void
  refreshTaxonomy: () => Promise<void>
  refreshUndoState: () => Promise<void>
  refreshSnapshotStatus: () => Promise<void>
  loadMore: () => Promise<void>
  refreshCurrentQuery: (opts?: { preserveLoadedRange?: boolean }) => Promise<void>
  importFiles: (keepCopies?: boolean) => Promise<void>
  pasteImage: (image?: Blob) => Promise<void>
  pasteClipboardFiles: () => Promise<boolean>
  importFolder: (keepCopies?: boolean) => Promise<void>
  importDropped: (opts?: { targetFolderId?: string | null; keepCopies?: boolean }) => Promise<ImportBatchResult | null>
  regenerateThumbnails: () => Promise<void>
  setCardWidth: (width: number) => void
  prioritize: (assetIds: string[], size: ThumbSize) => void
  handleEvent: (event: AppEvent) => void

  setScope: (scope: AssetScope) => Promise<void>
  selectFolder: (folderId: string) => Promise<void>
  toggleIncludeSubfolders: () => Promise<void>
  toggleTagFilter: (tagId: string) => Promise<void>
  searchColor: (hex: string) => Promise<void>
  setRatingFilter: (rating: RatingFilter) => Promise<void>
  setMediaKindFilter: (kind: MediaKind | null) => Promise<void>
  setSearch: (search: string) => Promise<void>
  clearColor: () => Promise<void>
  setDiscovery: (value?: AssetQuery['discovery']) => Promise<void>
  setSort: (sort: AssetSort) => Promise<void>
  resetFilters: () => Promise<void>
  getSavedQuery: () => SavedQuery
  applySavedQuery: (input: unknown, fromSavedQuery?: boolean, discovery?: AssetQuery['discovery']) => Promise<QueryCompileResult>
  goBack: () => Promise<void>
  goForward: () => Promise<void>

  selectAsset: (assetId: string, mode?: 'single' | 'toggle' | 'range') => void
  selectAll: () => Promise<void>
  beginCardDrag: (anchorAssetId?: string | null) => CardDragPayload | null
  cancelCardDrag: () => void
  dropCardsOnFolder: (folderId: string, token: string) => Promise<boolean>
  beginFolderDrag: (folderId: string) => FolderDragPayload | null
  cancelFolderDrag: () => void
  dropFolderOnTarget: (newParentId: string | null, token: string) => Promise<boolean>
  setActiveId: (assetId: string) => void
  stepSelection: (delta: number, extend?: boolean) => void
  clearSelection: () => void
  loadActiveDetail: (assetId?: string | null) => Promise<void>
  setDialog: (dialog: ActiveDialog) => void

  confirmExact: (sessionId: string, token: string) => Promise<ClipStatus>
  confirmMerge: (sessionId: string, token: string) => Promise<MergeResult>
  updateMeta: (assetId: string, patch: AssetMetaPatch) => Promise<boolean>
  setRating: (rating: number, assetIds?: string[]) => Promise<void>
  appendSelectionNote: (text: string) => Promise<boolean>
  markReviewedAndAdvance: (assetIds?: string[]) => Promise<void>
  returnToInbox: (assetIds?: string[]) => Promise<void>

  addSource: (assetId: string, input: SourceInput) => Promise<AddSourceResult>
  updateSource: (sourceId: string, patch: SourceUpdateInput) => Promise<boolean>
  removeSource: (sourceId: string) => Promise<void>

  createFolder: (name: string, parentId: string | null) => Promise<FolderItem | null>
  renameFolder: (folderId: string, name: string) => Promise<FolderItem | null>
  moveFolder: (folderId: string, newParentId: string | null) => Promise<FolderItem | null>
  openDeleteFolder: (folderId: string) => Promise<void>
  confirmDeleteFolder: (folderId: string) => Promise<void>
  setFolderForSelection: (folderId: string, assign: boolean, assetIds?: string[]) => Promise<void>

  createTag: (name: string) => Promise<TagItem | null>
  renameTag: (tagId: string, name: string) => Promise<TagItem | null>
  deleteTag: (tagId: string) => Promise<void>
  changeTagGroup: (change: TagGroupChange) => Promise<string | null>
  setTagForSelection: (tagId: string, assign: boolean, assetIds?: string[]) => Promise<void>
  addTagByNameForSelection: (name: string, assetIds?: string[]) => Promise<TagItem | null>
  revealAsset: (assetId: string) => Promise<void>
  copyAssetImage: (assetId: string) => Promise<boolean>

  // v0.0.4: Multi-vault & recovery
  loadVaults: () => Promise<void>
  switchVault: (id: string) => Promise<void>
  upgradeVault: () => Promise<void>
  upgrading: boolean
  createVault: () => Promise<void>
  openExistingVault: () => Promise<void>
  removeVaultFromList: (id: string) => Promise<void>
  openReadOnlySnapshot: (entryId: string, fileName: string) => Promise<void>
  restoreSnapshot: (entryId: string, fileName: string, asNewClone?: boolean) => Promise<void>

  // v0.0.4: Reconcile & conflicts
  runReconcile: (mode: ReconcileMode) => Promise<void>
  resolveConflict: (id: string, resolution: ConflictResolution) => Promise<void>
  relinkMissingAsset: (assetId: string) => Promise<void>

  // v0.0.4: Trash & Purge
  trashSelectedOrIds: (ids?: string[]) => Promise<void>
  restoreSelectedOrIds: (ids?: string[]) => Promise<void>
  openPurgeConfirm: (ids?: string[]) => Promise<void>
  confirmPurge: (okIds: string[]) => Promise<void>
  confirmPurgeMissing: (missingIds: string[]) => Promise<void>
  resolvePurgeAttention: (opId: string, action: PurgeAttentionAction) => Promise<void>
  restoreReturnedTrash: (opId: string) => Promise<void>

  // v0.0.4: Undo / Redo
  undo: () => Promise<void>
  redo: () => Promise<void>

  // v0.0.4: History, Diagnostics & Export
  openImportHistory: () => Promise<void>
  selectImportBatch: (batchId: string) => Promise<void>
  openBatchInGrid: (batchId: string) => Promise<void>
  retryAttentionOp: (opId: string) => Promise<void>
  cancelAttentionOp: (opId: string) => Promise<void>
  cancelAllDuplicateAttentionOps: (opIds: string[]) => Promise<{ done: number; failed: number }>
  importAllDuplicateAttentionOpsAsCopy: (opIds: string[]) => Promise<{ done: number; failed: number }>
  openDiagnostics: () => Promise<void>
  refreshDiagnostics: () => Promise<void>
  createSnapshot: (kind?: SnapshotKind) => Promise<void>
  runMaintenance: (opts: { rebuildFts?: boolean; vacuum?: boolean }) => Promise<MaintenanceResult | null>
  exportMetadataJson: () => Promise<void>
  exportFolderCollection: (folderId: string) => Promise<void>
}
