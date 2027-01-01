import { parseSavedAccents, parseAdvanced, parseCustomShortcutsStrict, isOrientation, normalizeColorFilter, normalizeQueryFilter, normalizeSmartName, parseHexColor, parseSavedQuery } from '@photo-crow/shared-types'
import { isAppLocale, isFolderStyle, MAX_DRAG_ITEMS, MAX_DROP_ENTRIES } from '@photo-crow/shared-types'
import type {
  AppPreferencesPatch,
  AppTheme,
  AssetMetaPatch,
  ViewerDefaultBg,
  AssetPageCursor,
  AssetQuery,
  AssetQueryCursor,
  AssetScope,
  AssetSort,
  ConflictResolution,
  CreateFolderInput,
  DragItem,
  ImportDropOptions,
  ImportMode,
  MediaKind,
  OsFolderExportOptions,
  PurgeAttentionAction,
  RatingFilter,
  ReconcileMode,
  SnapshotKind,
  SourceInput,
  SourceUpdateInput,
  ThumbSize,
} from '@photo-crow/shared-types'

// Compare identities as well as URL. Another window can load the same UI.
export const uiURL = 'app://ui/index.html'
export const statusChannel = 'crow:status'
export const clipChannels = {
  mediaTool: 'crow:media-tool', downloadMedia: 'crow:download-media',
  mediaProgress: 'crow:media-progress', cancelMedia: 'crow:cancel-media',
  importUrl: 'crow:import-url', cancel: 'crow:cancel-download', duplicates: 'crow:duplicates',
  getDuplicateRule: 'crow:get-duplicate-rule',
  setDuplicateRule: 'crow:set-duplicate-rule',
  previewExact: 'crow:preview-exact',
  cancelExact: 'crow:cancel-exact',
  confirmExact: 'crow:confirm-exact',
  videoProxy: 'crow:video-proxy',
  videoFrame: 'crow:video-frame',
  resolve: 'crow:resolve-duplicate', bridge: 'crow:bridge', openVideo: 'crow:open-video',
  copyExtensionPath: 'crow:copy-extension-path',
  openExtensionFolder: 'crow:open-extension-folder',
} as const
export const listAssetsChannel = 'crow:list-assets'
export const importFilesChannel = 'crow:import-files'
export const importPngChannel = 'crow:import-png'
export const prepareDragChannel = 'crow:prepare-drag'
export const startDragChannel = 'crow:start-drag'
export const importFolderChannel = 'crow:import-folder'
export const eagleChannel = 'crow:eagle'
export const importDropChannel = 'crow:import-drop'
export const regenThumbsChannel = 'crow:regen-thumbs'
export const prioritizeThumbsChannel = 'crow:prioritize-thumbs'
export const eventChannel = 'crow:event'

export const similarPageChannel = 'crow:similar-page'
export const cancelSimilarChannel = 'crow:cancel-similar'
export const inspectSimilarChannel = 'crow:inspect-similar'
export const previewMergeChannel = 'crow:preview-merge'
export const confirmMergeChannel = 'crow:confirm-merge'
export const cancelMergeChannel = 'crow:cancel-merge'
export const getPaletteChannel = 'crow:get-palette'
export const samplePixelChannel = 'crow:sample-pixel'
export const copyHexChannel = 'crow:copy-hex'
export const viewHistoryChannel = 'crow:view-history'
export const compactViewerChannel = 'crow:compact-viewer'
export const getPreferencesChannel = 'crow:get-preferences'
export const setPreferencesChannel = 'crow:set-preferences'
export const openExternalLinkChannel = 'crow:open-external-link'
export const ALLOWED_EXTERNAL_URLS = [
  'https://github.com/SanR808/photo-crow',
  'https://github.com/SanR808/photo-crow/issues',
  'https://sanr808.itch.io',
] as const
export type AllowedExternalUrl = (typeof ALLOWED_EXTERNAL_URLS)[number]
const allowedExternalUrlSet = new Set<string>(ALLOWED_EXTERNAL_URLS)
export function parseOpenExternalLinkArgs(args: readonly unknown[]): AllowedExternalUrl {
  if (args.length !== 1 || typeof args[0] !== 'string' || !allowedExternalUrlSet.has(args[0])) invalid()
  return args[0] as AllowedExternalUrl
}
export const getFolderStylesChannel = 'crow:get-folder-styles'
export const setFolderStyleChannel = 'crow:set-folder-style'
export const queryAssetsChannel = 'crow:query-assets'
export const getTaxonomyChannel = 'crow:get-taxonomy'
export const getAssetDetailChannel = 'crow:get-asset-detail'
export const updateAssetMetaChannel = 'crow:update-asset-meta'
export const setAssetsRatingChannel = 'crow:set-assets-rating'
export const appendAssetNotesChannel = 'crow:append-asset-notes'
export const setAssetsReviewedChannel = 'crow:set-assets-reviewed'
export const addAssetSourceChannel = 'crow:add-asset-source'
export const updateAssetSourceChannel = 'crow:update-asset-source'
export const removeAssetSourceChannel = 'crow:remove-asset-source'
export const createFolderChannel = 'crow:create-folder'
export const renameFolderChannel = 'crow:rename-folder'
export const moveFolderChannel = 'crow:move-folder'
export const previewDeleteFolderChannel = 'crow:preview-delete-folder'
export const deleteFolderChannel = 'crow:delete-folder'
export const setAssetsFolderChannel = 'crow:set-assets-folder'
export const listSearchHistoryChannel = 'crow:list-search-history'
export const rememberSearchChannel = 'crow:remember-search'
export const clearSearchHistoryChannel = 'crow:clear-search-history'
export const listSmartFoldersChannel = 'crow:list-smart-folders'
export const getSmartFolderChannel = 'crow:get-smart-folder'
export const createSmartFolderChannel = 'crow:create-smart-folder'
export const renameSmartFolderChannel = 'crow:rename-smart-folder'
export const deleteSmartFolderChannel = 'crow:delete-smart-folder'
export const createTagGroupChannel = 'crow:create-tag-group'
export const renameTagGroupChannel = 'crow:rename-tag-group'
export const deleteTagGroupChannel = 'crow:delete-tag-group'
export const setTagGroupChannel = 'crow:set-tag-group'
export const createTagChannel = 'crow:create-tag'
export const renameTagChannel = 'crow:rename-tag'
export const deleteTagChannel = 'crow:delete-tag'
export const assignTagChannel = 'crow:assign-tag'
export const setAssetsTagChannel = 'crow:set-assets-tag'
export const addTagByNameChannel = 'crow:add-tag-by-name'
export const revealAssetChannel = 'crow:reveal-asset'
export const copyAssetImageChannel = 'crow:copy-asset-image'
export const pasteClipboardFilesChannel = 'crow:paste-clipboard-files'

