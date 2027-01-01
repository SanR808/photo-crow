import type { PaletteColor, PixelSample } from './color'
import type { FolderStyle, FolderStyles } from './folder-styles'
export * from './folder-styles'
export * from './color'
export * from './theme-color'
export * from './shortcuts'
import type { AppPreferences, AppPreferencesPatch } from './theme-color'
import type { AssetQuery, AssetSort, MediaKind, SavedQuery, SmartFolder } from './query-model'
export * from './query-model'
export * from './media-capabilities'

export type ThumbSize = 'sm' | 'md'
export type AssetStatus = 'ok' | 'missing'

export type SafeErrorCode =
  | 'CANCELLED'
  | 'INVALID_EAGLE'
  | 'OP_CONFLICT'
  | 'TAG_GROUP_ALREADY_EXISTS'
  | 'INVALID_TAG_GROUP_NAME'
  | 'INVALID_TAG_GROUP_ID'
  | 'INVALID_TAG_ID'
  | 'TAG_ALREADY_EXISTS'
  | 'INVALID_TAG_NAME'
  | 'FOLDER_CYCLE'
  | 'INVALID_FOLDER_NAME'
  | 'SOURCE_DUPLICATE'
  | 'INVALID_URL'
  | 'NOT_FOUND'
  | 'FILE_UNAVAILABLE'
  | 'VAULT_BUSY'
  | 'ENOSPC'
  | 'CONFLICT_STALE'
  | 'HAS_ACTIVE_OP'
  | 'READ_ONLY'
  | 'INVALID_BACKUP'
  | 'EXPORT_FAILED'
  | 'EXPORT_ACCESS_DENIED'
  | 'EXPORT_NOT_EMPTY'
  | 'RESTORE_FAILED'

export const SAFE_ERROR_CODES: readonly SafeErrorCode[] = [
  'CANCELLED',
  'INVALID_EAGLE',
  'OP_CONFLICT',
  'TAG_GROUP_ALREADY_EXISTS',
  'INVALID_TAG_GROUP_NAME',
  'INVALID_TAG_GROUP_ID',
  'INVALID_TAG_ID',
  'TAG_ALREADY_EXISTS',
  'INVALID_TAG_NAME',
  'FOLDER_CYCLE',
  'INVALID_FOLDER_NAME',
  'SOURCE_DUPLICATE',
  'INVALID_URL',
  'NOT_FOUND',
  'FILE_UNAVAILABLE',
  'VAULT_BUSY',
  'ENOSPC',
  'CONFLICT_STALE',
  'HAS_ACTIVE_OP',
  'READ_ONLY',
  'INVALID_BACKUP',
  'EXPORT_FAILED',
  'EXPORT_ACCESS_DENIED',
  'EXPORT_NOT_EMPTY',
  'RESTORE_FAILED',
]

export const THUMB_RECIPE = 'v2'
export const MAX_PASTE_BYTES = 32 * 1024 * 1024
export const MAX_DRAG_ITEMS = 500
export const MAX_DROP_ENTRIES = 10_000
export const MAX_UNDO_DEPTH = 50
export const THUMB_SIZES: Record<ThumbSize, number> = {
  sm: 320,
  md: 720,
}

export type AssetItem = {
  id: string
  docid: number
  fileName: string
  ext: string
  mediaKind: MediaKind
  mimeType: string
  width: number | null
  height: number | null
  fileSize: number
  sha256: string
  contentRev: number
  addedAt: number
  relPath: string
  status: AssetStatus
  title: string
  author: string
  rating: number
  reviewedAt: number | null
  isTrashed?: boolean
  trashedAt?: number | null
}

export type AssetPageCursor = {
  addedAt: number
  docid: number
}

export type AssetPage = {
  items: AssetItem[]
  nextCursor: AssetPageCursor | null
  total: number
}

export type ViewHistoryAction = 'status' | 'record' | 'enable' | 'disable' | 'clear'
export type ViewHistoryStatus = { enabled: boolean; count: number }

