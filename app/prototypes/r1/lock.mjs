import { DatabaseSync } from 'node:sqlite'
import { hostname } from 'node:os'
import { closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readdirSync, writeSync } from 'node:fs'
import { inside, key } from './files.mjs'

const admin = '.photocrow'
const identity = st => st.dev + ':' + st.ino
const info = file => lstatSync(file, { bigint: true, throwIfNoEntry: false })

// The diagnostic file never confers ownership. Keep a descriptor open to avoid
// following a replacement name on heartbeat, and don't write through an alias.
function heartbeat(root) {
  const file = inside(root, admin + '/vault.lock')
  const previous = info(file)
  if (previous && (!previous.isFile() || previous.nlink !== 1n)) throw Error('Unsafe diagnostic file')
  const fd = openSync(file, previous ? 'r+' : 'wx')
  const started = Date.now()
  function update() {
    const st = fstatSync(fd, { bigint: true })
    if (st.nlink !== 1n || identity(st) !== identity(info(file))) throw Error('Lock marker replaced')
    const data = JSON.stringify({ host: hostname(), pid: process.pid, started, heartbeat: Date.now() })
    ftruncateSync(fd, 0)
    writeSync(fd, data, 0)
  }
  try {
    update()
    const timer = setInterval(() => {
      try { update() } catch { clearInterval(timer) }
    }, 30_000).unref()
    return () => { clearInterval(timer); closeSync(fd) }
  } catch (error) { closeSync(fd); throw error }
}

export function acquire(root) {
  if (process.platform !== 'win32') throw Error('R1 is limited to Windows NTFS test copies')
  mkdirSync(inside(root, admin), { recursive: true })
  const name = admin + '/vault.lock.db'
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const st = info(inside(root, name + suffix))
    if (st && (!st.isFile() || st.nlink !== 1n)) throw Error('Unsafe lock sidecar')
  }
  const file = inside(root, name)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;')
    if (info(file).nlink !== 1n ||
        db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
      throw Error('Unsafe lock database')
    }
    db.exec('CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY); COMMIT;')
    const stop = heartbeat(root)
    return () => { try { stop() } finally { db.close() } }
  } catch (error) {
    db.close()
    if ([5, 6].includes(error.errcode & 255)) {
      throw Object.assign(Error('Vault already locked', { cause: error }), { code: 'VAULT_BUSY' })
    }
    throw error
  }
}

// Walk only after recovery. Never open an alias of a private database to
// decide whether to skip it. A caller also checks journal.blocked(rel).
export function walk(root) {
  const hidden = new Set()
  const result = []
  for (const name of readdirSync(inside(root, admin))) {
    hidden.add(identity(info(inside(root, admin + '/' + name))))
  }
  function visit(dir) {
    for (const ent of readdirSync(dir ? inside(root, dir) : root, { withFileTypes: true })) {
      if (key(ent.name) === admin || ent.isSymbolicLink()) continue
      const rel = dir ? dir + '/' + ent.name : ent.name
      const file = inside(root, rel)
      const st = info(file)
      if (st.isDirectory()) {
        if (!info(inside(root, rel + '/' + admin))) visit(rel)
      } else if (st.isFile() && !hidden.has(identity(st))) result.push(rel)
    }
  }
  visit('')
  return result
}
