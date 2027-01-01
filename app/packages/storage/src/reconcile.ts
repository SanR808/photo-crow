import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import type Database from 'better-sqlite3'
import type {
  AssetDetail,
  AssetSource,
  AssetStatus,
  AssetTagRef,
  ConflictResolution,
  FsConflictItem,
  MediaKind,
  ReconcileMode,
  ReconcileReport,
} from '@photo-crow/shared-types'
import {
  type FileProof,
  checkInput,
  fileIdentity,
  inspect,
  sameFile,
  uuid7,
} from './files'
import { safeDomainError, syncAssetFts } from './fts'
import { type ProbedImage, isCandidateImageExt, probeImage } from './media-probe'
import { pathKey, safePath } from './path'

export type ReconcileEngineOptions = {
  onModifiedAsset?: (id: string, rev: number) => void
  getAssetDetail?: (id: string) => AssetDetail | null
}

export type ReconcileEngine = {
  reconcile(opts: { mode: ReconcileMode; ignoreFileIdentity?: boolean }): Promise<ReconcileReport>
  listOpenConflicts(): FsConflictItem[]
  resolveConflict(conflictId: string, resolution: ConflictResolution): Promise<void>
  relinkMissingAsset(assetId: string, candidateAbsPath: string): Promise<AssetDetail>
  getLastReport(): ReconcileReport | null
}

type AssetRow = {
  docid: number
  id: string
  rel_path: string
  rel_path_raw: string
  rel_path_ci: string
  file_name: string
  ext: string
  media_kind: MediaKind
  mime_type: string
  file_size: number
  file_mtime_ms: number
  file_identity: string | null
  width: number | null
  height: number | null
  sha256: string
  content_rev: number
  status: AssetStatus
  title: string
  author: string
  notes: string
  rating: number
  reviewed_at: number | null
  is_trashed: number
  trashed_at: number | null
  added_at: number
  created_at: number
  modified_at: number
}

type DiskEntry = {
  relRaw: string
  relNormalized: string
  relCi: string
  fileName: string
  size: number
  mtimeMs: number
  identity: string
}

type ConflictRow = {
  id: string
  reason: string
  candidates_json: string
  detected_at: number
  resolved_at: number | null
}

type ParsedCandidates = {
  paths: string[]
  assetIds?: string[]
  details: Record<string, unknown>
}

type ChangedEntry = {
  asset: AssetRow
  disk: DiskEntry
  proof: FileProof
}

type UnmatchedEntry = {
  disk: DiskEntry
  proof: FileProof
}

const IGNORED_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const UNREADABLE_CODES = new Set(['EACCES', 'EPERM', 'EIO'])

function getErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

function isUnreadableError(error: unknown): boolean {
  const code = getErrorCode(error)
  return code !== undefined && UNREADABLE_CODES.has(code)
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

function buildExtraJson(probe: ProbedImage): string {
  const extra: Record<string, unknown> = {}
  if (probe.iccWarning !== null) extra.iccWarning = probe.iccWarning
  if (probe.exifOrientation !== null) extra.exifOrientation = probe.exifOrientation
  return JSON.stringify(extra)
}

function parseCandidates(json: string): ParsedCandidates {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { paths: [], details: {} }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { paths: [], details: {} }
  }
  const obj = raw as Record<string, unknown>
  const paths = Array.isArray(obj.paths)
    ? obj.paths.filter((p): p is string => typeof p === 'string')
    : []
  const assetIds = Array.isArray(obj.assetIds)
    ? obj.assetIds.filter((id): id is string => typeof id === 'string')
    : undefined
  const details: Record<string, unknown> =
    obj.details && typeof obj.details === 'object' && !Array.isArray(obj.details)
      ? { ...(obj.details as Record<string, unknown>) }
      : {}
  for (const [k, v] of Object.entries(obj)) {
    if (k !== 'paths' && k !== 'details' && !(k in details)) {
      details[k] = v
    }
  }
  return { paths, assetIds, details }
}

function conflictSignature(reason: string, paths: string[]): string {
  const normalized = Array.from(new Set(paths.map(p => pathKey(p)))).sort()
  return `${reason}\0${JSON.stringify(normalized)}`
}

function loadAssetDetailFallback(db: Database.Database, assetId: string): AssetDetail | null {
  const row = db
    .prepare<[string], AssetRow>(
      `SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
              file_size, file_mtime_ms, file_identity, width, height, sha256, content_rev, status,
              title, author, notes, rating, reviewed_at, is_trashed, trashed_at,
              added_at, created_at, modified_at
       FROM assets WHERE id = ?`,
    )
    .get(assetId)
  if (!row) return null

  const sources = db
    .prepare<
      [string],
      {
        id: string
        asset_id: string
        url: string
        domain: string
        author: string
        kind: string
        is_primary: number
        added_at: number
      }
    >(
      `SELECT id, asset_id, url, domain, author, kind, is_primary, added_at
       FROM asset_sources
       WHERE asset_id = ?
       ORDER BY is_primary DESC, added_at ASC, id ASC`,
    )
    .all(assetId)
    .map<AssetSource>(s => ({
      id: s.id,
      assetId: s.asset_id,
      url: s.url,
      domain: s.domain,
      author: s.author,
      kind: s.kind,
      isPrimary: s.is_primary === 1,
      addedAt: s.added_at,
    }))

  const folderIds = db
    .prepare<[string], string>(
      'SELECT folder_id FROM asset_folders WHERE asset_id = ? ORDER BY added_at ASC, folder_id ASC',
    )
    .pluck()
    .all(assetId)

  const tags = db
    .prepare<[string], { id: string; name: string; source: 'user' | 'ai' | 'eagle' }>(
      `SELECT t.id, t.name, at.source
       FROM asset_tags at
       JOIN tags t ON t.id = at.tag_id
       WHERE at.asset_id = ?
       ORDER BY t.name_norm ASC, t.id ASC`,
    )
    .all(assetId)
    .map<AssetTagRef>(t => ({ id: t.id, name: t.name, source: t.source }))

  return {
    id: row.id,
    docid: row.docid,
    fileName: row.file_name,
    ext: row.ext,
    mediaKind: row.media_kind,
    mimeType: row.mime_type,
    width: row.width,
    height: row.height,
    fileSize: row.file_size,
    sha256: row.sha256,
    contentRev: row.content_rev,
    addedAt: row.added_at,
    relPath: row.rel_path,
    status: row.status,
    title: row.title,
    author: row.author,
    rating: row.rating,
    reviewedAt: row.reviewed_at,
    isTrashed: row.is_trashed === 1,
    trashedAt: row.trashed_at,
    notes: row.notes,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    sources,
    folderIds,
    tags,
  }
}

function hasSystemDirSegment(rel: string): boolean {
  return rel.split('/').some(seg => seg.toLowerCase() === '.photocrow')
}