export type AssetQueryCursor = {
  seed?: number
  shuffleKey?: number
  sort: AssetSort
  docid: number
  addedAt?: number
  rating?: number
  fileName?: string
  tier?: number
  score?: number
}

export type AssetQueryPage = {
  /** Time inside the data process for this page, excluding IPC and render. */
  engineMs?: number
  items: AssetItem[]
  nextCursor: AssetQueryCursor | null
  total: number
  effectiveSort: AssetSort
}

export type AssetSource = {
  id: string
  assetId: string
  url: string
  domain: string
  author: string
  kind: string
  isPrimary: boolean
  addedAt: number
}

export type AssetTagRef = {
  id: string
  name: string
  source: 'user' | 'ai' | 'eagle'
}

export type AssetDetail = AssetItem & {
  notes: string
  createdAt: number
  modifiedAt: number
  sources: AssetSource[]
  folderIds: string[]
  tags: AssetTagRef[]
}

export type SimilarPair = { left: DragItem; right: DragItem; distance: number }
export type SimilarPage = {
  pairs: SimilarPair[]
  cursor: string | null
  pending: number
  scanned: number
  total: number
  skipped: number
}
export type SimilarComparison = {
  left: AssetDetail
  right: AssetDetail
  comparisonId: string | null
  folderPaths: Record<string, string>
}
export type MergeChoice = {
  comparisonId: string
  primaryId: string
  sourceIds: string[]
  tagIds: string[]
  folderIds: string[]
  appendNotes: boolean
  useRating: boolean
}
export type MergeResult = { primary: AssetDetail; secondary: AssetDetail }
export type MergePreview = MergeResult & { token: string }

export type AssetMetaPatch = {
  title?: string
  author?: string
  notes?: string
  rating?: number
}

export type SourceInput = {
  url: string
  author?: string
  kind?: string
  isPrimary?: boolean
}

export type SourceUpdateInput = {
  url?: string
  author?: string
  kind?: string
  isPrimary?: boolean
}

export type AddSourceResult =
  | { status: 'added'; detail: AssetDetail; source: AssetSource }
  | { status: 'duplicate'; existing: AssetSource }

export type FolderItem = {
  id: string
  parentId: string | null
  name: string
  description: string
  color: string | null
  icon: string | null
  sortOrder: number
  createdAt: number
  assetCount: number
}

export type CreateFolderInput = {
  name: string
  parentId?: string | null
}

export type FolderDeletePreview = {
  folderId: string
  folderName: string
  descendantFolderCount: number
  membershipCount: number
  affectedAssetCount: number
}

export type TagGroup = {
  id: string
  name: string
  nameNorm: string
  color: string | null
  sortOrder: number
}

export type TagItem = {
  groupId?: string | null
  id: string
  name: string
  nameNorm: string
  color: string | null
  createdAt: number
  assetCount: number
}

export type LibraryCounts = {
  all: number
  inbox: number
  untagged: number
  unfoldered: number
  missing: number
  trash: number
}

export type TaxonomySnapshot = {
  tagGroups?: TagGroup[]
  counts: LibraryCounts
  folders: FolderItem[]
  tags: TagItem[]
}

export type RevealResult =
  | { ok: true }
  | { ok: false; reason: 'FILE_UNAVAILABLE' }

export type CopyAssetImageResult =
  | { ok: true }
  | { ok: false; reason: 'UNSUPPORTED_MEDIA' | 'FILE_UNAVAILABLE' | 'DECODE_FAILED' }

export type VaultSnapshot = {
  lastWalCheckpointOk?: boolean | null
  vaultId: string
  vaultName: string
  sessionId: string
  schema: number
  migrated: boolean
  readOnly: boolean
  sqlite: string
  sharp: string
  vips: string
  assetCount: number
  trashedCount: number
  thumbRecipe: string
  thumbGen: number
  pendingAttention: number
  openConflicts: number
  returnedTrash: number
  recoveredOps: number
  interruptedPastes: number
  canUndo: boolean
  canRedo: boolean
  undoLabel: string | null
  redoLabel: string | null
  lastSnapshotAt: number | null
}

