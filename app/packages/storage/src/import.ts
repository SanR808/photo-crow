import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, posix } from 'node:path'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import type {
  AssetStatus,
  ClipImport,
  ClipStatus,
  DuplicateChoice,
  DuplicateItem,
  DuplicatePreviewReason,
  DuplicatePreviewResult,
  ImportBatchProgress,
  ImportBatchResult,
  ImportItemOutcome,
  ImportItemSummary,
  MediaKind,
  MoveTrashCandidate,
} from '@photo-crow/shared-types'
import {
  type FileProof,
  type TreeStamp,
  type VerifiedSourceInfo,
  HydrationRetry,
  PUBLISHED_REL_RE,
  STAGING_REL_RE,
  checkInput,
  currentMonth,
  fileIdentity,
  inspect,
  publishExclusive,
  safeUnlinkVerified,
  sameFile,
  stageExclusive,
  stagePng,
  uuid7,
} from './files'
import type { EagleMetadata } from './eagle-metadata'
import { validEmbeddedMetadata } from './embedded-meta'
import { normalizeTagName, safeDomainError, searchFold, syncAssetFts } from './fts'
import { type ProbedImage, isProbeFormat, probeImage } from './media-probe'
import { pathKey, safeName, safePath } from './path'
import { ALLOWED_THUMB_MIMES, renderRasterWebp } from './thumbs'
import { createTreeAssignment, importDestination, isTreePath, type LegacyBranches } from './tree'

export function readDuplicateRule(db: Database.Database): 'ask' | 'copy' {
  const stored = db.prepare("SELECT value FROM kv_meta WHERE key='duplicateRule.v1'").pluck().get()
  return stored === 'copy' ? 'copy' : 'ask'
}

export const BATCH_GROUP_SIZE = 16
export const HYDRATION_RETRY_DELAYS_MS: readonly number[] = [200, 400, 800, 1500, 2500]

export type CreateImportEngineOptions = {
  hydrationRetryDelaysMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
}

export type ImportMethod = 'link' | 'copy'
export type ImportHook = (point: string, opId?: string) => void

export type ImportEngineOptions = {
  keepCopies?: boolean
  method?: ImportMethod
  hook?: ImportHook
  month?: string
  onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void
}

export type ImportRequest = {
  opId: string
  batchId: string
  sourcePath: string
  sourceName: string
  month?: string
  method?: ImportMethod
}

type ClipMetadata = Pick<ClipImport, 'url' | 'pageUrl' | 'author' | 'title' | 'tagIds' | 'folderIds'>

export type ImportPayload = {
  version: 1
  eagle?: EagleMetadata
  treePath?: string[]
  stableTreeNames?: true
  targetFolderId?: string
  sourceKind?: 'clipboard' | 'clip'
  clip?: ClipMetadata
  fingerprint: string
  opId: string
  sourceName: string
  month: string
  method: ImportMethod
  attempt: number
  temp: string
  suffix: number
  target: string | null
  last: 'planned' | 'staged' | 'published' | 'done'
  stage: FileProof | null
  final: FileProof | null
  probe: ProbedImage | null
  stagingCleaned: boolean
  restoredFromState?: string
  manualReview?: boolean
  exactMerged?: true
}

type FileOpRow = {
  op_id: string
  batch_id: string | null
  kind: string
  asset_id: string
  state: 'planned' | 'staged' | 'published' | 'dispatching' | 'done' | 'attention' | 'cancelled'
  result_asset_id: string | null
  outcome: string | null
  pairing_id: string | null
  target_path_ci: string | null
  payload_json: string
  error_code: string | null
  created_at: number
  updated_at: number
}

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const SHA256_RE = /^[a-f0-9]{64}$/
const MONTH_RE = /^\d{4}\/(?:0[1-9]|1[0-2])$/
// Schema v1 records both failed staging and explicit cancellation as 'cancelled'.
// Keep these codes distinct from reasons for cancelling an attention operation.
const STAGE_FAILURE_CODES = new Set([
  'UNSUPPORTED_FORMAT',
  'CORRUPT_IMAGE',
  'ANIMATED_WEBP_UNSUPPORTED',
  'IMAGE_TOO_LARGE',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'SOURCE_INSIDE_VAULT',
  'SOURCE_CHANGED',
  'TREE_INTERRUPTED',
  'STAGE_FAILED',
  'ENOSPC',
])

const DUPLICATE = 'DUPLICATE_SHA256'

export function sourceDomain(url: string): string {
  const parsed = new URL(url)
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw safeDomainError('INVALID_URL')
  }
  return parsed.hostname.toLowerCase()
}

function validateClip(clip: ClipMetadata): void {
  requireValid(clip && typeof clip.url === 'string' &&
    (clip.pageUrl === undefined || typeof clip.pageUrl === 'string') &&
    (clip.title === undefined || typeof clip.title === 'string') &&
    (clip.author === undefined || typeof clip.author === 'string') &&
    [clip.folderIds, clip.tagIds].every(ids => ids === undefined ||
      (Array.isArray(ids) && ids.every(id => typeof id === 'string' && UUID_RE.test(id)))))
  sourceDomain(clip.url)
  if (clip.pageUrl) sourceDomain(clip.pageUrl)
}

function requireValid(condition: unknown, message = 'Invalid import journal'): asserts condition {
  if (!condition) throw new Error(message)
}

function tempPath(opId: string, attempt: number): string {
  return `.photocrow/staging/${opId}/part${attempt === 1 ? '' : '-' + attempt}`
}

function targetPath(month: string, sourceName: string, suffix: number): string {
  return `${month}/${safeName(sourceName, suffix)}`
}

function computeFingerprint(
  opId: string,
  source: string | Uint8Array,
  sourceName: string,
  month: string,
  method: ImportMethod,
  treePath?: string[],
  targetFolderId?: string,
  eagle?: EagleMetadata,
): string {
  requireValid(
    UUID_RE.test(opId) &&
      (typeof source === 'string' ? isAbsolute(source) : source instanceof Uint8Array) &&
      typeof sourceName === 'string' &&
      MONTH_RE.test(month) &&
      (method === 'link' || method === 'copy') &&
      (targetFolderId === undefined || UUID_RE.test(targetFolderId)),
    'Invalid import request',
  )
  const identity = typeof source === 'string' ? source : { png: createHash('sha256').update(source).digest('hex') }
  // Preserve the exact fingerprint of pre-tree file and clipboard requests, and pre-052 tree requests.
  const body = JSON.stringify([
    opId,
    identity,
    sourceName,
    month,
    method,
    ...(treePath ? [treePath] : []),
    ...(targetFolderId !== undefined ? [{ targetFolderId }] : []),
    ...(eagle ? [{ eagle }] : []),
  ])
  return createHash('sha256').update(body).digest('hex')
}

// A legacy plain name may have lost whitespace or Unicode composition.
// Compare the old request with the directory already selected by the user.
// This is a string comparison only. Never open a file based on the journal.
export function legacyBranchProofs(db: Database.Database) {
  const proofs: LegacyBranches = new Map()
  const rows = db.prepare<[], FileOpRow>(`
    SELECT * FROM file_ops WHERE kind = 'import' AND state = 'done'
      AND instr(payload_json, '"treePath":[') > 0 AND instr(payload_json, '"stableTreeNames":true') = 0
    ORDER BY rowid
  `)
  for (const row of rows.iterate()) {
    const p = decodeImportPayload(row)
    if (!p.treePath || p.stableTreeNames || !p.sourceName || /[/\\:]/.test(p.sourceName)) continue
    const key = p.treePath.join('/')
    if (proofs.get(key)) continue
    for (let length = 1; length < p.treePath.length; length++) {
      const ancestor = p.treePath.slice(0, length).join('/')
      if (!proofs.has(ancestor)) proofs.set(ancestor, null)
    }
    proofs.set(key, dir => computeFingerprint(p.opId, join(dir, p.sourceName), p.sourceName,
      p.month, p.method, p.treePath) === p.fingerprint)
  }
  return proofs
}

function validProof(value: unknown): value is FileProof {
  if (!value || typeof value !== 'object') return false
  const p = value as Record<string, unknown>
  return (
    typeof p.dev === 'string' &&
    typeof p.ino === 'string' &&
    typeof p.size === 'number' &&
    Number.isSafeInteger(p.size) &&
    p.size >= 0 &&
    typeof p.sha256 === 'string' &&
    SHA256_RE.test(p.sha256)
  )
}

function validProbe(value: unknown): value is ProbedImage {
  if (!value || typeof value !== 'object') return false
  const p = value as Record<string, unknown>
  return (
    isProbeFormat(p.mediaKind, p.mimeType, p.ext) &&
    (p.width === null || (typeof p.width === 'number' && Number.isSafeInteger(p.width) && p.width > 0)) &&
    (p.height === null || (typeof p.height === 'number' && Number.isSafeInteger(p.height) && p.height > 0)) &&
    (p.exifOrientation === null ||
      (typeof p.exifOrientation === 'number' &&
        Number.isInteger(p.exifOrientation) &&
        p.exifOrientation >= 1 &&
        p.exifOrientation <= 8)) &&
    (p.iccWarning === null || typeof p.iccWarning === 'string') &&
    (p.embeddedMeta === undefined || validEmbeddedMetadata(p.embeddedMeta))
  )
}