// v0.0.4: Reconciliation & conflicts
export const reconcileChannel = 'crow:reconcile'
export const listConflictsChannel = 'crow:list-conflicts'
export const resolveConflictChannel = 'crow:resolve-conflict'
export const relinkMissingAssetChannel = 'crow:relink-missing-asset'

// v0.0.4: Internal Trash, Purge & Recycle Bin return
export const trashAssetsChannel = 'crow:trash-assets'
export const restoreAssetsChannel = 'crow:restore-assets'
export const previewPurgeChannel = 'crow:preview-purge'
export const purgeAssetsChannel = 'crow:purge-assets'
export const purgeMissingAssetsChannel = 'crow:purge-missing-assets'
export const resolvePurgeAttentionChannel = 'crow:resolve-purge-attention'
export const restoreReturnedTrashChannel = 'crow:restore-returned-trash'

// v0.0.4: Undo / Redo
export const getUndoStateChannel = 'crow:get-undo-state'
export const undoChannel = 'crow:undo'
export const redoChannel = 'crow:redo'

// v0.0.4: Import history & attention
export const listImportHistoryChannel = 'crow:list-import-history'
export const getImportBatchItemsChannel = 'crow:get-import-batch-items'
export const retryAttentionOpChannel = 'crow:retry-attention-op'
export const cancelAttentionOpChannel = 'crow:cancel-attention-op'

// v0.0.4: Diagnostics, snapshots, maintenance & export
export const getDiagnosticsChannel = 'crow:get-diagnostics'
export const createSnapshotChannel = 'crow:create-snapshot'
export const runMaintenanceChannel = 'crow:run-maintenance'
export const exportMetadataJsonChannel = 'crow:export-metadata-json'
export const exportFolderCollectionChannel = 'crow:export-folder-collection'
export const exportOsFoldersChannel = 'crow:export-os-folders'
export const cancelOsFolderExportChannel = 'crow:cancel-os-folder-export'

// v0.0.4: Multi-Vault & recovery
export const listVaultsChannel = 'crow:list-vaults'
export const switchVaultChannel = 'crow:switch-vault'
export const upgradeVaultChannel = 'crow:upgrade-vault'
export const createVaultChannel = 'crow:create-vault'
export const openExistingVaultChannel = 'crow:open-existing-vault'
export const removeVaultFromListChannel = 'crow:remove-vault-from-list'
export const openReadOnlySnapshotChannel = 'crow:open-read-only-snapshot'
export const restoreSnapshotChannel = 'crow:restore-snapshot'

// Keep pure JS/TS (no Node/storage imports) so sandboxed preload bundles cleanly.
export const snapshotNameRe =
  /^snapshot-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-(manual|daily|pre-migration)-([a-f0-9]{8})\.db$/

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const assetScopes = new Set<AssetScope>([
  'all',
  'inbox',
  'untagged',
  'unfoldered',
  'missing',
  'trash',
  'folder',
  'batch',
])
const assetSorts = new Set<AssetSort>(['relevance', 'added_desc', 'added_asc', 'rating_desc', 'name_asc'])
const ratingFilters = new Set<RatingFilter>(['any', 'unrated', '1+', '2+', '3+', '4+', '5'])
const mediaKinds = new Set<MediaKind>(['image', 'animation', 'video', 'document', 'design', 'font', 'audio'])
const reconcileModes = new Set<ReconcileMode>(['quick', 'full'])
const purgeAttentionActions = new Set<PurgeAttentionAction>([
  'delete_card',
  'keep_missing',
  'return_file',
  'retry_dispatch',
  'cancel_replaced',
])
const snapshotKinds = new Set<SnapshotKind>(['manual', 'daily', 'pre-migration'])

const queryKeys = new Set([
  'scope',
  'folderId',
  'batchId',
  'includeSubfolders',
  'tagIds',
  'ratingFilter',
  'mediaKind',
  'orientation',
  'domain',
  'format',
  'color',
  'advanced',
  'discovery',
  'search',
  'sort',
])
const cursorKeys = new Set(['seed', 'shuffleKey', 'sort', 'docid', 'addedAt', 'rating', 'fileName', 'tier', 'score'])
const assetMetaPatchKeys = new Set(['title', 'author', 'notes', 'rating'])
const sourceKeys = new Set(['url', 'author', 'kind', 'isPrimary'])
const createFolderKeys = new Set(['name', 'parentId'])
const dragKeys = new Set(['id', 'contentRev'])
const importDropKeys = new Set(['sessionId', 'targetFolderId', 'keepCopies'])
const maintenanceKeys = new Set(['rebuildFts', 'vacuum'])

const resolutionKeysByAction: Record<ConflictResolution['action'], ReadonlySet<string>> = {
  rebind: new Set(['action', 'assetId', 'relPath']),
  adopt_separate: new Set(['action', 'relPath']),
  new_version: new Set(['action', 'assetId', 'relPath']),
  separate_asset: new Set(['action', 'assetId', 'relPath']),
  adopt_file: new Set(['action', 'relPath']),
  detach_and_adopt: new Set(['action', 'relPath']),
  dismiss: new Set(['action']),
}

type Frame = { readonly url: string }
type Sender = { readonly mainFrame: Frame; isDestroyed(): boolean }

export function assertSender(
  expected: Sender,
  event: { sender: Sender; senderFrame: Frame | null },
): void {
  if (
    event.sender !== expected ||
    expected.isDestroyed() ||
    !event.senderFrame ||
    event.senderFrame !== expected.mainFrame ||
    event.senderFrame.url !== uiURL
  ) {
    throw new Error('IPC_DENIED')
  }
}