export type ClipContext = {
  vaultId: string
  sessionId: string
  name: string
  locale?: AppPreferences['locale']
  folders: { id: string; name: string; parentId?: string | null }[]
  recentFolderIds?: string[]
  moreFolders?: boolean
  tags: { id: string; name: string }[]
}
export type ClipRequest = {
  vaultId: string
  sessionId: string
  opId: string
  url: string
  pageUrl?: string
  author?: string
  title?: string
  folderIds?: string[]
  tagIds?: string[]
}
export type ClipStatus = {
  opId: string
  outcome: 'unknown' | 'pending' | 'attention' | 'imported' | 'skipped' | 'source_added' | 'opened' | 'cancelled' | 'failed'
  assetId?: string
  errorCode?: string
}
/** Private data-process command. Never accepted from the renderer or HTTP. */
export type ClipImport = ClipRequest & { pairingId: string; fingerprint: string; path: string }
export type DuplicateRule = 'ask' | 'copy'
export type ExactChoice = {
  opId: string
  assetId: string
  notes: string
  rating: number | null
  useRating: boolean
}
export type ExactPreview = {
  token: string
  before: AssetDetail
  after: AssetDetail
  folderPaths: Record<string, string>
  warnings: string[]
}
export type DuplicateChoice = {
  opId: string
  action: 'copy' | 'skip' | 'open' | 'add_source'
  assetId?: string
}
export type DuplicatePreviewReason = 'FILE_UNAVAILABLE' | 'VIDEO_NO_PREVIEW' | 'UNSUPPORTED_FORMAT' | 'DECODE_FAILED' | 'STALE'
export type DuplicatePreviewResult =
  | { ok: true; kind: 'duplicate-preview'; opId: string; sha256: string; mime: 'image/webp'; bytes: Uint8Array }
  | { ok: false; kind: 'duplicate-preview'; opId: string; reason: DuplicatePreviewReason }
export type DuplicateMatch = {
  id: string
  fileName: string
  relPath: string
  title: string
  contentRev: number
  mediaKind: MediaKind
  mimeType: string
  width: number | null
  height: number | null
  fileSize: number
  status: AssetStatus
  available: boolean
  isTrashed: boolean
}
/** Virtual names only. A missing target never turns its source branch into a destination. */
export type ImportDestination = {
  treePath?: string[]
  missingTarget?: { sourceBranch: string[] }
}
export type DuplicateItem = ImportDestination & {
  opId: string
  fileName: string
  sha256: string
  fileSize: number
  mediaKind: MediaKind
  mimeType: string
  width: number | null
  height: number | null
  previewAvailable: boolean
  previewReason?: Exclude<DuplicatePreviewReason, 'STALE'>
  sourceUrl?: string
  matches: DuplicateMatch[]
}
export type BridgeState = { enabled: boolean; port: number | null; paired: boolean; code?: string; error?: string }
export type BridgeAction = 'state' | 'enable' | 'disable' | 'pair' | 'revoke'
export type MediaProgress = { phase: 'waiting' | 'downloading' | 'importing'; bytes: number; total?: number }
export type MediaToolState = { version?: string; error?: string }

export type ImportItemOutcome =
  | 'imported'
  | 'skipped'
  | 'attention'
  | 'failed'

export type ImportItemSummary = {
  opId: string
  fileName: string
  outcome: ImportItemOutcome
  assetId?: string
  relPath?: string
  errorCode?: string
}

export type ImportDropOptions = {
  sessionId: string
  targetFolderId?: string | null
  keepCopies?: boolean
}

export type ImportBatchProgress = {
  batchId: string
  phase: 'scanning' | 'importing' | 'done'
  total: number
  done: number
  failed: number
  attention: number
}