function isPublication(p: ImportPayload, actual: FileProof | null): boolean {
  if (!p.stage || !actual) return false
  if (p.stage.dev !== actual.dev || p.stage.size !== actual.size || p.stage.sha256 !== actual.sha256) {
    return false
  }
  return p.method === 'link' ? sameFile(p.stage, actual) : p.stage.ino !== actual.ino
}

// Strict validation of SQLite-stored payload before any filesystem operation.
// Recovery never treats a SQLite path or unverified payload as authority.
export function decodeImportPayload(row: FileOpRow): ImportPayload {
  requireValid(row.kind === 'import', 'Unexpected file_ops kind')
  requireValid(UUID_RE.test(row.op_id) && UUID_RE.test(row.asset_id), 'Invalid operation or asset ID')
  const parsed: unknown = JSON.parse(row.payload_json)
  requireValid(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'Invalid payload object')
  const p = parsed as ImportPayload

  requireValid(
    p.version === 1 &&
      (p.treePath === undefined || (p.sourceKind === undefined && isTreePath(p.treePath))) &&
      (p.stableTreeNames === undefined || (p.stableTreeNames === true && !!p.treePath)) &&
      (p.targetFolderId === undefined ||
        (p.sourceKind === undefined && typeof p.targetFolderId === 'string' && UUID_RE.test(p.targetFolderId))) &&
      (p.sourceKind === undefined || p.sourceKind === 'clipboard' || p.sourceKind === 'clip') &&
      p.opId === row.op_id &&
      !('sourcePath' in p) &&
      typeof p.fingerprint === 'string' &&
      SHA256_RE.test(p.fingerprint) &&
      typeof p.sourceName === 'string' &&
      typeof p.month === 'string' &&
      MONTH_RE.test(p.month) &&
      (p.method === 'link' || p.method === 'copy') &&
      Number.isSafeInteger(p.attempt) &&
      p.attempt >= 1 &&
      typeof p.temp === 'string' &&
      STAGING_REL_RE.test(p.temp) &&
      p.temp === tempPath(row.op_id, p.attempt) &&
      typeof p.stagingCleaned === 'boolean',
    'Invalid import payload fields',
  )

  if (p.sourceKind === 'clip') {
    requireValid(row.pairing_id && p.clip)
    validateClip(p.clip)
  } else requireValid(!p.clip && row.pairing_id === null)

  if (p.eagle !== undefined) {
    const e = p.eagle
    requireValid(e && p.sourceKind === undefined && !p.treePath && !p.targetFolderId &&
      typeof e.title === 'string' && e.title.length <= 500 &&
      typeof e.notes === 'string' && e.notes.length <= 50_000 &&
      Number.isInteger(e.rating) && e.rating >= 0 && e.rating <= 5 &&
      Array.isArray(e.tags) && e.tags.length <= 10_000 &&
      e.tags.every(tag => typeof tag === 'string' && normalizeTagName(tag).name === tag) &&
      Array.isArray(e.folderIds) && e.folderIds.length <= 10_000 &&
      e.folderIds.every(id => typeof id === 'string' && UUID_RE.test(id)) &&
      (e.sourceUrl === null || (typeof e.sourceUrl === 'string' && e.sourceUrl.length <= 2048)))
    if (e.sourceUrl !== null) sourceDomain(e.sourceUrl)
  }

  if (row.state === 'cancelled') {
    requireValid(['planned', 'staged', 'published'].includes(p.last), 'Invalid cancelled state')
    requireValid(row.outcome === 'cancelled' || row.outcome === 'skipped' ||
      (row.outcome === 'opened' && p.last === 'staged' && row.result_asset_id && UUID_RE.test(row.result_asset_id)),
      'Invalid cancelled outcome')
  } else if (row.state === 'attention') {
    requireValid(['planned', 'staged', 'published'].includes(p.last), 'Invalid attention state')
    requireValid(row.outcome === null, 'Invalid attention outcome')
  } else if (row.state === 'done' && row.outcome === 'source_added') {
    requireValid(p.clip && p.last === 'staged' && row.result_asset_id && UUID_RE.test(row.result_asset_id))
  } else if (row.state === 'done') {
    requireValid(p.last === 'done' && row.outcome === 'imported', 'Invalid done state')
    requireValid(row.result_asset_id === row.asset_id, 'Invalid result_asset_id')
  } else {
    requireValid(row.state === p.last && row.outcome === null, 'State/payload mismatch')
  }

  if (p.last === 'planned') {
    requireValid(p.suffix === 0 && p.target === null && row.target_path_ci === null, 'Invalid planned target')
  } else {
    requireValid(
      Number.isSafeInteger(p.suffix) &&
        p.suffix >= 1 &&
        typeof p.target === 'string' &&
        PUBLISHED_REL_RE.test(p.target) &&
        p.target === targetPath(p.month, p.sourceName, p.suffix) &&
        pathKey(p.target) === row.target_path_ci &&
        validProof(p.stage) &&
        validProbe(p.probe),
      'Invalid staged target or proof',
    )
    if (p.last === 'published' || p.last === 'done') {
      requireValid(validProof(p.final) && isPublication(p, p.final), 'Invalid publication proof')
    }
  }

  return p
}

