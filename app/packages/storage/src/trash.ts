import {
  type BigIntStats,
  constants as fsConstants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { dirname, posix } from 'node:path'
import type Database from 'better-sqlite3'
import type {
  AttentionOpItem,
  MediaKind,
  PurgeAttentionAction,
  PurgeDispatchGrant,
  PurgePreview,
  PurgeResult,
  RestoreReturnedTrashResult,
  ReturnedTrashItem,
} from '@photo-crow/shared-types'
import {
  type FileProof,
  PENDING_TRASH_REL_RE,
  checkInput,
  fileIdentity,
  inspect,
  sameFile,
  uuid7,
} from './files'
import { safeDomainError, syncAssetFts } from './fts'
import { pathKey, safeName, safePath } from './path'
import { isProbeFormat, type ProbedImage } from './media-probe'
import type { TrashFields, UndoManager } from './undo'

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const SHA256_RE = /^[a-f0-9]{64}$/
const big = { bigint: true as const }
const bigOptional = { bigint: true as const, throwIfNoEntry: false as const }

type TrashSnapshot = {
  relPath: string
  contentRev: number
  fileIdentity: string | null
  fileSize: number
  fileMtimeMs: number
}

type PurgePayload = {
  version: 1
  originalRelPath: string
  fileName: string
  expectedSha256: string
  expectedSize?: number
  expectedIdentity?: string | null
  expectedContentRev?: number
  format?: Pick<ProbedImage, 'mediaKind' | 'mimeType' | 'ext'>
  pendingRel: string | null
  pendingProof?: FileProof | null
  restoredFromState?: string
  manualReview?: boolean
}

type AssetTrashRow = {
  docid: number
  id: string
  rel_path: string
  rel_path_raw: string
  rel_path_ci: string
  file_name: string
  file_size: number
  file_mtime_ms: number
  file_identity: string | null
  sha256: string
  content_rev: number
  status: 'ok' | 'missing'
  is_trashed: number
  trashed_at: number | null
  trash_sha256: string | null
  trash_snapshot_json: string | null
}

type FileOpRow = {
  op_id: string
  batch_id: string | null
  kind: 'import' | 'adopt' | 'purge'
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

type VerifiedPendingFile = {
  rel: string
  abs: string
  name: string
  proof: FileProof
  st: BigIntStats
}

export type TrashEngineOptions = {
  undo: UndoManager
  hook?: (point: string, opId?: string) => void
  onRestoredAsset?: (id: string, rev: number) => void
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

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter(id => typeof id === 'string' && id.length > 0)))
}

function sameStat(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

function parseSnapshot(raw: string | null): TrashSnapshot | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<TrashSnapshot>
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.relPath !== 'string' || !parsed.relPath) return null
    return {
      relPath: parsed.relPath,
      contentRev: typeof parsed.contentRev === 'number' && Number.isFinite(parsed.contentRev) ? parsed.contentRev : 1,
      fileIdentity: typeof parsed.fileIdentity === 'string' ? parsed.fileIdentity : null,
      fileSize: typeof parsed.fileSize === 'number' && Number.isFinite(parsed.fileSize) ? parsed.fileSize : -1,
      fileMtimeMs: typeof parsed.fileMtimeMs === 'number' && Number.isFinite(parsed.fileMtimeMs) ? parsed.fileMtimeMs : 0,
    }
  } catch {
    return null
  }
}

function parsePurgePayload(raw: string): PurgePayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PurgePayload>
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null
    if (
      typeof parsed.originalRelPath !== 'string' ||
      typeof parsed.fileName !== 'string' ||
      typeof parsed.expectedSha256 !== 'string' ||
      !SHA256_RE.test(parsed.expectedSha256)
    ) {
      return null
    }
    return {
      version: 1,
      originalRelPath: parsed.originalRelPath,
      fileName: parsed.fileName,
      expectedSha256: parsed.expectedSha256,
      expectedSize: typeof parsed.expectedSize === 'number' ? parsed.expectedSize : undefined,
      expectedIdentity:
        typeof parsed.expectedIdentity === 'string' || parsed.expectedIdentity === null
          ? parsed.expectedIdentity
          : undefined,
      expectedContentRev: typeof parsed.expectedContentRev === 'number' ? parsed.expectedContentRev : undefined,
      format: parsed.format && isProbeFormat(parsed.format.mediaKind, parsed.format.mimeType, parsed.format.ext)
        ? { mediaKind: parsed.format.mediaKind, mimeType: parsed.format.mimeType, ext: parsed.format.ext }
        : undefined,
      pendingRel: typeof parsed.pendingRel === 'string' ? parsed.pendingRel : null,
      pendingProof: parsed.pendingProof && typeof parsed.pendingProof === 'object' ? parsed.pendingProof : null,
      restoredFromState: typeof parsed.restoredFromState === 'string' ? parsed.restoredFromState : undefined,
      manualReview: parsed.manualReview === true ? true : undefined,
    }
  } catch {
    return null
  }
}

// A stale snapshot (for instance after replaying Undo/Redo across a move)
// must never authorize a lookup or deletion at the previous path.
function currentTrashSnapshot(row: AssetTrashRow): TrashSnapshot | null {
  const snapshot = parseSnapshot(row.trash_snapshot_json)
  if (!snapshot || snapshot.relPath !== row.rel_path_raw ||
      snapshot.contentRev !== row.content_rev || row.sha256 !== row.trash_sha256 ||
      pathKey(row.rel_path_raw) !== row.rel_path_ci ||
      row.rel_path_raw.normalize('NFC') !== row.rel_path ||
      row.rel_path_ci.split('/').includes('.photocrow')) return null
  return snapshot
}

function minimalPurgePayload(payload: PurgePayload): string {
  return JSON.stringify({
    version: 1,
    originalRelPath: payload.originalRelPath,
    fileName: payload.fileName,
    expectedSha256: payload.expectedSha256,
    format: payload.format,
    pendingRel: payload.pendingRel,
  })
}

function hasActiveOp(db: Database.Database, assetId: string): boolean {
  return !!db
    .prepare<[string], { op_id: string }>(
      "SELECT op_id FROM file_ops WHERE asset_id = ? AND state NOT IN ('done', 'cancelled') LIMIT 1",
    )
    .get(assetId)
}