export type EaglePreview = {
  total: number
  ready: number
  folders: number
  tags: number
  deleted: number
  unsupported: number
  broken: number
  smartFolders: number
}

export type ImportBatchResult = {
  cancelled?: boolean
  /** Folder walk only. Relative display names, never paths to open. */
  scan?: { nestedVaults: string[]; unreadable: string[]; skippedLinks: number; unsupported: number }
  batchId: string
  total: number
  imported: number
  skipped: number
  failed: number
  attention: number
  movedToTrash?: number
  moveTrashFailed?: number
  items: ImportItemSummary[]
}

/** Private data-port only. Never forwarded to the renderer. */
export type MoveTrashCandidate = {
  opId: string
  assetId: string
  sourcePath: string
  sourceDev: string
  sourceIno: string
  sourceSize: number
  sourceMtimeNs: string
  sourceCtimeNs: string
  sha256: string
  publishedRel: string
}

export type ThumbProgress = {
  phase: 'idle' | 'running' | 'done'
  cancelled?: number
  generation: number
  total: number
  done: number
  failed: number
}

// --- v0.0.4 types ---

export type SnapshotKind = 'manual' | 'daily' | 'pre-migration'

export type SnapshotEntry = {
  id: string
  fileName: string
  kind: SnapshotKind
  createdAt: number
  sizeBytes: number
  verified: boolean
  includesOriginals: false
}

export type VaultListEntry = {
  id: string
  name: string
  vaultId: string | null
  isActive: boolean
  lastOpenedAt: number
  exists: boolean
}

export type VaultOpenFailure = {
  kind: 'busy' | 'recovery'
  message: string
  vaultEntryId: string
  vaultName: string
  canOpenReadOnlySnapshot: boolean
  snapshots: SnapshotEntry[]
}

export type VaultSwitchResult =
  | { ok: true; snapshot: VaultSnapshot; vaults: VaultListEntry[] }
  | { ok: false; failure: VaultOpenFailure; vaults: VaultListEntry[] }

export type ReconcileMode = 'quick' | 'full'

export type ReconcileReport = {
  mode: ReconcileMode
  startedAt: number
  finishedAt: number
  partialScan: boolean
  unreadablePaths: string[]
  scannedFiles: number
  adopted: number
  rebound: number
  swapped: number
  markedMissing: number
  updatedMetadata: number
  updatedContent: number
  newConflicts: number
  skippedSymlinks: number
  nestedVaults: number
}

export type FsConflictItem = {
  id: string
  reason: string
  detectedAt: number
  paths: string[]
  details: Record<string, unknown>
}

export type ConflictResolution =
  | { action: 'rebind'; assetId: string; relPath: string }
  | { action: 'adopt_separate'; relPath: string }
  | { action: 'new_version'; assetId: string; relPath: string }
  | { action: 'separate_asset'; assetId: string; relPath: string }
  | { action: 'adopt_file'; relPath: string }
  | { action: 'detach_and_adopt'; relPath: string }
  | { action: 'dismiss' }

export type AttentionOpItem = {
  opId: string
  batchId: string | null
  kind: 'import' | 'adopt' | 'purge'
  assetId: string
  state: string
  errorCode: string | null
  fileName: string
  relPath: string | null
  createdAt: number
  updatedAt: number
  canRetry: boolean
  canCancel: boolean
  isPurgeDispatchUnknown?: boolean
  hasPendingTrashFile?: boolean
  restoredFromState?: string | null
}

export type PurgeAttentionAction =
  | 'delete_card'
  | 'keep_missing'
  | 'return_file'
  | 'retry_dispatch'
  | 'cancel_replaced'

export type ReturnedTrashItem = {
  opId: string
  assetId: string
  fileName: string
  originalRelPath: string
  sha256: string
  opState: string
  assetExists: boolean
}

export type RestoreReturnedTrashResult = {
  restoredPath: string
  usedFallbackName: boolean
  assetId: string
  rebound: boolean
}