function withTransaction<T>(db: Database.Database, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = body()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function withSavepoint<T>(db: Database.Database, name: string, body: () => T): T {
  db.exec(`SAVEPOINT ${name}`)
  try {
    const result = body()
    db.exec(`RELEASE SAVEPOINT ${name}`)
    return result
  } catch (error) {
    db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
    db.exec(`RELEASE SAVEPOINT ${name}`)
    throw error
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

function isConstraintError(error: unknown): boolean {
  const code = errorCodeOf(error)
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')
}

// Only a path or identity refusal is local to this operation. Keep journal
// validation, SQLite writes and unexpected I/O errors outside this fallback.
function isObjectConflict(error: unknown): boolean {
  const code = errorCodeOf(error)
  if (code) return ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES', 'EPERM', 'EBUSY'].includes(code)
  return error instanceof Error && [
    'Invalid file', 'Indirect or invalid Vault path', 'Protected vault file',
    'File changed during read', 'Unexpected end of file',
  ].includes(error.message)
}

function checkObject<T>(check: () => T): T | null {
  try {
    return check()
  } catch (error) {
    if (isObjectConflict(error)) return null
    throw error
  }
}

function summaryOutcome(row: FileOpRow): ImportItemOutcome {
  if (row.state === 'done') return 'imported'
  if (row.state === 'attention') return 'attention'
  if (row.state === 'cancelled') {
    if (row.outcome === 'cancelled' && row.error_code && STAGE_FAILURE_CODES.has(row.error_code)) return 'failed'
    return 'skipped'
  }
  return 'failed'
}

function toSummary(row: FileOpRow, p: ImportPayload): ImportItemSummary {
  const fileName = p.target ? posix.basename(p.target.normalize('NFC')) : p.sourceName
  const summary: ImportItemSummary = {
    opId: row.op_id,
    fileName,
    outcome: summaryOutcome(row),
  }
  if (row.result_asset_id) summary.assetId = row.result_asset_id
  if (p.target) summary.relPath = p.target.normalize('NFC')
  if (row.error_code) summary.errorCode = row.error_code
  return summary
}

function buildExtraJson(probe: ProbedImage): string {
  const extra: Record<string, unknown> = {}
  if (probe.iccWarning !== null) extra.iccWarning = probe.iccWarning
  if (probe.exifOrientation !== null) extra.exifOrientation = probe.exifOrientation
  return JSON.stringify(extra)
}

type ItemCtx = {
  eagle?: EagleMetadata
  treePath?: string[]
  treeStamp?: TreeStamp
  targetFolderId?: string
  keepCopies?: boolean
  pairingId?: string
  clip?: ClipMetadata
  index: number
  opId: string
  batchId: string
  source: string | Uint8Array
  sourceName: string
  month: string
  method: ImportMethod
  fingerprint: string
  payload?: ImportPayload
  summary?: ImportItemSummary
  needsStage?: boolean
  cancelError?: string
  needsReserve?: boolean
  needsPublish?: boolean
  isFreshPublish?: boolean
  readyForPublishedTx?: boolean
  attentionReason?: string
  needsFinish?: boolean
  finalStat?: { mtimeMs: number; identity: string }
  sourceStamp?: VerifiedSourceInfo
}

export function createImportEngine(root: string, db: Database.Database, options?: CreateImportEngineOptions) {
  const retryDelays = options?.hydrationRetryDelaysMs ?? HYDRATION_RETRY_DELAYS_MS
  const waitRetry = options?.sleep ?? (ms => delay(ms))
  const assignTree = createTreeAssignment(db)
  const byId = db.prepare<[string], FileOpRow>('SELECT * FROM file_ops WHERE op_id = ?')
  const allImportOps = db.prepare<[], FileOpRow>(
    "SELECT * FROM file_ops WHERE kind = 'import' ORDER BY rowid",
  )
  const takenStmt = db.prepare<[string, string, string, string]>(`
    SELECT 1 FROM assets WHERE status = 'ok' AND rel_path_ci = ?
    UNION ALL
    SELECT 1 FROM file_ops WHERE target_path_ci = ? AND op_id <> ? AND state NOT IN ('done', 'cancelled')
    UNION ALL
    SELECT 1 FROM fs_conflicts c, json_each(c.candidates_json, '$.paths')
      WHERE c.resolved_at IS NULL
        AND json_type(c.candidates_json, '$.paths') = 'array'
        AND json_each.type = 'text'
        AND json_each.value = ?
    LIMIT 1
  `)

  const insertOpStmt = db.prepare(`
    INSERT INTO file_ops(
      op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
      pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
    ) VALUES (?, ?, 'import', ?, 'planned', NULL, NULL, ?, NULL, ?, NULL, ?, ?)
  `)
  const updatePayloadStmt = db.prepare(
    'UPDATE file_ops SET payload_json = ?, updated_at = ? WHERE op_id = ?',
  )
  const updateStagedStmt = db.prepare(
    "UPDATE file_ops SET target_path_ci = ?, payload_json = ?, state = 'staged', error_code = NULL, updated_at = ? WHERE op_id = ?",
  )
  const updatePublishedStmt = db.prepare(
    "UPDATE file_ops SET state = 'published', payload_json = ?, updated_at = ? WHERE op_id = ?",
  )
  const updateAttentionStmt = db.prepare(
    "UPDATE file_ops SET state = 'attention', error_code = ?, updated_at = ? WHERE op_id = ?",
  )
  const updateCancelledStmt = db.prepare(
    "UPDATE file_ops SET state = 'cancelled', outcome = 'cancelled', error_code = ?, updated_at = ? WHERE op_id = ?",
  )
  const updateDoneStmt = db.prepare(
    "UPDATE file_ops SET state = 'done', outcome = 'imported', result_asset_id = asset_id, payload_json = ?, updated_at = ? WHERE op_id = ?",
  )
  const acceptCopyStmt = db.prepare(`
    UPDATE file_ops SET state = 'staged', error_code = NULL, updated_at = ?
    WHERE op_id = ? AND state = 'attention' AND error_code = ? AND payload_json = ?
  `)
  const retryPublishedStmt = db.prepare(`
    UPDATE file_ops SET state = 'published', payload_json = ?, error_code = NULL, updated_at = ?
    WHERE op_id = ? AND kind = 'import' AND asset_id = ? AND state = ?
      AND target_path_ci = ? AND error_code IS ? AND payload_json = ?
  `)
  const insertConflictStmt = db.prepare(
    'INSERT INTO fs_conflicts(id, reason, candidates_json, detected_at, resolved_at) VALUES (?, ?, ?, ?, NULL)',
  )
  const insertAssetStmt = db.prepare(`
    INSERT INTO assets(
      id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
      file_size, file_mtime_ms, file_identity, width, height, sha256,
      added_at, created_at, modified_at, extra_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertFtsStmt = db.prepare(
    "INSERT INTO assets_fts(rowid, title, notes, author, source_urls, file_name, tags_text) VALUES (?, '', '', '', '', ?, '')",
  )
  const insertTrigramStmt = db.prepare(
    "INSERT INTO assets_trigram_fts(rowid, file_name, title) VALUES (?, ?, '')",
  )
  const countAttentionStmt = db
    .prepare("SELECT count(*) FROM file_ops WHERE state = 'attention'")
    .pluck()
  const existingHash = db.prepare('SELECT 1 FROM assets WHERE sha256 = ? LIMIT 1')
  type Match = {
    id: string; docid: number; file_name: string; title: string; rel_path: string; rel_path_raw: string
    rel_path_ci: string; is_trashed: number; available: number; content_rev: number; file_identity: string | null
    media_kind: MediaKind; mime_type: string; width: number | null; height: number | null
    file_size: number; status: AssetStatus
  }
  const matchesStmt = db.prepare<[string, string | null], Match>(`
    SELECT a.id, a.docid, a.file_name, a.title, a.rel_path, a.rel_path_raw, a.rel_path_ci,
      a.is_trashed, a.content_rev, a.file_identity,
      a.media_kind, a.mime_type, a.width, a.height, a.file_size, a.status,
      (a.status = 'ok' AND a.is_trashed = 0 AND NOT EXISTS (
        SELECT 1 FROM file_ops f WHERE f.state NOT IN ('done', 'cancelled')
          AND (f.asset_id = a.id OR f.result_asset_id = a.id OR f.target_path_ci = a.rel_path_ci)
      ) AND NOT EXISTS (
        SELECT 1 FROM fs_conflicts c WHERE c.resolved_at IS NULL AND (
          json_extract(c.candidates_json, '$.assetId') = a.id
          OR a.id IN (SELECT value FROM json_each(c.candidates_json, '$.assetIds'))
          OR a.rel_path_ci IN (SELECT value FROM json_each(c.candidates_json, '$.paths'))
        )
      )) AS available
    FROM assets a WHERE a.sha256 = ? AND a.id = coalesce(?, a.id)
    ORDER BY available DESC, a.docid
  `)
  const insertSource = db.prepare(`
    INSERT INTO asset_sources(id, asset_id, url, domain, author, kind, is_primary, added_at)
    VALUES (?, ?, ?, ?, ?, ?, NOT EXISTS (SELECT 1 FROM asset_sources WHERE asset_id = ?), ?)
    ON CONFLICT(asset_id, url) DO NOTHING
  `)
  const folderExistsStmt = db.prepare<[string], number>('SELECT 1 FROM folders WHERE id = ?').pluck()
  const insertAssetFolderIgnoreStmt = db.prepare(
    'INSERT OR IGNORE INTO asset_folders(asset_id, folder_id, added_at) VALUES (?, ?, ?)',
  )

  function appendSource(id: string, url: string, clip: ClipMetadata, now: number): void {
    insertSource.run(uuid7(), id, url, sourceDomain(url), clip.author ?? '',
      url === clip.pageUrl ? 'page' : 'image', id, now)
  }

  const createTagIgnoreStmt = db.prepare(`
    INSERT INTO tags(id, name, name_norm, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(name_norm) DO NOTHING
  `)
  const assignTagByNormStmt = db.prepare(`
    INSERT OR IGNORE INTO asset_tags(asset_id, tag_id, source)
    SELECT ?, id, ? FROM tags WHERE name_norm = ?
  `)

  function applyEmbeddedTags(id: string, tags: readonly string[] | undefined, now: number): void {
    if (!tags?.length) return
    for (const raw of tags) {
      try {
        const { name, nameNorm } = normalizeTagName(raw)
        if (!name || name.length > 100) continue
        createTagIgnoreStmt.run(uuid7(), name, nameNorm, now)
        assignTagByNormStmt.run(id, 'user', nameNorm)
      } catch {
        // Ignore invalid embedded tags without aborting import.
      }
    }
  }

  function indexImported(id: string, docid: number | bigint, name: string, now: number, p: ImportPayload): void {
    const { clip, treePath, targetFolderId } = p
    const embedded = p.probe?.embeddedMeta
    if (targetFolderId !== undefined) {
      if (folderExistsStmt.get(targetFolderId) !== undefined) {
        if (treePath) assignTree(id, treePath, now, targetFolderId)
        else insertAssetFolderIgnoreStmt.run(id, targetFolderId, now)
      }
    } else if (treePath) {
      assignTree(id, treePath, now)
    }
    if (p.eagle) {
      const { title, notes, rating, sourceUrl, folderIds, tags } = p.eagle
      db.prepare('UPDATE assets SET title = ?, notes = ?, rating = ? WHERE id = ?').run(title, notes, rating, id)
      if (sourceUrl) insertSource.run(uuid7(), id, sourceUrl, sourceDomain(sourceUrl), '', 'page', id, now)
      db.prepare(`
        INSERT INTO asset_folders(asset_id, folder_id, added_at)
        SELECT ?, id, ? FROM folders WHERE id IN (SELECT value FROM json_each(?))
      `).run(id, now, JSON.stringify(folderIds))
      for (const tag of tags) {
        const { name, nameNorm } = normalizeTagName(tag)
        createTagIgnoreStmt.run(uuid7(), name, nameNorm, now)
        assignTagByNormStmt.run(id, 'eagle', nameNorm)
      }
      syncAssetFts(db, [Number(docid)])
      return
    }
    if (!clip) {
      if (embedded) {
        db.prepare('UPDATE assets SET title = ?, author = ?, notes = ?, rating = ? WHERE id = ?').run(
          embedded.title ?? '',
          embedded.author ?? '',
          embedded.notes ?? '',
          embedded.rating ?? 0,
          id,
        )
        applyEmbeddedTags(id, embedded.tags, now)
        syncAssetFts(db, [Number(docid)])
        return
      }
      const folded = searchFold(name)
      insertFtsStmt.run(docid, folded)
      insertTrigramStmt.run(docid, folded)
      return
    }
    const title = clip.title && clip.title.trim() ? clip.title : (embedded?.title ?? '')
    const author = clip.author && clip.author.trim() ? clip.author : (embedded?.author ?? '')
    const notes = embedded?.notes ?? ''
    const rating = embedded?.rating ?? 0
    db.prepare('UPDATE assets SET title = ?, author = ?, notes = ?, rating = ? WHERE id = ?').run(
      title, author, notes, rating, id,
    )
    if (clip.pageUrl) appendSource(id, clip.pageUrl, clip, now)
    if (clip.url !== clip.pageUrl) appendSource(id, clip.url, clip, now)
    // A choice or recovery can outlive its taxonomy. Resolve the requested IDs
    // in the asset transaction, keeping only memberships that still exist.
    if (clip.folderIds?.length) {
      db.prepare(`
        INSERT INTO asset_folders(asset_id, folder_id, added_at)
        SELECT ?, id, ? FROM folders WHERE id IN (SELECT value FROM json_each(?))
      `).run(id, now, JSON.stringify(clip.folderIds))
    }
    if (clip.tagIds?.length) {
      db.prepare(`
        INSERT INTO asset_tags(asset_id, tag_id, source)
        SELECT ?, id, 'user' FROM tags WHERE id IN (SELECT value FROM json_each(?))
      `).run(id, JSON.stringify(clip.tagIds))
    }
    applyEmbeddedTags(id, embedded?.tags, now)
    syncAssetFts(db, [Number(docid)])
  }

  function outcomeOf(row: FileOpRow): ClipStatus {
    const outcome = row.state === 'attention' ? 'attention'
      : row.state === 'cancelled' && summaryOutcome(row) === 'failed' ? 'failed'
      : row.outcome === 'opened' || row.outcome === 'skipped' || row.outcome === 'cancelled' ||
        row.outcome === 'imported' || row.outcome === 'source_added' ? row.outcome : 'pending'
    return {
      opId: row.op_id, outcome,
      ...(row.result_asset_id ? { assetId: row.result_asset_id } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
    }
  }

  function clipStatus(opId: string, pairingId: string, fingerprint?: string): ClipStatus {
    const row = byId.get(opId)
    if (!row || !pairingId || row.kind !== 'import' || row.pairing_id !== pairingId) return { opId, outcome: 'unknown' }
    if (fingerprint !== undefined && decodeImportPayload(row).fingerprint !== fingerprint) {
      throw safeDomainError('OP_CONFLICT')
    }
    return outcomeOf(row)
  }

  async function importClip(input: ClipImport, method: ImportMethod): Promise<ClipStatus> {
    const { opId, pairingId, fingerprint, path, url, pageUrl, title, author, tagIds, folderIds } = input
    requireValid(UUID_RE.test(opId) && pairingId && SHA256_RE.test(fingerprint) && isAbsolute(path))
    const prior = byId.get(opId)
    if (prior) {
      if (prior.kind !== 'import' || prior.pairing_id !== pairingId) throw safeDomainError('OP_CONFLICT')
      return clipStatus(opId, pairingId, fingerprint)
    }
    const clip = { url, pageUrl, title, author, tagIds, folderIds }
    validateClip(clip)
    // Requested folder/tag IDs are resolved in the asset commit transaction (DATA 4.6).
    await processChunk([{
      index: 0, opId, batchId: uuid7(), source: path, sourceName: basename(path),
      month: currentMonth(), method, fingerprint, pairingId, clip,
    }])
    return clipStatus(opId, pairingId, fingerprint)
  }

  function checkStagedFileStat(rel: string, stage: FileProof): boolean {
    return checkObject(() => {
      const file = safePath(root, rel)
      const st = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (
        !st ||
        !st.isFile() ||
        st.isSymbolicLink() ||
        String(st.dev) !== stage.dev ||
        String(st.ino) !== stage.ino ||
        st.size !== BigInt(stage.size)
      ) {
        return null
      }
      checkInput(root, st)
      return true
    }) === true
  }

  function listDuplicates(): DuplicateItem[] {
    const rows = db.prepare<[string], FileOpRow>(`
      SELECT * FROM file_ops WHERE kind = 'import' AND state = 'attention' AND error_code = ?
      ORDER BY created_at, rowid
    `).all(DUPLICATE)
    return rows.map(row => {
      const p = decodeImportPayload(row)
      requireValid(p.stage && p.probe)
      let previewReason: Exclude<DuplicatePreviewReason, 'STALE'> | undefined
      if (p.probe.mediaKind === 'video') {
        previewReason = 'VIDEO_NO_PREVIEW'
      } else if (!ALLOWED_THUMB_MIMES.has(p.probe.mimeType)) {
        previewReason = 'UNSUPPORTED_FORMAT'
      } else if (
        p.manualReview ||
        p.final ||
        p.last !== 'staged' ||
        !checkStagedFileStat(p.temp, p.stage)
      ) {
        previewReason = 'FILE_UNAVAILABLE'
      }
      return {
        opId: row.op_id,
        fileName: p.sourceName,
        sha256: p.stage.sha256,
        fileSize: p.stage.size,
        mediaKind: p.probe.mediaKind,
        mimeType: p.probe.mimeType,
        width: p.probe.width,
        height: p.probe.height,
        previewAvailable: !previewReason,
        ...(previewReason ? { previewReason } : {}),
        ...importDestination(db, p.targetFolderId, p.treePath),
        ...(p.clip ? { sourceUrl: p.clip.pageUrl || p.clip.url } : {}),
        matches: matchesStmt.all(p.stage.sha256, null).map(m => ({
          id: m.id,
          fileName: m.file_name,
          relPath: m.rel_path,
          title: m.title,
          contentRev: m.content_rev,
          mediaKind: m.media_kind,
          mimeType: m.mime_type,
          width: m.width,
          height: m.height,
          fileSize: m.file_size,
          status: m.status,
          available: !!m.available,
          isTrashed: !!m.is_trashed,
        })),
      }
    })
  }

  async function renderDuplicatePreview(opId: string): Promise<DuplicatePreviewResult> {
    const fail = (reason: DuplicatePreviewReason): DuplicatePreviewResult => ({
      ok: false,
      kind: 'duplicate-preview',
      opId,
      reason,
    })
    if (!db.open || !UUID_RE.test(opId)) return fail('STALE')
    const row = byId.get(opId)
    if (!row || row.kind !== 'import' || row.state !== 'attention' || row.error_code !== DUPLICATE) {
      return fail('STALE')
    }
    let p: ImportPayload
    try {
      p = decodeImportPayload(row)
    } catch {
      return fail('STALE')
    }
    if (p.manualReview || p.final || p.last !== 'staged' || !p.stage || !p.probe) {
      return fail('STALE')
    }
    if (p.probe.mediaKind === 'video') return fail('VIDEO_NO_PREVIEW')
    if (!ALLOWED_THUMB_MIMES.has(p.probe.mimeType)) return fail('UNSUPPORTED_FORMAT')

    const stage = p.stage
    let buf: Buffer
    try {
      const file = safePath(root, p.temp)
      const lst = lstatSync(file, { bigint: true })
      if (!lst.isFile() || lst.isSymbolicLink()) return fail('FILE_UNAVAILABLE')
      const fd = openSync(file, 'r')
      try {
        const st = fstatSync(fd, { bigint: true })
        if (
          !st.isFile() ||
          st.size <= 0n ||
          st.size > BigInt(256 * 1024 * 1024) ||
          st.dev !== lst.dev ||
          st.ino !== lst.ino ||
          String(st.dev) !== stage.dev ||
          String(st.ino) !== stage.ino ||
          st.size !== BigInt(stage.size)
        ) {
          return fail('FILE_UNAVAILABLE')
        }
        checkInput(root, st)
        buf = readFileSync(fd)
      } finally {
        closeSync(fd)
      }
      if (buf.byteLength !== stage.size) return fail('FILE_UNAVAILABLE')
      const actualHash = createHash('sha256').update(buf).digest('hex')
      if (actualHash !== stage.sha256) return fail('FILE_UNAVAILABLE')
    } catch {
      return fail('FILE_UNAVAILABLE')
    }

    let rendered: Buffer
    try {
      const out = await renderRasterWebp(buf, 'sm')
      rendered = out.buffer
    } catch {
      return fail('DECODE_FAILED')
    }

    if (!db.open) return fail('STALE')
    const fresh = byId.get(opId)
    if (!fresh || fresh.kind !== 'import' || fresh.state !== 'attention' || fresh.error_code !== DUPLICATE) {
      return fail('STALE')
    }

    return {
      ok: true,
      kind: 'duplicate-preview',
      opId,
      sha256: stage.sha256,
      mime: 'image/webp',
      bytes: new Uint8Array(rendered),
    }
  }

  function cleanUnusedStage(p: ImportPayload): void {
    if (!p.stage || p.stagingCleaned || p.final || p.last !== 'staged') return
    try {
      if (safeUnlinkVerified(root, p.temp, p.stage, 'standalone')) {
        p.stagingCleaned = true
        updatePayloadStmt.run(JSON.stringify(p), Date.now(), p.opId)
      }
    } catch {
      // The decision is already durable. Retain anything whose identity is uncertain.
    }
  }

  function verifiedTarget(match: Match, hash: string) {
    if (!match.available || match.rel_path_ci !== pathKey(match.rel_path_raw) ||
        match.rel_path !== match.rel_path_raw.normalize('NFC') || match.rel_path_ci.split('/').includes('.photocrow')) {
      return false
    }
    const actual = checkObject(() => inspect(root, match.rel_path_raw))
    return !!actual && actual.sha256 === hash && actual.size === match.file_size &&
      (!match.file_identity || match.file_identity === `${actual.dev}:${actual.ino}`)
  }

  function exactInput(opId: string, assetId: string) {
    const row = byId.get(opId)
    if (!row || row.state !== 'attention' || row.error_code !== DUPLICATE) throw safeDomainError('CONFLICT_STALE')
    const p = decodeImportPayload(row)
    if (!p.stage || p.last !== 'staged' || p.manualReview || p.final || p.stagingCleaned ||
        !sameFile(checkObject(() => inspect(root, p.temp)), p.stage)) throw safeDomainError('FILE_UNAVAILABLE')
    const matches = matchesStmt.all(p.stage.sha256, null)
    const target = matches.find(m => m.id === assetId)
    if (!target?.file_identity || !verifiedTarget(target, p.stage.sha256)) throw safeDomainError('FILE_UNAVAILABLE')
    return { row, p, matches }
  }

  function resolveDuplicate(choice: DuplicateChoice): ClipStatus {
    const { opId, action, assetId } = choice
    const row = byId.get(opId)
    if (!row || row.kind !== 'import') throw safeDomainError('NOT_FOUND')
    if (row.state === 'done' || row.state === 'cancelled') return outcomeOf(row)
    const p = decodeImportPayload(row)
    if (row.state !== 'attention' || row.error_code !== DUPLICATE || p.manualReview ||
        !p.stage || p.last !== 'staged' || p.final) throw safeDomainError('CONFLICT_STALE')
    const hash = p.stage.sha256
    if (action === 'copy') {
      if (!sameFile(checkObject(() => inspect(root, p.temp)), p.stage)) throw safeDomainError('FILE_UNAVAILABLE')
      // Commit explicit consent before publication. Recovery may now finish this copy.
      requireValid(acceptCopyStmt.run(Date.now(), opId, DUPLICATE, row.payload_json).changes === 1)
      const pub = publishItemOnDisk(p, true)
      if (!pub.ok) markAttention(opId, pub.reason)
      else {
        p.last = 'published'
        updatePublishedStmt.run(JSON.stringify(p), Date.now(), opId)
        finishSingle(p)
      }
      return outcomeOf(byId.get(opId)!)
    }
    if (action !== 'add_source' && action !== 'open' && action !== 'skip') throw safeDomainError('CONFLICT_STALE')
    if (action === 'add_source' && !p.clip) throw safeDomainError('INVALID_URL')
    const target = action !== 'skip' && assetId ? matchesStmt.get(hash, assetId) : undefined
    if (action !== 'skip' && (!target || !verifiedTarget(target, hash))) throw safeDomainError('FILE_UNAVAILABLE')
    const now = Date.now()
    withTransaction(db, () => {
      if (target) {
        const fresh = matchesStmt.get(hash, target.id)
        if (!fresh?.available || fresh.content_rev !== target.content_rev ||
            fresh.file_identity !== target.file_identity || fresh.rel_path_raw !== target.rel_path_raw) {
          throw safeDomainError('CONFLICT_STALE')
        }
        if (action === 'add_source' && p.clip) {
          appendSource(target.id, p.clip.pageUrl || p.clip.url, p.clip, now)
          db.prepare('UPDATE assets SET modified_at = ? WHERE id = ?').run(now, target.id)
          syncAssetFts(db, [target.docid])
        }
      }
      const updated = db.prepare(`
        UPDATE file_ops SET state = ?, outcome = ?, result_asset_id = ?, error_code = NULL, updated_at = ?
        WHERE op_id = ? AND state = 'attention' AND error_code = ?
      `).run(action === 'add_source' ? 'done' : 'cancelled',
        action === 'add_source' ? 'source_added' : action === 'open' ? 'opened' : 'skipped',
        target?.id ?? null, now, opId, DUPLICATE)
      if (updated.changes !== 1) throw safeDomainError('CONFLICT_STALE')
    })
    cleanUnusedStage(p)
    return outcomeOf(byId.get(opId)!)
  }

  function occupied(rel: string, ownOpId = ''): boolean {
    const normalized = pathKey(rel)
    return !!takenStmt.get(normalized, normalized, ownOpId, normalized)
  }

  function countAttention(): number {
    return Number(countAttentionStmt.get() ?? 0)
  }

  function readSummary(opId: string): ImportItemSummary {
    const row = byId.get(opId)
    requireValid(row, 'Operation not found')
    return toSummary(row, decodeImportPayload(row))
  }

  function tryCleanVerifiedStaging(p: ImportPayload): boolean {
    if (p.stagingCleaned || !p.stage || !p.final || !p.target) return p.stagingCleaned
    try {
      // Never unlink staging unless the published original is verified intact on disk.
      if (!sameFile(inspect(root, p.target), p.final)) return false
      const linkCheck = p.method === 'link' ? 'hardlinked' : 'standalone'
      if (linkCheck === 'hardlinked' && !sameFile(p.stage, p.final)) return false
      if (linkCheck === 'standalone' && p.stage.ino === p.final.ino && p.stage.dev === p.final.dev) return false
      const cleaned = safeUnlinkVerified(root, p.temp, p.stage, linkCheck)
      if (cleaned) {
        p.stagingCleaned = true
        updatePayloadStmt.run(JSON.stringify(p), Date.now(), p.opId)
      }
      return cleaned
    } catch {
      return false
    }
  }

  function markAttention(opId: string, reason: string): ImportItemSummary {
    updateAttentionStmt.run(reason, Date.now(), opId)
    return readSummary(opId)
  }

  function reserveSingle(p: ImportPayload, extraDiskNames?: Set<string>): void {
    withTransaction(db, () => {
      const row = byId.get(p.opId)
      requireValid(row && (row.state === 'staged' || row.state === 'attention') &&
        row.error_code !== DUPLICATE && p.target && row.target_path_ci === pathKey(p.target) &&
        decodeImportPayload(row).last === 'staged', 'Reservation changed before retry')
      do {
        if (++p.suffix > 10_000) throw new Error('No available name')
        p.target = targetPath(p.month, p.sourceName, p.suffix)
      } while (occupied(p.target, p.opId) || extraDiskNames?.has(pathKey(p.target)))
      extraDiskNames?.add(pathKey(p.target))
      p.last = 'staged'
      p.final = null
      requireValid(updateStagedStmt.run(pathKey(p.target), JSON.stringify(p), Date.now(), p.opId).changes === 1,
        'Reservation changed before retry')
    })
  }

  function snapshotMonthNames(month: string): Set<string> {
    const dir = safePath(root, month)
    mkdirSync(dir, { recursive: true })
    const names = new Set<string>()
    for (const entry of readdirSync(dir)) {
      names.add(pathKey(`${month}/${entry}`))
    }
    return names
  }

  function verifiedPublicationStat(target: string, expected: FileProof) {
    return checkObject(() => {
      if (!sameFile(inspect(root, target), expected)) return null
      // The metadata used by the card must still belong to the hashed object.
      const st = lstatSync(safePath(root, target), { bigint: true, throwIfNoEntry: false })
      if (!st?.isFile() || String(st.dev) !== expected.dev || String(st.ino) !== expected.ino ||
          Number(st.size) !== expected.size) return null
      return st
    })
  }

  function publicationSlot(month: string, target: string) {
    return checkObject(() => {
      const current = lstatSync(safePath(root, target), { bigint: true, throwIfNoEntry: false })
      if (current && !current.isFile()) return null
      if (current) return { current, collision: true }
      const dir = safePath(root, month)
      mkdirSync(dir, { recursive: true })
      // Also guard against NFC/case collisions on non-normalizing filesystems.
      const key = pathKey(target)
      return { current, collision: readdirSync(safePath(root, month)).some(name => pathKey(`${month}/${name}`) === key) }
    })
  }

  function publishItemOnDisk(
    p: ImportPayload,
    isFresh: boolean,
    hook?: ImportHook,
  ): { ok: true } | { ok: false; reason: string } {
    if (!p.stage || !p.target) return { ok: false, reason: 'MISSING_STAGE_METADATA' }

    let fresh = isFresh
    for (;;) {
      if (!sameFile(checkObject(() => inspect(root, p.temp)), p.stage)) {
        return { ok: false, reason: 'STAGING_CHANGED' }
      }
      if (occupied(p.target, p.opId)) {
        return { ok: false, reason: 'RESERVATION_CONFLICT' }
      }
      const slot = publicationSlot(p.month, p.target)
      if (!slot) return { ok: false, reason: 'DESTINATION_CHANGED' }
      const { current } = slot
      if (current && !fresh) {
        // A copy receives a new object ID. Identical bytes alone cannot prove ownership
        // if the process died before recording 'published'.
        if (p.method === 'copy') {
          return { ok: false, reason: 'UNCONFIRMED_COPY' }
        }
        if (String(current.dev) === p.stage.dev && String(current.ino) === p.stage.ino) {
          p.final = checkObject(() => inspect(root, p.target!))
          break
        }
      }
      if (slot.collision) {
        reserveSingle(p)
        fresh = true
        continue
      }

      hook?.('before-publish', p.opId)
      try {
        p.final = publishExclusive(root, p.temp, p.target, p.method, pt => hook?.(pt, p.opId))
      } catch (error) {
        if (isObjectConflict(error)) return { ok: false, reason: 'PUBLICATION_PROOF_MISMATCH' }
        if (errorCodeOf(error) !== 'EEXIST') throw error
        reserveSingle(p)
        fresh = true
        continue
      }
      hook?.('after-publish', p.opId)
      break
    }

    if (!isPublication(p, p.final) || !sameFile(checkObject(() => inspect(root, p.target!)), p.final)) {
      return { ok: false, reason: 'PUBLICATION_PROOF_MISMATCH' }
    }
    return { ok: true }
  }

  function finishSingle(p: ImportPayload, hook?: ImportHook): ImportItemSummary {
    if (!p.target || !p.final || !p.probe) {
      return markAttention(p.opId, 'MISSING_PUBLICATION_PROOF')
    }
    const st = verifiedPublicationStat(p.target, p.final)
    if (!st) return markAttention(p.opId, 'DESTINATION_CHANGED')
    const now = Date.now()

    try {
      withTransaction(db, () => {
        const row = byId.get(p.opId)
        requireValid(
          row && row.state === 'published' && row.target_path_ci === pathKey(p.target!) && !occupied(p.target!, p.opId),
          'Reservation lost before commit',
        )
        const relNormalized = p.target!.normalize('NFC')
        const fileName = posix.basename(relNormalized)
        const { lastInsertRowid } = insertAssetStmt.run(
          row.asset_id,
          relNormalized,
          p.target!,
          pathKey(p.target!),
          fileName,
          p.probe!.ext,
          p.probe!.mediaKind,
          p.probe!.mimeType,
          p.final!.size,
          Number(st.mtimeMs),
          fileIdentity(st),
          p.probe!.width,
          p.probe!.height,
          p.final!.sha256,
          now,
          now,
          now,
          buildExtraJson(p.probe!),
        )
        indexImported(row.asset_id, lastInsertRowid, fileName, now, p)
        p.last = 'done'
        updateDoneStmt.run(JSON.stringify(p), now, p.opId)
      })
    } catch (error) {
      if (isConstraintError(error)) {
        return markAttention(p.opId, 'COMMIT_CONSTRAINT_CONFLICT')
      }
      throw error
    }

    hook?.('done', p.opId)
    tryCleanVerifiedStaging(p)
    return readSummary(p.opId)
  }

  function recover(hook?: ImportHook) {
    const rows = allImportOps.all()
    // Validate the entire import journal before performing any filesystem work.
    const decoded = rows.map(row => ({ row, payload: decodeImportPayload(row) }))

    let recovered = 0
    let attention = 0
    let interruptedPastes = 0

    for (const { row, payload: p } of decoded) {
      if (row.outcome === 'source_added' || row.outcome === 'opened' || row.outcome === 'skipped') {
        cleanUnusedStage(p)
        continue
      }
      if (row.state === 'planned' && p.sourceKind === 'clip') {
        updateCancelledStmt.run('CLIP_INTERRUPTED', Date.now(), p.opId)
        continue
      }
      if (row.state === 'planned' && (p.treePath || p.eagle)) {
        // The scan stamp was process-local. Never guess at a source on reopen
        // or remove an unverified part left by an interrupted tree copy.
        updateCancelledStmt.run('TREE_INTERRUPTED', Date.now(), p.opId)
        continue
      }
      // No stable source exists before staged. Never publish an unverified part or read the clipboard on reopen.
      if (row.state === 'planned' && p.sourceKind === 'clipboard') {
        updateCancelledStmt.run('PASTE_INTERRUPTED', Date.now(), p.opId)
        interruptedPastes++
        continue
      }
      if (row.state === 'done') {
        if (!p.stagingCleaned) tryCleanVerifiedStaging(p)
        continue
      }
      if (row.state === 'cancelled' || row.state === 'planned') {
        continue
      }
      if (row.state === 'attention') {
        attention++
        continue
      }
      if (row.state === 'staged') {
        const pub = publishItemOnDisk(p, false, hook)
        if (!pub.ok) {
          markAttention(p.opId, pub.reason)
          attention++
          continue
        }
        p.last = 'published'
        updatePublishedStmt.run(JSON.stringify(p), Date.now(), p.opId)
        hook?.('published', p.opId)
        const done = finishSingle(p, hook)
        if (done.outcome === 'imported') recovered++
        else if (done.outcome === 'attention') attention++
        continue
      }
      if (row.state === 'published') {
        const done = finishSingle(p, hook)
        if (done.outcome === 'imported') recovered++
        else if (done.outcome === 'attention') attention++
      }
    }

    return { recovered, attention, interruptedPastes }
  }

  function cancelAttention(opId: string): ImportItemSummary {
    if (byId.get(opId)?.error_code === DUPLICATE) {
      resolveDuplicate({ opId, action: 'skip' })
      return readSummary(opId)
    }
    withTransaction(db, () => {
      const row = byId.get(opId)
      requireValid(row && row.state === 'attention', 'Cancellation requires an attention operation')
      const p = decodeImportPayload(row)
      const now = Date.now()
      if (p.last === 'planned') {
        updateCancelledStmt.run(row.error_code, now, opId)
        return
      }
      requireValid(
        (p.last === 'staged' || p.last === 'published') && row.target_path_ci !== null && p.target !== null,
        'Cancellation requires an unresolved publication',
      )
      insertConflictStmt.run(
        uuid7(),
        row.error_code ?? 'Unresolved publication',
        JSON.stringify({ opId, paths: [row.target_path_ci], target: p.target }),
        now,
      )
      updateCancelledStmt.run(row.error_code, now, opId)
    })
    return readSummary(opId)
  }

  async function processChunk(
    chunk: ItemCtx[],
    hook?: ImportHook,
    onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void,
  ): Promise<void> {
    // Stage 1: planned transaction (BEGIN IMMEDIATE, per-item SAVEPOINT)
    const newlyPlanned: ItemCtx[] = []
    withTransaction(db, () => {
      for (let i = 0; i < chunk.length; i++) {
        const ctx = chunk[i]
        withSavepoint(db, `sp_plan_${i}`, () => {
          const prior = byId.get(ctx.opId)
          if (prior) {
            const p = decodeImportPayload(prior)
            requireValid(prior.pairing_id === (ctx.pairingId ?? null) &&
              p.fingerprint === ctx.fingerprint, 'Operation ID reused with different request')
            ctx.payload = p
            if (prior.state === 'done' || prior.state === 'cancelled' || prior.state === 'attention') {
              ctx.summary = toSummary(prior, p)
            } else if (prior.state === 'planned') {
              ctx.needsStage = true
            } else if (prior.state === 'staged') {
              ctx.needsPublish = true
              ctx.isFreshPublish = false
            } else if (prior.state === 'published') {
              ctx.needsFinish = true
            }
            return
          }
          const now = Date.now()
          const p: ImportPayload = {
            version: 1,
            eagle: ctx.eagle,
            treePath: ctx.treePath,
            stableTreeNames: ctx.treePath ? true : undefined,
            ...(ctx.targetFolderId !== undefined ? { targetFolderId: ctx.targetFolderId } : {}),
            ...(typeof ctx.source !== 'string' ? { sourceKind: 'clipboard' as const } : {}),
            ...(ctx.clip ? { sourceKind: 'clip' as const, clip: ctx.clip } : {}),
            fingerprint: ctx.fingerprint,
            opId: ctx.opId,
            sourceName: ctx.sourceName,
            month: ctx.month,
            method: ctx.method,
            attempt: 1,
            temp: tempPath(ctx.opId, 1),
            suffix: 0,
            target: null,
            last: 'planned',
            stage: null,
            final: null,
            probe: null,
            stagingCleaned: false,
          }
          insertOpStmt.run(ctx.opId, ctx.batchId, uuid7(), ctx.pairingId ?? null, JSON.stringify(p), now, now)
          ctx.payload = p
          ctx.needsStage = true
          newlyPlanned.push(ctx)
        })
      }
    })
    for (const ctx of newlyPlanned) hook?.('planned', ctx.opId)

    // Stage 2: only independent staging files may overlap. The reservation and
    // duplicate decisions below still use input order, never decoder finish order.
    async function stageOne(ctx: ItemCtx) {
      if (!ctx.needsStage || !ctx.payload) return
      const p = ctx.payload
      while (lstatSync(safePath(root, p.temp), { throwIfNoEntry: false })) {
        p.temp = tempPath(ctx.opId, ++p.attempt)
      }
      if (p.attempt > 1) {
        updatePayloadStmt.run(JSON.stringify(p), Date.now(), ctx.opId)
      }
      try {
        if ((p.treePath || p.eagle) && !ctx.treeStamp) {
          ctx.cancelError = 'SOURCE_CHANGED'
          return
        }
        if (typeof ctx.source === 'string') {
          let retry: HydrationRetry | undefined
          const trackMoveSource = !ctx.clip && !ctx.eagle && !ctx.treeStamp?.viewedSha256
          for (let attempt = 0; ; attempt++) {
            try {
              ctx.sourceStamp = undefined
              p.stage = stageExclusive(
                root,
                p.temp,
                ctx.source,
                pt => hook?.(pt, ctx.opId),
                ctx.treeStamp,
                retry,
                trackMoveSource ? info => { ctx.sourceStamp = info } : undefined,
              )
              break
            } catch (error) {
              if (!(error instanceof HydrationRetry) || attempt >= retryDelays.length || ctx.clip) throw error
              retry = error
              await waitRetry(retryDelays[attempt])
            }
          }
        } else {
          p.stage = stagePng(root, p.temp, ctx.source)
        }
        if (ctx.treeStamp?.viewedSha256 && p.stage.sha256 !== ctx.treeStamp.viewedSha256) {
          throw Object.assign(new Error('Viewed content changed'), { code: 'SOURCE_CHANGED' })
        }
        p.probe = await probeImage(safePath(root, p.temp))
        if (typeof ctx.source !== 'string' && p.probe.ext !== 'png') {
          throw Object.assign(new Error('Expected PNG'), { code: 'UNSUPPORTED_FORMAT' })
        }
        ctx.needsReserve = true
      } catch (error) {
        if (p.stage) {
          // Clean verified standalone staging copy of a rejected file to free disk space.
          safeUnlinkVerified(root, p.temp, p.stage, 'standalone')
        }
        const code = errorCodeOf(error)
        if (code === 'ENOSPC') {
          if (typeof ctx.source !== 'string' || ctx.clip) {
            try {
              updateCancelledStmt.run('ENOSPC', Date.now(), ctx.opId)
            } catch {
              // Keep original ENOSPC error.
            }
          }
          throw error
        }
        if (code && STAGE_FAILURE_CODES.has(code)) {
          ctx.cancelError = code
          return
        }
        const msg = error instanceof Error ? error.message : String(error)
        if (msg.includes('Source inside vault')) {
          ctx.cancelError = 'SOURCE_INSIDE_VAULT'
          return
        }
        if (msg.includes('File changed during read')) {
          ctx.cancelError = 'SOURCE_CHANGED'
          return
        }
        ctx.cancelError = 'STAGE_FAILED'
      }
    }

    let next = 0
    let failure: { cause: unknown } | undefined
    const stageNext = async () => {
      while (!failure && next < chunk.length) {
        try {
          await stageOne(chunk[next++])
        } catch (cause) {
          // Drain every outstanding probe before propagating a fatal error.
          failure ??= { cause }
        }
      }
    }
    const independent = new Set(chunk.map(ctx => ctx.opId)).size === chunk.length
    await Promise.all(Array.from({ length: independent ? Math.min(4, chunk.length) : 1 }, stageNext))
    if (failure) throw failure.cause

    // Snapshot existing month directory entries outside SQL transaction
    const monthNames = new Map<string, Set<string>>()
    for (const ctx of chunk) {
      if (!ctx.needsReserve || monthNames.has(ctx.month)) continue
      monthNames.set(ctx.month, snapshotMonthNames(ctx.month))
    }

    // Stage 3: staged + target path reservation transaction
    const newlyStaged: ItemCtx[] = []
    const stagedNeeded = chunk.some(ctx => ctx.cancelError || ctx.needsReserve)
    if (stagedNeeded) {
      // Earlier items in this group have not yet reached the assets table. Record
      // duplicate attention in the same commit as staged, before any disk publish.
      const stagedHashes = new Set<string>()
      // Hash outside the writer transaction. Never infer consent from a stale
      // entry, a second candidate or a pending publication in the same batch.
      const copies = new Map<string, Match>()
      if (readDuplicateRule(db) === 'copy') {
        for (const ctx of chunk) {
          const hash = ctx.payload?.stage?.sha256
          if (!ctx.needsReserve || !hash || ctx.keepCopies || copies.has(hash)) continue
          const matches = matchesStmt.all(hash, null)
          if (matches.length === 1 && matches[0].file_identity && verifiedTarget(matches[0], hash)) {
            copies.set(hash, matches[0])
          }
        }
      }
      withTransaction(db, () => {
        for (let i = 0; i < chunk.length; i++) {
          const ctx = chunk[i]
          if (ctx.cancelError) {
            withSavepoint(db, `sp_cancel_${i}`, () => {
              // runBatch reads the committed summary just as it does on replay.
              updateCancelledStmt.run(ctx.cancelError!, Date.now(), ctx.opId)
            })
            continue
          }
          if (!ctx.needsReserve || !ctx.payload) continue
          const p = ctx.payload
          const diskSet = monthNames.get(ctx.month)!
          try {
            withSavepoint(db, `sp_stage_${i}`, () => {
              do {
                if (++p.suffix > 10_000) throw new Error('No available name')
                p.target = targetPath(p.month, p.sourceName, p.suffix)
              } while (occupied(p.target, ctx.opId) || diskSet.has(pathKey(p.target)))
              diskSet.add(pathKey(p.target))
              p.last = 'staged'
              updateStagedStmt.run(pathKey(p.target), JSON.stringify(p), Date.now(), ctx.opId)
              const hash = p.stage!.sha256
              const checked = copies.get(hash)
              const current = checked && matchesStmt.all(hash, null)
              const automatic = checked && current?.length === 1 && current[0].available &&
                current[0].id === checked.id && current[0].content_rev === checked.content_rev &&
                current[0].file_identity === checked.file_identity && current[0].rel_path_raw === checked.rel_path_raw
              if (!ctx.keepCopies && (stagedHashes.has(hash) || (!automatic && existingHash.get(hash)))) {
                ctx.summary = markAttention(ctx.opId, DUPLICATE)
              }
              stagedHashes.add(hash)
            })
            if (ctx.summary) continue
            ctx.needsPublish = true
            ctx.isFreshPublish = true
            newlyStaged.push(ctx)
          } catch (error) {
            if (!isConstraintError(error)) throw error
            ctx.attentionReason = 'RESERVATION_CONFLICT'
          }
        }
      })
      for (const ctx of newlyStaged) hook?.('staged', ctx.opId)
    }

    // Stage 4: publish outside SQL transaction
    for (const ctx of chunk) {
      if (!ctx.needsPublish || !ctx.payload) continue
      const pub = publishItemOnDisk(ctx.payload, !!ctx.isFreshPublish, hook)
      if (pub.ok) {
        ctx.readyForPublishedTx = true
      } else {
        ctx.attentionReason = pub.reason
      }
    }

    // Stage 5: published (or attention) transaction
    const newlyPublished: ItemCtx[] = []
    if (chunk.some(ctx => ctx.readyForPublishedTx || ctx.attentionReason)) {
      withTransaction(db, () => {
        for (let i = 0; i < chunk.length; i++) {
          const ctx = chunk[i]
          if (ctx.attentionReason) {
            withSavepoint(db, `sp_attn_${i}`, () => {
              updateAttentionStmt.run(ctx.attentionReason!, Date.now(), ctx.opId)
              ctx.summary = {
                opId: ctx.opId,
                fileName: ctx.payload?.target
                  ? posix.basename(ctx.payload.target.normalize('NFC'))
                  : ctx.sourceName,
                outcome: 'attention',
                relPath: ctx.payload?.target ? ctx.payload.target.normalize('NFC') : undefined,
                errorCode: ctx.attentionReason,
              }
            })
            continue
          }
          if (!ctx.readyForPublishedTx || !ctx.payload) continue
          const p = ctx.payload
          withSavepoint(db, `sp_pub_${i}`, () => {
            p.last = 'published'
            updatePublishedStmt.run(JSON.stringify(p), Date.now(), ctx.opId)
          })
          ctx.needsFinish = true
          newlyPublished.push(ctx)
        }
      })
      for (const ctx of newlyPublished) hook?.('published', ctx.opId)
    }

    // Stage 6: re-verify final object outside SQL transaction
    const verifyFailed: ItemCtx[] = []
    for (const ctx of chunk) {
      if (!ctx.needsFinish || !ctx.payload) continue
      const p = ctx.payload
      if (!p.target || !p.final || !p.probe) {
        verifyFailed.push(ctx)
        ctx.attentionReason = 'MISSING_PUBLICATION_PROOF'
        ctx.needsFinish = false
        continue
      }
      const st = verifiedPublicationStat(p.target, p.final)
      if (!st) {
        verifyFailed.push(ctx)
        ctx.attentionReason = 'DESTINATION_CHANGED'
        ctx.needsFinish = false
        continue
      }
      ctx.finalStat = { mtimeMs: Number(st.mtimeMs), identity: fileIdentity(st) }
    }

    if (verifyFailed.length > 0) {
      withTransaction(db, () => {
        for (let i = 0; i < verifyFailed.length; i++) {
          const ctx = verifyFailed[i]
          withSavepoint(db, `sp_vfail_${i}`, () => {
            updateAttentionStmt.run(ctx.attentionReason!, Date.now(), ctx.opId)
            ctx.summary = {
              opId: ctx.opId,
              fileName: ctx.payload?.target
                ? posix.basename(ctx.payload.target.normalize('NFC'))
                : ctx.sourceName,
              outcome: 'attention',
              relPath: ctx.payload?.target ? ctx.payload.target.normalize('NFC') : undefined,
              errorCode: ctx.attentionReason,
            }
          })
        }
      })
    }

    // Stage 7: done transaction (assets + assets_fts + assets_trigram_fts + file_ops)
    const toFinish = chunk.filter(ctx => ctx.needsFinish && ctx.payload && ctx.finalStat)
    if (toFinish.length > 0) {
      const committed: Array<{ ctx: ItemCtx; summary: ImportItemSummary }> = []
      const deferredAttention: Array<{ ctx: ItemCtx; reason: string }> = []
      withTransaction(db, () => {
        for (let i = 0; i < toFinish.length; i++) {
          const ctx = toFinish[i]
          const p = ctx.payload!
          const fstat = ctx.finalStat!
          try {
            withSavepoint(db, `sp_done_${i}`, () => {
              const row = byId.get(ctx.opId)
              requireValid(
                row &&
                  row.state === 'published' &&
                  row.target_path_ci === pathKey(p.target!) &&
                  !occupied(p.target!, ctx.opId),
                'Reservation lost before commit',
              )
              const now = Date.now()
              const relNormalized = p.target!.normalize('NFC')
              const fileName = posix.basename(relNormalized)
              const { lastInsertRowid } = insertAssetStmt.run(
                row.asset_id,
                relNormalized,
                p.target!,
                pathKey(p.target!),
                fileName,
                p.probe!.ext,
                p.probe!.mediaKind,
                p.probe!.mimeType,
                p.final!.size,
                fstat.mtimeMs,
                fstat.identity,
                p.probe!.width,
                p.probe!.height,
                p.final!.sha256,
                now,
                now,
                now,
                buildExtraJson(p.probe!),
              )
              indexImported(row.asset_id, lastInsertRowid, fileName, now, p)
              p.last = 'done'
              updateDoneStmt.run(JSON.stringify(p), now, ctx.opId)
              committed.push({
                ctx,
                summary: {
                  opId: ctx.opId,
                  fileName,
                  outcome: 'imported',
                  assetId: row.asset_id,
                  relPath: relNormalized,
                },
              })
            })
          } catch (error) {
            if (!isConstraintError(error)) throw error
            deferredAttention.push({ ctx, reason: 'COMMIT_CONSTRAINT_CONFLICT' })
          }
        }
      })

      // Only report success after outer COMMIT succeeds!
      for (const { ctx, summary } of committed) {
        ctx.summary = summary
        hook?.('done', ctx.opId)
        if (ctx.payload) tryCleanVerifiedStaging(ctx.payload)
        if (
          onCommittedMoveSource &&
          ctx.sourceStamp &&
          ctx.payload?.final &&
          ctx.payload.target &&
          summary.outcome === 'imported' &&
          summary.assetId
        ) {
          onCommittedMoveSource({
            opId: ctx.opId,
            assetId: summary.assetId,
            sourcePath: ctx.sourceStamp.path,
            sourceDev: ctx.sourceStamp.dev,
            sourceIno: ctx.sourceStamp.ino,
            sourceSize: ctx.sourceStamp.size,
            sourceMtimeNs: ctx.sourceStamp.mtimeNs,
            sourceCtimeNs: ctx.sourceStamp.ctimeNs,
            sha256: ctx.payload.final.sha256,
            publishedRel: ctx.payload.target,
          })
        }
      }
      if (deferredAttention.length > 0) {
        withTransaction(db, () => {
          for (const { ctx, reason } of deferredAttention) {
            updateAttentionStmt.run(reason, Date.now(), ctx.opId)
            ctx.summary = {
              opId: ctx.opId,
              fileName: ctx.payload?.target
                ? posix.basename(ctx.payload.target.normalize('NFC'))
                : ctx.sourceName,
              outcome: 'attention',
              relPath: ctx.payload?.target ? ctx.payload.target.normalize('NFC') : undefined,
              errorCode: reason,
            }
          }
        })
      }
    }
  }

  function retryAttention(opId: string, hook?: ImportHook): ImportItemSummary {
    const row = byId.get(opId)
    requireValid(row && row.state === 'attention', 'Retry requires an attention operation')
    if (row.error_code === DUPLICATE) throw safeDomainError('CONFLICT_STALE')
    const p = decodeImportPayload(row)
    requireValid(!p.manualReview, 'Manual review required for restored operation')
    requireValid(p.last === 'staged' || p.last === 'published', 'Operation cannot be retried without staged data')
    const fromStage = p.last === 'staged'
    const originalSuffix = p.suffix
    if (fromStage) {
      requireValid(p.stage && p.target, 'Missing staged proof')
      const pub = publishItemOnDisk(p, false, hook)
      if (!pub.ok) {
        return markAttention(p.opId, pub.reason)
      }
    } else if (!p.target || !p.final || !verifiedPublicationStat(p.target, p.final)) {
      // Never requeue an unverified destination. finishSingle rechecks after
      // the journal transition, including when recovering an existing row.
      return markAttention(p.opId, 'DESTINATION_CHANGED')
    }
    // A collision durably changed both the reservation and its state to staged.
    // Compare against that exact intent and commit publication proof together
    // with the state. No crash can leave published paired with a staged payload.
    const moved = p.suffix !== originalSuffix
    const expected = moved ? JSON.stringify({ ...p, final: null }) : row.payload_json
    p.last = 'published'
    const requeued = retryPublishedStmt.run(
      JSON.stringify(p), Date.now(), p.opId, row.asset_id, moved ? 'staged' : 'attention',
      pathKey(p.target!), moved ? null : row.error_code, expected,
    )
    requireValid(requeued.changes === 1, 'Operation changed before retry')
    if (fromStage) hook?.('published', p.opId)
    return finishSingle(p, hook)
  }

  async function runBatch(
    batchId: string,
    sources: Array<{ opId: string; sourceName: string } & (
      { sourcePath: string; treePath?: string[]; treeStamp?: TreeStamp; targetFolderId?: string; eagle?: EagleMetadata } | { png: Uint8Array }
    )>,
    opts?: ImportEngineOptions & { onProgress?: (p: ImportBatchProgress) => void; shouldAbort?: () => boolean },
  ): Promise<ImportBatchResult> {
    const method: ImportMethod = opts?.method ?? 'link'
    const month = opts?.month ?? currentMonth()
    const hook = opts?.hook
    const onProgress = opts?.onProgress
    const shouldAbort = opts?.shouldAbort

    requireValid(MONTH_RE.test(month), 'Invalid month')
    requireValid(method === 'link' || method === 'copy', 'Invalid import method')

    let done = 0
    let failed = 0
    let attention = 0
    const items: ImportItemSummary[] = []

    // Eagle supports cancellation between individual assets, including long videos.
    const groupSize = sources.length && 'eagle' in sources[0] ? 1 : BATCH_GROUP_SIZE
    for (let offset = 0; offset < sources.length; offset += groupSize) {
      if (offset > 0) await setImmediate()
      if (shouldAbort?.()) break
      const chunk = sources.slice(offset, offset + groupSize).map((src, index): ItemCtx => {
        const source = 'png' in src ? src.png : src.sourcePath
        const treePath = 'treePath' in src ? src.treePath : undefined
        const targetFolderId = 'targetFolderId' in src ? src.targetFolderId : undefined
        const eagle = 'eagle' in src ? src.eagle : undefined
        requireValid(treePath === undefined || (typeof source === 'string' && isTreePath(treePath)))
        requireValid(
          targetFolderId === undefined ||
            (typeof source === 'string' && typeof targetFolderId === 'string' && UUID_RE.test(targetFolderId)),
        )
        return {
          index: offset + index,
          keepCopies: opts?.keepCopies === true && 'sourcePath' in src,
          opId: src.opId, batchId, source, sourceName: src.sourceName, month, method,
          treePath: treePath?.slice(),
          treeStamp: 'treeStamp' in src ? src.treeStamp : undefined,
          targetFolderId,
          eagle,
          fingerprint: computeFingerprint(src.opId, source, src.sourceName, month, method, treePath, targetFolderId, eagle),
        }
      })
      await processChunk(chunk, hook, opts?.onCommittedMoveSource)
      for (const ctx of chunk) {
        if (!ctx.summary) {
          ctx.summary = readSummary(ctx.opId)
        }
        if (ctx.summary.outcome === 'failed') failed++
        else if (ctx.summary.outcome === 'attention') attention++
        items.push(ctx.summary)
        done++
      }
      onProgress?.({
        batchId,
        phase: 'importing',
        total: sources.length,
        done,
        failed,
        attention,
      })
    }

    onProgress?.({
      batchId,
      phase: 'done',
      total: sources.length,
      done,
      failed,
      attention,
    })

    let imported = 0
    let skipped = 0
    let totalFailed = 0
    let totalAttention = 0
    for (const item of items) {
      if (item.outcome === 'imported') imported++
      else if (item.outcome === 'skipped') skipped++
      else if (item.outcome === 'attention') totalAttention++
      else totalFailed++
    }

    return {
      batchId,
      total: items.length,
      imported,
      skipped,
      failed: totalFailed,
      attention: totalAttention,
      items,
    }
  }

  async function runSingle(req: ImportRequest, hook?: ImportHook): Promise<ImportItemSummary> {
    const result = await runBatch(
      req.batchId,
      [{ opId: req.opId, sourcePath: req.sourcePath, sourceName: req.sourceName }],
      { method: req.method, month: req.month, hook },
    )
    return result.items[0]
  }

  return {
    occupied,
    clipStatus,
    importClip,
    listDuplicates,
    renderDuplicatePreview,
    resolveDuplicate,
    exactInput,
    cleanUnusedStage,
    recover,
    runSingle,
    runBatch,
    retryAttention,
    cancelAttention,
    countAttention,
  }
}
