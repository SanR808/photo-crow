import { createHash } from 'node:crypto'
import {
  copyFileSync, cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, truncateSync, watch,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openVault, restoreSnapshotToCopy } from './index'
import { openCoreVault } from './vault'
import { upgradeVaultCopy } from './migration'

// No SQLite connection to the copy under observation, including for comparisons.
function tree(root: string) {
  return ['', ...readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()].map(name => {
    const path = join(root, name)
    const st = lstatSync(path, { bigint: true })
    const { dev, ino, nlink, size, mtimeNs, ctimeNs } = st
    const digest = st.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
    return { name, dev, ino, nlink, size, mtimeNs, ctimeNs, digest }
  })
}

describe.runIf(process.platform === 'win32')('A1 · independent Vault admission', () => {
  let temp: string, seed: string, root: string, file: string, vaultId: string

  beforeAll(() => {
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-admission-'))
    seed = join(temp, 'v1')
    const vault = openCoreVault(seed, { initialSchema: 1 })
    try {
      vaultId = vault.vaultId
      vault.createFolder({ name: 'Before' })
    } finally {
      vault.close()
    }
  }, 15_000)

  beforeEach(() => {
    root = mkdtempSync(join(temp, 'copy-'))
    cpSync(seed, root, { recursive: true })
    file = join(root, '.photocrow', 'library.db')
  })

  afterAll(() => rmSync(temp, { recursive: true, maxRetries: 5, retryDelay: 100 }))

  async function expectUntouched(checkUpgrade = false, expectedVaultId = vaultId) {
    const before = tree(root)
    // A short-lived WAL/SHM may already have disappeared when openVault returns.
    const changes: string[] = []
    const observer = watch(join(root, '.photocrow'), (event, name) => {
      if (name && /\.db-(wal|shm|journal)$/i.test(name)) changes.push(event + ' ' + name)
    })
    try {
      expect(() => openVault(root, { expectedVaultId }).close()).toThrow()
      if (checkUpgrade) {
        const destDir = root + '-rejected'
        expect(() => upgradeVaultCopy({ root, vaultId: expectedVaultId, destDir })).toThrow()
        expect(lstatSync(destDir, { throwIfNoEntry: false })).toBeUndefined()
      }
      await delay(80)
      expect(changes).toEqual([])
      expect(tree(root)).toEqual(before)
    } finally {
      observer.close()
    }
  }

  it.each([
    ['future schema', 'PRAGMA user_version=99'],
    ['foreign application', 'PRAGMA application_id=0'],
    ['wrong Vault', "UPDATE kv_meta SET value='foreign' WHERE key='vaultId'"],
    ['missing object', 'DROP INDEX idx_assets_hash'],
    ['missing migration', 'DELETE FROM schema_migrations'],
    ['wrong script', "UPDATE schema_migrations SET name='0001_other.sql'"],
    ['wrong digest', "UPDATE kv_meta SET value='other' WHERE key='coreHash'"],
    ['unexpected v2 digest', "INSERT INTO kv_meta VALUES ('migrationHash:2','other')"],
    ['broken relation', "PRAGMA foreign_keys=OFF; UPDATE folders SET parent_id='absent'"],
  ])('A1.1 rejects %s without touching metadata or sidecars', async (_, sql) => {
    const db = new Database(file, { fileMustExist: true })
    try { db.exec(sql) } finally { db.close() }
    await expectUntouched(true)
  }, 15_000)

  it.each([
    ['future version', 'PRAGMA user_version=3'],
    ['v2 with a v1 header', 'PRAGMA user_version=1'],
    ['missing v2 table', 'DROP TABLE asset_phashes'],
    ['omitted first step', 'DELETE FROM schema_migrations WHERE version=1'],
    ['changed second step', "UPDATE schema_migrations SET name='0002_trial.sql' WHERE version=2"],
    ['changed v2 digest', "UPDATE kv_meta SET value='other' WHERE key='migrationHash:2'"],
  ])('J2.1 rejects %s before WAL, SHM and snapshot publication', async (_, sql) => {
    root += '-v2'
    const v = openCoreVault(root)
    try {
      expect(v.snapshot(0)).toMatchObject({ schema: 2, migrated: true })
      v.db.exec(sql)
    } finally { v.close() }
    await expectUntouched(true, v.vaultId)
  }, 15_000)

  it('A1.1 rejects a truncated database with a valid v1 header', async () => {
    truncateSync(file, lstatSync(file).size - 4096)
    await expectUntouched(true)
  }, 15_000)

  it('A1.1 rejects an incompatible WAL-mode lock database without creating sidecars', async () => {
    const lock = new Database(join(root, '.photocrow', 'vault.lock.db'), { fileMustExist: true })
    try { lock.pragma('journal_mode=WAL') } finally { lock.close() }
    await expectUntouched()
  }, 15_000)

  function leaveWal(sql: string, includeShm = false) {
    // Freeze a committed WAL as after process loss. Closing the donor does not
    // checkpoint the copy. The main file still advertises v1 in both cases.
    const donor = join(root, '..', 'donor-' + Date.now() + '.db')
    copyFileSync(file, donor)
    const db = new Database(donor, { fileMustExist: true })
    try {
      db.exec('PRAGMA wal_autocheckpoint=0; ' + sql)
      copyFileSync(donor + '-wal', file + '-wal')
      if (includeShm) copyFileSync(donor + '-shm', file + '-shm')
      expect(readFileSync(file).readUInt32BE(60)).toBe(1)
    } finally {
      db.close()
    }
  }

  it('A1.1 rejects a future version committed only in the WAL without checkpointing it', async () => {
    leaveWal('PRAGMA user_version=99')
    await expectUntouched()
  }, 15_000)

  it('A1.1 preserves existing WAL and SHM when only the WAL contains a broken journal', async () => {
    leaveWal('DELETE FROM schema_migrations', true)
    await expectUntouched()
  }, 15_000)

  it('A1.1 admits valid v1 with a committed WAL and recovers its latest data', () => {
    leaveWal("UPDATE folders SET name='After'")
    const vault = openVault(root, { expectedVaultId: vaultId })
    try {
      expect(vault.snapshot()).toMatchObject({ schema: 1, migrated: false })
      expect(vault.getTaxonomy().folders.map(f => f.name)).toEqual(['After'])
    } finally {
      vault.close()
    }
  }, 15_000)

  it('A1.2 DB-03 restores a separate v1 Vault with unchanged data, original and source tree', async () => {
    const source = openCoreVault(root, { expectedVaultId: vaultId })
    const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
    const prepare = async () => {
      const result = await source.importFiles([plate])
      const id = result.items[0].assetId!
      source.updateAssetMeta(id, { notes: 'тест', rating: 4, title: 'Plate' })
      source.setAssetsFolder([id], source.getTaxonomy().folders[0].id, true)
      source.addTagByNameToAssets([id], 'Ёж')
      source.addAssetSource(id, { url: 'https://example.invalid/plate' })
      return { detail: source.getAssetDetail(id)!, snapshot: source.createSnapshot('pre-migration') }
    }
    const { detail, snapshot } = await prepare().finally(() => source.close())
    const before = tree(root)
    const destDir = join(temp, 'restored')
    const report = restoreSnapshotToCopy({
      sourceVaultRoot: root, expectedVaultId: vaultId, snapshotFileName: snapshot.fileName, destDir,
    })
    expect(report).toMatchObject({ assetsTotal: 1, verifiedOriginals: 1, hashMismatches: 0, ftsOk: true })
    const copy = openVault(destDir, { expectedVaultId: vaultId })
    try {
      expect(copy.snapshot()).toMatchObject({ schema: 1, migrated: false })
      expect(copy.getAssetDetail(detail.id)).toEqual(detail)
      expect(readFileSync(join(destDir, detail.relPath))).toEqual(readFileSync(plate))
    } finally {
      copy.close()
    }
    expect(tree(root)).toEqual(before)
  }, 20_000)
})