export type ImportBatchSummary = {
  sourceAdded?: number
  merged?: number
  batchId: string
  kind: 'import' | 'adopt'
  sourceKind: 'files' | 'clipboard' | 'adopt' | 'clip'
  createdAt: number
  total: number
  imported: number
  adopted: number
  skipped: number
  failed: number
  attention: number
  retryableCount: number
  survivingAssetCount: number
}

export type ImportBatchItemDetail = ImportDestination & {
  /** Current Inbox membership when the original destination is unavailable. */
  inInbox?: true
  opId: string
  fileName: string
  state: string
  outcome: string | null
  assetId: string | null
  relPath: string | null
  errorCode: string | null
  canRetry: boolean
  canCancel: boolean
}

export type PurgePreview = {
  totalCount: number
  okCount: number
  missingCount: number
  blockedCount: number
  totalBytes: number
  okIds: string[]
  missingIds: string[]
  missingItems: Array<{ id: string; fileName: string; relPath: string }>
}

// Private data port only.
export type PurgeDispatchGrant = {
  opId: string
  assetId: string
  pendingRel: string
  dev: string
  ino: string
  size: number
  sha256: string
}

export type PurgeResult = {
  purged: number
  attention: number
  skipped: number
  failed: number
  purgedIds: string[]
  errors: Array<{ assetId: string; errorCode: string }>
}

export type UndoState = {
  /** Present only when a grouped move to trash is the current undo target. */
  undoTrashGroup?: { id: string; count: number }
  canUndo: boolean
  canRedo: boolean
  undoLabel: string | null
  redoLabel: string | null
  undoCount: number
  redoCount: number
}

export type UndoResult = UndoState & {
  appliedGroupId?: string
  applied: boolean
  affectedAssetIds: string[]
}

export type RestoreReport = {
  vaultId: string
  assetsTotal: number
  verifiedOriginals: number
  missingOriginals: number
  hashMismatches: number
  frozenOpsCount: number
  ftsOk: boolean
  registeredVaultEntryId?: string
}

export type MetadataExportResult = {
  fileName: string
  assetCount: number
  folderCount: number
  tagCount: number
  sourceCount: number
}

export type CollectionExportResult = {
  folderName: string
  exportedFiles: number
  missingCount: number
  errorCount: number
  missingItems: Array<{ id: string; fileName: string; relPath: string }>
  errors: Array<{ id: string; fileName: string; reason: string }>
}

export type OsFolderExportMultiMode = 'first' | 'all'

export type OsFolderExportOptions = {
  multiFolderMode: OsFolderExportMultiMode
}

export type OsFolderExportProgress = {
  exportId: string
  phase: 'scanning' | 'exporting' | 'done' | 'cancelled'
  total: number
  done: number
  copied: number
  missing: number
  errors: number
}

export type OsFolderExportResult = {
  exportId: string
  cancelled: boolean
  multiFolderMode: OsFolderExportMultiMode
  totalAssets: number
  exportedFiles: number
  foldersCreated: number
  unfolderedFiles: number
  missingCount: number
  errorCount: number
  missingItems: Array<{ id: string; fileName: string; relPath: string }>
  errors: Array<{ id: string; fileName: string; reason: string }>
}

export type FtsCheckResult = {
  ok: boolean
  assetsCount: number
  ftsCount: number
  trigramCount: number
  missingInFts: number
  extraInFts: number
  missingInTrigram: number
  extraInTrigram: number
}

export type MaintenanceResult = {
  integrityOk: boolean
  foreignKeysOk: boolean
  fts: FtsCheckResult | null
  vacuumed: boolean
}

export type DiagnosticsSnapshot = {
  vaultId: string
  vaultName: string
  readOnly: boolean
  schema: number
  sqlite: string
  sharp: string
  vips: string
  assetCount: number
  trashedCount: number
  missingCount: number
  lastWalCheckpointOk: boolean | null
  snapshots: SnapshotEntry[]
  lastReconcile: ReconcileReport | null
  conflicts: FsConflictItem[]
  attentionOps: AttentionOpItem[]
  returnedTrash: ReturnedTrashItem[]
  thumbDiagnostics: { iccFallbacks: number; lastError: string | null }
}

