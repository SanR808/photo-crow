import { randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import Database from 'better-sqlite3'
import type { RestoreReport, SnapshotEntry, SnapshotKind } from '@photo-crow/shared-types'
import { inspectCatalog, schema, verifyCatalog, verifyIntegrity } from './catalog'
import { readCatalogImage } from './catalog-image'
import { hashFileSha256 } from './export'
import { type FileProof, checkFreeSpace, fileIdentity, inspect, sameFile } from './files'
import { rebuildAllFts, safeDomainError, verifyFtsConsistency } from './fts'
import { acquire, databasePath, privatePath, readVaultManifest, requireTestVolume } from './ownership'
import { pathKey, safePath } from './path'

export const SNAPSHOT_NAME_RE =
  /^snapshot-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-(manual|daily|pre-migration)-([a-f0-9]{8})\.db$/

const BACKUP_OVERHEAD_BYTES = 1024 * 1024
const UUID_V4_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const MAX_DAILY_KEEP = 7
const MAX_WEEKLY_KEEP = 4
const MAX_MONTHLY_KEEP = 3
const MAX_MANUAL_KEEP = 10

const README_CONTENT =
  'Библиотека Photo Crow. Закройте приложение перед копированием всей папки.\r\n' +
  'Сохраняйте оригиналы и .photocrow вместе. При ошибке открытия оставьте исходную копию без изменений.\r\n'

function formatSnapshotStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-')
}

function parseSnapshotStamp(stamp: string): number {
  const iso = stamp.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1T$2:$3:$4.$5Z')
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) {
    throw safeDomainError('INVALID_BACKUP', 'Invalid snapshot timestamp')
  }
  return ms
}

function estimateDbBytes(db: Database.Database): number {
  const pageCount = Number(db.pragma('page_count', { simple: true }) ?? 0)
  const pageSize = Number(db.pragma('page_size', { simple: true }) ?? 4096)
  return Math.max(0, pageCount * pageSize)
}

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function utcMonthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7)
}

function isoWeekKey(ms: number): string {
  const d = new Date(ms)
  const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const day = tmp.getUTCDay() || 7
  tmp.setUTCDate(tmp.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

function isInsideOrEqual(basePath: string, candidatePath: string): boolean {
  const rel = relative(basePath, candidatePath)
  if (rel === '') return true
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    return true
  }
  if (process.platform === 'win32') {
    const relFolded = relative(pathKey(basePath), pathKey(candidatePath))
    return relFolded === '' || (!isAbsolute(relFolded) && relFolded !== '..' && !relFolded.startsWith('..' + sep))
  }
  return false
}

function resolveForBoundaryCheck(targetPath: string): string {
  let current = targetPath
  const tail: string[] = []
  while (true) {
    const st = lstatSync(current, { throwIfNoEntry: false })
    if (st) {
      return join(realpathSync.native(current), ...tail.reverse())
    }
    const parent = dirname(current)
    if (parent === current) {
      return targetPath
    }
    tail.push(current.slice(parent.length).replace(/^[\\/]+/, ''))
    current = parent
  }
}

export function verifySnapshotFile(filePath: string, expectedVaultId?: string): { vaultId: string; schema: number } {
  const { db, vaultId, schema } = openVerifiedSnapshot(filePath, expectedVaultId)
  db.close()
  return { vaultId, schema }
}

// The caller owns this exact verified, read-only image. Never reopen the path
// for browsing: a second read could return a different Vault or schema.
export function openVerifiedSnapshot(filePath: string, expectedVaultId?: string) {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
    throw safeDomainError('INVALID_BACKUP', 'Snapshot file is missing or invalid')
  }

  let db: Database.Database
  try {
    db = readCatalogImage(filePath)
  } catch (error) {
    throw safeDomainError('INVALID_BACKUP', error instanceof Error ? error.message : 'Cannot open snapshot')
  }

  try {
    const vaultId = db
      .prepare<[string], string>('SELECT value FROM kv_meta WHERE key = ?')
      .pluck()
      .get('vaultId')
    if (typeof vaultId !== 'string' || !vaultId) {
      throw safeDomainError('INVALID_BACKUP', 'Snapshot missing vaultId metadata')
    }
    if (expectedVaultId !== undefined && vaultId !== expectedVaultId) {
      throw safeDomainError('INVALID_BACKUP', 'Snapshot vaultId mismatch')
    }

    // ERR-049: a snapshot is usable only if the live catalog would accept it.
    const schema = verifyCatalog(db, vaultId)
    verifyIntegrity(db)
    return { db, vaultId, schema }
  } catch (error) {
    db.close()
    if (error && typeof error === 'object' && 'code' in error && error.code === 'INVALID_BACKUP') {
      throw error
    }
    throw safeDomainError('INVALID_BACKUP', error instanceof Error ? error.message : 'Snapshot verification failed')
  }
}