function hasOpenConflict(db: Database.Database, assetId: string, relPathCi: string): boolean {
  return !!db
    .prepare<[string, string, string], { one: number }>(`
      SELECT 1 AS one FROM fs_conflicts c
      WHERE c.resolved_at IS NULL AND (
        EXISTS (
          SELECT 1 FROM json_each(c.candidates_json, '$.paths')
          WHERE json_type(c.candidates_json, '$.paths') = 'array'
            AND json_each.type = 'text'
            AND json_each.value = ?
        )
        OR EXISTS (
          SELECT 1 FROM json_each(c.candidates_json, '$.assetIds')
          WHERE json_type(c.candidates_json, '$.assetIds') = 'array'
            AND json_each.type = 'text'
            AND json_each.value = ?
        )
        OR (
          json_type(c.candidates_json, '$.assetId') = 'text'
          AND json_extract(c.candidates_json, '$.assetId') = ?
        )
      )
      LIMIT 1
    `)
    .get(relPathCi, assetId, assetId)
}

function listPendingEntries(root: string, opId: string): { dirRel: string; entries: string[] } | null {
  if (!UUID_RE.test(opId)) return null
  const dirRel = `.photocrow/pending-trash/${opId}`
  let dirAbs: string
  try {
    dirAbs = safePath(root, dirRel)
  } catch {
    return null
  }
  const dirSt = lstatSync(dirAbs, bigOptional)
  if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) return null
  try {
    return { dirRel, entries: readdirSync(dirAbs) }
  } catch {
    return null
  }
}

function inspectPendingEntry(
  root: string,
  rel: string,
  expectedSha256: string,
  expectedSize?: number,
): VerifiedPendingFile | null {
  if (!PENDING_TRASH_REL_RE.test(rel)) return null
  try {
    const abs = safePath(root, rel)
    const st = lstatSync(abs, bigOptional)
    if (!st || !st.isFile() || st.isSymbolicLink()) return null
    checkInput(root, st)
    const proof = inspect(root, rel)
    if (!proof) return null
    if (proof.sha256 !== expectedSha256) return null
    if (expectedSize !== undefined && expectedSize >= 0 && proof.size !== expectedSize) return null
    return { rel, abs, name: posix.basename(rel), proof, st }
  } catch {
    return null
  }
}

// A crash between rename and the staged commit leaves only the pre-move identity.
// A matching hash alone can identify a return candidate, never authorize a retry.
function matchesPlannedMove(payload: PurgePayload, file: VerifiedPendingFile): boolean {
  return (
    file.name === safeName(payload.fileName, 1) &&
    payload.expectedIdentity === `${file.proof.dev}:${file.proof.ino}`
  )
}

// Strict check for retry_dispatch: requires the exact recorded file identity and no sibling copies (ERR-036).
function findStrictRetryPendingFile(
  root: string,
  opId: string,
  payload: PurgePayload,
): VerifiedPendingFile | null {
  if (
    !payload.pendingRel ||
    !payload.pendingProof ||
    !PENDING_TRASH_REL_RE.test(payload.pendingRel) ||
    payload.pendingRel.split('/')[2] !== opId
  ) {
    return null
  }
  const listed = listPendingEntries(root, opId)
  if (!listed || listed.entries.length !== 1) return null
  const expectedName = posix.basename(payload.pendingRel)
  if (listed.entries[0] !== expectedName) return null
  const found = inspectPendingEntry(root, payload.pendingRel, payload.expectedSha256, payload.expectedSize)
  if (!found || !sameFile(found.proof, payload.pendingProof)) return null
  // Older versions could save proof for a different file during planned recovery.
  // A second interruption during dispatch can replace restoredFromState.
  if ((payload.expectedIdentity != null || payload.restoredFromState === 'planned') &&
      !matchesPlannedMove(payload, found)) return null
  return found
}

function findExactOrReturnedPendingFile(
  root: string,
  opId: string,
  payload: PurgePayload,
  requireExactProof: boolean,
): VerifiedPendingFile | null {
  const listed = listPendingEntries(root, opId)
  if (!listed || listed.entries.length === 0) return null

  if (
    payload.pendingRel &&
    PENDING_TRASH_REL_RE.test(payload.pendingRel) &&
    payload.pendingRel.split('/')[2] === opId
  ) {
    const exact = inspectPendingEntry(root, payload.pendingRel, payload.expectedSha256, payload.expectedSize)
    if (exact && (!requireExactProof || (payload.pendingProof && sameFile(exact.proof, payload.pendingProof)))) {
      return exact
    }
  }
  if (requireExactProof) return null

  const matches: VerifiedPendingFile[] = []
  for (const name of listed.entries) {
    const found = inspectPendingEntry(root, `${listed.dirRel}/${name}`, payload.expectedSha256, payload.expectedSize)
    if (found) matches.push(found)
  }
  return matches.length === 1 ? matches[0] : null
}

function canRebindReturnedAsset(
  asset: { sha256: string; content_rev: number; status: string; is_trashed: number; rel_path_raw: string } | undefined,
  payload: PurgePayload,
  opState: FileOpRow['state'],
): boolean {
  if (!asset) return false
  if (asset.sha256 !== payload.expectedSha256) return false
  if (payload.expectedContentRev !== undefined && asset.content_rev !== payload.expectedContentRev) return false
  return (
    asset.status === 'missing' ||
    (opState === 'attention' && asset.is_trashed === 1 && asset.rel_path_raw === payload.originalRelPath)
  )
}

function inferMediaMeta(fileName: string): { ext: string; mimeType: string; mediaKind: MediaKind } {
  const rawExt = posix.extname(fileName).toLowerCase()
  switch (rawExt) {
    case '.png':
      return { ext: 'png', mimeType: 'image/png', mediaKind: 'image' }
    case '.jpg':
    case '.jpeg':
      return { ext: 'jpg', mimeType: 'image/jpeg', mediaKind: 'image' }
    case '.webp':
      return { ext: 'webp', mimeType: 'image/webp', mediaKind: 'image' }
    case '.gif':
      return { ext: 'gif', mimeType: 'image/gif', mediaKind: 'animation' }
    case '.svg':
      return { ext: 'svg', mimeType: 'image/svg+xml', mediaKind: 'image' }
    case '.tif':
    case '.tiff':
      return { ext: 'tiff', mimeType: 'image/tiff', mediaKind: 'image' }
    case '.avif':
      return { ext: 'avif', mimeType: 'image/avif', mediaKind: 'image' }
    case '.webm':
      return { ext: 'webm', mimeType: 'video/webm', mediaKind: 'video' }
    case '.mov':
      return { ext: 'mov', mimeType: 'video/quicktime', mediaKind: 'video' }
    case '.mp4':
      return { ext: 'mp4', mimeType: 'video/mp4', mediaKind: 'video' }
    default: {
      const cleaned = rawExt.startsWith('.') ? rawExt.slice(1) : rawExt
      return { ext: cleaned || 'bin', mimeType: 'application/octet-stream', mediaKind: 'image' }
    }
  }
}