export type AppEvent =
  | { type: 'clip:changed'; result: ClipStatus }
  | { type: 'drag:unavailable' }
  | { type: 'export:progress'; progress: OsFolderExportProgress }
  | { type: 'import:progress'; progress: ImportBatchProgress }
  | { type: 'palette:changed'; sessionId: string }
  | { type: 'thumb:progress'; progress: ThumbProgress }
  | { type: 'vault:changed'; assetCount: number; thumbGen: number; revokeThumbs?: string[] }
  | { type: 'vault:switched'; vaultId: string; sessionId: string }
  | { type: 'folders:changed'; sessionId: string }
  | { type: 'reconcile:done'; report: ReconcileReport }
  | { type: 'undo:changed'; state: UndoState }

// Main receives this only over the private data port.
export type MediaGrant = {
  source?: { rel: string; dev: string; ino: string; size: number; mtimeNs: string; ctimeNs: string }
  rel: string
  dev: string
  ino: string
  size: number
  mime: string
  recipe?: string
  gen?: number
} & ({ kind: 'thumb' } | { kind: 'asset' | 'original' | 'proxy'; mtimeNs: string; ctimeNs: string })

export type RevealGrant = {
  rel: string
  dev: string
  ino: string
}

export type DragItem = { id: string; contentRev: number }

// Private data port only. The renderer receives a readiness flag.
export type DragGrant = DragItem & RevealGrant & {
  kind: 'drag'
  session: string
  file: string
  size: number
  mtimeNs: string
  ctimeNs: string
}

export type VideoFrameRequest = {
  assetId: string
  contentRev: number
  action: 'read' | 'cover' | 'copy'
  width?: number
  height?: number
  pixels?: Uint8Array
}

/** One packet, bound to the open writer. A new user action gets fresh IDs. */
export interface TagAssignment {
  vaultId: string
  sessionId: string
  requestId: string
  assetIds: string[]
  tagId: string
  undoGroupId: string
}

export interface PhotoAPI {
  status(): Promise<VaultSnapshot>
  listAssets(cursor?: AssetPageCursor | null, limit?: number): Promise<AssetPage>
  importFiles(keepCopies?: boolean): Promise<ImportBatchResult | null>
  importUrl(url: string, sessionId: string): Promise<ClipStatus>
  mediaTool(action: 'status' | 'install'): Promise<MediaToolState>
  downloadMedia(url: string, sessionId: string, opId: string): Promise<ClipStatus>
  mediaProgress(sessionId: string, opId: string): Promise<MediaProgress>
  cancelMedia(sessionId: string, opId: string): Promise<boolean>
  cancelDownload(): Promise<void>
  videoFrame(session: string, request: VideoFrameRequest): Promise<Uint8Array | null>
  videoProxy(session: string, request: import('./media-capabilities').VideoProxyRequest): Promise<import('./media-capabilities').VideoProxyStatus>
  getDuplicateRule(session: string): Promise<DuplicateRule>
  setDuplicateRule(session: string, rule: DuplicateRule): Promise<DuplicateRule>
  previewExact(session: string, choice: ExactChoice): Promise<ExactPreview>
  confirmExact(session: string, token: string): Promise<ClipStatus>
  cancelExact(session: string, token: string): Promise<void>
  listDuplicates(): Promise<DuplicateItem[]>
  resolveDuplicate(choice: DuplicateChoice): Promise<ClipStatus>
  bridge(action: BridgeAction): Promise<BridgeState>
  openVideoExternally(assetId: string, contentRev: number): Promise<void>
  importPng(bytes: Uint8Array): Promise<ImportBatchResult>
  pasteClipboardFiles(sessionId: string, targetFolderId?: string | null): Promise<ImportBatchResult | null>
  prepareDrag(items: DragItem[]): Promise<boolean>
  startDrag(items: DragItem[]): void
  importFolder(keepCopies?: boolean): Promise<ImportBatchResult | null>
  previewEagle(sessionId: string): Promise<(EaglePreview & { token: string }) | null>
  importEagle(sessionId: string, token: string): Promise<ImportBatchResult>
  cancelEagle(sessionId: string): Promise<void>
  importDropped(options: ImportDropOptions): Promise<ImportBatchResult | null>
  regenerateThumbnails(): Promise<ThumbProgress>
  prioritizeThumbnails(assetIds: string[], size: ThumbSize): Promise<void>
  onEvent(listener: (event: AppEvent) => void): () => void