export function assertNoArgs(
  expected: Sender,
  event: { sender: Sender; senderFrame: Frame | null },
  args: readonly unknown[],
): void {
  assertSender(expected, event)
  if (args.length !== 0) {
    throw new Error('IPC_DENIED')
  }
}

// Preserved alias for clarity on status channel tests.
export const assertStatusRequest = assertNoArgs

export function parseListAssetsArgs(args: readonly unknown[]): { cursor: AssetPageCursor | null; limit: number } {
  if (args.length > 2) throw new Error('IPC_INVALID_ARGS')
  const rawCursor = args[0]
  const rawLimit = args[1]
  let cursor: AssetPageCursor | null = null
  if (rawCursor !== undefined && rawCursor !== null) {
    if (typeof rawCursor !== 'object' || Array.isArray(rawCursor)) {
      throw new Error('IPC_INVALID_ARGS')
    }
    const c = rawCursor as Record<string, unknown>
    const keys = Object.keys(c)
    if (
      keys.length !== 2 ||
      !Number.isSafeInteger(c.addedAt) ||
      (c.addedAt as number) < 0 ||
      !Number.isSafeInteger(c.docid) ||
      (c.docid as number) < 1
    ) {
      throw new Error('IPC_INVALID_ARGS')
    }
    cursor = { addedAt: c.addedAt as number, docid: c.docid as number }
  }
  let limit = 100
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) {
      throw new Error('IPC_INVALID_ARGS')
    }
    limit = rawLimit
  }
  return { cursor, limit }
}

export function parsePrioritizeArgs(args: readonly unknown[]): { assetIds: string[]; size: ThumbSize } {
  if (args.length !== 2) throw new Error('IPC_INVALID_ARGS')
  const [rawIds, rawSize] = args
  if (!Array.isArray(rawIds) || rawIds.length > 500) throw new Error('IPC_INVALID_ARGS')
  const assetIds: string[] = []
  for (const id of rawIds) {
    if (typeof id !== 'string' || !uuidRe.test(id)) throw new Error('IPC_INVALID_ARGS')
    assetIds.push(id)
  }
  if (rawSize !== 'sm' && rawSize !== 'md') throw new Error('IPC_INVALID_ARGS')
  return { assetIds, size: rawSize }
}

function invalid(): never {
  throw new Error('IPC_INVALID_ARGS')
}

function asPlainObject(value: unknown, allowedKeys: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid()
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) invalid()
  const obj = value as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) invalid()
  }
  return obj
}

function parseUuid(value: unknown): string {
  if (typeof value !== 'string' || !uuidRe.test(value)) invalid()
  return value
}

export function parseMediaIds(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  return { sessionId: parseUuid(args[0]), opId: parseUuid(args[1]) }
}

function parseUuidArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 500) invalid()
  const ids: string[] = []
  for (const item of value) {
    ids.push(parseUuid(item))
  }
  return ids
}

function parseOptionalUndoGroupId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return parseUuid(value)
}

function parseRelPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) invalid()
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[a-zA-Z]:/.test(value)) {
    invalid()
  }
  const parts = value.split('/')
  if (parts.some(p => !p || p === '.' || p === '..')) invalid()
  if (/^\.photocrow$/i.test(parts[0])) invalid()
  return value
}

function parseSnapshotFileName(value: unknown): string {
  if (typeof value !== 'string' || !snapshotNameRe.test(value)) invalid()
  if (value.includes('/') || value.includes('\\') || value.includes('..')) invalid()
  return value
}

export function parseDragArgs(args: readonly unknown[]): DragItem[] {
  const items = args[0]
  if (args.length !== 1 || !Array.isArray(items) || items.length > MAX_DRAG_ITEMS) invalid()
  const ids = new Set<string>()
  const out: DragItem[] = []
  for (const value of items) {
    const raw = asPlainObject(value, dragKeys)
    const id = parseUuid(raw.id)
    const rev = raw.contentRev
    if (ids.has(id) || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) invalid()
    ids.add(id)
    out.push({ id, contentRev: rev })
  }
  return out
}

function parseString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string' || value.length > maxLen) invalid()
  return value
}

function parseRating(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 5) invalid()
  return value
}

function parseLimit(rawLimit: unknown): number {
  if (rawLimit === undefined) return 100
  if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) invalid()
  return rawLimit
}

function parseHttpUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) invalid()
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    invalid()
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    invalid()
  }
  return value
}

export function parseViewHistoryArgs(args: readonly unknown[]) {
  const sessionId = parseUuid(args[0])
  const action = args[1]
  if (action === 'record' && args.length === 3) {
    return { sessionId, action, assetId: parseUuid(args[2]) } as const
  }
  if (args.length !== 2 || (action !== 'status' && action !== 'clear' && action !== 'enable' && action !== 'disable')) invalid()
  return { sessionId, action } as const
}

export function parseFolderStyleArgs(args: readonly unknown[]) {
  if (args.length !== 3 || !isFolderStyle(args[2])) invalid()
  return [parseUuid(args[0]), parseUuid(args[1]), args[2]] as const
}

function uint32(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) invalid()
  return value
}

export function parseVideoFrameArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  const session = parseUuid(args[0])
  const request = asPlainObject(args[1], new Set(['assetId', 'contentRev', 'action', 'width', 'height', 'pixels']))
  const assetId = parseUuid(request.assetId)
  const { action, contentRev, width, height, pixels } = request
  if (typeof contentRev !== 'number' || !Number.isSafeInteger(contentRev) || contentRev < 1) invalid()
  if (action === 'read') {
    if ('pixels' in request || 'width' in request || 'height' in request) invalid()
    return [session, { assetId, contentRev, action }] as const
  }
  if (action !== 'copy' && action !== 'cover') invalid()
  const max = action === 'cover' ? 1024 : 16384
  if (typeof width !== 'number' || !Number.isInteger(width) || width < 1 || width > max ||
      typeof height !== 'number' || !Number.isInteger(height) || height < 1 || height > max ||
      width * height > 32 * 1024 * 1024 || !(pixels instanceof Uint8Array) ||
      pixels.byteLength !== width * height * 4 || !(pixels.buffer instanceof ArrayBuffer) ||
      pixels.buffer.byteLength !== pixels.byteLength) invalid()
  return [session, { assetId, contentRev, action, width, height, pixels }] as const
}