function isErrno(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === code
}

function moveFileWithoutOverwrite(
  root: string,
  db: Database.Database,
  srcRel: string,
  originalRelPath: string,
  expectedSha256: string,
  expectedSize?: number,
  excludeAssetId?: string,
): { restoredRel: string; usedFallbackName: boolean; proof: FileProof; st: BigIntStats } {
  const normalizedOrig = originalRelPath.replace(/\\/g, '/')
  const lastSlash = normalizedOrig.lastIndexOf('/')
  const dir = lastSlash >= 0 ? normalizedOrig.slice(0, lastSlash) : ''
  const rawName = lastSlash >= 0 ? normalizedOrig.slice(lastSlash + 1) : normalizedOrig

  const srcAbs = safePath(root, srcRel)
  const srcSt = lstatSync(srcAbs, bigOptional)
  if (!srcSt || !srcSt.isFile() || srcSt.isSymbolicLink()) {
    throw safeDomainError('FILE_UNAVAILABLE')
  }
  checkInput(root, srcSt)
  const srcProof = inspect(root, srcRel)
  if (
    !srcProof ||
    srcProof.sha256 !== expectedSha256 ||
    (expectedSize !== undefined && expectedSize >= 0 && srcProof.size !== expectedSize)
  ) {
    throw safeDomainError('FILE_UNAVAILABLE')
  }

  const assetTakenByPathStmt = db.prepare<[string], { id: string }>(
    "SELECT id FROM assets WHERE status = 'ok' AND rel_path_ci = ? LIMIT 1",
  )
  const assetTakenByOtherStmt = db.prepare<[string, string], { id: string }>(
    "SELECT id FROM assets WHERE status = 'ok' AND rel_path_ci = ? AND id <> ? LIMIT 1",
  )
  const opTakenStmt = db.prepare<[string], { op_id: string }>(
    "SELECT op_id FROM file_ops WHERE target_path_ci = ? AND state NOT IN ('done', 'cancelled') LIMIT 1",
  )

  for (let n = 1; n <= 10_000; n++) {
    let candidateName = n === 1 ? rawName : safeName(rawName, n)
    let candidateRel = dir ? `${dir}/${candidateName}` : candidateName
    let destAbs: string
    try {
      destAbs = safePath(root, candidateRel)
    } catch {
      if (n === 1) {
        candidateName = safeName(rawName, 1)
        candidateRel = dir ? `${dir}/${candidateName}` : candidateName
        destAbs = safePath(root, candidateRel)
      } else {
        throw safeDomainError('FILE_UNAVAILABLE')
      }
    }

    const candidateCi = pathKey(candidateRel)
    const takenByAsset = excludeAssetId
      ? assetTakenByOtherStmt.get(candidateCi, excludeAssetId)
      : assetTakenByPathStmt.get(candidateCi)
    if (takenByAsset || opTakenStmt.get(candidateCi)) continue
    if (lstatSync(destAbs, bigOptional)) continue

    mkdirSync(dirname(destAbs), { recursive: true })
    const srcRecheck = lstatSync(srcAbs, bigOptional)
    if (!srcRecheck || !srcRecheck.isFile() || srcRecheck.isSymbolicLink() || !sameStat(srcSt, srcRecheck)) {
      throw safeDomainError('FILE_UNAVAILABLE')
    }

    let linked = false
    try {
      linkSync(srcAbs, destAbs)
      linked = true
    } catch (error) {
      if (isErrno(error, 'EEXIST')) continue
      if (isErrno(error, 'EXDEV') || isErrno(error, 'EPERM') || isErrno(error, 'ENOTSUP')) {
        try {
          copyFileSync(srcAbs, destAbs, fsConstants.COPYFILE_EXCL)
        } catch (copyError) {
          if (isErrno(copyError, 'EEXIST')) continue
          throw copyError
        }
      } else {
        throw error
      }
    }

    const destProof = inspect(root, candidateRel)
    if (!destProof || destProof.sha256 !== srcProof.sha256 || destProof.size !== srcProof.size) {
      if (linked) {
        try {
          unlinkSync(destAbs)
        } catch {
          // Leave untouched if unlink fails
        }
      }
      throw safeDomainError('FILE_UNAVAILABLE')
    }

    const finalSrcCheck = lstatSync(srcAbs, bigOptional)
    const srcStillMatches =
      !!finalSrcCheck &&
      finalSrcCheck.isFile() &&
      !finalSrcCheck.isSymbolicLink() &&
      finalSrcCheck.dev === srcSt.dev &&
      finalSrcCheck.ino === srcSt.ino &&
      finalSrcCheck.size === srcSt.size &&
      finalSrcCheck.mtimeNs === srcSt.mtimeNs &&
      (linked ? finalSrcCheck.nlink >= 2n : finalSrcCheck.ctimeNs === srcSt.ctimeNs)
    if (srcStillMatches) {
      unlinkSync(srcAbs)
    }
    try {
      rmdirSync(dirname(srcAbs))
    } catch {
      // Directory may still hold other files or be locked; ignore
    }

    const destSt = lstatSync(destAbs, big)
    return {
      restoredRel: candidateRel,
      usedFallbackName: n > 1 || candidateRel !== normalizedOrig,
      proof: destProof,
      st: destSt,
    }
  }

  throw safeDomainError('FILE_UNAVAILABLE')
}