  similarPage(sessionId: string, threshold: number, cursor: string | null): Promise<SimilarPage>
  cancelSimilar(sessionId: string, cursor: string): Promise<void>
  previewMerge(sessionId: string, choice: MergeChoice): Promise<MergePreview>
  confirmMerge(sessionId: string, token: string): Promise<MergeResult>
  cancelMerge(sessionId: string, token: string): Promise<void>
  inspectSimilar(sessionId: string, pair: SimilarPair): Promise<SimilarComparison>
  getPalette(sessionId: string, id: string, contentRev: number): Promise<PaletteColor[]>
  samplePixel(sessionId: string, id: string, contentRev: number, x: number, y: number): Promise<PixelSample | null>
  copyHex(hex: string): Promise<void>
  viewHistory(sessionId: string, action: ViewHistoryAction, assetId?: string): Promise<ViewHistoryStatus>
  compactViewer(enabled: boolean): Promise<boolean>
  queryAssets(query: AssetQuery, cursor?: AssetQueryCursor | null, limit?: number): Promise<AssetQueryPage>
  getTaxonomy(): Promise<TaxonomySnapshot>
  getAssetDetail(assetId: string): Promise<AssetDetail | null>
  updateAssetMeta(assetId: string, patch: AssetMetaPatch): Promise<AssetDetail>
  setAssetsRating(assetIds: string[], rating: number, undoGroupId?: string): Promise<void>
  appendAssetNotes(assetIds: string[], text: string, undoGroupId?: string): Promise<void>
  setAssetsReviewed(assetIds: string[], reviewed: boolean, undoGroupId?: string): Promise<void>
  addAssetSource(assetId: string, input: SourceInput): Promise<AddSourceResult>
  updateAssetSource(sourceId: string, patch: SourceUpdateInput): Promise<AssetDetail>
  removeAssetSource(sourceId: string): Promise<AssetDetail>
  createFolder(input: CreateFolderInput): Promise<FolderItem>
  renameFolder(folderId: string, name: string): Promise<FolderItem>
  moveFolder(folderId: string, newParentId: string | null): Promise<FolderItem>
  previewDeleteFolder(folderId: string): Promise<FolderDeletePreview>
  deleteFolder(folderId: string): Promise<void>
  setAssetsFolder(assetIds: string[], folderId: string, assign: boolean, undoGroupId?: string, sessionId?: string): Promise<void>
  listSearchHistory(): Promise<SavedQuery[]>
  rememberSearch(query: SavedQuery): Promise<void>
  clearSearchHistory(): Promise<void>
  listSmartFolders(): Promise<SmartFolder[]>
  getSmartFolder(id: string): Promise<SmartFolder>
  createSmartFolder(name: string, query: SavedQuery): Promise<SmartFolder>
  renameSmartFolder(id: string, name: string): Promise<SmartFolder>
  deleteSmartFolder(id: string): Promise<void>
  createTagGroup(name: string): Promise<TagGroup>
  renameTagGroup(id: string, name: string): Promise<TagGroup>
  deleteTagGroup(id: string): Promise<void>
  setTagGroup(tagId: string, groupId: string | null): Promise<void>
  createTag(name: string): Promise<TagItem>
  renameTag(tagId: string, name: string): Promise<TagItem>
  deleteTag(tagId: string): Promise<void>
  assignTag(request: TagAssignment): Promise<void>
  setAssetsTag(assetIds: string[], tagId: string, assign: boolean, undoGroupId?: string): Promise<void>
  addTagByNameToAssets(assetIds: string[], name: string, undoGroupId?: string): Promise<TagItem>
  revealAssetInFolder(assetId: string): Promise<RevealResult>
  copyAssetImage(sessionId: string, assetId: string): Promise<CopyAssetImageResult>