export function parseVideoProxyArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  const request = asPlainObject(args[1], new Set(['assetId', 'contentRev', 'action', 'generation']))
  const { action, contentRev, generation } = request
  if (action !== 'status' && action !== 'start' && action !== 'retry' && action !== 'cancel') invalid()
  if (typeof contentRev !== 'number' || !Number.isSafeInteger(contentRev) || contentRev < 1) invalid()
  if (generation !== undefined && (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)) invalid()
  if ((action === 'cancel' || action === 'retry') && generation === undefined) invalid()
  return [parseUuid(args[0]), { assetId: parseUuid(request.assetId), contentRev, action, generation }] as const
}

export function parseRuleArgs(args: readonly unknown[]) {
  const rule = args[1]
  if (args.length !== 2 || (rule !== 'ask' && rule !== 'copy')) invalid()
  return [parseUuid(args[0]), rule] as const
}

export function parseExactArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  const choice = asPlainObject(args[1], new Set(['opId', 'assetId', 'notes', 'rating', 'useRating']))
  const { notes, rating, useRating } = choice
  if (typeof notes !== 'string' || notes.length > 50_000 || notes.includes('\0') || typeof useRating !== 'boolean' ||
      (rating === null && useRating)) invalid()
  if (rating !== null && (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 0 || rating > 5)) invalid()
  return [parseUuid(args[0]), {
    opId: parseUuid(choice.opId), assetId: parseUuid(choice.assetId), notes, rating, useRating,
  }] as const
}

export function parsePreviewMergeArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  const choice = asPlainObject(args[1], new Set([
    'comparisonId', 'primaryId', 'sourceIds', 'folderIds', 'tagIds', 'appendNotes', 'useRating',
  ]))
  const { appendNotes, useRating } = choice
  if (typeof appendNotes !== 'boolean' || typeof useRating !== 'boolean') invalid()
  const sourceIds = parseUuidArray(choice.sourceIds)
  const tagIds = parseUuidArray(choice.tagIds)
  const folderIds = parseUuidArray(choice.folderIds)
  const count = sourceIds.length + tagIds.length + folderIds.length
  if (count > 500 || (!count && !appendNotes && !useRating) ||
      [sourceIds, tagIds, folderIds].some(ids => new Set(ids).size !== ids.length)) invalid()
  return [parseUuid(args[0]), {
    comparisonId: parseUuid(choice.comparisonId), primaryId: parseUuid(choice.primaryId),
    sourceIds, tagIds, folderIds, appendNotes, useRating,
  }] as const
}

export function parseConfirmMergeArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  return [parseUuid(args[0]), parseUuid(args[1])] as const
}

export const parseCancelMergeArgs = parseConfirmMergeArgs

export function parseSimilarPageArgs(args: readonly unknown[]) {
  const [session, threshold, cursor] = args
  if (args.length !== 3 || typeof threshold !== 'number' || !Number.isInteger(threshold) ||
      threshold < 0 || threshold > 9) invalid()
  return [parseUuid(session), threshold, cursor === null ? null : parseUuid(cursor)] as const
}

export function parseCancelSimilarArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  return [parseUuid(args[0]), parseUuid(args[1])] as const
}

export function parseInspectSimilarArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  const { left, right, distance } = asPlainObject(args[1], new Set(['left', 'right', 'distance']))
  if (typeof distance !== 'number' || !Number.isInteger(distance) || distance < 0 || distance > 9) invalid()
  const [a, b] = parseDragArgs([[left, right]])
  return [parseUuid(args[0]), { left: a, right: b, distance }] as const
}

export function parsePaletteArgs(args: readonly unknown[]) {
  const [session, id, rev] = args
  if (args.length !== 3 || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) invalid()
  return { session: parseUuid(session), id: parseUuid(id), rev }
}

export function parsePixelArgs(args: readonly unknown[]) {
  const [, , , x, y] = args
  if (args.length !== 5 || typeof x !== 'number' || typeof y !== 'number' ||
      !(x >= 0 && x < 1 && y >= 0 && y < 1)) invalid()
  return { ...parsePaletteArgs(args.slice(0, 3)), x, y }
}

export function parseCompactViewerArgs(args: readonly unknown[]) {
  if (args.length !== 1 || typeof args[0] !== 'boolean') invalid()
  return args[0]
}