function readSnapshotEntries(root: string, expectedVaultId?: string): SnapshotEntry[] {
  let backupsDir: string
  try {
    backupsDir = safePath(root, '.photocrow/backups')
  } catch {
    return []
  }

  let dirents
  try {
    dirents = readdirSync(backupsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const entries: SnapshotEntry[] = []
  for (const ent of dirents) {
    if (ent.isSymbolicLink()) continue
    const match = SNAPSHOT_NAME_RE.exec(ent.name)
    if (!match) continue
    const [, stamp, kind] = match
    let filePath: string
    try {
      filePath = privatePath(root, 'backups/' + ent.name)
    } catch {
      continue
    }
    const st = lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue

    let createdAt: number
    try {
      createdAt = parseSnapshotStamp(stamp)
    } catch {
      continue
    }

    let verified = false
    try {
      verifySnapshotFile(filePath, expectedVaultId)
      verified = true
    } catch {
      // Leave unverified files visible but ineligible for rotation or restoration.
    }

    entries.push({
      id: ent.name,
      fileName: ent.name,
      kind: kind as SnapshotKind,
      createdAt,
      sizeBytes: st.size,
      verified,
      includesOriginals: false,
    })
  }

  entries.sort((a, b) => b.createdAt - a.createdAt || b.fileName.localeCompare(a.fileName))
  return entries
}

function rotateSnapshots(root: string, protectedFileName: string, expectedVaultId: string, occupied: Set<string>): void {
  const entries = readSnapshotEntries(root, expectedVaultId).filter(e => e.verified && !occupied.has(e.fileName))
  if (!entries.some(e => e.fileName === protectedFileName)) {
    throw safeDomainError('INVALID_BACKUP', 'Published snapshot unavailable')
  }
  const keep = new Set<string>([protectedFileName])

  // Protect the latest pre-migration snapshot separately.
  const latestPreMigration = entries.find(e => e.kind === 'pre-migration')
  if (latestPreMigration) {
    keep.add(latestPreMigration.fileName)
  }

  // Keep up to MAX_MANUAL_KEEP newest manual snapshots.
  let manualKept = 0
  for (const entry of entries) {
    if (entry.kind !== 'manual') continue
    if (manualKept < MAX_MANUAL_KEEP) {
      keep.add(entry.fileName)
      manualKept++
    }
  }

  // Keep up to 7 daily, 4 weekly, and 3 monthly snapshots.
  const dailyKeys = new Set<string>()
  const weeklyKeys = new Set<string>()
  const monthlyKeys = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'daily') continue
    const dKey = utcDayKey(entry.createdAt)
    const wKey = isoWeekKey(entry.createdAt)
    const mKey = utcMonthKey(entry.createdAt)
    let kept = false
    if (!dailyKeys.has(dKey) && dailyKeys.size < MAX_DAILY_KEEP) {
      dailyKeys.add(dKey)
      kept = true
    }
    if (!weeklyKeys.has(wKey) && weeklyKeys.size < MAX_WEEKLY_KEEP) {
      weeklyKeys.add(wKey)
      kept = true
    }
    if (!monthlyKeys.has(mKey) && monthlyKeys.size < MAX_MONTHLY_KEEP) {
      monthlyKeys.add(mKey)
      kept = true
    }
    if (kept) {
      keep.add(entry.fileName)
    }
  }

  for (const entry of entries) {
    if (keep.has(entry.fileName)) continue
    try {
      const path = privatePath(root, 'backups/' + entry.fileName)
      const before = lstatSync(path, { bigint: true })
      verifySnapshotFile(path, expectedVaultId)
      const current = lstatSync(privatePath(root, 'backups/' + entry.fileName), { bigint: true })
      if (fileIdentity(current) !== fileIdentity(before) || current.size !== before.size ||
          current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) continue
      unlinkSync(path)
    } catch {
      // Ignore cleanup errors for rotated snapshots.
    }
  }
}

