import { createHash } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import Database from 'better-sqlite3'
import core from '../migrations/0001_core.sql?raw'
import colorAndSmart from '../migrations/0002_color_and_smart.sql?raw'
import { databasePath } from './ownership'
import { readCatalogImage } from './catalog-image'

const appId = 0x50435257 // PCRW, separate from the isolated R1 database
export type CatalogStep = Readonly<{ version: number; name: string; sql: string; structure: string }>
export function scriptHash(sql: string) {
  return createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex')
}
export const hashKey = (version: number) => version === 1 ? 'coreHash' : 'migrationHash:' + version

// Expected schema after each prefix of the chain with the pinned driver.
// Include autoindexes and FTS shadow tables, excluding mutable query statistics.
// Keep the reference outside the Vault so edited metadata cannot vouch for it.
const schemaV1 = 'cb2e4303530ff2b5ac75bada0c22c16f87b65d7c0e192d14d779205503b72333'
const schemaV2 = 'b0c60fa58ce3af0cb4ae08d531048dae1a20c4ac09a191b837ba1916af63a1e2'
export const migrations: readonly CatalogStep[] = Object.freeze([
  Object.freeze({ version: 1, name: '0001_core.sql', sql: core, structure: schemaV1 }),
  Object.freeze({ version: 2, name: '0002_color_and_smart.sql', sql: colorAndSmart, structure: schemaV2 }),
])
export const schema = migrations.length

export function schemaHash(db: Database.Database) {
  const objects = db.prepare<[], (string | null)[]>(`
    SELECT type, name, tbl_name, sql FROM main.sqlite_schema
    WHERE name NOT IN ('sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4')
    ORDER BY type, name
  `).raw().all()
  const normalized = objects.map(row => row.map(value => value?.replaceAll('\r\n', '\n') ?? null))
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

// Each historical version has its own pinned structure. Only the compiled
// chain supplies trusted scripts, never a migration stored in a Vault.
export function verifyCatalog(db: Database.Database, vaultId: string): number {
  const version = Number(db.pragma('user_version', { simple: true }))
  if (db.pragma('application_id', { simple: true }) !== appId ||
      !Number.isSafeInteger(version) || version < 1 || version > schema) {
    throw new Error('Incompatible or newer catalog')
  }
  if (schemaHash(db) !== migrations[version - 1].structure) throw new Error('Unexpected catalog structure')
  const applied = db.prepare<[], { version: number; name: string; applied_at: number }>(
    'SELECT version, name, applied_at FROM schema_migrations ORDER BY version'
  ).all()
  const meta = db.prepare('SELECT value FROM kv_meta WHERE key=?').pluck()
  const digests = db.prepare("SELECT count(*) FROM kv_meta WHERE key='coreHash' OR key GLOB 'migrationHash:*'").pluck().get()
  if (digests !== version || applied.length !== version || applied.some((row, i) =>
    row.version !== i + 1 || migrations[i].version !== i + 1 || row.name !== migrations[i].name ||
    !Number.isSafeInteger(row.applied_at) || row.applied_at < 0 ||
    meta.get(hashKey(i + 1)) !== scriptHash(migrations[i].sql)) || meta.get('vaultId') !== vaultId) {
    throw new Error('Migration history or Vault identity mismatch')
  }
  return version
}

export function verifyIntegrity(db: Database.Database) {
  const rows = db.pragma('integrity_check') as { integrity_check: string }[]
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('Catalog integrity check failed')
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Catalog foreign key check failed')
}

export function inspectCatalog(root: string, vaultId: string) {
  const db = readCatalogImage(databasePath(root, 'library.db'), 'catalog')
  try {
    const version = verifyCatalog(db, vaultId)
    verifyIntegrity(db)
    return { db, version }
  } catch (error) {
    db.close()
    throw error
  }
}

// Fresh catalogs are created atomically. The historical prefix is for
// isolated v1 fixtures only. Opening an existing Vault never runs DDL.
function initialize(db: Database.Database, vaultId: string, seed: (db: Database.Database) => void, initialSchema: number) {
  db.transaction(() => {
    for (const migration of migrations.slice(0, initialSchema)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?,?,?)')
        .run(migration.version, migration.name, Date.now())
      db.pragma('user_version = ' + migration.version)
      const meta = db.prepare('INSERT INTO kv_meta(key,value) VALUES (?,?)')
      meta.run(hashKey(migration.version), scriptHash(migration.sql))
      if (migration.version === 1) {
        db.pragma('application_id = ' + appId)
        meta.run('vaultId', vaultId)
        seed(db)
      }
      verifyCatalog(db, vaultId)
    }
  }).immediate()
}

export function openCatalog(root: string, vaultId: string, seed?: (db: Database.Database) => void, initialSchema = schema) {
  if (initialSchema !== 1 && initialSchema !== schema) throw new Error('Invalid initial schema')
  const file = databasePath(root, 'library.db')
  if (seed) closeSync(openSync(file, 'wx'))
  else {
    const image = inspectCatalog(root, vaultId)
    image.db.close()
  }
  const db = new Database(file, { timeout: 500, fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    if (!seed) verifyCatalog(db, vaultId)
    if (db.pragma('journal_mode=WAL', { simple: true }) !== 'wal' ||
        db.pragma('foreign_keys', { simple: true }) !== 1) {
      throw new Error('Required SQLite capabilities unavailable')
    }
    db.exec('PRAGMA synchronous=FULL; CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x, tokenize="trigram"); DROP TABLE temp.fts_probe;')
    if (db.pragma('synchronous', { simple: true }) !== 2) throw new Error('FULL sync required')
    if (seed) {
      initialize(db, vaultId, seed, initialSchema)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