export function parseHexArgs(args: readonly unknown[]) {
  if (args.length !== 1 || typeof args[0] !== 'string' || !/^#[0-9a-f]{6}$/i.test(args[0])) invalid()
  return args[0].toUpperCase()
}

export function parseQueryAssetsArgs(args: readonly unknown[]): {
  query: AssetQuery
  cursor: AssetQueryCursor | null
  limit: number
} {
  if (args.length < 1 || args.length > 3) invalid()
  const rawQuery = asPlainObject(args[0], queryKeys)
  if (typeof rawQuery.scope !== 'string' || !assetScopes.has(rawQuery.scope as AssetScope)) invalid()
  const scope = rawQuery.scope as AssetScope
  const query: AssetQuery = { scope }

  if (scope === 'folder') {
    query.folderId = parseUuid(rawQuery.folderId)
  } else if (rawQuery.folderId !== undefined && rawQuery.folderId !== null) {
    invalid()
  } else if (rawQuery.folderId === null) {
    query.folderId = null
  }

  if (scope === 'batch') {
    query.batchId = parseUuid(rawQuery.batchId)
  } else if (rawQuery.batchId !== undefined && rawQuery.batchId !== null) {
    invalid()
  } else if (rawQuery.batchId === null) {
    query.batchId = null
  }

  if (rawQuery.includeSubfolders !== undefined) {
    if (typeof rawQuery.includeSubfolders !== 'boolean') invalid()
    query.includeSubfolders = rawQuery.includeSubfolders
  }
  if (rawQuery.tagIds !== undefined) {
    query.tagIds = parseUuidArray(rawQuery.tagIds)
  }
  if (rawQuery.ratingFilter !== undefined) {
    if (typeof rawQuery.ratingFilter !== 'string' || !ratingFilters.has(rawQuery.ratingFilter as RatingFilter)) invalid()
    query.ratingFilter = rawQuery.ratingFilter as RatingFilter
  }
  if (rawQuery.mediaKind !== undefined) {
    if (rawQuery.mediaKind === null) {
      query.mediaKind = null
    } else if (typeof rawQuery.mediaKind === 'string' && mediaKinds.has(rawQuery.mediaKind as MediaKind)) {
      query.mediaKind = rawQuery.mediaKind as MediaKind
    } else {
      invalid()
    }
  }
  if (rawQuery.orientation !== undefined) {
    if (rawQuery.orientation !== null && !isOrientation(rawQuery.orientation)) invalid()
    query.orientation = rawQuery.orientation
  }
  for (const field of ['domain', 'format'] as const) {
    if (rawQuery[field] === undefined) continue
    const normalized = normalizeQueryFilter(field, rawQuery[field])
    if (!normalized) invalid()
    query[field] = normalized
  }
  if (rawQuery.discovery !== undefined) {
    const d = asPlainObject(rawQuery.discovery, new Set(['kind', 'seed', 'before', 'sessionId']))
    if (d.kind === 'random' && Object.keys(d).length === 2) {
      query.discovery = { kind: 'random', seed: uint32(d.seed) }
    } else if (d.kind === 'old' && Object.keys(d).length === 3 && typeof d.before === 'number' &&
        Number.isSafeInteger(d.before) && d.before >= 0 && d.before <= Date.now()) {
      query.discovery = { kind: 'old', before: d.before, sessionId: parseUuid(d.sessionId) }
    } else invalid()
  }
  if (rawQuery.advanced !== undefined) {
    const parsed = parseAdvanced(rawQuery.advanced)
    if (!parsed.ok) invalid()
    query.advanced = parsed.group
  }
  if (rawQuery.color !== undefined) {
    const color = normalizeColorFilter(rawQuery.color)
    if (!color) invalid()
    query.color = color
  }
  if (rawQuery.search !== undefined) {
    query.search = parseString(rawQuery.search, 200)
  }
  if (rawQuery.sort !== undefined) {
    if (typeof rawQuery.sort !== 'string' || !assetSorts.has(rawQuery.sort as AssetSort)) invalid()
    query.sort = rawQuery.sort as AssetSort
  }

  let cursor: AssetQueryCursor | null = null
  const rawCursor = args[1]
  if (rawCursor !== undefined && rawCursor !== null) {
    const c = asPlainObject(rawCursor, cursorKeys)
    if (typeof c.sort !== 'string' || !assetSorts.has(c.sort as AssetSort)) invalid()
    if (typeof c.docid !== 'number' || !Number.isSafeInteger(c.docid) || c.docid < 1) invalid()
    cursor = { sort: c.sort as AssetSort, docid: c.docid }
    if (query.discovery?.kind === 'random') {
      if (Object.keys(c).length !== 4 || c.seed !== query.discovery.seed) invalid()
      cursor.seed = query.discovery.seed
      cursor.shuffleKey = uint32(c.shuffleKey)
    } else if ('seed' in c || 'shuffleKey' in c) invalid()
    if (c.addedAt !== undefined) {
      if (typeof c.addedAt !== 'number' || !Number.isSafeInteger(c.addedAt) || c.addedAt < 0) invalid()
      cursor.addedAt = c.addedAt
    }
    if (c.rating !== undefined) {
      cursor.rating = parseRating(c.rating)
    }
    if (c.fileName !== undefined) {
      cursor.fileName = parseString(c.fileName, 1024)
    }
    if (c.tier !== undefined) {
      if (typeof c.tier !== 'number' || !Number.isSafeInteger(c.tier) || c.tier < 0 || c.tier > 100) invalid()
      cursor.tier = c.tier
    }
    if (c.score !== undefined) {
      if (typeof c.score !== 'number' || !Number.isFinite(c.score)) invalid()
      cursor.score = c.score
    }
  }

  return { query, cursor, limit: parseLimit(args[2]) }
}

export function parseSingleIdArgs(args: readonly unknown[]): string {
  if (args.length !== 1) invalid()
  return parseUuid(args[0])
}

export function parseCopyAssetImageArgs(args: readonly unknown[]): { sessionId: string; assetId: string } {
  if (args.length !== 2) invalid()
  return { sessionId: parseUuid(args[0]), assetId: parseUuid(args[1]) }
}

export function parsePasteClipboardFilesArgs(args: readonly unknown[]): {
  sessionId: string
  targetFolderId: string | null
} {
  if (args.length < 1 || args.length > 2) invalid()
  const sessionId = parseUuid(args[0])
  if (args.length === 1 || args[1] === undefined || args[1] === null) {
    return { sessionId, targetFolderId: null }
  }
  return { sessionId, targetFolderId: parseUuid(args[1]) }
}

export function parseKeepCopies(args: readonly unknown[]) {
  if (!args.length) return false
  if (args.length !== 1 || typeof args[0] !== 'boolean') invalid()
  return args[0]
}

export function parseImportDropArgs(args: readonly unknown[]): {
  paths: string[]
  options: ImportDropOptions
} {
  if (args.length !== 2) invalid()
  const rawPaths = args[0]
  if (!Array.isArray(rawPaths) || rawPaths.length < 1 || rawPaths.length > MAX_DROP_ENTRIES) invalid()
  const paths: string[] = []
  for (const item of rawPaths) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 4096 || item.includes('\0')) invalid()
    paths.push(item)
  }
  const raw = asPlainObject(args[1], importDropKeys)
  const options: ImportDropOptions = { sessionId: parseUuid(raw.sessionId) }
  if (raw.targetFolderId !== undefined) {
    options.targetFolderId = raw.targetFolderId === null ? null : parseUuid(raw.targetFolderId)
  }
  if (raw.keepCopies !== undefined) {
    if (typeof raw.keepCopies !== 'boolean') invalid()
    options.keepCopies = raw.keepCopies
  }
  return { paths, options }
}