export function createSnapshot(
  root: string,
  db: Database.Database,
  vaultId: string,
  kind: SnapshotKind,
  opts?: { freeSpaceOverrideBytes?: number },
): SnapshotEntry {
  return publishSnapshot(root, db, vaultId, kind, opts).entry
}

function publishSnapshot(
  root: string,
  db: Database.Database,
  vaultId: string,
  kind: SnapshotKind,
  opts?: { freeSpaceOverrideBytes?: number },
): { entry: SnapshotEntry; proof: FileProof } {
  if (db.inTransaction) {
    throw safeDomainError('INVALID_BACKUP', 'Cannot create snapshot inside SQL transaction')
  }

  const backupsDir = safePath(root, '.photocrow/backups')
  mkdirSync(backupsDir, { recursive: true })

  const requiredBytes = estimateDbBytes(db) + BACKUP_OVERHEAD_BYTES
  if (opts?.freeSpaceOverrideBytes !== undefined) {
    if (requiredBytes > opts.freeSpaceOverrideBytes) {
      throw Object.assign(new Error('Not enough free space'), { code: 'ENOSPC' })
    }
  } else {
    checkFreeSpace(backupsDir, requiredBytes)
  }

  const createdAt = Date.now()
  const stamp = formatSnapshotStamp(createdAt)
  const hex = randomBytes(4).toString('hex')
  const tmpName = `.tmp-${stamp}-${hex}.db`
  const tmpPath = privatePath(root, 'backups/' + tmpName)
  const tmpRel = '.photocrow/backups/' + tmpName
  // VACUUM INTO accepts an empty file. Reserve it exclusively and keep its
  // handle open so the temporary path cannot silently acquire a different ID.
  const fd = openSync(tmpPath, 'wx+')
  const occupied = new Set<string>()
  let fileName: string
  let proof: FileProof
  try {
    const identity = fileIdentity(fstatSync(fd, { bigint: true }))
    db.prepare('VACUUM INTO ?').run(tmpPath)
    fsyncSync(fd)
    const created = inspect(root, tmpRel)
    verifySnapshotFile(tmpPath, vaultId)
    if (!created || created.dev + ':' + created.ino !== identity) {
      throw safeDomainError('INVALID_BACKUP', 'Snapshot temporary file changed')
    }
    proof = created

    // ERR-051: link is exclusive on NTFS. A competing file keeps its name
    // and contents. Only the verified temporary name may be unlinked.
    for (;;) {
      fileName = `snapshot-${stamp}-${kind}-${randomBytes(4).toString('hex')}.db`
      const finalPath = safePath(root, '.photocrow/backups/' + fileName)
      try {
        linkSync(tmpPath, finalPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          occupied.add(fileName)
          continue
        }
        throw err
      }
      const target = lstatSync(finalPath, { bigint: true })
      if (!target.isFile() || target.nlink !== 2n || fileIdentity(target) !== identity ||
          !sameFile(proof, inspect(root, tmpRel))) {
        throw safeDomainError('INVALID_BACKUP', 'Snapshot publication changed')
      }
      const current = lstatSync(safePath(root, tmpRel), { bigint: true })
      if (current.nlink !== 2n || fileIdentity(current) !== identity) {
        throw safeDomainError('INVALID_BACKUP', 'Snapshot temporary file replaced')
      }
      unlinkSync(tmpPath)
      break
    }
  } finally {
    // On error leave uncertain files untouched.
    closeSync(fd)
  }

  if (!sameFile(proof, inspect(root, '.photocrow/backups/' + fileName))) {
    throw safeDomainError('INVALID_BACKUP', 'Published snapshot changed')
  }
  // A failed rehearsal must not evict a previously verified rollback point.
  if (kind !== 'pre-migration') rotateSnapshots(root, fileName, vaultId, occupied)

  return {
    proof,
    entry: { id: fileName, fileName, kind, createdAt, sizeBytes: proof.size, verified: true, includesOriginals: false },
  }
}

export type MigrationBackup = Readonly<{
  sourceVaultRoot: string
  expectedVaultId: string
  snapshotFileName: string
  expectedSnapshotSha256: string
  version: number
}>

