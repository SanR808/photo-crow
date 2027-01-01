import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreSnapshotToCopy } from './backup'
import { inspectCatalog, migrations, verifyCatalog } from './catalog'
import { uuid7 } from './files'
import { verifyFtsConsistency } from './fts'
import { createImportEngine } from './import'
import { type MigrationRun, resumeVaultUpgrade, upgradeVaultCopy } from './migration'
import { openCoreVault, openReadOnlySnapshotVault } from './vault'

const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const library = (root: string) => join(root, '.photocrow', 'library.db')
const rollbackFile = (run: MigrationRun) => join(run.backup.sourceVaultRoot, '.photocrow/backups', run.backup.snapshotFileName)

describe('J2.1/A2 · isolated Vault v1 → v2', () => {
  let dir: string, seed: string, root: string, destDir: string, vaultId: string, id: string
  let rel: string, pending: string, staging: string, before: string[]
  const files = () => [library(root), join(root, rel), join(root, pending), join(root, staging)].map(hash)
  const options = () => ({ root, vaultId, destDir })

  beforeAll(async () => {
    dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-migrate-'))
    seed = join(dir, 'seed')
    const vault = openCoreVault(seed, { initialSchema: 1 })
    try {
      vaultId = vault.vaultId
      const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
      const create = (name: string) => {
        const path = join(dir, name + '.png')
        writeFileSync(path, Buffer.concat([readFileSync(plate), Buffer.from(name)]))
        return path
      }
      const result = await vault.importFiles([plate, create('purge')])
      id = result.items[0].assetId!
      const purge = result.items[1].assetId!
      rel = vault.getAssetDetail(id)!.relPath
      vault.updateAssetMeta(id, { title: 'Сова', notes: 'Полёт', rating: 5 })
      vault.addAssetSource(id, { url: 'https://example.invalid/owl' })
      vault.setAssetsFolder([id], vault.createFolder({ name: 'Ночь' }).id, true)
      vault.addTagByNameToAssets([id], 'Крылья')
      vault.trashAssets([purge])
      pending = vault.stagePurge([purge])[0].pendingRel
      const opId = uuid7()
      staging = '.photocrow/staging/' + opId + '/part'
      await expect(createImportEngine(seed, vault.db).runSingle({
        sourcePath: create('waiting'), sourceName: 'waiting.png', batchId: uuid7(), opId, method: 'copy',
      }, point => { if (point === 'staged') throw new Error('pause import') })).rejects.toThrow('pause import')
    } finally { vault.close() }
  })
  beforeEach(() => {
    const temp = mkdtempSync(join(dir, 'case-'))
    root = join(temp, 'source')
    destDir = join(temp, 'v2')
    cpSync(seed, root, { recursive: true })
    before = files()
  })
  afterAll(() => rmSync(dir, { recursive: true, maxRetries: 5 }))

  function check(folder: string, version: number, frozen = true) {
    const { db } = inspectCatalog(folder, vaultId)
    try {
      expect(verifyCatalog(db, vaultId)).toBe(version)
      expect(db.prepare('SELECT name FROM schema_migrations ORDER BY version').pluck().all())
        .toEqual(migrations.slice(0, version).map(s => s.name))
      expect(db.prepare("SELECT count(*) FROM sqlite_schema WHERE name IN ('asset_colors','asset_phashes','smart_folders')")
        .pluck().get()).toBe(version === 2 ? 3 : 0)
      expect(verifyFtsConsistency(db).ok).toBe(true)
      expect(db.prepare("SELECT id FROM assets WHERE docid IN (SELECT rowid FROM assets_fts WHERE assets_fts MATCH 'крылья')").pluck().get()).toBe(id)
      expect(db.prepare("SELECT id FROM assets WHERE docid IN (SELECT rowid FROM assets_trigram_fts WHERE assets_trigram_fts MATCH 'сов')").pluck().get()).toBe(id)
      const rows = db.prepare<[], { kind: string; state: string; payload_json: string }>(
        "SELECT * FROM file_ops WHERE state NOT IN ('done','cancelled') ORDER BY kind").all()
      expect(rows.map(r => r.kind)).toEqual(['import', 'purge'])
      for (const [i, state] of ['staged', 'dispatching'].entries()) {
        expect(rows[i].state).toBe(frozen ? 'attention' : state)
        if (frozen) expect(JSON.parse(rows[i].payload_json)).toMatchObject({ manualReview: true, restoredFromState: state })
      }
      expect(hash(join(folder, rel))).toBe(before[1])
    } finally { db.close() }
  }

  it('A2.1/A2.2 freezes real staged import and dispatching purge on the copy only, v1 rollback twice', () => {
    check(root, 1, false)
    const run = upgradeVaultCopy(options())
    check(destDir, 2)
    check(root, 1, false)
    const rollback = destDir + '-v1'
    expect(restoreSnapshotToCopy({ ...run.backup, destDir: rollback }).frozenOpsCount).toBe(2)
    const ro = openReadOnlySnapshotVault(root, run.backup.snapshotFileName, vaultId)
    try {
      expect(ro.snapshot(0).schema).toBe(1)
      const detail = ro.getAssetDetail(id)
      expect(detail).toMatchObject({ notes: 'Полёт', title: 'Сова', rating: 5 })
      for (const [dir, version] of [[destDir, 2], [rollback, 1]] as const) {
        for (let i = 0; i < 2; i++) {
          const v = openCoreVault(dir)
          try {
            expect(v.snapshot(0)).toMatchObject({ schema: version, migrated: false })
            const diag = v.getDiagnostics({ iccFallbacks: 0, lastError: null })
            expect(diag.schema).toBe(version)
            expect(diag.attentionOps).toHaveLength(2)
            expect(v.getAssetDetail(id)).toEqual(detail)
          } finally { v.close() }
          check(dir, version)
        }
      }
    } finally { ro.close() }
    expect(hash(rollbackFile(run))).toBe(run.backup.expectedSnapshotSha256)
    expect(files()).toEqual(before)
  }, 20_000)

  it('J2.1 new v2 rows validate keys, 8 byte BLOB and cascading deletion of derived data only', () => {
    upgradeVaultCopy(options())
    const db = new Database(library(destDir), { fileMustExist: true })
    try {
      db.pragma('foreign_keys=ON')
      const color = db.prepare("INSERT INTO asset_colors VALUES (?,1,?,'#3366ff',0.55,0,0,0.8)")
      const phash = db.prepare('INSERT INTO asset_phashes VALUES (?,1,?,?)')
      const folder = db.prepare("INSERT INTO smart_folders(id,name,query_json,created_at) VALUES ('f','Night',?,1)")
      expect(() => color.run('absent', 0)).toThrow(/FOREIGN KEY/)
      expect(() => phash.run('absent', 'test1', Buffer.alloc(8))).toThrow(/FOREIGN KEY/)
      color.run(id, 0)
      color.run(id, 1)
      expect(() => color.run(id, 1)).toThrow(/UNIQUE/)
      phash.run(id, 'test1', Buffer.alloc(8))
      phash.run(id, 'test2', Buffer.alloc(8))
      expect(() => phash.run(id, 'test1', Buffer.alloc(8))).toThrow(/UNIQUE/)
      for (const value of ['12345678', Buffer.alloc(7), Buffer.alloc(9)]) {
        expect(() => phash.run(id, 'invalid', value)).toThrow(/CHECK/)
      }
      expect(() => folder.run('broken JSON')).toThrow()
      expect(() => folder.run('[]')).toThrow()
      folder.run('{"version":1}')
      db.prepare('DELETE FROM assets WHERE id=?').run(id)
      expect(db.prepare('SELECT count(*) FROM asset_colors').pluck().get()).toBe(0)
      expect(db.prepare('SELECT count(*) FROM asset_phashes').pluck().get()).toBe(0)
      expect(db.prepare('SELECT count(*) FROM smart_folders').pluck().get()).toBe(1)
      expect(db.pragma('foreign_key_check')).toEqual([])
    } finally {
      db.close()
    }
    expect(files()).toEqual(before)
  })

  it.each(['restored', 'before-step', 'ddl', 'history', 'version', 'before-commit', 'after-commit', 'verified'])(
    'A2.3 interrupt at %s, reopen, retry twice, restore v1', stop => {
      let receipt!: MigrationRun
      expect(() => upgradeVaultCopy({ ...options(), onPoint(point, version, run) {
        if (point === stop && (version === 2 || point === 'restored')) {
          receipt = run
          throw new Error('interrupt')
        }
      } })).toThrow('interrupt')
      check(destDir, ['after-commit', 'verified'].includes(stop) ? 2 : 1)
      expect(hash(rollbackFile(receipt))).toBe(receipt.backup.expectedSnapshotSha256)
      resumeVaultUpgrade(receipt)
      resumeVaultUpgrade(receipt)
      check(destDir, 2)
      const rollback = destDir + '-rollback'
      restoreSnapshotToCopy({ ...receipt.backup, destDir: rollback })
      check(rollback, 1)
      expect(files()).toEqual(before)
    }, 15_000)

  it.each([
    ["UPDATE assets SET rating=0", /v1 records/],
    ["DELETE FROM asset_tags", /v1 records/],
    ["DELETE FROM assets_trigram_fts", /search projections/],
    ["DELETE FROM assets_fts", /search projections/],
    ["UPDATE file_ops SET state='dispatching' WHERE kind='purge'", /Unfrozen/],
    ["DROP TABLE asset_colors", /structure/],
    ["DELETE FROM schema_migrations WHERE version=1", /history/],
  ] as const)('A2.1/A2.2 rejects destructive step %s before commit', (sql, error) => {
    // Inject corruption inside the transaction without allowing dynamic SQL in the runner.
    const exec = Database.prototype.exec
    const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, source) {
      exec.call(this, source)
      if (source === migrations[1].sql) exec.call(this, sql)
      return this
    })
    try { expect(() => upgradeVaultCopy(options())).toThrow(error) }
    finally { fault.mockRestore() }
    check(destDir, 1)
    expect(files()).toEqual(before)
  })

  it('A2.1 a pending purge never excuses loss of an available original in the copy', () => {
    const db = new Database(library(root), { readonly: true })
    let path: string
    try { path = String(db.prepare('SELECT rel_path_raw FROM assets WHERE is_trashed=1').pluck().get()) }
    finally { db.close() }
    copyFileSync(join(root, pending), join(root, path))
    expect(() => upgradeVaultCopy({ ...options(), onPoint(point) {
      if (point === 'restored') unlinkSync(join(destDir, path))
    } })).toThrow(/original missing/)
    expect(hash(join(root, path))).toBe(before[2])
    expect(files()).toEqual(before)
  })

  it('A2.2 rejects arbitrary steps, a substituted destination and a tampered rollback point', () => {
    const trial = { ...options(), steps: [{ ...migrations[1], sql: 'DELETE FROM assets' }] }
    expect(() => upgradeVaultCopy(trial)).toThrow(/built-in/)
    expect(existsSync(destDir)).toBe(false)
    const receipt = upgradeVaultCopy(options())
    expect(() => resumeVaultUpgrade({ ...receipt, destDir: root })).toThrow(/destination/)
    const backups = join(destDir, '.photocrow', 'backups')
    expect(() => upgradeVaultCopy({ root: destDir, vaultId, destDir: destDir + '-again' })).toThrow(/already current/)
    expect(readdirSync(backups)).toEqual([])
    writeFileSync(rollbackFile(receipt), 'tampered')
    expect(() => resumeVaultUpgrade(receipt)).toThrow(/SHA-256/)
    expect(() => restoreSnapshotToCopy({ ...receipt.backup, destDir: destDir + '-bad' })).toThrow(/SHA-256/)
    check(destDir, 2)
    expect(files()).toEqual(before)
  })

  it('J2.1 aborts 0002 if the backup is replaced at the last pre-commit boundary', () => {
    expect(() => upgradeVaultCopy({ ...options(), onPoint(point, _version, run) {
      if (point === 'before-commit') writeFileSync(rollbackFile(run), 'changed after FTS check')
    } })).toThrow(/SHA-256/)
    check(destDir, 1)
    check(root, 1, false)
    expect(files()).toEqual(before)
  })
})
