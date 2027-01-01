import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { restoreSnapshotToCopy, verifySnapshotFile, withMigrationPreflight } from './backup'
import { openVault } from './index'
import { openCoreVault } from './vault'

const disk = vi.hoisted(() => ({ fault: '' }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    statfsSync: (path: string, opts: { bigint: true }) => disk.fault === 'space'
      ? { bavail: 1n, bsize: 4096n } : fs.statfsSync(path, opts),
    openSync(path: string, flags: string, mode?: number) {
      if ((disk.fault === 'catalog' && flags === 'r+') || (disk.fault === 'acl' && flags === 'wx+')) {
        throw Object.assign(new Error('Access denied'), { code: 'EACCES' })
      }
      return fs.openSync(path, flags, mode)
    },
    fsyncSync(fd: number) {
      if (disk.fault === 'flush') throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' })
      fs.fsyncSync(fd)
    },
  }
})

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
let temp: string, root: string, id: string, file: string, backups: string, previous: string
beforeEach(() => {
  temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-preflight-'))
  root = join(temp, 'source')
  const vault = openCoreVault(root, { initialSchema: 1 })
  file = join(root, '.photocrow', 'library.db')
  backups = join(root, '.photocrow', 'backups')
  try {
    id = vault.vaultId
    previous = join(backups, vault.createSnapshot('pre-migration').fileName)
    vault.createTag('Отметка')
  } finally { vault.close() }
})
afterEach(() => {
  disk.fault = ''
  rmSync(temp, { recursive: true, maxRetries: 5 })
})

it.each([['space', 'ENOSPC'], ['acl', 'EACCES'], ['catalog', 'EACCES'], ['flush', 'ENOSPC']])(
  'A1.2 FS-02 blocks the runner on %s, keeps source and previous backup', (fault, code) => {
    const before = [hash(file), hash(previous)]
    disk.fault = fault
    const run = vi.fn()
    expect(() => withMigrationPreflight(root, id, run)).toThrow(expect.objectContaining({ code }))
    expect(run).not.toHaveBeenCalled()
    expect([hash(file), hash(previous)]).toEqual(before)
    expect(existsSync(file + '-wal') || existsSync(file + '-shm')).toBe(false)
    expect(readdirSync(backups).filter(f => f.startsWith('snapshot-'))).toHaveLength(1)
  })

it('A1.2 verifies current v1 plus SHA-256, excludes another writer and restores independently', () => {
  const before = hash(file)
  const destDir = join(temp, 'copy')
  withMigrationPreflight(root, id, (backup, image) => {
    expect(image.readonly).toBe(true)
    expect(backup.version).toBe(1)
    expect(backup.expectedSnapshotSha256).toBe(hash(join(backups, backup.snapshotFileName)))
    expect(() => openVault(root)).toThrow(/locked/)
    restoreSnapshotToCopy({ ...backup, destDir })
  })
  expect(hash(file)).toBe(before)
  const copy = openVault(destDir)
  try { expect(copy.getTaxonomy().tags.map(t => t.name)).toEqual(['Отметка']) }
  finally { copy.close() }
})

it('A1.2 refuses a different valid snapshot of the same Vault before creating the destination', () => {
  const destDir = join(temp, 'copy')
  withMigrationPreflight(root, id, backup => {
    const path = join(backups, backup.snapshotFileName)
    copyFileSync(previous, path)
    expect(verifySnapshotFile(path, id).schema).toBe(1)
    expect(() => restoreSnapshotToCopy({ ...backup, destDir })).toThrow(/SHA-256/)
    expect(existsSync(destDir)).toBe(false)
  })
})

it('A1.1/A1.2 refuses a future source before any backup or runner action', () => {
  const db = new Database(file)
  try { db.pragma('user_version = 3') } finally { db.close() }
  const before = [hash(file), readdirSync(backups)]
  const run = vi.fn()
  expect(() => withMigrationPreflight(root, id, run)).toThrow(/newer/)
  expect(run).not.toHaveBeenCalled()
  expect([hash(file), readdirSync(backups)]).toEqual(before)
})
