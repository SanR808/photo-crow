import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import Database from 'better-sqlite3'
import { type MigrationBackup, SNAPSHOT_NAME_RE, restoreSnapshotToCopy, withMigrationPreflight } from './backup'
import {
  hashKey, inspectCatalog, migrations, schema, scriptHash, verifyCatalog, verifyIntegrity,
} from './catalog'
import { checkFreeSpace, fileIdentity, inspect } from './files'
import { verifyFtsConsistency } from './fts'
import { acquire, databasePath, readVaultManifest, requireTestVolume } from './ownership'

// Internal copy only. No IPC, arbitrary script loader, in-place replacement,
// import recovery or trash dispatch. The caller retains this receipt on interruption.
export type MigrationRun = Readonly<{
  backup: MigrationBackup
  destDir: string
  catalogId: string
  baseline: string
  absentAtPurge: readonly string[]
}>
type FaultPoint = (point: string, version: number, run: MigrationRun) => void

// Compare the v1 record set in a stable order, independently of FTS and of
// filesystem identities rebound by restore. Include unfinished reservations and
// payloads with the single, expected transition to manual review.
function fingerprint(db: Database.Database, restored: boolean) {
  const hash = createHash('sha256')
  const add = (value: unknown) => hash.update(JSON.stringify(value) + '\n')
  for (const [table, order] of [
    ['assets', 'docid'], ['asset_sources', 'id'], ['folders', 'id'], ['asset_folders', 'asset_id,folder_id'],
    ['tag_groups', 'id'], ['tags', 'id'], ['asset_tags', 'asset_id,tag_id'], ['fs_conflicts', 'id'],
    ['file_ops', 'op_id'],
  ]) {
    add(table)
    for (const row of db.prepare<[], Record<string, unknown>>('SELECT * FROM ' + table + ' ORDER BY ' + order).iterate()) {
      if (table === 'assets') {
        delete row.file_identity
        delete row.file_mtime_ms
        if (typeof row.trash_snapshot_json === 'string') {
          const trash = JSON.parse(row.trash_snapshot_json)
          delete trash.fileIdentity
          delete trash.fileMtimeMs
          delete trash.fileSize
          row.trash_snapshot_json = trash
        }
      }
      if (table === 'file_ops' && row.state !== 'done' && row.state !== 'cancelled') {
        const payload = JSON.parse(String(row.payload_json))
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid pending operation')
        if (!restored) {
          payload.restoredFromState ??= row.state
          payload.manualReview = true
          row.state = 'attention'
          row.error_code = 'RESTORED_REQUIRES_REVIEW'
        } else if (row.state !== 'attention' || payload.manualReview !== true ||
                   row.error_code !== 'RESTORED_REQUIRES_REVIEW') {
          throw new Error('Unfrozen operation')
        }
        row.payload_json = payload
        delete row.updated_at
      }
      add(row)
    }
  }
  return hash.digest('hex')
}

function verifyCopy(db: Database.Database, run: MigrationRun) {
  if (fingerprint(db, true) !== run.baseline) throw new Error('Migration changed v1 records')
  if (!verifyFtsConsistency(db).ok) throw new Error('Migration damaged search projections')
  const rows = db.prepare<[], { id: string; rel: string; sha: string }>(`
    SELECT id, rel_path_raw AS rel, sha256 AS sha FROM assets WHERE status='ok'
  `)
  for (const { id, rel, sha } of rows.iterate()) {
    const proof = inspect(run.destDir, rel)
    // A quarantined purge may already have moved the original into pending-trash.
    if (!proof && run.absentAtPurge.includes(id)) continue
    if (proof?.sha256 !== sha) throw new Error('Migration original missing or changed')
  }
  verifyRollbackDigest(run.backup)
}

function verifyRollbackDigest({ sourceVaultRoot, snapshotFileName, expectedSnapshotSha256 }: MigrationBackup) {
  if (inspect(sourceVaultRoot, '.photocrow/backups/' + snapshotFileName)?.sha256 !== expectedSnapshotSha256) {
    throw new Error('Migration snapshot SHA-256 mismatch')
  }
}