// Synchronous owner only. Neither the live catalog nor its recovery engines
// are opened for writing. An actual exclusive snapshot write also tests the
// directory ACL and flush, which access(W_OK) alone cannot prove on Windows.
export function withMigrationPreflight<T>(
  root: string, vaultId: string, run: (backup: MigrationBackup, source: Database.Database) => T,
): T {
  requireTestVolume(root)
  const release = acquire(root, false)
  try {
    if (readVaultManifest(root).vaultId !== vaultId) throw new Error('Registered Vault identity mismatch')
    const { db, version } = inspectCatalog(root, vaultId)
    try {
      if (version >= schema) throw new Error('Catalog is already current')
      const bytes = estimateDbBytes(db)
      checkFreeSpace(safePath(root, '.photocrow'), bytes * 3 + BACKUP_OVERHEAD_BYTES)
      closeSync(openSync(databasePath(root, 'library.db'), 'r+'))
      const { entry, proof } = publishSnapshot(root, db, vaultId, 'pre-migration')
      const path = privatePath(root, 'backups/' + entry.fileName)
      if (verifySnapshotFile(path, vaultId).schema !== version ||
          !sameFile(proof, inspect(root, '.photocrow/backups/' + entry.fileName))) {
        throw safeDomainError('INVALID_BACKUP', 'Migration snapshot changed')
      }
      return run(Object.freeze({
        sourceVaultRoot: root, expectedVaultId: vaultId, snapshotFileName: entry.fileName,
        expectedSnapshotSha256: proof.sha256, version,
      }), db)
    } finally { db.close() }
  } finally { release() }
}

export function listSnapshots(root: string, expectedVaultId?: string): SnapshotEntry[] {
  return readSnapshotEntries(root, expectedVaultId)
}

export function shouldCreateDailySnapshot(root: string, expectedVaultId?: string): boolean {
  const todayKey = utcDayKey(Date.now())
  const snapshots = listSnapshots(root, expectedVaultId)
  return !snapshots.some(s => s.kind === 'daily' && s.verified && utcDayKey(s.createdAt) === todayKey)
}

function readSourceVaultName(root: string): string {
  try {
    const file = privatePath(root, 'vault.json')
    if (lstatSync(file).size > 4096) return 'Photo Crow'
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
      return parsed.name
    }
  } catch {
    // Fallback name when source vault.json is missing or corrupt.
  }
  return 'Photo Crow'
}

type CollectedFile = {
  rel: string
  abs: string
  size: number
}

function collectVaultOriginals(sourceRoot: string): CollectedFile[] {
  const files: CollectedFile[] = []

  function walk(absDir: string, relPrefix: string): void {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (relPrefix === '' && pathKey(ent.name) === '.photocrow') continue
      if (ent.isSymbolicLink()) continue
      const abs = join(absDir, ent.name)
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      const st = lstatSync(abs, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink()) continue
      // Skip Windows NTFS junctions / reparse points (they report isSymbolicLink() === false).
      try {
        const real = realpathSync.native(abs)
        if (relative(abs, real) !== '') continue
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(abs, rel)
      } else if (st.isFile()) {
        files.push({ rel, abs, size: st.size })
      }
    }
  }

  walk(sourceRoot, '')
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return files
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed payload.
  }
  return {}
}

