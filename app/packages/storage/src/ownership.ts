import { execFileSync } from 'node:child_process'
import { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, parse } from 'node:path'
import Database from 'better-sqlite3'
import { readCatalogImage } from './catalog-image'
import { safePath } from './path'

// statfs on Windows can return type 0. Only a local fixed NTFS volume is
// covered by R1. No PATH lookup, interpolated command or user path.
export function requireTestVolume(root: string): void {
  const drive = parse(root).root
  const windows = process.env.SystemRoot
  if (process.platform !== 'win32' || !windows || !/^[a-z]:\\$/i.test(drive)) {
    throw new Error('Photo Crow requires a local NTFS volume')
  }
  const shell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const probe = "$d=[IO.DriveInfo]::new($env:CROW_TEST_DRIVE); if($d.DriveType -eq 'Fixed'){$d.DriveFormat}"
  const result = execFileSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', probe], {
    env: { ...process.env, CROW_TEST_DRIVE: drive }, encoding: 'utf8',
    timeout: 10_000, windowsHide: true,
  })
  if (result.trim() !== 'NTFS') throw new Error('Unverified filesystem')
}

// Refuse hard-linked metadata before opening any handle to it.
export function privatePath(root: string, name: string): string {
  const file = safePath(root, '.photocrow/' + name)
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Unsafe Vault metadata')
  return file
}

export function databasePath(root: string, name: string): string {
  for (const suffix of ['-journal', '-wal', '-shm']) privatePath(root, name + suffix)
  return privatePath(root, name)
}

export function readVaultManifest(root: string): { vaultId: string; name: string } {
  const file = privatePath(root, 'vault.json')
  if (lstatSync(file).size > 4096) throw new Error('Unexpected Vault manifest')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (
    !parsed ||
    parsed.formatVersion !== 1 ||
    typeof parsed.name !== 'string' ||
    !Number.isSafeInteger(parsed.createdAt) ||
    typeof parsed.vaultId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(parsed.vaultId)
  ) {
    throw new Error('Incompatible Vault manifest')
  }
  return { vaultId: parsed.vaultId, name: parsed.name || 'Photo Crow' }
}

function previousMarker(fd: number, vaultId: string): string | undefined {
  const size = fstatSync(fd).size
  if (size === 0 || size > 4096) return
  const buffer = Buffer.alloc(size)
  if (readSync(fd, buffer, 0, size, 0) !== size) return
  const text = buffer.toString('utf8')
  try {
    const data = JSON.parse(text)
    if (data?.vaultId === vaultId && typeof data.host === 'string' &&
        Number.isSafeInteger(data.pid) && Number.isSafeInteger(data.startedAt) &&
        Number.isSafeInteger(data.heartbeat) && Object.keys(data).length === 5) return text
  } catch { /* Preserve malformed diagnostics. They do not confer ownership. */ }
}

export function diagnostics(root: string, vaultId: string, fresh: boolean): () => void {
  const file = privatePath(root, 'vault.lock')
  const existing = !fresh && !!lstatSync(file, { throwIfNoEntry: false })
  const fd = openSync(file, existing ? 'r+' : 'wx')
  const owner = { vaultId, host: hostname(), pid: process.pid, startedAt: Date.now() }
  let expected: string | undefined
  function beat() {
    const opened = fstatSync(fd, { bigint: true })
    const current = lstatSync(privatePath(root, 'vault.lock'), { bigint: true })
    if (opened.nlink !== 1n || opened.dev !== current.dev || opened.ino !== current.ino ||
        (expected ? previousMarker(fd, vaultId) !== expected : opened.size !== 0n)) {
      throw new Error('Diagnostic file changed')
    }
    expected = JSON.stringify({ ...owner, heartbeat: Date.now() })
    ftruncateSync(fd, 0)
    writeSync(fd, expected, 0)
  }
  try {
    if (existing && !(expected = previousMarker(fd, vaultId))) {
      closeSync(fd)
      return () => {}
    }
    beat()
    const timer = setInterval(() => {
      try { beat() } catch { clearInterval(timer) }
    }, 30_000).unref()
    return () => { clearInterval(timer); closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

const lockAppId = 0x50434c4b

export function acquire(root: string, fresh: boolean): () => void {
  const file = databasePath(root, 'vault.lock.db')
  if (fresh) closeSync(openSync(file, 'wx'))
  else {
    const image = readCatalogImage(file, 'lock')
    try {
      if (image.pragma('application_id', { simple: true }) !== lockAppId ||
          image.prepare('SELECT count(*) FROM sqlite_schema').pluck().get() !== 1 ||
          image.prepare('SELECT sql FROM sqlite_schema').pluck().get() !== 'CREATE TABLE owner (id INTEGER PRIMARY KEY)' ||
          image.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Unknown lock database')
    } finally { image.close() }
  }
  const lock = new Database(file, { timeout: 0, fileMustExist: true })
  try {
    lock.exec('PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;')
    if (lock.pragma('journal_mode', { simple: true }) !== 'delete') throw new Error('Unexpected lock mode')
    if (fresh) {
      lock.exec('CREATE TABLE owner (id INTEGER PRIMARY KEY)')
      lock.pragma('application_id = ' + lockAppId)
    } else if (lock.pragma('application_id', { simple: true }) !== lockAppId) {
      throw new Error('Unknown lock database')
    }
    lock.exec('COMMIT')
    // The independent connection retains its exclusive lock through COMMIT.
    return () => { lock.close() }
  } catch (error) {
    lock.close()
    throw error
  }
}