export function parseDuplicate(args: readonly unknown[]): import('@photo-crow/shared-types').DuplicateChoice {
  if (args.length !== 1) invalid()
  const obj = asPlainObject(args[0], new Set(['opId', 'action', 'assetId']))
  const opId = parseUuid(obj.opId)
  const action = obj.action
  if (action === 'open' || action === 'add_source') return { opId, action, assetId: parseUuid(obj.assetId) }
  if ((action === 'copy' || action === 'skip') && obj.assetId === undefined) return { opId, action }
  return invalid()
}

export function parseUuidArrayArgs(args: readonly unknown[]): string[] {
  if (args.length !== 1) invalid()
  return parseUuidArray(args[0])
}

export function parseGroupedUuidArrayArgs(args: readonly unknown[]): {
  assetIds: string[]
  undoGroupId?: string
} {
  if (args.length < 1 || args.length > 2) invalid()
  const assetIds = parseUuidArray(args[0])
  const undoGroupId = args.length === 2 ? parseOptionalUndoGroupId(args[1]) : undefined
  return undoGroupId !== undefined ? { assetIds, undoGroupId } : { assetIds }
}

export function parseOptionalUuidArrayArgs(args: readonly unknown[]): string[] | undefined {
  if (args.length === 0 || (args.length === 1 && args[0] === undefined)) return undefined
  if (args.length !== 1) invalid()
  return parseUuidArray(args[0])
}

export function parseOptionalLimitArgs(args: readonly unknown[]): number | undefined {
  if (args.length === 0 || (args.length === 1 && args[0] === undefined)) return undefined
  if (args.length !== 1) invalid()
  const rawLimit = args[0]
  if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) invalid()
  return rawLimit
}

export function parseUpdateAssetMetaArgs(args: readonly unknown[]): { assetId: string; patch: AssetMetaPatch } {
  if (args.length !== 2) invalid()
  const assetId = parseUuid(args[0])
  const raw = asPlainObject(args[1], assetMetaPatchKeys)
  const patch: AssetMetaPatch = {}
  if (raw.title !== undefined) patch.title = parseString(raw.title, 500)
  if (raw.author !== undefined) patch.author = parseString(raw.author, 300)
  if (raw.notes !== undefined) patch.notes = parseString(raw.notes, 50000)
  if (raw.rating !== undefined) patch.rating = parseRating(raw.rating)
  return { assetId, patch }
}

export function parseAppendAssetNotesArgs(args: readonly unknown[]) {
  if (args.length < 2 || args.length > 3) invalid()
  const assetIds = parseUuidArray(args[0])
  const text = parseString(args[1], 1000)
  if (!assetIds.length || !text.trim() || text.includes('\0')) invalid()
  return { assetIds, text, undoGroupId: parseOptionalUndoGroupId(args[2]) }
}

export function parseSetAssetsRatingArgs(args: readonly unknown[]): {
  assetIds: string[]
  rating: number
  undoGroupId?: string
} {
  if (args.length < 2 || args.length > 3) invalid()
  const assetIds = parseUuidArray(args[0])
  const rating = parseRating(args[1])
  const undoGroupId = args.length === 3 ? parseOptionalUndoGroupId(args[2]) : undefined
  return undoGroupId !== undefined ? { assetIds, rating, undoGroupId } : { assetIds, rating }
}

export function parseSetAssetsReviewedArgs(args: readonly unknown[]): {
  assetIds: string[]
  reviewed: boolean
  undoGroupId?: string
} {
  if (args.length < 2 || args.length > 3) invalid()
  const assetIds = parseUuidArray(args[0])
  if (typeof args[1] !== 'boolean') invalid()
  const undoGroupId = args.length === 3 ? parseOptionalUndoGroupId(args[2]) : undefined
  return undoGroupId !== undefined
    ? { assetIds, reviewed: args[1], undoGroupId }
    : { assetIds, reviewed: args[1] }
}

export function parseAddAssetSourceArgs(args: readonly unknown[]): { assetId: string; input: SourceInput } {
  if (args.length !== 2) invalid()
  const assetId = parseUuid(args[0])
  const raw = asPlainObject(args[1], sourceKeys)
  const input: SourceInput = { url: parseHttpUrl(raw.url) }
  if (raw.author !== undefined) input.author = parseString(raw.author, 300)
  if (raw.kind !== undefined) input.kind = parseString(raw.kind, 40)
  if (raw.isPrimary !== undefined) {
    if (typeof raw.isPrimary !== 'boolean') invalid()
    input.isPrimary = raw.isPrimary
  }
  return { assetId, input }
}

export function parseUpdateAssetSourceArgs(args: readonly unknown[]): { sourceId: string; patch: SourceUpdateInput } {
  if (args.length !== 2) invalid()
  const sourceId = parseUuid(args[0])
  const raw = asPlainObject(args[1], sourceKeys)
  const patch: SourceUpdateInput = {}
  if (raw.url !== undefined) patch.url = parseHttpUrl(raw.url)
  if (raw.author !== undefined) patch.author = parseString(raw.author, 300)
  if (raw.kind !== undefined) patch.kind = parseString(raw.kind, 40)
  if (raw.isPrimary !== undefined) {
    if (typeof raw.isPrimary !== 'boolean') invalid()
    patch.isPrimary = raw.isPrimary
  }
  return { sourceId, patch }
}

export function parseCreateFolderArgs(args: readonly unknown[]): CreateFolderInput {
  if (args.length !== 1) invalid()
  const raw = asPlainObject(args[0], createFolderKeys)
  const input: CreateFolderInput = { name: parseString(raw.name, 120) }
  if (raw.parentId !== undefined) {
    input.parentId = raw.parentId === null ? null : parseUuid(raw.parentId)
  }
  return input
}

export function parseRenameFolderArgs(args: readonly unknown[]): { folderId: string; name: string } {
  if (args.length !== 2) invalid()
  return { folderId: parseUuid(args[0]), name: parseString(args[1], 120) }
}

export function parseMoveFolderArgs(args: readonly unknown[]): { folderId: string; newParentId: string | null } {
  if (args.length !== 2) invalid()
  return {
    folderId: parseUuid(args[0]),
    newParentId: args[1] === null ? null : parseUuid(args[1]),
  }
}