export function upgradeVaultCopy(options: {
  root: string; vaultId: string; destDir: string; onPoint?: FaultPoint
}): MigrationRun {
  const { root, vaultId, destDir, onPoint } = options
  if ('steps' in options) throw new Error('Only built-in migrations are supported')
  return withMigrationPreflight(root, vaultId, (backup, source) => {
    const baseline = fingerprint(source, false)
    const absentAtPurge = source.prepare<[], { id: string; rel: string }>(`
      SELECT a.id, a.rel_path_raw AS rel FROM assets a JOIN file_ops op ON op.asset_id=a.id
      WHERE a.status='ok' AND a.is_trashed=1 AND op.kind='purge' AND op.state NOT IN ('done','cancelled')
    `).all().filter(row => !inspect(root, row.rel)).map(row => row.id)
    requireTestVolume(destDir)
    const report = restoreSnapshotToCopy({ ...backup, destDir })
    if (report.hashMismatches || !report.ftsOk) throw new Error('Invalid migration copy')
    const catalogId = fileIdentity(lstatSync(databasePath(destDir, 'library.db'), { bigint: true }))
    const run = Object.freeze({ backup, destDir, catalogId, baseline, absentAtPurge: Object.freeze(absentAtPurge) })
    onPoint?.('restored', backup.version, run)
    return resumeVaultUpgrade(run, onPoint)
  })
}

export function resumeVaultUpgrade(run: MigrationRun, onPoint?: FaultPoint): MigrationRun {
  const { destDir, backup } = run
  const vaultId = backup.expectedVaultId
  if (backup.version !== 1 || SNAPSHOT_NAME_RE.exec(backup.snapshotFileName)?.[2] !== 'pre-migration' ||
      (onPoint !== undefined && typeof onPoint !== 'function')) throw new Error('Invalid migration receipt')
  requireTestVolume(destDir)
  const release = acquire(destDir, false)
  try {
    const file = databasePath(destDir, 'library.db')
    if (fileIdentity(lstatSync(file, { bigint: true })) !== run.catalogId ||
        readVaultManifest(destDir).vaultId !== vaultId ||
        fileIdentity(lstatSync(databasePath(backup.sourceVaultRoot, 'library.db'), { bigint: true })) === run.catalogId) {
      throw new Error('Migration destination changed')
    }
    const image = inspectCatalog(destDir, vaultId)
    try {
      verifyCopy(image.db, run)
      if (image.version === schema) return run
    } finally { image.db.close() }

    checkFreeSpace(destDir, lstatSync(file).size * 2 + 1024 * 1024)
    const db = new Database(file, { fileMustExist: true, timeout: 500 })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;')
      if (db.pragma('journal_mode=WAL', { simple: true }) !== 'wal' ||
          db.pragma('foreign_keys', { simple: true }) !== 1 || db.pragma('synchronous', { simple: true }) !== 2) {
        throw new Error('Unsafe migration connection')
      }
      for (const step of migrations.slice(image.version)) {
        const { version, name, sql } = step
        const point = (label: string) => onPoint?.(label, version, run)
        point('before-step')
        db.transaction(() => {
          if (verifyCatalog(db, vaultId) !== version - 1) throw new Error('Unexpected source version')
          verifyCopy(db, run)
          // Only the built-in immutable catalog supplies DDL, never the receipt.
          db.exec(sql)
          point('ddl')
          db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)').run(version, name, Date.now())
          db.prepare('INSERT INTO kv_meta(key,value) VALUES (?,?)').run(hashKey(version), scriptHash(sql))
          point('history')
          db.pragma('user_version=' + version)
          point('version')
          if (verifyCatalog(db, vaultId) !== version) throw new Error('Unexpected target version')
          verifyIntegrity(db)
          verifyCopy(db, run)
          for (const fts of ['assets_fts', 'assets_trigram_fts']) {
            db.exec("INSERT INTO " + fts + "(" + fts + ") VALUES ('integrity-check')")
          }
          point('before-commit')
          verifyRollbackDigest(backup)
        }).immediate()
        point('after-commit')
        verifyCatalog(db, vaultId)
        verifyIntegrity(db)
        verifyCopy(db, run)
        point('verified')
      }
    } finally { db.close() }
    return run
  } finally { release() }
}