export function createTrashEngine(root: string, db: Database.Database, opts: TrashEngineOptions) {
  function markAttention(opId: string, errorCode: string, payload?: PurgePayload): void {
    const now = Date.now()
    if (payload) {
      db.prepare(
        "UPDATE file_ops SET state = 'attention', error_code = ?, payload_json = ?, updated_at = ? WHERE op_id = ?",
      ).run(errorCode, JSON.stringify(payload), now, opId)
    } else {
      db.prepare(
        "UPDATE file_ops SET state = 'attention', error_code = ?, updated_at = ? WHERE op_id = ?",
      ).run(errorCode, now, opId)
    }
  }

  function trashAssets(assetIds: string[], undoGroupId?: string): void {
    const ids = uniqueIds(assetIds)
    if (ids.length === 0) return
    const now = Date.now()
    const changes: Array<{ assetId: string; before: TrashFields; after: TrashFields }> = []

    withTransaction(db, () => {
      const selectStmt = db.prepare<[string], AssetTrashRow>(`
        SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, file_size,
               file_mtime_ms, file_identity, sha256, content_rev, status,
               is_trashed, trashed_at, trash_sha256, trash_snapshot_json
        FROM assets WHERE id = ?
      `)
      const updateStmt = db.prepare(`
        UPDATE assets
        SET is_trashed = 1, trashed_at = ?, trash_sha256 = ?, trash_snapshot_json = ?, modified_at = ?
        WHERE id = ?
      `)
      for (const id of ids) {
        const row = selectStmt.get(id)
        if (!row || row.is_trashed === 1) continue
        const snapshot: TrashSnapshot = {
          relPath: row.rel_path_raw,
          contentRev: row.content_rev,
          fileIdentity: row.file_identity,
          fileSize: row.file_size,
          fileMtimeMs: row.file_mtime_ms,
        }
        const snapshotJson = JSON.stringify(snapshot)
        updateStmt.run(now, row.sha256, snapshotJson, now, row.id)
        changes.push({
          assetId: row.id,
          before: { isTrashed: 0, trashedAt: null, trashSha256: null, trashSnapshotJson: null },
          after: {
            isTrashed: 1,
            trashedAt: now,
            trashSha256: row.sha256,
            trashSnapshotJson: snapshotJson,
          },
        })
      }
    })

    if (changes.length > 0 && !opts.undo.isReplaying()) {
      opts.undo.push({
        kind: 'trash',
        label: changes.length === 1 ? 'Move to trash' : `Move ${changes.length} items to trash`,
        ...(undoGroupId ? { groupId: undoGroupId } : {}),
        changes,
      })
    }
  }

  function restoreAssets(assetIds: string[], undoGroupId?: string): void {
    const ids = uniqueIds(assetIds)
    if (ids.length === 0) return

    for (const id of ids) {
      if (hasActiveOp(db, id)) {
        throw safeDomainError('HAS_ACTIVE_OP')
      }
    }

    const now = Date.now()
    const changes: Array<{ assetId: string; before: TrashFields; after: TrashFields }> = []

    withTransaction(db, () => {
      const selectStmt = db.prepare<[string], AssetTrashRow>(`
        SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, file_size,
               file_mtime_ms, file_identity, sha256, content_rev, status,
               is_trashed, trashed_at, trash_sha256, trash_snapshot_json
        FROM assets WHERE id = ?
      `)
      const updateStmt = db.prepare(`
        UPDATE assets
        SET is_trashed = 0, trashed_at = NULL, trash_sha256 = NULL, trash_snapshot_json = NULL, modified_at = ?
        WHERE id = ?
      `)
      for (const id of ids) {
        if (hasActiveOp(db, id)) {
          throw safeDomainError('HAS_ACTIVE_OP')
        }
        const row = selectStmt.get(id)
        if (!row || row.is_trashed === 0) continue
        updateStmt.run(now, row.id)
        changes.push({
          assetId: row.id,
          before: {
            isTrashed: row.is_trashed,
            trashedAt: row.trashed_at,
            trashSha256: row.trash_sha256,
            trashSnapshotJson: row.trash_snapshot_json,
          },
          after: { isTrashed: 0, trashedAt: null, trashSha256: null, trashSnapshotJson: null },
        })
      }
    })

    if (changes.length > 0 && !opts.undo.isReplaying()) {
      opts.undo.push({
        kind: 'trash',
        label: changes.length === 1 ? 'Restore from trash' : `Restore ${changes.length} items from trash`,
        ...(undoGroupId ? { groupId: undoGroupId } : {}),
        changes,
      })
    }
  }

  function previewPurge(assetIds?: string[]): PurgePreview {
    let rows: AssetTrashRow[]
    if (assetIds && assetIds.length > 0) {
      const ids = uniqueIds(assetIds)
      const selectStmt = db.prepare<[string], AssetTrashRow>(`
        SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, file_size,
               file_mtime_ms, file_identity, sha256, content_rev, status,
               is_trashed, trashed_at, trash_sha256, trash_snapshot_json
        FROM assets WHERE id = ? AND is_trashed = 1
      `)
      rows = []
      for (const id of ids) {
        const row = selectStmt.get(id)
        if (row) rows.push(row)
      }
    } else {
      rows = db
        .prepare<[], AssetTrashRow>(`
          SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, file_size,
                 file_mtime_ms, file_identity, sha256, content_rev, status,
                 is_trashed, trashed_at, trash_sha256, trash_snapshot_json
          FROM assets WHERE is_trashed = 1
          ORDER BY added_at DESC, docid DESC
        `)
        .all()
    }

    const okIds: string[] = []
    const missingIds: string[] = []
    const missingItems: Array<{ id: string; fileName: string; relPath: string }> = []
    let blockedCount = 0
    let totalBytes = 0

    for (const row of rows) {
      if (hasActiveOp(db, row.id) || hasOpenConflict(db, row.id, row.rel_path_ci) ||
          (row.status === 'ok' && !currentTrashSnapshot(row))) {
        blockedCount++
        continue
      }
      if (row.status === 'ok') {
        okIds.push(row.id)
        totalBytes += row.file_size
      } else {
        missingIds.push(row.id)
        missingItems.push({ id: row.id, fileName: row.file_name, relPath: row.rel_path })
      }
    }

    return {
      totalCount: okIds.length + missingIds.length + blockedCount,
      okCount: okIds.length,
      missingCount: missingIds.length,
      blockedCount,
      totalBytes,
      okIds,
      missingIds,
      missingItems,
    }
  }

  function purgeMissingAssets(assetIds: string[]): PurgeResult {
    const ids = uniqueIds(assetIds)
    const purgedIds: string[] = []
    let skipped = 0

    withTransaction(db, () => {
      const selectStmt = db.prepare<[string], { docid: number; id: string; rel_path_ci: string; is_trashed: number; status: string }>(
        'SELECT docid, id, rel_path_ci, is_trashed, status FROM assets WHERE id = ?',
      )
      const deleteFts = db.prepare('DELETE FROM assets_fts WHERE rowid = ?')
      const deleteTri = db.prepare('DELETE FROM assets_trigram_fts WHERE rowid = ?')
      const deleteAsset = db.prepare('DELETE FROM assets WHERE id = ?')

      for (const id of ids) {
        const row = selectStmt.get(id)
        if (
          !row ||
          row.is_trashed !== 1 ||
          row.status !== 'missing' ||
          hasActiveOp(db, id) ||
          hasOpenConflict(db, id, row.rel_path_ci)
        ) {
          skipped++
          continue
        }
        deleteFts.run(row.docid)
        deleteTri.run(row.docid)
        deleteAsset.run(row.id)
        purgedIds.push(row.id)
      }
    })

    if (purgedIds.length > 0) {
      opts.undo.pruneAssets(purgedIds)
    }

    return {
      purged: purgedIds.length,
      attention: 0,
      skipped,
      failed: 0,
      purgedIds,
      errors: [],
    }
  }

  function stagePurge(
    assetIds: string[],
    hook?: (point: string, opId?: string) => void,
  ): PurgeDispatchGrant[] {
    const effectiveHook = hook ?? opts.hook
    const ids = uniqueIds(assetIds)
    const grants: PurgeDispatchGrant[] = []

    const selectAsset = db.prepare<[string], AssetTrashRow & NonNullable<PurgePayload['format']>>(`
      SELECT media_kind AS mediaKind, mime_type AS mimeType, ext,
             docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, file_size,
             file_mtime_ms, file_identity, sha256, content_rev, status,
             is_trashed, trashed_at, trash_sha256, trash_snapshot_json
      FROM assets WHERE id = ?
    `)
    const insertOp = db.prepare(`
      INSERT INTO file_ops(
        op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
        pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
      ) VALUES (?, NULL, 'purge', ?, 'planned', NULL, NULL, NULL, ?, ?, NULL, ?, ?)
    `)

    for (const assetId of ids) {
      const row = selectAsset.get(assetId)
      if (!row || row.is_trashed !== 1 || row.status !== 'ok') continue
      if (!row.trash_sha256 || !SHA256_RE.test(row.trash_sha256)) continue
      if (hasActiveOp(db, row.id) || hasOpenConflict(db, row.id, row.rel_path_ci)) continue

      const snapshot = currentTrashSnapshot(row)
      if (!snapshot) continue
      const originalRelPath = row.rel_path_raw
      const expectedSize = snapshot.fileSize >= 0 ? snapshot.fileSize : row.file_size
      const expectedIdentity = snapshot.fileIdentity ?? row.file_identity
      const expectedContentRev = snapshot.contentRev

      const opId = uuid7()
      const now = Date.now()
      const payload: PurgePayload = {
        version: 1,
        originalRelPath,
        fileName: row.file_name,
        expectedSha256: row.trash_sha256,
        expectedSize,
        expectedIdentity,
        expectedContentRev,
        format: { mediaKind: row.mediaKind, mimeType: row.mimeType, ext: row.ext },
        pendingRel: null,
      }

      try {
        insertOp.run(opId, row.id, row.rel_path_ci, JSON.stringify(payload), now, now)
      } catch {
        // Unique constraint violation on uq_op_asset or uq_op_target
        continue
      }

      // Verify current file on disk matches snapshot before moving.
      let srcAbs: string
      let beforeSt: BigIntStats | undefined
      let proof: FileProof | null = null
      try {
        srcAbs = safePath(root, originalRelPath)
        beforeSt = lstatSync(srcAbs, bigOptional)
        if (!beforeSt || !beforeSt.isFile() || beforeSt.isSymbolicLink()) {
          markAttention(opId, 'TRASH_FILE_REPLACED')
          continue
        }
        checkInput(root, beforeSt)
        proof = inspect(root, originalRelPath)
      } catch {
        markAttention(opId, 'TRASH_FILE_REPLACED')
        continue
      }

      if (
        !proof ||
        proof.sha256 !== payload.expectedSha256 ||
        proof.size !== expectedSize ||
        (expectedIdentity !== null && expectedIdentity !== undefined && fileIdentity(beforeSt) !== expectedIdentity)
      ) {
        markAttention(opId, 'TRASH_FILE_REPLACED')
        continue
      }

      effectiveHook?.('before-pending-move', opId)

      // Re-check right before renameSync to defend against swap between check and move.
      let recheckSt: BigIntStats | undefined
      try {
        recheckSt = lstatSync(srcAbs, bigOptional)
        if (!recheckSt || !recheckSt.isFile() || recheckSt.isSymbolicLink() || !sameStat(beforeSt, recheckSt)) {
          markAttention(opId, 'TRASH_FILE_REPLACED')
          continue
        }
        checkInput(root, recheckSt)
      } catch {
        markAttention(opId, 'TRASH_FILE_REPLACED')
        continue
      }

      const pendingFileName = safeName(row.file_name, 1)
      const pendingDirRel = `.photocrow/pending-trash/${opId}`
      const pendingRel = `${pendingDirRel}/${pendingFileName}`
      if (!PENDING_TRASH_REL_RE.test(pendingRel)) {
        markAttention(opId, 'TRASH_MOVE_FAILED')
        continue
      }

      let pendingDirAbs: string
      let pendingAbs: string
      try {
        pendingDirAbs = safePath(root, pendingDirRel)
        mkdirSync(pendingDirAbs, { recursive: true })
        pendingAbs = safePath(root, pendingRel)
        if (lstatSync(pendingAbs, bigOptional)) {
          markAttention(opId, 'TRASH_MOVE_FAILED')
          continue
        }
        if (recheckSt.dev !== lstatSync(pendingDirAbs, big).dev) {
          markAttention(opId, 'TRASH_MOVE_FAILED')
          continue
        }
        renameSync(srcAbs, pendingAbs)
      } catch {
        markAttention(opId, 'TRASH_MOVE_FAILED')
        continue
      }

      // Verify moved file in pending-trash/<op_id>/.
      let movedProof: FileProof | null = null
      try {
        movedProof = inspect(root, pendingRel)
      } catch {
        movedProof = null
      }
      payload.pendingRel = pendingRel
      if (
        !movedProof ||
        movedProof.sha256 !== payload.expectedSha256 ||
        movedProof.size !== expectedSize ||
        (expectedIdentity !== null &&
          expectedIdentity !== undefined &&
          `${movedProof.dev}:${movedProof.ino}` !== expectedIdentity)
      ) {
        markAttention(opId, 'MOVED_PROOF_MISMATCH', payload)
        continue
      }

      payload.pendingProof = movedProof
      db.prepare(
        "UPDATE file_ops SET state = 'staged', payload_json = ?, updated_at = ? WHERE op_id = ?",
      ).run(JSON.stringify(payload), Date.now(), opId)

      effectiveHook?.('after-pending-move', opId)

      db.prepare(
        "UPDATE file_ops SET state = 'dispatching', updated_at = ? WHERE op_id = ?",
      ).run(Date.now(), opId)

      effectiveHook?.('dispatching', opId)

      grants.push({
        opId,
        assetId: row.id,
        pendingRel,
        dev: movedProof.dev,
        ino: movedProof.ino,
        size: movedProof.size,
        sha256: movedProof.sha256,
      })
    }

    return grants
  }

  function completePurgeDispatch(opId: string, ok: boolean): PurgeResult {
    const op = db
      .prepare<[string], FileOpRow>(
        "SELECT * FROM file_ops WHERE op_id = ? AND kind = 'purge' AND state = 'dispatching'",
      )
      .get(opId)
    if (!op) {
      return { purged: 0, attention: 0, skipped: 1, failed: 0, purgedIds: [], errors: [] }
    }
    const payload = parsePurgePayload(op.payload_json)
    if (!payload) {
      markAttention(opId, 'TRASH_DISPATCH_FAILED')
      return {
        purged: 0,
        attention: 1,
        skipped: 0,
        failed: 0,
        purgedIds: [],
        errors: [{ assetId: op.asset_id, errorCode: 'TRASH_DISPATCH_FAILED' }],
      }
    }

    if (!ok) {
      markAttention(opId, 'TRASH_DISPATCH_FAILED', payload)
      return {
        purged: 0,
        attention: 1,
        skipped: 0,
        failed: 0,
        purgedIds: [],
        errors: [{ assetId: op.asset_id, errorCode: 'TRASH_DISPATCH_FAILED' }],
      }
    }

    // Confirm pendingRel is actually gone before deleting card.
    if (!payload.pendingRel || !PENDING_TRASH_REL_RE.test(payload.pendingRel)) {
      markAttention(opId, 'TRASH_STILL_PRESENT', payload)
      return {
        purged: 0,
        attention: 1,
        skipped: 0,
        failed: 0,
        purgedIds: [],
        errors: [{ assetId: op.asset_id, errorCode: 'TRASH_STILL_PRESENT' }],
      }
    }

    let stillPresent = false
    try {
      stillPresent = !!lstatSync(safePath(root, payload.pendingRel), bigOptional)
    } catch {
      stillPresent = true
    }
    if (stillPresent) {
      markAttention(opId, 'TRASH_STILL_PRESENT', payload)
      return {
        purged: 0,
        attention: 1,
        skipped: 0,
        failed: 0,
        purgedIds: [],
        errors: [{ assetId: op.asset_id, errorCode: 'TRASH_STILL_PRESENT' }],
      }
    }

    const now = Date.now()
    withTransaction(db, () => {
      const asset = db
        .prepare<[string], { docid: number }>('SELECT docid FROM assets WHERE id = ?')
        .get(op.asset_id)
      if (asset) {
        db.prepare('DELETE FROM assets_fts WHERE rowid = ?').run(asset.docid)
        db.prepare('DELETE FROM assets_trigram_fts WHERE rowid = ?').run(asset.docid)
        db.prepare('DELETE FROM assets WHERE id = ?').run(op.asset_id)
      }
      db.prepare(`
        UPDATE file_ops
        SET state = 'done', outcome = 'purged', target_path_ci = NULL,
            payload_json = ?, error_code = NULL, updated_at = ?
        WHERE op_id = ?
      `).run(minimalPurgePayload(payload), now, opId)
    })

    opts.undo.pruneAssets([op.asset_id])

    return {
      purged: 1,
      attention: 0,
      skipped: 0,
      failed: 0,
      purgedIds: [op.asset_id],
      errors: [],
    }
  }

  function recoverPurgeOps(): { attention: number } {
    const ops = db
      .prepare<[], FileOpRow>(
        "SELECT * FROM file_ops WHERE kind = 'purge' AND state IN ('planned', 'staged', 'dispatching') ORDER BY created_at ASC",
      )
      .all()

    let attention = 0
    for (const op of ops) {
      const payload = parsePurgePayload(op.payload_json)
      if (!payload) {
        markAttention(op.op_id, 'PURGE_INTERRUPTED_PLANNED')
        attention++
        continue
      }

      if (op.state === 'planned') {
        const found = findExactOrReturnedPendingFile(root, op.op_id, payload, false)
        payload.restoredFromState = 'planned'
        if (found) {
          if (matchesPlannedMove(payload, found)) {
            payload.pendingRel = found.rel
            payload.pendingProof = found.proof
          }
          markAttention(op.op_id, 'PURGE_INTERRUPTED_STAGED', payload)
        } else {
          markAttention(op.op_id, 'PURGE_INTERRUPTED_PLANNED', payload)
        }
        attention++
      } else if (op.state === 'staged') {
        // Keep the originally recorded pendingRel/pendingProof when strict verification fails.
        payload.restoredFromState = 'staged'
        markAttention(op.op_id, 'PURGE_INTERRUPTED_STAGED', payload)
        attention++
      } else if (op.state === 'dispatching') {
        payload.restoredFromState = 'dispatching'
        markAttention(op.op_id, 'PURGE_DISPATCH_UNKNOWN', payload)
        attention++
      }
    }

    return { attention }
  }

  function resolvePurgeAttention(
    opId: string,
    action: PurgeAttentionAction,
  ): { result: PurgeResult; dispatchGrant?: PurgeDispatchGrant } {
    const op = db
      .prepare<[string], FileOpRow>(
        "SELECT * FROM file_ops WHERE op_id = ? AND kind = 'purge' AND state = 'attention'",
      )
      .get(opId)
    if (!op) {
      throw safeDomainError('NOT_FOUND')
    }
    const payload = parsePurgePayload(op.payload_json)
    if (!payload) {
      throw safeDomainError('NOT_FOUND')
    }

    const now = Date.now()

    switch (action) {
      case 'delete_card': {
        withTransaction(db, () => {
          const asset = db
            .prepare<[string], { docid: number }>('SELECT docid FROM assets WHERE id = ?')
            .get(op.asset_id)
          if (asset) {
            db.prepare('DELETE FROM assets_fts WHERE rowid = ?').run(asset.docid)
            db.prepare('DELETE FROM assets_trigram_fts WHERE rowid = ?').run(asset.docid)
            db.prepare('DELETE FROM assets WHERE id = ?').run(op.asset_id)
          }
          db.prepare(`
            UPDATE file_ops
            SET state = 'done', outcome = 'purged', target_path_ci = NULL,
                payload_json = ?, error_code = NULL, updated_at = ?
            WHERE op_id = ?
          `).run(minimalPurgePayload(payload), now, opId)
        })
        opts.undo.pruneAssets([op.asset_id])
        return {
          result: {
            purged: 1,
            attention: 0,
            skipped: 0,
            failed: 0,
            purgedIds: [op.asset_id],
            errors: [],
          },
        }
      }

      case 'keep_missing': {
        withTransaction(db, () => {
          db.prepare("UPDATE assets SET status = 'missing', modified_at = ? WHERE id = ?").run(
            now,
            op.asset_id,
          )
          db.prepare(`
            UPDATE file_ops
            SET state = 'cancelled', outcome = 'cancelled', target_path_ci = NULL,
                error_code = NULL, updated_at = ?
            WHERE op_id = ?
          `).run(now, opId)
        })
        return {
          result: { purged: 0, attention: 0, skipped: 0, failed: 0, purgedIds: [], errors: [] },
        }
      }

      case 'cancel_replaced': {
        db.prepare(`
          UPDATE file_ops
          SET state = 'cancelled', outcome = 'cancelled', target_path_ci = NULL,
              error_code = NULL, updated_at = ?
          WHERE op_id = ?
        `).run(now, opId)
        return {
          result: { purged: 0, attention: 0, skipped: 0, failed: 0, purgedIds: [], errors: [] },
        }
      }

      case 'return_file': {
        const found = findExactOrReturnedPendingFile(root, opId, payload, !!payload.pendingProof)
        if (!found) {
          throw safeDomainError('FILE_UNAVAILABLE')
        }
        const assetBefore = db
          .prepare<[string], { docid: number; sha256: string; content_rev: number; status: string; is_trashed: number; rel_path_raw: string }>(
            'SELECT docid, sha256, content_rev, status, is_trashed, rel_path_raw FROM assets WHERE id = ?',
          )
          .get(op.asset_id)
        const allowRebind =
          !!assetBefore &&
          assetBefore.sha256 === payload.expectedSha256 &&
          (payload.expectedContentRev === undefined || assetBefore.content_rev === payload.expectedContentRev)
        const moved = moveFileWithoutOverwrite(
          root,
          db,
          found.rel,
          payload.originalRelPath,
          payload.expectedSha256,
          payload.expectedSize,
          allowRebind ? op.asset_id : undefined,
        )
        withTransaction(db, () => {
          const asset = db
            .prepare<[string], { docid: number; sha256: string; content_rev: number }>(
              'SELECT docid, sha256, content_rev FROM assets WHERE id = ?',
            )
            .get(op.asset_id)
          const stillMatches =
            !!asset &&
            asset.sha256 === payload.expectedSha256 &&
            (payload.expectedContentRev === undefined || asset.content_rev === payload.expectedContentRev)
          if (asset && stillMatches) {
            const restoredFileName = posix.basename(moved.restoredRel)
            const refreshedSnapshot = JSON.stringify({
              relPath: moved.restoredRel,
              contentRev: asset.content_rev,
              fileIdentity: fileIdentity(moved.st),
              fileSize: moved.proof.size,
              fileMtimeMs: Math.trunc(Number(moved.st.mtimeMs)),
            })
            db.prepare(`
              UPDATE assets
              SET rel_path = ?, rel_path_raw = ?, rel_path_ci = ?, file_name = ?,
                  status = 'ok', file_size = ?, file_mtime_ms = ?, file_identity = ?,
                  trash_snapshot_json = CASE WHEN is_trashed = 1 THEN ? ELSE trash_snapshot_json END,
                  modified_at = ?
              WHERE id = ?
            `).run(
              moved.restoredRel.normalize('NFC'),
              moved.restoredRel,
              pathKey(moved.restoredRel),
              restoredFileName,
              moved.proof.size,
              Math.trunc(Number(moved.st.mtimeMs)),
              fileIdentity(moved.st),
              refreshedSnapshot,
              now,
              op.asset_id,
            )
            syncAssetFts(db, [asset.docid])
          }
          db.prepare(`
            UPDATE file_ops
            SET state = 'cancelled', outcome = 'cancelled', target_path_ci = NULL,
                error_code = NULL, updated_at = ?
            WHERE op_id = ?
          `).run(now, opId)
        })
        return {
          result: { purged: 0, attention: 0, skipped: 0, failed: 0, purgedIds: [], errors: [] },
        }
      }

      case 'retry_dispatch': {
        if (payload.manualReview) {
          throw safeDomainError('HAS_ACTIVE_OP', 'Manual review required for restored operation')
        }
        const found = findStrictRetryPendingFile(root, opId, payload)
        if (!found) {
          throw safeDomainError('FILE_UNAVAILABLE')
        }
        db.prepare(`
          UPDATE file_ops
          SET state = 'dispatching', error_code = NULL, updated_at = ?
          WHERE op_id = ?
        `).run(now, opId)
        return {
          result: { purged: 0, attention: 0, skipped: 0, failed: 0, purgedIds: [], errors: [] },
          dispatchGrant: {
            opId,
            assetId: op.asset_id,
            pendingRel: found.rel,
            dev: found.proof.dev,
            ino: found.proof.ino,
            size: found.proof.size,
            sha256: found.proof.sha256,
          },
        }
      }
    }
  }

  function listPurgeAttentionOps(): AttentionOpItem[] {
    const rows = db
      .prepare<[], FileOpRow>(
        "SELECT * FROM file_ops WHERE kind = 'purge' AND state = 'attention' ORDER BY updated_at DESC, created_at DESC",
      )
      .all()

    return rows.map(row => {
      const payload = parsePurgePayload(row.payload_json)
      const canRetryFile = payload ? !!findStrictRetryPendingFile(root, row.op_id, payload) : false
      const hasPendingTrashFile = payload
        ? !!findExactOrReturnedPendingFile(root, row.op_id, payload, false)
        : false
      return {
        opId: row.op_id,
        batchId: row.batch_id,
        kind: 'purge' as const,
        assetId: row.asset_id,
        state: row.state,
        errorCode: row.error_code,
        fileName: payload?.fileName ?? '',
        relPath: payload?.originalRelPath ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        canRetry: canRetryFile && !payload?.manualReview,
        canCancel: true,
        isPurgeDispatchUnknown: row.error_code === 'PURGE_DISPATCH_UNKNOWN',
        hasPendingTrashFile,
        restoredFromState: payload?.restoredFromState ?? null,
      }
    })
  }

  function scanReturnedPendingTrash(): ReturnedTrashItem[] {
    let baseAbs: string
    try {
      baseAbs = safePath(root, '.photocrow/pending-trash')
    } catch {
      return []
    }
    const baseSt = lstatSync(baseAbs, bigOptional)
    if (!baseSt || !baseSt.isDirectory() || baseSt.isSymbolicLink()) return []

    let dirs: string[]
    try {
      dirs = readdirSync(baseAbs)
    } catch {
      return []
    }

    const opStmt = db.prepare<[string], FileOpRow>(
      "SELECT * FROM file_ops WHERE op_id = ? AND kind = 'purge' AND state IN ('done', 'attention', 'cancelled')",
    )
    const assetExistsStmt = db.prepare<[string], { id: string }>(
      'SELECT id FROM assets WHERE id = ? LIMIT 1',
    )

    const items: ReturnedTrashItem[] = []
    for (const opId of dirs) {
      if (!UUID_RE.test(opId)) continue
      const op = opStmt.get(opId)
      if (!op) continue
      const payload = parsePurgePayload(op.payload_json)
      if (!payload) continue
      const found = findExactOrReturnedPendingFile(root, opId, payload, false)
      if (!found) continue
      items.push({
        opId,
        assetId: op.asset_id,
        fileName: payload.fileName,
        originalRelPath: payload.originalRelPath,
        sha256: found.proof.sha256,
        opState: op.state,
        assetExists: !!assetExistsStmt.get(op.asset_id),
      })
    }

    return items
  }

  function restoreReturnedTrash(opId: string): RestoreReturnedTrashResult {
    const op = db
      .prepare<[string], FileOpRow>("SELECT * FROM file_ops WHERE op_id = ? AND kind = 'purge'")
      .get(opId)
    if (!op) {
      throw safeDomainError('NOT_FOUND')
    }
    if (op.state !== 'done' && op.state !== 'attention' && op.state !== 'cancelled') {
      throw safeDomainError('HAS_ACTIVE_OP', 'Cannot restore while purge operation is still active')
    }
    const payload = parsePurgePayload(op.payload_json)
    if (!payload) {
      throw safeDomainError('NOT_FOUND')
    }
    const found = findExactOrReturnedPendingFile(root, opId, payload, false)
    if (!found) {
      throw safeDomainError('FILE_UNAVAILABLE')
    }

    const selectAssetForReturn = db.prepare<
      [string],
      { docid: number; id: string; sha256: string; content_rev: number; status: string; is_trashed: number; rel_path_raw: string }
    >('SELECT docid, id, sha256, content_rev, status, is_trashed, rel_path_raw FROM assets WHERE id = ?')
    const existingAsset = selectAssetForReturn.get(op.asset_id)
    const allowRebind = canRebindReturnedAsset(existingAsset, payload, op.state)

    const moved = moveFileWithoutOverwrite(
      root,
      db,
      found.rel,
      payload.originalRelPath,
      payload.expectedSha256,
      payload.expectedSize,
      allowRebind ? existingAsset!.id : undefined,
    )

    const now = Date.now()
    const restoredFileName = posix.basename(moved.restoredRel)
    const relPathNfc = moved.restoredRel.normalize('NFC')
    const relPathCi = pathKey(moved.restoredRel)
    const identity = fileIdentity(moved.st)
    const mtimeMs = Math.trunc(Number(moved.st.mtimeMs))

    // Re-verify inside the transaction before rebinding so a concurrent v2 update is never overwritten (ERR-037).
    const reboundAsset = withTransaction(db, () => {
      const fresh = selectAssetForReturn.get(op.asset_id)
      if (allowRebind && canRebindReturnedAsset(fresh, payload, op.state)) {
        const target = fresh!
        db.prepare(`
          UPDATE assets
          SET rel_path = ?, rel_path_raw = ?, rel_path_ci = ?, file_name = ?,
              status = 'ok', is_trashed = 0, trashed_at = NULL,
              trash_sha256 = NULL, trash_snapshot_json = NULL,
              file_size = ?, file_mtime_ms = ?, file_identity = ?, modified_at = ?
          WHERE id = ?
        `).run(
          relPathNfc,
          moved.restoredRel,
          relPathCi,
          restoredFileName,
          moved.proof.size,
          mtimeMs,
          identity,
          now,
          target.id,
        )
        syncAssetFts(db, [target.docid])
        if (op.state === 'attention') {
          db.prepare(`
            UPDATE file_ops
            SET state = 'cancelled', outcome = 'cancelled', target_path_ci = NULL,
                error_code = NULL, updated_at = ?
            WHERE op_id = ?
          `).run(now, opId)
        }
        return { assetId: target.id, contentRev: target.content_rev, rebound: true as const }
      }

      // Asset was purged or changed version/content: adopt returned bytes as a separate Inbox card.
      const newAssetId = uuid7()
      const adoptOpId = uuid7()
      // A renamed video and an animated WebP cannot be identified by extension alone.
      const meta = payload.format ?? inferMediaMeta(restoredFileName)
      const info = db
        .prepare(`
          INSERT INTO assets(
            id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
            file_size, file_mtime_ms, file_identity, width, height, duration_ms,
            sha256, content_rev, status, title, author, notes, rating, reviewed_at,
            is_trashed, trashed_at, trash_sha256, trash_snapshot_json,
            added_at, created_at, modified_at, extra_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 1, 'ok', '', '', '', 0, NULL, 0, NULL, NULL, NULL, ?, ?, ?, '{}')
        `)
        .run(
          newAssetId,
          relPathNfc,
          moved.restoredRel,
          relPathCi,
          restoredFileName,
          meta.ext,
          meta.mediaKind,
          meta.mimeType,
          moved.proof.size,
          mtimeMs,
          identity,
          moved.proof.sha256,
          now,
          now,
          now,
        )
      syncAssetFts(db, [Number(info.lastInsertRowid)])

      db.prepare(`
        INSERT INTO file_ops(
          op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
          pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
        ) VALUES (?, NULL, 'adopt', ?, 'done', ?, 'adopted', NULL, NULL, ?, NULL, ?, ?)
      `).run(
        adoptOpId,
        newAssetId,
        newAssetId,
        JSON.stringify({
          version: 1,
          originOpId: opId,
          restoredPath: moved.restoredRel,
          sha256: moved.proof.sha256,
        }),
        now,
        now,
      )
      if (op.state === 'attention') {
        db.prepare(`
          UPDATE file_ops
          SET state = 'cancelled', outcome = 'cancelled', target_path_ci = NULL,
              error_code = NULL, updated_at = ?
          WHERE op_id = ?
        `).run(now, opId)
      }
      return { assetId: newAssetId, contentRev: 1, rebound: false as const }
    })

    opts.onRestoredAsset?.(reboundAsset.assetId, reboundAsset.contentRev)
    return {
      restoredPath: moved.restoredRel,
      usedFallbackName: moved.usedFallbackName,
      assetId: reboundAsset.assetId,
      rebound: reboundAsset.rebound,
    }
  }

  return {
    trashAssets,
    restoreAssets,
    previewPurge,
    purgeMissingAssets,
    stagePurge,
    completePurgeDispatch,
    recoverPurgeOps,
    resolvePurgeAttention,
    listPurgeAttentionOps,
    scanReturnedPendingTrash,
    restoreReturnedTrash,
  }
}