export function parseSetAssetsFolderArgs(args: readonly unknown[]): {
  assetIds: string[]
  folderId: string
  assign: boolean
  undoGroupId?: string
  sessionId?: string
} {
  if (args.length < 3 || args.length > 5) invalid()
  const assetIds = parseUuidArray(args[0])
  const folderId = parseUuid(args[1])
  if (typeof args[2] !== 'boolean') invalid()
  if (args.length === 5) {
    return { assetIds, folderId, assign: args[2], undoGroupId: parseUuid(args[3]), sessionId: parseUuid(args[4]) }
  }
  const undoGroupId = args.length === 4 ? parseOptionalUndoGroupId(args[3]) : undefined
  return undoGroupId !== undefined
    ? { assetIds, folderId, assign: args[2], undoGroupId }
    : { assetIds, folderId, assign: args[2] }
}

export function parseRememberSearchArgs(args: readonly unknown[]) {
  if (args.length !== 1 || typeof args[0] !== 'object') invalid()
  const parsed = parseSavedQuery(args[0])
  if (!parsed.ok || !parsed.query.conditions.some(c => c.field === 'text')) invalid()
  return parsed.query
}

export function parseCreateSmartArgs(args: readonly unknown[]) {
  if (args.length !== 2 || typeof args[1] !== 'object') invalid()
  const name = normalizeSmartName(args[0])
  const parsed = parseSavedQuery(args[1])
  if (!name || !parsed.ok) invalid()
  return { name, query: parsed.query }
}

export function parseRenameSmartArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  const name = normalizeSmartName(args[1])
  if (!name) invalid()
  return { id: parseUuid(args[0]), name }
}

function parseTagGroupName(input: unknown): string {
  const value = parseString(input, 100).trim().normalize('NFC')
  if (!value || value.length > 100 || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)) invalid()
  return value
}

export function parseCreateTagGroupArgs(args: readonly unknown[]) {
  if (args.length !== 1) invalid()
  return parseTagGroupName(args[0])
}

export function parseRenameTagGroupArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  return { id: parseUuid(args[0]), name: parseTagGroupName(args[1]) }
}

export function parseSetTagGroupArgs(args: readonly unknown[]) {
  if (args.length !== 2) invalid()
  return { tagId: parseUuid(args[0]), groupId: args[1] === null ? null : parseUuid(args[1]) }
}

export function parseCreateTagArgs(args: readonly unknown[]): string {
  if (args.length !== 1) invalid()
  return parseString(args[0], 100)
}

export function parseRenameTagArgs(args: readonly unknown[]): { tagId: string; name: string } {
  if (args.length !== 2) invalid()
  return { tagId: parseUuid(args[0]), name: parseString(args[1], 100) }
}

export function parseAssignTagArgs(args: readonly unknown[]): import('@photo-crow/shared-types').TagAssignment {
  if (args.length !== 1) invalid()
  const input = asPlainObject(args[0], new Set([
    'vaultId', 'sessionId', 'requestId', 'assetIds', 'tagId', 'undoGroupId',
  ]))
  const assetIds = parseUuidArray(input.assetIds)
  if (!assetIds.length) invalid()
  return {
    vaultId: parseUuid(input.vaultId),
    sessionId: parseUuid(input.sessionId),
    requestId: parseUuid(input.requestId).toLowerCase(),
    assetIds,
    tagId: parseUuid(input.tagId),
    undoGroupId: parseUuid(input.undoGroupId),
  }
}

export function parseSetAssetsTagArgs(args: readonly unknown[]): {
  assetIds: string[]
  tagId: string
  assign: boolean
  undoGroupId?: string
} {
  if (args.length < 3 || args.length > 4) invalid()
  const assetIds = parseUuidArray(args[0])
  const tagId = parseUuid(args[1])
  if (typeof args[2] !== 'boolean') invalid()
  const undoGroupId = args.length === 4 ? parseOptionalUndoGroupId(args[3]) : undefined
  return undoGroupId !== undefined
    ? { assetIds, tagId, assign: args[2], undoGroupId }
    : { assetIds, tagId, assign: args[2] }
}

export function parseAddTagByNameArgs(args: readonly unknown[]): {
  assetIds: string[]
  name: string
  undoGroupId?: string
} {
  if (args.length < 2 || args.length > 3) invalid()
  const assetIds = parseUuidArray(args[0])
  const name = parseString(args[1], 100)
  const undoGroupId = args.length === 3 ? parseOptionalUndoGroupId(args[2]) : undefined
  return undoGroupId !== undefined ? { assetIds, name, undoGroupId } : { assetIds, name }
}

// --- v0.0.4 parsers ---

export function parseReconcileArgs(args: readonly unknown[]): ReconcileMode {
  if (args.length !== 1) invalid()
  const mode = args[0]
  if (typeof mode !== 'string' || !reconcileModes.has(mode as ReconcileMode)) invalid()
  return mode as ReconcileMode
}

export function parseResolveConflictArgs(args: readonly unknown[]): {
  conflictId: string
  resolution: ConflictResolution
} {
  if (args.length !== 2) invalid()
  const conflictId = parseUuid(args[0])
  if (typeof args[1] !== 'object' || args[1] === null || Array.isArray(args[1])) invalid()
  const action = (args[1] as Record<string, unknown>).action
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(resolutionKeysByAction, action)) {
    invalid()
  }
  const typedAction = action as ConflictResolution['action']
  const raw = asPlainObject(args[1], resolutionKeysByAction[typedAction])
  switch (typedAction) {
    case 'rebind':
      return { conflictId, resolution: { action: 'rebind', assetId: parseUuid(raw.assetId), relPath: parseRelPath(raw.relPath) } }
    case 'adopt_separate':
      return { conflictId, resolution: { action: 'adopt_separate', relPath: parseRelPath(raw.relPath) } }
    case 'new_version':
      return { conflictId, resolution: { action: 'new_version', assetId: parseUuid(raw.assetId), relPath: parseRelPath(raw.relPath) } }
    case 'separate_asset':
      return { conflictId, resolution: { action: 'separate_asset', assetId: parseUuid(raw.assetId), relPath: parseRelPath(raw.relPath) } }
    case 'adopt_file':
      return { conflictId, resolution: { action: 'adopt_file', relPath: parseRelPath(raw.relPath) } }
    case 'detach_and_adopt':
      return { conflictId, resolution: { action: 'detach_and_adopt', relPath: parseRelPath(raw.relPath) } }
    case 'dismiss':
      return { conflictId, resolution: { action: 'dismiss' } }
  }
}

