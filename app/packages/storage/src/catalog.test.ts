import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { openVault } from './index'
import { openCoreVault } from './vault'
import { openCatalog } from './catalog'
import { pathKey } from './path'

describe.runIf(process.platform === 'win32')('DB-01 · isolated v0.0.1 catalog', () => {
  const fixtures = resolve(import.meta.dirname, '../../../fixtures')
  let temp: string, root: string, folder: string, marker: string, library: string

  beforeEach(() => {
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-db-'))
    root = join(temp, 'Vault')
    folder = join(root, '.photocrow')
    marker = join(folder, 'vault.lock')
    library = join(folder, 'library.db')
    const first = openCoreVault(root, { initialSchema: 1 })
    try { expect(first.snapshot(0)).toMatchObject({ schema: 1, migrated: true }) } finally { first.close() }
  }, 15_000)

  afterEach(() => rmSync(temp, { recursive: true, maxRetries: 5, retryDelay: 100 }))

  function reopen() {
    const next = openVault(root)
    try { return next.snapshot() } finally { next.close() }
  }

  it.each([
    ['newer schema', 'PRAGMA user_version=3'],
    ['incomplete v2', 'PRAGMA user_version=2'],
    ['wrong migration history', 'UPDATE schema_migrations SET version=2'],
    ['foreign version 1', 'PRAGMA application_id=0'],
    ['missing unique index', 'DROP INDEX uq_assets_present_path'],
    ['Vault ID mismatch', "UPDATE kv_meta SET value='different' WHERE key='vaultId'"],
  ])('rejects %s before updating valid diagnostics', (_, sql) => {
    const before = readFileSync(marker)
    const db = new Database(library, { fileMustExist: true })
    try { db.exec(sql) } finally { db.close() }
    expect(() => reopen()).toThrow()
    expect(readFileSync(marker)).toEqual(before)
  }, 15_000)

  it.each(['library.db', 'vault.lock.db', 'vault.json'])('does not recreate missing %s', name => {
    const path = join(folder, name)
    renameSync(path, path + '.aside')
    const before = readFileSync(marker)
    expect(() => reopen()).toThrow()
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(marker)).toEqual(before)
  }, 15_000)

  it('DB-01: rollback of interrupted schema creation leaves no partially migrated tables', () => {
    const aborted = join(temp, 'Aborted')
    mkdirSync(join(aborted, '.photocrow'), { recursive: true })
    expect(() => openCatalog(aborted, 'fixture', db => {
      expect(db.pragma('user_version', { simple: true })).toBe(1)
      throw new Error('abort before commit')
    })).toThrow('abort before commit')
    const db = new Database(join(aborted, '.photocrow', 'library.db'), { readonly: true })
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(0)
      expect(db.prepare('SELECT count(*) FROM sqlite_schema').pluck().get()).toBe(0)
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(db.pragma('foreign_key_check')).toHaveLength(0)
    } finally {
      db.close()
    }
    expect(() => openCatalog(aborted, 'fixture')).toThrow()
  })

  it('keeps a foreign marker intact while holding the real SQLite lock', () => {
    const foreign = '{"pid":1,"extra":"preserve me"}'
    writeFileSync(marker, foreign)
    const owner = openVault(root)
    try {
      expect(owner.snapshot().migrated).toBe(false)
      expect(() => reopen()).toThrow()
    } finally {
      owner.close()
    }
    expect(readFileSync(marker, 'utf8')).toBe(foreign)
  }, 30_000)

  it('opens a pre-populated Stage 0 style Vault without re-running migration', () => {
    // Seed rows matching Stage 0 format (file_identity = NULL) directly into the closed Vault.
    const mediaDir = join(root, '2026', '12')
    mkdirSync(mediaDir, { recursive: true })
    const pngRel = '2026/12/plate.png'
    const mp4Rel = '2026/12/flight.mp4'
    copyFileSync(join(fixtures, 'plate.png'), join(root, pngRel))
    copyFileSync(join(fixtures, 'flight.mp4'), join(root, mp4Rel))

    const db = new Database(library, { fileMustExist: true })
    let appliedBefore: unknown
    try {
      appliedBefore = db.prepare('SELECT version, name, applied_at FROM schema_migrations').all()
      const insert = db.prepare(`INSERT INTO assets(
        id,rel_path,rel_path_raw,rel_path_ci,file_name,ext,media_kind,mime_type,file_size,
        file_mtime_ms,file_identity,width,height,sha256,added_at,created_at,modified_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)`)
      for (const [id, rel, name, ext, kind, mime, w, h] of [
        ['019b3b00-0000-7000-8000-000000000001', pngRel, 'plate.png', 'png', 'image', 'image/png', 960, 540],
        ['019b3b00-0000-7000-8000-000000000002', mp4Rel, 'flight.mp4', 'mp4', 'video', 'video/mp4', 640, 360],
      ] as const) {
        const bytes = readFileSync(join(root, rel))
        const st = statSync(join(root, rel))
        const sha = createHash('sha256').update(bytes).digest('hex')
        const now = Date.now()
        insert.run(id, rel, rel, pathKey(rel), name, ext, kind, mime, st.size, st.mtimeMs, w, h, sha, now, now, now)
      }
    } finally {
      db.close()
    }

    const vault = openVault(root)
    try {
      const snap = vault.snapshot()
      expect(snap.migrated).toBe(false)
      expect(snap.schema).toBe(1)
      expect(snap.assetCount).toBe(2)
      const page = vault.listAssets(null, 10)
      expect(page.total).toBe(2)
      expect(page.items.map(i => i.fileName).sort()).toEqual(['flight.mp4', 'plate.png'])
      const grant = vault.authorizeAsset(snap.sessionId, '019b3b00-0000-7000-8000-000000000001', 1, 'asset')
      expect(grant.kind).toBe('asset')
      expect(grant.rel).toBe(pngRel)
    } finally {
      vault.close()
    }

    const checkDb = new Database(library, { readonly: true, fileMustExist: true })
    try {
      expect(checkDb.prepare('SELECT version, name, applied_at FROM schema_migrations').all()).toEqual(appliedBefore)
    } finally {
      checkDb.close()
    }
  }, 15_000)
})