export function createReconcileEngine(
  root: string,
  db: Database.Database,
  opts?: ReconcileEngineOptions,
): ReconcileEngine {
  let lastReport: ReconcileReport | null = null

  const selectAllAssetsStmt = db.prepare<[], AssetRow>(
    `SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
            file_size, file_mtime_ms, file_identity, width, height, sha256, content_rev, status,
            title, author, notes, rating, reviewed_at, is_trashed, trashed_at,
            added_at, created_at, modified_at
     FROM assets`,
  )
  const selectAssetByIdStmt = db.prepare<[string], AssetRow>(
    `SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
            file_size, file_mtime_ms, file_identity, width, height, sha256, content_rev, status,
            title, author, notes, rating, reviewed_at, is_trashed, trashed_at,
            added_at, created_at, modified_at
     FROM assets WHERE id = ?`,
  )
  const selectOkAssetByPathCiStmt = db.prepare<[string], AssetRow>(
    `SELECT docid, id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
            file_size, file_mtime_ms, file_identity, width, height, sha256, content_rev, status,
            title, author, notes, rating, reviewed_at, is_trashed, trashed_at,
            added_at, created_at, modified_at
     FROM assets WHERE rel_path_ci = ? AND status = 'ok'`,
  )
  const selectReservedPathsStmt = db.prepare<[], string>(
    `SELECT target_path_ci FROM file_ops
     WHERE state NOT IN ('done', 'cancelled') AND target_path_ci IS NOT NULL`,
  )
  const hasActiveOpOnPathStmt = db.prepare<[string], number>(
    `SELECT 1 FROM file_ops
     WHERE state NOT IN ('done', 'cancelled') AND target_path_ci = ? LIMIT 1`,
  )
  const hasActiveOpOnAssetStmt = db.prepare<[string], number>(
    `SELECT 1 FROM file_ops
     WHERE state NOT IN ('done', 'cancelled') AND asset_id = ? LIMIT 1`,
  )
  const selectOpenConflictsStmt = db.prepare<[], ConflictRow>(
    `SELECT id, reason, candidates_json, detected_at, resolved_at
     FROM fs_conflicts WHERE resolved_at IS NULL ORDER BY detected_at ASC, id ASC`,
  )
  const selectOpenConflictPathsStmt = db.prepare<[], string>(
    `SELECT DISTINCT je.value
     FROM fs_conflicts c, json_each(c.candidates_json, '$.paths') je
     WHERE c.resolved_at IS NULL
       AND json_type(c.candidates_json, '$.paths') = 'array'
       AND typeof(je.value) = 'text'`,
  )
  const selectConflictByIdStmt = db.prepare<[string], ConflictRow>(
    `SELECT id, reason, candidates_json, detected_at, resolved_at
     FROM fs_conflicts WHERE id = ?`,
  )
  const insertConflictStmt = db.prepare(
    `INSERT INTO fs_conflicts (id, reason, candidates_json, detected_at, resolved_at)
     VALUES (?, ?, ?, ?, NULL)`,
  )
  const resolveConflictStmt = db.prepare(
    `UPDATE fs_conflicts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL`,
  )
  const setStatusMissingStmt = db.prepare(
    `UPDATE assets SET status = 'missing', modified_at = ? WHERE id = ? AND status = 'ok'`,
  )
  const updateAssetLocationStmt = db.prepare(
    `UPDATE assets
     SET rel_path = ?, rel_path_raw = ?, rel_path_ci = ?, file_name = ?,
         file_size = ?, file_mtime_ms = ?, file_identity = ?,
         status = 'ok', modified_at = ?
     WHERE id = ?`,
  )
  const hasDerived = Number(db.pragma('user_version', { simple: true })) >= 2
  const clearPalette = hasDerived ? db.prepare('DELETE FROM asset_colors WHERE asset_id = ?') : null
  const clearPhashes = hasDerived ? db.prepare('DELETE FROM asset_phashes WHERE asset_id = ?') : null
  function clearDerived(id: string) {
    clearPalette?.run(id)
    clearPhashes?.run(id)
  }
  const updateAssetContentStmt = db.prepare(
    `UPDATE assets
     SET rel_path = ?, rel_path_raw = ?, rel_path_ci = ?, file_name = ?,
         ext = ?, media_kind = ?, mime_type = ?,
         file_size = ?, file_mtime_ms = ?, file_identity = ?,
         width = ?, height = ?, sha256 = ?, content_rev = ?,
         status = 'ok', extra_json = ?, modified_at = ?
     WHERE id = ?`,
  )
  const insertAdoptOpStmt = db.prepare(
    `INSERT INTO file_ops (
       op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
       pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
     ) VALUES (?, NULL, 'adopt', ?, 'done', ?, 'adopted', NULL, ?, ?, NULL, ?, ?)`,
  )
  const insertAdoptedAssetStmt = db.prepare(
    `INSERT INTO assets (
       id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
       file_size, file_mtime_ms, file_identity, width, height, sha256,
       content_rev, status, title, author, notes, rating, reviewed_at,
       is_trashed, trashed_at, trash_sha256, trash_snapshot_json,
       added_at, created_at, modified_at, extra_json
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?,
       1, 'ok', '', '', '', 0, NULL,
       0, NULL, NULL, NULL,
       ?, ?, ?, ?
     )`,
  )

  function isPathOccupied(relCi: string, ignoreAssetId?: string): boolean {
    const existing = selectOkAssetByPathCiStmt.get(relCi)
    if (existing && existing.id !== ignoreAssetId) return true
    return hasActiveOpOnPathStmt.pluck().get(relCi) !== undefined
  }

  function adoptInCurrentTx(
    disk: DiskEntry,
    proof: FileProof,
    mtimeMs: number,
    identity: string,
    probe: ProbedImage,
    now: number,
  ): string {
    if (isPathOccupied(disk.relCi)) {
      throw safeDomainError('CONFLICT_STALE', 'Path became occupied before adopt')
    }
    const opId = uuid7()
    const assetId = uuid7()
    const payload = {
      version: 1,
      opId,
      relPath: disk.relNormalized,
      relPathRaw: disk.relRaw,
      file: proof,
      probe,
    }
    insertAdoptOpStmt.run(opId, assetId, assetId, disk.relCi, JSON.stringify(payload), now, now)
    const { lastInsertRowid } = insertAdoptedAssetStmt.run(
      assetId,
      disk.relNormalized,
      disk.relRaw,
      disk.relCi,
      disk.fileName,
      probe.ext,
      probe.mediaKind,
      probe.mimeType,
      proof.size,
      mtimeMs,
      identity,
      probe.width,
      probe.height,
      proof.sha256,
      now,
      now,
      now,
      buildExtraJson(probe),
    )
    syncAssetFts(db, [Number(lastInsertRowid)])
    return assetId
  }

  function listOpenConflicts(): FsConflictItem[] {
    const rows = selectOpenConflictsStmt.all()
    return rows.map(row => {
      const parsed = parseCandidates(row.candidates_json)
      // Populate current labels at read time, including for pre-fix conflicts.
      // A note can be edited while the matching decision is still pending.
      if (row.reason === 'AMBIGUOUS_MOVE' && parsed.assetIds) {
        parsed.details.candidateAssets = parsed.assetIds.flatMap(id => {
          const asset = selectAssetByIdStmt.get(id)
          return asset ? [{
            id, relPath: asset.rel_path, title: asset.title, notes: asset.notes,
            status: asset.status, isTrashed: asset.is_trashed === 1,
          }] : []
        })
      }
      return {
        id: row.id,
        reason: row.reason,
        detectedAt: row.detected_at,
        paths: parsed.paths,
        details: parsed.details,
      }
    })
  }

  function getLastReport(): ReconcileReport | null {
    return lastReport
  }

  async function reconcile(runOpts: {
    mode: ReconcileMode
    ignoreFileIdentity?: boolean
  }): Promise<ReconcileReport> {
    const startedAt = Date.now()
    const report: ReconcileReport = {
      mode: runOpts.mode,
      startedAt,
      finishedAt: startedAt,
      partialScan: false,
      unreadablePaths: [],
      scannedFiles: 0,
      adopted: 0,
      rebound: 0,
      swapped: 0,
      markedMissing: 0,
      updatedMetadata: 0,
      updatedContent: 0,
      newConflicts: 0,
      skippedSymlinks: 0,
      nestedVaults: 0,
    }

    const reservedPathsCi = new Set<string>(
      selectReservedPathsStmt.pluck().all().map(p => pathKey(p)),
    )
    const conflictPathsCi = new Set<string>(
      selectOpenConflictPathsStmt.pluck().all().map(p => pathKey(p)),
    )
    const openConflictSigs = new Set<string>()
    const conflictedIds = new Set<string>()
    const ambiguousSources = new Map<string, string>()
    const ambiguousTargets = new Map<string, string>()
    for (const row of selectOpenConflictsStmt.all()) {
      const parsed = parseCandidates(row.candidates_json)
      for (const id of parsed.assetIds ?? []) conflictedIds.add(id)
      if (row.reason === 'AMBIGUOUS_MOVE' && typeof parsed.details.sha256 === 'string') {
        for (const id of parsed.assetIds ?? []) ambiguousSources.set(id, parsed.details.sha256)
        for (const path of parsed.paths) ambiguousTargets.set(pathKey(path), parsed.details.sha256)
      }
      openConflictSigs.add(conflictSignature(row.reason, parsed.paths))
    }

    function openConflictIfNew(
      reason: string,
      paths: string[],
      details: Record<string, unknown>,
      assetIds?: string[],
    ): boolean {
      const normalizedPaths = Array.from(new Set(paths.map(p => pathKey(p)))).sort()
      const rawPaths = Array.from(new Set(paths)).sort()
      const sig = conflictSignature(reason, normalizedPaths)
      for (const p of normalizedPaths) {
        conflictPathsCi.add(p)
      }
      if (openConflictSigs.has(sig)) return false
      const payload: {
        paths: string[]
        assetIds?: string[]
        details: Record<string, unknown>
      } = { paths: normalizedPaths, details: { ...details, rawPaths } }
      if (assetIds && assetIds.length > 0) payload.assetIds = assetIds
      insertConflictStmt.run(uuid7(), reason, JSON.stringify(payload), Date.now())
      openConflictSigs.add(sig)
      report.newConflicts++
      return true
    }

    const allAssets = selectAllAssetsStmt.all()
    const busyAssets = new Set(db.prepare<[], string>(
      "SELECT asset_id FROM file_ops WHERE state NOT IN ('done', 'cancelled')",
    ).pluck().all())
    const okAssetsByCi = new Map<string, AssetRow>()
    const missingAssets: AssetRow[] = []
    const conflictBindings: AssetRow[] = []
    for (const asset of allAssets) {
      if (asset.status === 'ok' && !busyAssets.has(asset.id) &&
          (ambiguousSources.has(asset.id) || ambiguousTargets.has(asset.rel_path_ci))) {
        conflictBindings.push(asset)
      }
      if (asset.rel_path_raw.normalize('NFC') !== asset.rel_path ||
          pathKey(asset.rel_path_raw) !== asset.rel_path_ci ||
          hasSystemDirSegment(asset.rel_path_raw) || busyAssets.has(asset.id) ||
          conflictedIds.has(asset.id) || reservedPathsCi.has(asset.rel_path_ci)) {
        if (asset.status === 'ok') reservedPathsCi.add(asset.rel_path_ci)
        continue
      }
      if (asset.status === 'ok') {
        okAssetsByCi.set(asset.rel_path_ci, asset)
      } else {
        try {
          safePath(root, asset.rel_path_raw)
        } catch {
          continue
        }
        missingAssets.push(asset)
      }
    }

    // 1. Recursive walk
    const diskEntries: DiskEntry[] = []

    function recordUnreadable(relPath: string): void {
      report.partialScan = true
      if (!report.unreadablePaths.includes(relPath)) {
        report.unreadablePaths.push(relPath)
      }
    }

    function walkDir(dirAbs: string, dirRel: string): void {
      let names: string[]
      try {
        names = readdirSync(dirAbs)
      } catch (error) {
        if (isUnreadableError(error)) {
          recordUnreadable(dirRel || '.')
          return
        }
        recordUnreadable(dirRel || '.')
        return
      }
      names.sort()

      for (const name of names) {
        const entryAbs = join(dirAbs, name)
        const relRaw = dirRel ? `${dirRel}/${name}` : name

        let st: ReturnType<typeof lstatSync>
        try {
          st = lstatSync(entryAbs, { bigint: true, throwIfNoEntry: false })
        } catch (error) {
          if (isUnreadableError(error)) {
            recordUnreadable(relRaw)
          }
          continue
        }
        if (!st) continue

        if (st.isSymbolicLink()) {
          report.skippedSymlinks++
          continue
        }

        if (st.isDirectory()) {
          if (dirRel === '' && name.toLowerCase() === '.photocrow') {
            continue
          }
          // Check indirect directory (reparse point / junction not reported as symlink)
          try {
            if (relative(entryAbs, realpathSync.native(entryAbs))) {
              report.skippedSymlinks++
              continue
            }
          } catch (error) {
            if (isUnreadableError(error)) {
              recordUnreadable(relRaw)
            } else {
              report.skippedSymlinks++
            }
            continue
          }

          // Detect nested Vault
          try {
            const nestedMarker = lstatSync(join(entryAbs, '.photocrow'), {
              throwIfNoEntry: false,
            })
            if (nestedMarker) {
              report.nestedVaults++
              continue
            }
          } catch (error) {
            if (isUnreadableError(error)) {
              recordUnreadable(relRaw)
              continue
            }
          }

          walkDir(entryAbs, relRaw)
          continue
        }

        if (!st.isFile()) continue
        if (IGNORED_FILE_NAMES.has(name.toLowerCase())) continue

        // Skip hardlink aliases to protected Vault system files without opening them.
        try {
          checkInput(root, st)
        } catch {
          continue
        }

        // Validate Vault path boundary (skips invalid / Windows device names cleanly).
        try {
          safePath(root, relRaw)
        } catch {
          continue
        }

        const relNormalized = relRaw.normalize('NFC')
        const relCi = pathKey(relRaw)
        const fileName = posix.basename(relNormalized)

        // Collect all files matching an existing ok asset OR candidate image extensions.
        if (!okAssetsByCi.has(relCi) && !isCandidateImageExt(fileName)) {
          continue
        }

        diskEntries.push({
          relRaw,
          relNormalized,
          relCi,
          fileName,
          size: Number(st.size),
          mtimeMs: Number(st.mtimeMs),
          identity: fileIdentity(st),
        })
        report.scannedFiles++
      }
    }

    walkDir(root, '')

    // 2. Detect disk path collisions (two distinct files normalizing to same rel_path_ci)
    const groupedByCi = new Map<string, DiskEntry[]>()
    for (const entry of diskEntries) {
      const list = groupedByCi.get(entry.relCi)
      if (list) list.push(entry)
      else groupedByCi.set(entry.relCi, [entry])
    }

    const collidedCi = new Set<string>()
    const diskByCi = new Map<string, DiskEntry>()
    for (const [ci, entries] of groupedByCi.entries()) {
      if (entries.length > 1) {
        collidedCi.add(ci)
        openConflictIfNew(
          'PATH_COLLISION',
          entries.map(e => e.relRaw),
          { relPathCi: ci, count: entries.length },
        )
      } else {
        diskByCi.set(ci, entries[0])
      }
    }

    // 3. Classify existing ok assets & hash changed / unmatched files
    const absentOkAssets: AssetRow[] = []
    const changedAtPath: ChangedEntry[] = []
    const metadataUpdates: Array<{ asset: AssetRow; disk: DiskEntry; proof?: FileProof }> = []
    const matchedDiskCi = new Set<string>()

    // Older builds left an 'ok' source or an 'ok' owner at a proposed
    // destination. Keep the original decision pending. Only release a stale
    // binding after checking the bytes and completing the scan (Phase D).
    const staleConflictBindings: AssetRow[] = []
    for (const asset of conflictBindings) {
      const source = ambiguousSources.get(asset.id) === asset.sha256
      const targetSha = ambiguousTargets.get(asset.rel_path_ci)
      if (collidedCi.has(asset.rel_path_ci) || hasSystemDirSegment(asset.rel_path_raw)) continue
      const disk = diskByCi.get(asset.rel_path_ci)
      try {
        if (!disk) {
          if (source && !lstatSync(safePath(root, asset.rel_path_raw), { throwIfNoEntry: false })) {
            staleConflictBindings.push(asset)
          }
          continue
        }
        const proof = inspect(root, disk.relRaw)
        if (proof && proof.sha256 !== asset.sha256 && (source || targetSha === proof.sha256)) {
          staleConflictBindings.push(asset)
        }
      } catch (error) {
        if (isUnreadableError(error)) recordUnreadable(asset.rel_path_raw)
      }
    }

    for (const [ci, asset] of okAssetsByCi.entries()) {
      if (collidedCi.has(ci)) continue
      const disk = diskByCi.get(ci)
      if (!disk) {
        // A protected alias, invalid stored path or skipped subtree is not
        // evidence of a move. Never "repair" it by assigning a matching hash.
        try {
          const file = safePath(root, asset.rel_path_raw)
          if (lstatSync(file, { throwIfNoEntry: false })) continue
        } catch (error) {
          if (isUnreadableError(error)) recordUnreadable(asset.rel_path_raw)
          continue
        }
        absentOkAssets.push(asset)
        continue
      }
      matchedDiskCi.add(ci)

      if (reservedPathsCi.has(ci) || conflictPathsCi.has(ci)) {
        continue
      }

      const identityMatches =
        runOpts.ignoreFileIdentity === true ||
        asset.file_identity === null ||
        disk.identity === asset.file_identity
      const canSkipHash =
        runOpts.mode === 'quick' &&
        disk.size === asset.file_size &&
        disk.mtimeMs === asset.file_mtime_ms &&
        identityMatches

      if (canSkipHash) {
        if (
          disk.relRaw !== asset.rel_path_raw ||
          disk.relNormalized !== asset.rel_path
        ) {
          metadataUpdates.push({ asset, disk })
        }
        continue
      }

      let proof: FileProof | null
      try {
        proof = inspect(root, disk.relRaw)
      } catch (error) {
        if (isUnreadableError(error)) {
          recordUnreadable(disk.relRaw)
        }
        continue
      }
      if (!proof) {
        absentOkAssets.push(asset)
        continue
      }

      // Equal bytes under a different file ID can be another card displaced
      // into this slot. Include both sides in matching before refreshing it.
      if (proof.sha256 === asset.sha256 && identityMatches) {
        if (
          disk.relRaw !== asset.rel_path_raw ||
          disk.relNormalized !== asset.rel_path ||
          disk.size !== asset.file_size ||
          disk.mtimeMs !== asset.file_mtime_ms ||
          disk.identity !== asset.file_identity
        ) {
          metadataUpdates.push({ asset, disk, proof })
        }
      } else {
        changedAtPath.push({ asset, disk, proof })
      }
    }

    // Hash unmatched candidate files (excluding reserves, open conflicts, collisions)
    const unmatchedDisks: UnmatchedEntry[] = []
    for (const [ci, disk] of diskByCi.entries()) {
      if (matchedDiskCi.has(ci)) continue
      if (reservedPathsCi.has(ci) || conflictPathsCi.has(ci)) continue
      if (!isCandidateImageExt(disk.fileName)) continue

      let proof: FileProof | null
      try {
        proof = inspect(root, disk.relRaw)
      } catch (error) {
        if (isUnreadableError(error)) {
          recordUnreadable(disk.relRaw)
        }
        continue
      }
      if (!proof) continue
      unmatchedDisks.push({ disk, proof })
    }

    // 4-5. Unified global supply/demand move & cycle planner (ERR-038, ERR-039, ERR-040)
    const resolvedAssetIds = new Set<string>()
    const resolvedDiskCi = new Set<string>()
    const skipPhaseCAssetIds = new Set<string>()
    const markedMissingByPlanIds = new Set<string>()
    const freedSlotsToAdopt: UnmatchedEntry[] = []

    if (!report.partialScan) {
      type SupplyNode =
        | { kind: 'absent'; asset: AssetRow }
        | { kind: 'changed'; asset: AssetRow; disk: DiskEntry; proof: FileProof }
      type DemandNode = {
        disk: DiskEntry
        proof: FileProof
        occupiedBy?: ChangedEntry
      }

      const absentSupplies = [...absentOkAssets, ...missingAssets].filter(
        a => !conflictPathsCi.has(a.rel_path_ci),
      )
      const activeChanged = changedAtPath.filter(
        c => !conflictPathsCi.has(c.disk.relCi) && !reservedPathsCi.has(c.disk.relCi),
      )
      const activeUnmatched = unmatchedDisks.filter(
        u => !conflictPathsCi.has(u.disk.relCi) && !reservedPathsCi.has(u.disk.relCi),
      )

      const globalSupplyBySha = new Map<string, SupplyNode[]>()
      const pushSupply = (sha: string, node: SupplyNode) => {
        const list = globalSupplyBySha.get(sha)
        if (list) list.push(node)
        else globalSupplyBySha.set(sha, [node])
      }
      for (const a of absentSupplies) pushSupply(a.sha256, { kind: 'absent', asset: a })
      for (const c of activeChanged) pushSupply(c.asset.sha256, { kind: 'changed', asset: c.asset, disk: c.disk, proof: c.proof })

      const globalDemandBySha = new Map<string, DemandNode[]>()
      const pushDemand = (sha: string, node: DemandNode) => {
        const list = globalDemandBySha.get(sha)
        if (list) list.push(node)
        else globalDemandBySha.set(sha, [node])
      }
      for (const c of activeChanged) pushDemand(c.proof.sha256, { disk: c.disk, proof: c.proof, occupiedBy: c })
      for (const u of activeUnmatched) pushDemand(u.proof.sha256, { disk: u.disk, proof: u.proof })

      // An edge is only safe to auto-apply when its SHA-256 is globally unique across all absent, changed, and unmatched items.
      const uniqueTargetByAssetId = new Map<string, { supply: SupplyNode; demand: DemandNode }>()
      const uniqueSourceByDiskCi = new Map<string, SupplyNode>()
      const ambiguousHashes = new Set<string>()
      const ambiguousDemandCis = new Set<string>()

      for (const [sha, supplies] of globalSupplyBySha.entries()) {
        const demands = globalDemandBySha.get(sha) ?? []
        if (demands.length === 0) continue
        if (supplies.length === 1 && demands.length === 1) {
          const s = supplies[0]
          const d = demands[0]
          if (d.occupiedBy?.asset.id === s.asset.id) {
            // Only one previous card and one file: a same-byte replacement.
            metadataUpdates.push(d.occupiedBy)
            skipPhaseCAssetIds.add(s.asset.id)
            continue
          }
          uniqueTargetByAssetId.set(s.asset.id, { supply: s, demand: d })
          uniqueSourceByDiskCi.set(d.disk.relCi, s)
        } else {
          ambiguousHashes.add(sha)
          for (const d of demands) ambiguousDemandCis.add(d.disk.relCi)
        }
      }

      const allSupplies: SupplyNode[] = [
        ...absentSupplies.map<SupplyNode>(asset => ({ kind: 'absent', asset })),
        ...activeChanged.map<SupplyNode>(c => ({ kind: 'changed', asset: c.asset, disk: c.disk, proof: c.proof })),
      ]

      const verifyMoveParticipants = (
        moves: Array<{ supply: SupplyNode; demand: DemandNode }>,
        extraMissing?: ChangedEntry,
      ): boolean => {
        const last = moves[moves.length - 1]
        if (!last.demand.occupiedBy && isPathOccupied(last.demand.disk.relCi, last.supply.asset.id)) {
          return false
        }
        for (const m of moves) {
          const row = selectAssetByIdStmt.get(m.supply.asset.id)
          if (
            !row ||
            row.status !== m.supply.asset.status ||
            row.is_trashed !== 0 ||
            row.content_rev !== m.supply.asset.content_rev ||
            hasActiveOpOnAssetStmt.pluck().get(m.supply.asset.id) !== undefined ||
            hasActiveOpOnPathStmt.pluck().get(m.demand.disk.relCi) !== undefined
          ) {
            return false
          }
        }
        if (extraMissing) {
          const occ = selectAssetByIdStmt.get(extraMissing.asset.id)
          if (
            !occ ||
            occ.status !== 'ok' ||
            occ.is_trashed !== 0 ||
            occ.content_rev !== extraMissing.asset.content_rev ||
            occ.rel_path_ci !== extraMissing.disk.relCi ||
            hasActiveOpOnAssetStmt.pluck().get(extraMissing.asset.id) !== undefined
          ) {
            return false
          }
        }
        return true
      }

      // Pass 1: Open paths starting at nodes with in-degree 0 in the unique graph.
      for (const start of allSupplies) {
        if (resolvedAssetIds.has(start.asset.id)) continue
        const incoming = start.kind === 'changed' ? uniqueSourceByDiskCi.get(start.disk.relCi) : undefined
        if (incoming) continue
        if (!uniqueTargetByAssetId.has(start.asset.id)) continue

        const moves: Array<{ supply: SupplyNode; demand: DemandNode }> = []
        const seenIds = new Set<string>()
        let curr: SupplyNode | undefined = start
        let trailingOccupant: ChangedEntry | undefined

        while (curr && !seenIds.has(curr.asset.id) && !resolvedAssetIds.has(curr.asset.id)) {
          const edge = uniqueTargetByAssetId.get(curr.asset.id)
          if (!edge || resolvedDiskCi.has(edge.demand.disk.relCi)) break
          seenIds.add(curr.asset.id)
          moves.push(edge)
          if (!edge.demand.occupiedBy) {
            trailingOccupant = undefined
            break
          }
          const occAsset = edge.demand.occupiedBy
          if (resolvedAssetIds.has(occAsset.asset.id)) {
            trailingOccupant = undefined
            break
          }
          if (uniqueTargetByAssetId.has(occAsset.asset.id)) {
            curr = { kind: 'changed', asset: occAsset.asset, disk: occAsset.disk, proof: occAsset.proof }
          } else {
            trailingOccupant = occAsset
            break
          }
        }

        if (moves.length === 0) continue
        const lastMove = moves[moves.length - 1]
        if (lastMove.demand.occupiedBy && !trailingOccupant) continue

        // Single trashed asset moved to an unmatched slot requires explicit user confirmation.
        if (moves.length === 1 && !trailingOccupant && moves[0].supply.asset.is_trashed === 1) {
          const asset = moves[0].supply.asset
          const targetDisk = moves[0].demand.disk
          openConflictIfNew('TRASHED_FILE_MOVED', [targetDisk.relRaw], {
            assetId: asset.id,
            previousPath: asset.rel_path,
            relPath: targetDisk.relRaw,
            notes: asset.notes,
            sha256: asset.sha256,
          }, [asset.id])
          resolvedDiskCi.add(targetDisk.relCi)
          skipPhaseCAssetIds.add(asset.id)
          continue
        }

        if (moves.some(m => m.supply.asset.is_trashed === 1) || trailingOccupant?.asset.is_trashed === 1) {
          continue
        }

        const applied = withTransaction(db, () => {
          if (!verifyMoveParticipants(moves, trailingOccupant)) return false
          const now = Date.now()
          for (const m of moves) {
            if (m.supply.asset.status === 'ok') {
              setStatusMissingStmt.run(now, m.supply.asset.id)
            }
          }
          if (trailingOccupant) {
            setStatusMissingStmt.run(now, trailingOccupant.asset.id)
          }
          const docids: number[] = []
          for (const m of moves) {
            updateAssetLocationStmt.run(
              m.demand.disk.relNormalized,
              m.demand.disk.relRaw,
              m.demand.disk.relCi,
              m.demand.disk.fileName,
              m.demand.proof.size,
              m.demand.disk.mtimeMs,
              m.demand.disk.identity,
              now,
              m.supply.asset.id,
            )
            docids.push(m.supply.asset.docid)
          }
          syncAssetFts(db, docids)
          return true
        })

        if (applied) {
          for (const m of moves) {
            resolvedAssetIds.add(m.supply.asset.id)
            resolvedDiskCi.add(m.demand.disk.relCi)
          }
          report.rebound += moves.length
          if (trailingOccupant) {
            resolvedAssetIds.add(trailingOccupant.asset.id)
            skipPhaseCAssetIds.add(trailingOccupant.asset.id)
            markedMissingByPlanIds.add(trailingOccupant.asset.id)
            report.markedMissing++
          }
          // If the head of the open chain vacated a live slot holding an unrelated file, adopt it in Phase E (ERR-040).
          const head = moves[0].supply
          if (
            head.kind === 'changed' &&
            !resolvedDiskCi.has(head.disk.relCi) &&
            !ambiguousDemandCis.has(head.disk.relCi)
          ) {
            freedSlotsToAdopt.push({ disk: head.disk, proof: head.proof })
          }
        }
      }

      // Pass 2: Closed cycles (length >= 2) within the unique graph.
      const visited = new Set<string>()
      for (const node of allSupplies) {
        if (visited.has(node.asset.id) || resolvedAssetIds.has(node.asset.id)) continue
        const pathOrder: Array<{ supply: SupplyNode; demand: DemandNode }> = []
        const indexInPath = new Map<string, number>()
        let curr: SupplyNode | undefined = node

        while (curr && !visited.has(curr.asset.id) && !resolvedAssetIds.has(curr.asset.id)) {
          const foundAt = indexInPath.get(curr.asset.id)
          if (foundAt !== undefined) {
            const cycle = pathOrder.slice(foundAt)
            if (cycle.length >= 2 && cycle.every(item => item.supply.asset.is_trashed === 0)) {
              const applied = withTransaction(db, () => {
                if (!verifyMoveParticipants(cycle)) return false
                const now = Date.now()
                for (const item of cycle) {
                  if (item.supply.asset.status === 'ok') {
                    setStatusMissingStmt.run(now, item.supply.asset.id)
                  }
                }
                const docids: number[] = []
                for (const item of cycle) {
                  updateAssetLocationStmt.run(
                    item.demand.disk.relNormalized,
                    item.demand.disk.relRaw,
                    item.demand.disk.relCi,
                    item.demand.disk.fileName,
                    item.demand.proof.size,
                    item.demand.disk.mtimeMs,
                    item.demand.disk.identity,
                    now,
                    item.supply.asset.id,
                  )
                  docids.push(item.supply.asset.docid)
                }
                syncAssetFts(db, docids)
                return true
              })
              if (applied) {
                for (const item of cycle) {
                  resolvedAssetIds.add(item.supply.asset.id)
                  resolvedDiskCi.add(item.demand.disk.relCi)
                }
                report.swapped += cycle.length
              }
            }
            break
          }
          const edge = uniqueTargetByAssetId.get(curr.asset.id)
          if (!edge) break
          indexInPath.set(curr.asset.id, pathOrder.length)
          pathOrder.push(edge)
          curr = edge.demand.occupiedBy
            ? {
                kind: 'changed',
                asset: edge.demand.occupiedBy.asset,
                disk: edge.demand.occupiedBy.disk,
                proof: edge.demand.occupiedBy.proof,
              }
            : undefined
        }

        for (const item of pathOrder) visited.add(item.supply.asset.id)
      }

      // Emit AMBIGUOUS_MOVE conflicts for hashes that could not be matched uniquely (ERR-038).
      for (const sha of ambiguousHashes) {
        const supplies = (globalSupplyBySha.get(sha) ?? []).filter(
          s => !resolvedAssetIds.has(s.asset.id) || markedMissingByPlanIds.has(s.asset.id),
        )
        const demands = (globalDemandBySha.get(sha) ?? []).filter(
          d => !resolvedDiskCi.has(d.disk.relCi),
        )
        if (supplies.length === 0 || demands.length === 0) continue

        const paths = demands.map(d => d.disk.relRaw)
        const assetIds = supplies.map(s => s.asset.id)
        // Neither the source card nor the displaced owner of a candidate
        // path still has a confirmed binding. Release both atomically with
        // the conflict so every offered choice can pass rebind's guards.
        const displaced = new Map(supplies.map(s => [s.asset.id, s.asset]))
        for (const d of demands) {
          if (d.occupiedBy) displaced.set(d.occupiedBy.asset.id, d.occupiedBy.asset)
        }
        withTransaction(db, () => {
          const now = Date.now()
          for (const asset of displaced.values()) {
            if (resolvedAssetIds.has(asset.id)) continue
            report.markedMissing += setStatusMissingStmt.run(now, asset.id).changes
            markedMissingByPlanIds.add(asset.id)
            resolvedAssetIds.add(asset.id)
          }
          openConflictIfNew('AMBIGUOUS_MOVE', paths, {
            sha256: sha,
            candidatePaths: [...paths].sort(),
            candidateAssets: supplies.map(s => ({
              id: s.asset.id, relPath: s.asset.rel_path, status: 'missing',
            })),
          }, assetIds)
        })
        for (const d of demands) resolvedDiskCi.add(d.disk.relCi)
        for (const s of supplies) {
          if (s.kind === 'changed' && !globalSupplyBySha.has(s.proof.sha256)) {
            // The replacement at the old path is unrelated to any move.
            freedSlotsToAdopt.push({ disk: s.disk, proof: s.proof })
          }
        }
      }
    }

    // 6. Apply case-only / NFC↔NFD renames & same-SHA metadata updates
    if (metadataUpdates.length > 0) {
      withTransaction(db, () => {
        const now = Date.now()
        const docidsToSync: number[] = []
        for (const item of metadataUpdates) {
          const row = selectAssetByIdStmt.get(item.asset.id)
          if (!row || row.status !== 'ok' || row.rel_path_ci !== item.asset.rel_path_ci) continue
          const fileNameChanged = item.disk.fileName !== row.file_name
          updateAssetLocationStmt.run(
            item.disk.relNormalized,
            item.disk.relRaw,
            item.disk.relCi,
            item.disk.fileName,
            item.proof ? item.proof.size : item.disk.size,
            item.disk.mtimeMs,
            item.disk.identity,
            now,
            item.asset.id,
          )
          if (fileNameChanged) docidsToSync.push(item.asset.docid)
          report.updatedMetadata++
        }
        if (docidsToSync.length > 0) {
          syncAssetFts(db, docidsToSync)
        }
      })
    }

    // 7. Phase C: In-place byte modifications (ONLY when !partialScan; ERR-039)
    if (!report.partialScan) {
      for (const item of changedAtPath) {
        if (
          resolvedAssetIds.has(item.asset.id) ||
          skipPhaseCAssetIds.has(item.asset.id) ||
          resolvedDiskCi.has(item.disk.relCi)
        ) {
          continue
        }
        if (conflictPathsCi.has(item.disk.relCi) || reservedPathsCi.has(item.disk.relCi)) continue

        if (item.asset.is_trashed === 1) {
          openConflictIfNew(
            'TRASHED_FILE_CHANGED',
            [item.disk.relRaw],
            {
              assetId: item.asset.id,
              relPath: item.disk.relRaw,
              expectedSha256: item.asset.sha256,
              actualSha256: item.proof.sha256,
              expectedIdentity: item.asset.file_identity,
              actualIdentity: item.disk.identity,
            },
            [item.asset.id],
          )
          continue
        }

        const continuousIdentity =
          !runOpts.ignoreFileIdentity &&
          item.asset.file_identity !== null &&
          item.disk.identity === item.asset.file_identity

        if (!continuousIdentity) {
          openConflictIfNew(
            'EXTERNAL_REPLACE',
            [item.disk.relRaw],
            {
              assetId: item.asset.id,
              relPath: item.disk.relRaw,
              assetFileName: item.asset.file_name,
              assetTitle: item.asset.title,
              expectedSha256: item.asset.sha256,
              actualSha256: item.proof.sha256,
              expectedSize: item.asset.file_size,
              actualSize: item.proof.size,
              expectedIdentity: item.asset.file_identity,
              actualIdentity: item.disk.identity,
            },
            [item.asset.id],
          )
          continue
        }

        // Continuous file identity: re-probe and bump content_rev
        let probe: ProbedImage
        let verified: FileProof | null
        let stAfter: ReturnType<typeof lstatSync>
        try {
          const absPath = safePath(root, item.disk.relRaw)
          probe = await probeImage(absPath)
          verified = inspect(root, item.disk.relRaw)
          stAfter = lstatSync(absPath, { bigint: true, throwIfNoEntry: false })
        } catch (error) {
          if (isUnreadableError(error)) {
            recordUnreadable(item.disk.relRaw)
            // The scan can become partial after planning, during re-probe.
            break
          }
          openConflictIfNew(
            'EXTERNAL_REPLACE',
            [item.disk.relRaw],
            {
              assetId: item.asset.id,
              relPath: item.disk.relRaw,
              expectedSha256: item.asset.sha256,
              actualSha256: item.proof.sha256,
              expectedIdentity: item.asset.file_identity,
              actualIdentity: item.disk.identity,
              probeError: getErrorCode(error) ?? 'PROBE_FAILED',
            },
            [item.asset.id],
          )
          continue
        }

        if (!verified || !sameFile(verified, item.proof) || !stAfter || !stAfter.isFile()) {
          continue
        }

        const newRev = withTransaction(db, () => {
          const row = selectAssetByIdStmt.get(item.asset.id)
          if (
            !row ||
            row.status !== 'ok' ||
            row.is_trashed !== 0 ||
            row.content_rev !== item.asset.content_rev ||
            row.rel_path_ci !== item.disk.relCi ||
            hasActiveOpOnAssetStmt.pluck().get(item.asset.id) !== undefined
          ) {
            return null
          }
          const nextRev = row.content_rev + 1
          clearDerived(row.id)
          updateAssetContentStmt.run(
            item.disk.relNormalized,
            item.disk.relRaw,
            item.disk.relCi,
            item.disk.fileName,
            probe.ext,
            probe.mediaKind,
            probe.mimeType,
            verified.size,
            Number(stAfter.mtimeMs),
            fileIdentity(stAfter),
            probe.width,
            probe.height,
            verified.sha256,
            nextRev,
            buildExtraJson(probe),
            Date.now(),
            row.id,
          )
          syncAssetFts(db, [row.docid])
          return nextRev
        })

        if (newRev !== null) {
          report.updatedContent++
          opts?.onModifiedAsset?.(item.asset.id, newRev)
        }
      }
    }

    // 8. Phase D: Mark remaining absent ok assets as missing (ONLY when !partialScan)
    if (!report.partialScan) {
      const toMarkMissing = [...absentOkAssets, ...staleConflictBindings].filter(a => !resolvedAssetIds.has(a.id))
      if (toMarkMissing.length > 0) {
        withTransaction(db, () => {
          const now = Date.now()
          for (const asset of toMarkMissing) {
            if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined ||
                hasActiveOpOnPathStmt.pluck().get(asset.rel_path_ci) !== undefined) continue
            const current = selectAssetByIdStmt.get(asset.id)
            if (!current || current.content_rev !== asset.content_rev ||
                current.rel_path_raw !== asset.rel_path_raw) continue
            const changes = setStatusMissingStmt.run(now, asset.id).changes
            if (changes > 0) report.markedMissing++
          }
        })
      }
    }

    // 9. Phase E: Adopt remaining unmatched candidate files (including slots vacated by moved assets; ERR-040)
    const adoptionCandidates = [...unmatchedDisks, ...freedSlotsToAdopt]
    for (const entry of adoptionCandidates) {
      // Unseen descendants can still be the previous location of this file.
      if (report.partialScan) break
      if (resolvedDiskCi.has(entry.disk.relCi)) continue
      if (reservedPathsCi.has(entry.disk.relCi) || conflictPathsCi.has(entry.disk.relCi)) continue
      if (!isCandidateImageExt(entry.disk.fileName)) continue

      let absPath: string
      let probe: ProbedImage
      let verified: FileProof | null
      let stAfter: ReturnType<typeof lstatSync>
      try {
        absPath = safePath(root, entry.disk.relRaw)
        probe = await probeImage(absPath)
        verified = inspect(root, entry.disk.relRaw)
        stAfter = lstatSync(absPath, { bigint: true, throwIfNoEntry: false })
      } catch (error) {
        if (isUnreadableError(error)) {
          recordUnreadable(entry.disk.relRaw)
        }
        continue
      }

      if (!verified || !sameFile(verified, entry.proof) || !stAfter || !stAfter.isFile()) {
        continue
      }

      try {
        checkInput(root, stAfter)
      } catch {
        continue
      }

      const adoptedId = withTransaction(db, () => {
        if (isPathOccupied(entry.disk.relCi)) return null
        return adoptInCurrentTx(
          entry.disk,
          verified,
          Number(stAfter.mtimeMs),
          fileIdentity(stAfter),
          probe,
          Date.now(),
        )
      })
      if (adoptedId) {
        report.adopted++
      }
    }

    report.finishedAt = Date.now()
    lastReport = report
    return report
  }

  function verifyConflictDiskFile(
    relPath: string,
    allowedPaths: string[],
  ): {
    disk: DiskEntry
    proof: FileProof
    mtimeMs: number
    identity: string
    absPath: string
  } {
    const targetCi = pathKey(relPath)
    if (!allowedPaths.some(p => pathKey(p) === targetCi)) {
      throw safeDomainError('CONFLICT_STALE', 'Path does not match conflict candidates')
    }
    if (hasSystemDirSegment(relPath)) {
      throw safeDomainError('CONFLICT_STALE', 'Protected path')
    }
    let absPath: string
    try {
      absPath = safePath(root, relPath)
    } catch {
      throw safeDomainError('CONFLICT_STALE', 'Invalid conflict file path')
    }
    const st = lstatSync(absPath, { bigint: true, throwIfNoEntry: false })
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      throw safeDomainError('CONFLICT_STALE', 'Conflict file no longer available')
    }
    try {
      checkInput(root, st)
    } catch {
      throw safeDomainError('CONFLICT_STALE', 'Conflict file is protected')
    }
    let proof: FileProof | null
    try {
      proof = inspect(root, relPath)
    } catch {
      throw safeDomainError('CONFLICT_STALE', 'Failed to inspect conflict file')
    }
    if (!proof) {
      throw safeDomainError('CONFLICT_STALE', 'Conflict file missing')
    }
    const relNormalized = relPath.normalize('NFC')
    return {
      absPath,
      proof,
      mtimeMs: Number(st.mtimeMs),
      identity: fileIdentity(st),
      disk: {
        relRaw: relPath,
        relNormalized,
        relCi: targetCi,
        fileName: posix.basename(relNormalized),
        size: proof.size,
        mtimeMs: Number(st.mtimeMs),
        identity: fileIdentity(st),
      },
    }
  }

  async function resolveConflict(
    conflictId: string,
    resolution: ConflictResolution,
  ): Promise<void> {
    const conflict = selectConflictByIdStmt.get(conflictId)
    if (!conflict || conflict.resolved_at !== null) {
      throw safeDomainError('CONFLICT_STALE', 'Conflict not found or already resolved')
    }
    const parsed = parseCandidates(conflict.candidates_json)

    if (resolution.action === 'dismiss') {
      withTransaction(db, () => {
        const changes = resolveConflictStmt.run(Date.now(), conflictId).changes
        if (changes === 0) throw safeDomainError('CONFLICT_STALE', 'Conflict already resolved')
      })
      return
    }

    if (resolution.action === 'rebind') {
      const file = verifyConflictDiskFile(resolution.relPath, parsed.paths)
      const asset = selectAssetByIdStmt.get(resolution.assetId)
      if (!asset || asset.status !== 'missing' || !parsed.assetIds?.includes(asset.id) ||
          (conflict.reason !== 'AMBIGUOUS_MOVE' && conflict.reason !== 'TRASHED_FILE_MOVED')) {
        throw safeDomainError('CONFLICT_STALE', 'Target asset is not missing')
      }
      if (asset.sha256 !== file.proof.sha256) {
        throw safeDomainError('CONFLICT_STALE', 'File content no longer matches asset')
      }
      if (isPathOccupied(file.disk.relCi, asset.id)) {
        throw safeDomainError('CONFLICT_STALE', 'Target path is occupied')
      }
      if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
        throw safeDomainError('CONFLICT_STALE', 'Asset has active operation')
      }
      withTransaction(db, () => {
        const freshConflict = selectConflictByIdStmt.get(conflictId)
        if (!freshConflict || freshConflict.resolved_at !== null) {
          throw safeDomainError('CONFLICT_STALE', 'Conflict already resolved')
        }
        const freshAsset = selectAssetByIdStmt.get(asset.id)
        if (!freshAsset || freshAsset.status !== 'missing' || freshAsset.sha256 !== file.proof.sha256) {
          throw safeDomainError('CONFLICT_STALE', 'Asset state changed')
        }
        if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
          throw safeDomainError('CONFLICT_STALE', 'Asset has active operation')
        }
        if (isPathOccupied(file.disk.relCi, asset.id)) {
          throw safeDomainError('CONFLICT_STALE', 'Target path became occupied')
        }
        const now = Date.now()
        updateAssetLocationStmt.run(
          file.disk.relNormalized,
          file.disk.relRaw,
          file.disk.relCi,
          file.disk.fileName,
          file.proof.size,
          file.mtimeMs,
          file.identity,
          now,
          asset.id,
        )
        if (freshAsset.is_trashed === 1) {
          // Only this explicit choice renews the binding for a moved trash item.
          const snapshot = JSON.stringify({
            relPath: file.disk.relRaw, contentRev: freshAsset.content_rev,
            fileIdentity: file.identity, fileSize: file.proof.size, fileMtimeMs: file.mtimeMs,
          })
          db.prepare('UPDATE assets SET trash_snapshot_json = ? WHERE id = ?').run(snapshot, asset.id)
        }
        syncAssetFts(db, [freshAsset.docid])
        resolveConflictStmt.run(now, conflictId)
      })
      if (!asset.is_trashed) opts?.onModifiedAsset?.(asset.id, asset.content_rev)
      return
    }

    if (resolution.action === 'adopt_separate' || resolution.action === 'adopt_file') {
      const file = verifyConflictDiskFile(resolution.relPath, parsed.paths)
      if (isPathOccupied(file.disk.relCi)) {
        throw safeDomainError('CONFLICT_STALE', 'Path is already occupied')
      }
      const probe = await probeImage(file.absPath)
      const verified = inspect(root, file.disk.relRaw)
      if (!verified || !sameFile(verified, file.proof)) {
        throw safeDomainError('CONFLICT_STALE', 'File changed during resolution')
      }
      const adopted = withTransaction(db, () => {
        const freshConflict = selectConflictByIdStmt.get(conflictId)
        if (!freshConflict || freshConflict.resolved_at !== null) {
          throw safeDomainError('CONFLICT_STALE', 'Conflict already resolved')
        }
        const now = Date.now()
        const id = adoptInCurrentTx(file.disk, verified, file.mtimeMs, file.identity, probe, now)
        resolveConflictStmt.run(now, conflictId)
        return id
      })
      opts?.onModifiedAsset?.(adopted, 1)
      return
    }

    if (resolution.action === 'new_version') {
      const file = verifyConflictDiskFile(resolution.relPath, parsed.paths)
      const asset = selectAssetByIdStmt.get(resolution.assetId)
      if (!asset || asset.status !== 'ok' || asset.is_trashed !== 0 || asset.rel_path_ci !== file.disk.relCi) {
        throw safeDomainError('CONFLICT_STALE', 'Asset no longer matches conflict path')
      }
      if (
        typeof parsed.details.actualSha256 === 'string' &&
        parsed.details.actualSha256 !== file.proof.sha256
      ) {
        throw safeDomainError('CONFLICT_STALE', 'Disk file changed since conflict detection')
      }
      if (
        typeof parsed.details.expectedSha256 === 'string' &&
        parsed.details.expectedSha256 !== asset.sha256
      ) {
        throw safeDomainError('CONFLICT_STALE', 'Asset content changed since conflict detection')
      }
      if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
        throw safeDomainError('CONFLICT_STALE', 'Asset has active operation')
      }
      const probe = await probeImage(file.absPath)
      const verified = inspect(root, file.disk.relRaw)
      if (!verified || !sameFile(verified, file.proof)) {
        throw safeDomainError('CONFLICT_STALE', 'File changed during resolution')
      }
      const newRev = withTransaction(db, () => {
        const freshConflict = selectConflictByIdStmt.get(conflictId)
        if (!freshConflict || freshConflict.resolved_at !== null) {
          throw safeDomainError('CONFLICT_STALE', 'Conflict already resolved')
        }
        const freshAsset = selectAssetByIdStmt.get(asset.id)
        if (
          !freshAsset ||
          freshAsset.status !== 'ok' ||
          freshAsset.is_trashed !== 0 ||
          freshAsset.content_rev !== asset.content_rev ||
          freshAsset.rel_path_ci !== file.disk.relCi
        ) {
          throw safeDomainError('CONFLICT_STALE', 'Asset state changed')
        }
        if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
          throw safeDomainError('CONFLICT_STALE', 'Asset has active operation')
        }
        const nextRev = freshAsset.content_rev + 1
        clearDerived(freshAsset.id)
        const now = Date.now()
        updateAssetContentStmt.run(
          file.disk.relNormalized,
          file.disk.relRaw,
          file.disk.relCi,
          file.disk.fileName,
          probe.ext,
          probe.mediaKind,
          probe.mimeType,
          verified.size,
          file.mtimeMs,
          file.identity,
          probe.width,
          probe.height,
          verified.sha256,
          nextRev,
          buildExtraJson(probe),
          now,
          freshAsset.id,
        )
        syncAssetFts(db, [freshAsset.docid])
        resolveConflictStmt.run(now, conflictId)
        return nextRev
      })
      opts?.onModifiedAsset?.(asset.id, newRev)
      return
    }

    if (resolution.action === 'separate_asset') {
      const file = verifyConflictDiskFile(resolution.relPath, parsed.paths)
      const asset = selectAssetByIdStmt.get(resolution.assetId)
      if (!asset || asset.status !== 'ok' || asset.is_trashed !== 0 || asset.rel_path_ci !== file.disk.relCi) {
        throw safeDomainError('CONFLICT_STALE', 'Asset no longer matches conflict path')
      }
      if (
        typeof parsed.details.actualSha256 === 'string' &&
        parsed.details.actualSha256 !== file.proof.sha256
      ) {
        throw safeDomainError('CONFLICT_STALE', 'Disk file changed since conflict detection')
      }
      if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
        throw safeDomainError('CONFLICT_STALE', 'Asset has active operation')
      }
      const probe = await probeImage(file.absPath)
      const verified = inspect(root, file.disk.relRaw)
      if (!verified || !sameFile(verified, file.proof)) {
        throw safeDomainError('CONFLICT_STALE', 'File changed during resolution')
      }
      const adopted = withTransaction(db, () => {
        const freshConflict = selectConflictByIdStmt.get(conflictId)
        if (!freshConflict || freshConflict.resolved_at !== null) {
          throw safeDomainError('CONFLICT_STALE', 'Conflict already resolved')
        }
        const freshAsset = selectAssetByIdStmt.get(asset.id)
        if (!freshAsset || freshAsset.status !== 'ok' || freshAsset.rel_path_ci !== file.disk.relCi) {
          throw safeDomainError('CONFLICT_STALE', 'Asset state changed')
        }
        if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
          throw safeDomainError('CONFLICT_STALE', 'Asset has active operation')
        }
        const now = Date.now()
        setStatusMissingStmt.run(now, freshAsset.id)
        const id = adoptInCurrentTx(file.disk, verified, file.mtimeMs, file.identity, probe, now)
        resolveConflictStmt.run(now, conflictId)
        return id
      })
      opts?.onModifiedAsset?.(adopted, 1)
      return
    }

    if (resolution.action === 'detach_and_adopt') {
      const file = verifyConflictDiskFile(resolution.relPath, parsed.paths)
      if (
        typeof parsed.details.actualSha256 === 'string' &&
        parsed.details.actualSha256 !== file.proof.sha256
      ) {
        throw safeDomainError('CONFLICT_STALE', 'Disk file changed since conflict detection')
      }
      if (hasActiveOpOnPathStmt.pluck().get(file.disk.relCi) !== undefined) {
        throw safeDomainError('CONFLICT_STALE', 'Path has active operation')
      }
      const probe = await probeImage(file.absPath)
      const verified = inspect(root, file.disk.relRaw)
      if (!verified || !sameFile(verified, file.proof)) {
        throw safeDomainError('CONFLICT_STALE', 'File changed during resolution')
      }
      const adopted = withTransaction(db, () => {
        const freshConflict = selectConflictByIdStmt.get(conflictId)
        if (!freshConflict || freshConflict.resolved_at !== null) {
          throw safeDomainError('CONFLICT_STALE', 'Conflict already resolved')
        }
        const now = Date.now()
        const occupant = selectOkAssetByPathCiStmt.get(file.disk.relCi)
        if (occupant) {
          if (hasActiveOpOnAssetStmt.pluck().get(occupant.id) !== undefined) {
            throw safeDomainError('CONFLICT_STALE', 'Occupying asset has active operation')
          }
          setStatusMissingStmt.run(now, occupant.id)
        }
        const id = adoptInCurrentTx(file.disk, verified, file.mtimeMs, file.identity, probe, now)
        resolveConflictStmt.run(now, conflictId)
        return id
      })
      opts?.onModifiedAsset?.(adopted, 1)
      return
    }
  }

  async function relinkMissingAsset(
    assetId: string,
    candidateAbsPath: string,
  ): Promise<AssetDetail> {
    const asset = selectAssetByIdStmt.get(assetId)
    if (!asset) {
      throw safeDomainError('NOT_FOUND', 'Asset not found')
    }
    if (asset.status !== 'missing') {
      throw safeDomainError('CONFLICT_STALE', 'Asset is not missing')
    }
    if (asset.is_trashed !== 0) {
      throw safeDomainError('CONFLICT_STALE', 'Restore asset from Trash before relinking')
    }
    if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
      throw safeDomainError('HAS_ACTIVE_OP', 'Asset has an active operation')
    }
    if (!isAbsolute(candidateAbsPath)) {
      throw safeDomainError('FILE_UNAVAILABLE', 'Candidate path must be absolute')
    }

    const st = lstatSync(candidateAbsPath, { bigint: true, throwIfNoEntry: false })
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      throw safeDomainError('FILE_UNAVAILABLE', 'Candidate file is unavailable or indirect')
    }

    let realRoot: string
    let realCandidate: string
    try {
      realRoot = realpathSync.native(root)
      realCandidate = realpathSync.native(candidateAbsPath)
    } catch {
      throw safeDomainError('FILE_UNAVAILABLE', 'Unable to resolve candidate path')
    }

    const relFromRoot = relative(realRoot, realCandidate)
    if (
      !relFromRoot ||
      isAbsolute(relFromRoot) ||
      relFromRoot === '..' ||
      relFromRoot.startsWith('..' + sep)
    ) {
      throw safeDomainError('FILE_UNAVAILABLE', 'Candidate file must be inside the Vault')
    }

    const relRaw = relFromRoot.split(sep).join('/')
    if (hasSystemDirSegment(relRaw)) {
      throw safeDomainError('FILE_UNAVAILABLE', 'Cannot relink to protected Vault directory')
    }

    let absSafe: string
    try {
      absSafe = safePath(root, relRaw)
    } catch {
      throw safeDomainError('FILE_UNAVAILABLE', 'Candidate path violates Vault boundaries')
    }

    try {
      checkInput(root, st)
    } catch {
      throw safeDomainError('FILE_UNAVAILABLE', 'Cannot relink to protected Vault file')
    }

    const relNormalized = relRaw.normalize('NFC')
    const relCi = pathKey(relRaw)
    const fileName = posix.basename(relNormalized)

    if (isPathOccupied(relCi, asset.id)) {
      throw safeDomainError('CONFLICT_STALE', 'Candidate path is already occupied')
    }

    const proof = inspect(root, relRaw)
    if (!proof) {
      throw safeDomainError('FILE_UNAVAILABLE', 'Candidate file disappeared')
    }
    const probe = await probeImage(absSafe)
    const verified = inspect(root, relRaw)
    const stAfter = lstatSync(absSafe, { bigint: true, throwIfNoEntry: false })
    if (!verified || !sameFile(verified, proof) || !stAfter || !stAfter.isFile()) {
      throw safeDomainError('FILE_UNAVAILABLE', 'Candidate file changed during relink')
    }

    const shaChanged = verified.sha256 !== asset.sha256
    const newRev = withTransaction(db, () => {
      const fresh = selectAssetByIdStmt.get(asset.id)
      if (!fresh || fresh.status !== 'missing') {
        throw safeDomainError('CONFLICT_STALE', 'Asset state changed')
      }
      if (hasActiveOpOnAssetStmt.pluck().get(asset.id) !== undefined) {
        throw safeDomainError('HAS_ACTIVE_OP', 'Asset has an active operation')
      }
      if (isPathOccupied(relCi, asset.id)) {
        throw safeDomainError('CONFLICT_STALE', 'Candidate path became occupied')
      }
      const now = Date.now()
      const nextRev = shaChanged ? fresh.content_rev + 1 : fresh.content_rev
      if (shaChanged) {
        clearDerived(fresh.id)
        updateAssetContentStmt.run(
          relNormalized,
          relRaw,
          relCi,
          fileName,
          probe.ext,
          probe.mediaKind,
          probe.mimeType,
          verified.size,
          Number(stAfter.mtimeMs),
          fileIdentity(stAfter),
          probe.width,
          probe.height,
          verified.sha256,
          nextRev,
          buildExtraJson(probe),
          now,
          fresh.id,
        )
      } else {
        updateAssetLocationStmt.run(
          relNormalized,
          relRaw,
          relCi,
          fileName,
          verified.size,
          Number(stAfter.mtimeMs),
          fileIdentity(stAfter),
          now,
          fresh.id,
        )
      }
      syncAssetFts(db, [fresh.docid])
      return nextRev
    })

    if (shaChanged) {
      opts?.onModifiedAsset?.(asset.id, newRev)
    }

    const detail = opts?.getAssetDetail?.(assetId) ?? loadAssetDetailFallback(db, assetId)
    if (!detail) {
      throw safeDomainError('NOT_FOUND', 'Asset not found after relink')
    }
    return detail
  }

  return {
    reconcile,
    listOpenConflicts,
    resolveConflict,
    relinkMissingAsset,
    getLastReport,
  }
}