export function parseResolvePurgeAttentionArgs(args: readonly unknown[]): {
  opId: string
  action: PurgeAttentionAction
} {
  if (args.length !== 2) invalid()
  const opId = parseUuid(args[0])
  const action = args[1]
  if (typeof action !== 'string' || !purgeAttentionActions.has(action as PurgeAttentionAction)) invalid()
  return { opId, action: action as PurgeAttentionAction }
}

export function parseCreateSnapshotArgs(args: readonly unknown[]): SnapshotKind | undefined {
  if (args.length === 0 || (args.length === 1 && args[0] === undefined)) return undefined
  if (args.length !== 1) invalid()
  const kind = args[0]
  if (typeof kind !== 'string' || !snapshotKinds.has(kind as SnapshotKind)) invalid()
  return kind as SnapshotKind
}

export function parseRunMaintenanceArgs(args: readonly unknown[]): {
  rebuildFts?: boolean
  vacuum?: boolean
} {
  if (args.length !== 1) invalid()
  const raw = asPlainObject(args[0], maintenanceKeys)
  const opts: { rebuildFts?: boolean; vacuum?: boolean } = {}
  if (raw.rebuildFts !== undefined) {
    if (typeof raw.rebuildFts !== 'boolean') invalid()
    opts.rebuildFts = raw.rebuildFts
  }
  if (raw.vacuum !== undefined) {
    if (typeof raw.vacuum !== 'boolean') invalid()
    opts.vacuum = raw.vacuum
  }
  return opts
}

export function parseSnapshotRefArgs(args: readonly unknown[]): {
  vaultEntryId: string
  snapshotFileName: string
} {
  if (args.length !== 2) invalid()
  return {
    vaultEntryId: parseUuid(args[0]),
    snapshotFileName: parseSnapshotFileName(args[1]),
  }
}

export function parseRestoreSnapshotArgs(args: readonly unknown[]): {
  vaultEntryId: string
  snapshotFileName: string
  asNewClone?: boolean
} {
  if (args.length < 2 || args.length > 3) invalid()
  const vaultEntryId = parseUuid(args[0])
  const snapshotFileName = parseSnapshotFileName(args[1])
  if (args.length === 3 && args[2] !== undefined) {
    if (typeof args[2] !== 'boolean') invalid()
    return { vaultEntryId, snapshotFileName, asNewClone: args[2] }
  }
  return { vaultEntryId, snapshotFileName }
}

export function parseExportOsFoldersArgs(args: readonly unknown[]): OsFolderExportOptions {
  if (args.length !== 1) invalid()
  const raw = asPlainObject(args[0], new Set(['multiFolderMode']))
  const mode = raw.multiFolderMode
  if (mode !== 'first' && mode !== 'all') invalid()
  return { multiFolderMode: mode }
}

const booleanPreferenceKeys = [
  'mouseBackClosesViewer',
  'mouseSideNavFolders',
  'mouseForwardReopensViewer',
  'showImportFiles',
  'showImportFolder',
  'showImportUrl',
  'showImportEagle',
  'showReconcile',
  'showDiagnostics',
  'showExportJson',
  'showCommands',
  'showRegenThumbs',
  'wholeCardDrag',
  'hoverPreview',
  'cardBorder',
  'closeToTray',
  'launchAtLogin',
] as const

const preferenceKeys = new Set([
  'locale',
  'theme',
  'accentHex',
  'canvasHex',
  'panelHex',
  'viewerDefaultBg',
  'importMode',
  'savedAccents',
  'customShortcuts',
  ...booleanPreferenceKeys,
])

export function parsePreferencesPatchArgs(args: readonly unknown[]): AppPreferencesPatch {
  if (args.length !== 1) invalid()
  const raw = asPlainObject(args[0], preferenceKeys)
  const patch: AppPreferencesPatch = {}
  for (const key of ['canvasHex', 'panelHex'] as const) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (value === null) {
      patch[key] = null
      continue
    }
    const hex = typeof value === 'string' && parseHexColor(value)
    if (!hex) invalid()
    patch[key] = hex
  }
  if (raw.locale !== undefined) {
    if (!isAppLocale(raw.locale)) invalid()
    patch.locale = raw.locale
  }
  if (raw.theme !== undefined) {
    if (raw.theme !== 'dark' && raw.theme !== 'light' && raw.theme !== 'oled') invalid()
    patch.theme = raw.theme as AppTheme
  }
  if (raw.savedAccents !== undefined) {
    const colors = parseSavedAccents(raw.savedAccents)
    if (!colors) invalid()
    patch.savedAccents = colors
  }
  if (Object.hasOwn(raw, 'customShortcuts')) {
    const shortcuts = parseCustomShortcutsStrict(raw.customShortcuts)
    if (!shortcuts) invalid()
    patch.customShortcuts = shortcuts
  }
  if (raw.accentHex !== undefined) {
    if (typeof raw.accentHex !== 'string') invalid()
    const parsed = parseHexColor(raw.accentHex)
    if (!parsed) invalid()
    patch.accentHex = parsed
  }
  if (raw.viewerDefaultBg !== undefined) {
    if (raw.viewerDefaultBg !== 'dark' && raw.viewerDefaultBg !== 'gray' && raw.viewerDefaultBg !== 'light') invalid()
    patch.viewerDefaultBg = raw.viewerDefaultBg as ViewerDefaultBg
  }
  if (raw.importMode !== undefined) {
    if (raw.importMode !== 'copy' && raw.importMode !== 'move') invalid()
    patch.importMode = raw.importMode as ImportMode
  }
  for (const boolKey of booleanPreferenceKeys) {
    if (Object.hasOwn(raw, boolKey)) {
      if (typeof raw[boolKey] !== 'boolean') invalid()
      patch[boolKey] = raw[boolKey]
    }
  }
  return patch
}