  // v0.0.4: Reconciliation & conflicts
  reconcile(mode: ReconcileMode): Promise<ReconcileReport>
  listConflicts(): Promise<FsConflictItem[]>
  resolveConflict(conflictId: string, resolution: ConflictResolution): Promise<void>
  relinkMissingAsset(assetId: string): Promise<AssetDetail | null>

  // v0.0.4: Internal Trash, Purge & Recycle Bin return
  trashAssets(assetIds: string[], undoGroupId?: string): Promise<void>
  restoreAssets(assetIds: string[], undoGroupId?: string): Promise<void>
  previewPurge(assetIds?: string[]): Promise<PurgePreview>
  purgeAssets(assetIds: string[]): Promise<PurgeResult>
  purgeMissingAssets(assetIds: string[]): Promise<PurgeResult>
  resolvePurgeAttention(opId: string, action: PurgeAttentionAction): Promise<PurgeResult>
  restoreReturnedTrash(opId: string): Promise<RestoreReturnedTrashResult>

  // v0.0.4: Undo / Redo
  getUndoState(): Promise<UndoState>
  undo(): Promise<UndoResult>
  redo(): Promise<UndoResult>

  // v0.0.4: Import history & attention
  listImportHistory(limit?: number): Promise<ImportBatchSummary[]>
  getImportBatchItems(batchId: string): Promise<ImportBatchItemDetail[]>
  retryAttentionOp(opId: string): Promise<ImportItemSummary>
  cancelAttentionOp(opId: string): Promise<ImportItemSummary>

  // v0.0.4: Diagnostics, snapshots, maintenance & export
  getDiagnostics(): Promise<DiagnosticsSnapshot>
  createSnapshot(kind?: SnapshotKind): Promise<SnapshotEntry>
  runMaintenance(opts: { rebuildFts?: boolean; vacuum?: boolean }): Promise<MaintenanceResult>
  exportMetadataJson(): Promise<MetadataExportResult | null>
  exportFolderCollection(folderId: string): Promise<CollectionExportResult | null>
  exportLibraryToOsFolders(options: OsFolderExportOptions): Promise<OsFolderExportResult | null>
  cancelOsFolderExport(): Promise<void>
  copyExtensionPath(): Promise<boolean>
  openExtensionFolder(): Promise<boolean>
  getPreferences(): Promise<AppPreferences>
  setPreferences(patch: AppPreferencesPatch): Promise<AppPreferences>
  openExternalLink(url: string): Promise<boolean>
  getFolderStyles(sessionId: string): Promise<FolderStyles>
  setFolderStyle(sessionId: string, folderId: string, style: FolderStyle): Promise<void>

  // v0.0.4: Multi-Vault & recovery
  listVaults(): Promise<VaultListEntry[]>
  switchVault(vaultEntryId: string): Promise<VaultSwitchResult>
  upgradeVault(sessionId: string): Promise<VaultSwitchResult>
  createVault(): Promise<VaultSwitchResult | null>
  openExistingVault(): Promise<VaultSwitchResult | null>
  removeVaultFromList(vaultEntryId: string): Promise<VaultListEntry[]>
  openReadOnlySnapshot(vaultEntryId: string, snapshotFileName: string): Promise<VaultSwitchResult>
  restoreSnapshot(vaultEntryId: string, snapshotFileName: string, asNewClone?: boolean): Promise<RestoreReport | null>
}