export function restoreSnapshotToCopy(opts: {
  sourceVaultRoot: string
  snapshotFileName: string
  destDir: string
  asNewClone?: boolean
  deleteCacheOnly?: boolean
  expectedVaultId?: string
  expectedSnapshotSha256?: string
}): RestoreReport {
  const { sourceVaultRoot, snapshotFileName, destDir, asNewClone = false, expectedVaultId } = opts

  if (
    !SNAPSHOT_NAME_RE.test(snapshotFileName) ||
    snapshotFileName.includes('/') ||
    snapshotFileName.includes('\\') ||
    snapshotFileName.includes('..')
  ) {
    throw safeDomainError('INVALID_BACKUP', 'Invalid snapshot file name')
  }

  if (!isAbsolute(sourceVaultRoot) || !isAbsolute(destDir)) {
    throw safeDomainError('RESTORE_FAILED', 'Paths must be absolute')
  }

  const srcSt = lstatSync(sourceVaultRoot, { throwIfNoEntry: false })
  if (!srcSt || !srcSt.isDirectory() || srcSt.isSymbolicLink()) {
    throw safeDomainError('RESTORE_FAILED', 'Source vault directory unavailable')
  }
  const sourceReal = realpathSync.native(sourceVaultRoot)
  const destResolved = resolveForBoundaryCheck(destDir)

  if (isInsideOrEqual(sourceReal, destResolved) || isInsideOrEqual(destResolved, sourceReal)) {
    throw safeDomainError('RESTORE_FAILED', 'Restore destination must be outside source vault')
  }

  const destSt = lstatSync(destDir, { throwIfNoEntry: false })
  if (destSt) {
    if (!destSt.isDirectory() || destSt.isSymbolicLink()) {
      throw safeDomainError('RESTORE_FAILED', 'Restore destination must be an empty directory')
    }
    if (readdirSync(destDir).length > 0) {
      throw safeDomainError('RESTORE_FAILED', 'Restore destination directory must be empty')
    }
  }

  const snapshotPath = privatePath(sourceVaultRoot, 'backups/' + snapshotFileName)
  const snapshotSt = lstatSync(snapshotPath, { throwIfNoEntry: false })
  if (!snapshotSt || !snapshotSt.isFile() || snapshotSt.isSymbolicLink()) {
    throw safeDomainError('INVALID_BACKUP', 'Snapshot file not found')
  }
  const proof = inspect(sourceVaultRoot, '.photocrow/backups/' + snapshotFileName)
  if (!proof) throw safeDomainError('INVALID_BACKUP', 'Snapshot unavailable')
  if (opts.expectedSnapshotSha256 !== undefined && proof.sha256 !== opts.expectedSnapshotSha256) {
    throw safeDomainError('INVALID_BACKUP', 'Migration snapshot SHA-256 mismatch')
  }
  const verified = verifySnapshotFile(snapshotPath, expectedVaultId)
  const vaultName = readSourceVaultName(sourceVaultRoot)
  const originals = collectVaultOriginals(sourceReal)

  const requiredBytes =
    originals.reduce((sum, item) => sum + item.size, 0) + snapshotSt.size + BACKUP_OVERHEAD_BYTES

  const spaceCheckDir = destSt ? destDir : dirname(destResolved)
  if (lstatSync(spaceCheckDir, { throwIfNoEntry: false })) {
    checkFreeSpace(spaceCheckDir, requiredBytes)
  } else {
    mkdirSync(dirname(destDir), { recursive: true })
    checkFreeSpace(dirname(destDir), requiredBytes)
  }

  if (!destSt) {
    mkdirSync(destDir, { recursive: true })
  }

  // Copy all originals, skipping .photocrow/ entirely.
  for (const item of originals) {
    const destFile = join(destDir, ...item.rel.split('/'))
    mkdirSync(dirname(destFile), { recursive: true })
    copyFileSync(item.abs, destFile, constants.COPYFILE_EXCL)
  }

  // Create clean .photocrow layout without cache/WAL/SHM/lock leftovers.
  const metaDir = join(destDir, '.photocrow')
  mkdirSync(metaDir, { recursive: true })
  for (const sub of ['backups', 'staging', 'pending-trash', 'thumbs/sm', 'thumbs/md', 'proxies']) {
    mkdirSync(join(metaDir, ...sub.split('/')), { recursive: true })
  }
  writeFileSync(join(metaDir, 'README.txt'), README_CONTENT, { flag: 'wx', flush: true })

  // Copy verified snapshot as library.db.
  const restoredDbPath = join(metaDir, 'library.db')
  copyFileSync(snapshotPath, restoredDbPath, constants.COPYFILE_EXCL)
  // ERR-050: copying originals can take minutes. Validate the actual copy,
  // including same-Vault substitutions, before writing anything into its DB.
  if (hashFileSha256(restoredDbPath) !== proof.sha256) {
    throw safeDomainError('INVALID_BACKUP', 'Snapshot changed during restore')
  }
  verifySnapshotFile(restoredDbPath, verified.vaultId)

  const targetVaultId = asNewClone ? randomUUID() : verified.vaultId
  if (!UUID_V4_RE.test(targetVaultId) && asNewClone) {
    throw safeDomainError('RESTORE_FAILED', 'Generated invalid clone vaultId')
  }

  let frozenOpsCount = 0
  let ftsOk = false
  let assetsTotal = 0
  let verifiedOriginals = 0
  let missingOriginals = 0
  let hashMismatches = 0

  const db = new Database(restoredDbPath, { fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    verifyCatalog(db, verified.vaultId)
    db.pragma('journal_mode=WAL')
    db.pragma('synchronous=FULL')

    db.transaction(() => {
      if (asNewClone) {
        db.prepare('INSERT OR REPLACE INTO kv_meta(key, value) VALUES (?, ?)').run('vaultId', targetVaultId)
      }

      // DATA 3.6 / DB-03: freeze all incomplete physical operations before first normal open.
      const pendingOps = db
        .prepare<[], { op_id: string; state: string; payload_json: string }>(
          "SELECT op_id, state, payload_json FROM file_ops WHERE state NOT IN ('done', 'cancelled')",
        )
        .all()
      const updateOp = db.prepare(
        "UPDATE file_ops SET state = 'attention', error_code = 'RESTORED_REQUIRES_REVIEW', payload_json = ?, updated_at = ? WHERE op_id = ?",
      )
      const now = Date.now()
      for (const op of pendingOps) {
        const payload = parseJsonObject(op.payload_json)
        const restoredFromState =
          typeof payload.restoredFromState === 'string' ? payload.restoredFromState : op.state
        const nextPayload = {
          ...payload,
          restoredFromState,
          manualReview: true,
        }
        updateOp.run(JSON.stringify(nextPayload), now, op.op_id)
        frozenOpsCount++
      }
    }).immediate()

    const ftsBefore = verifyFtsConsistency(db)
    if (!ftsBefore.ok) {
      rebuildAllFts(db)
      ftsOk = verifyFtsConsistency(db).ok
    } else {
      ftsOk = true
    }

    const assetRows = db
      .prepare<[], { id: string; rel_path_raw: string; sha256: string; status: string }>(
        'SELECT id, rel_path_raw, sha256, status FROM assets ORDER BY docid ASC',
      )
      .all()
    assetsTotal = assetRows.length
    const verifiedCopies: { id: string; identity: string; size: number; mtime: number }[] = []
    for (const row of assetRows) {
      if (row.status !== 'ok') {
        missingOriginals++
        continue
      }
      let proof = null
      let mtime = 0
      try {
        const stat = lstatSync(safePath(destDir, row.rel_path_raw), { bigint: true })
        proof = inspect(destDir, row.rel_path_raw)
        if (proof && fileIdentity(stat) !== `${proof.dev}:${proof.ino}`) proof = null
        mtime = Number(stat.mtimeMs)
      } catch {
        proof = null
      }
      if (!proof) {
        missingOriginals++
      } else if (proof.sha256 === row.sha256) {
        verifiedCopies.push({
          id: row.id, identity: `${proof.dev}:${proof.ino}`, size: proof.size, mtime,
        })
        verifiedOriginals++
      } else {
        hashMismatches++
      }
    }

    // The clone has its own filesystem identities. Only bind files whose bytes
    // were verified, and never advance a frozen operation in the process.
    const bind = db.prepare(`
      UPDATE assets SET file_identity = @identity, file_size = @size, file_mtime_ms = @mtime,
        trash_snapshot_json = CASE WHEN is_trashed = 1 AND trash_sha256 = sha256
          AND json_extract(trash_snapshot_json, '$.relPath') = rel_path_raw
          THEN json_set(trash_snapshot_json, '$.fileIdentity', @identity,
                        '$.fileSize', @size, '$.fileMtimeMs', @mtime)
          ELSE trash_snapshot_json END
      WHERE id = @id
    `)
    db.transaction(() => {
      for (const copy of verifiedCopies) bind.run(copy)
    }).immediate()

    db.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }

  const manifest = {
    vaultId: targetVaultId,
    name: vaultName,
    createdAt: Date.now(),
    formatVersion: 1,
  }
  writeFileSync(join(metaDir, 'vault.json'), JSON.stringify(manifest), { flag: 'wx', flush: true })

  const release = acquire(destDir, true)
  release()

  return {
    vaultId: targetVaultId,
    assetsTotal,
    verifiedOriginals,
    missingOriginals,
    hashMismatches,
    frozenOpsCount,
    ftsOk,
  }
}
