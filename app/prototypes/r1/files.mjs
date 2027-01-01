import { createHash } from 'node:crypto'
import {
  closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, statfsSync, writeSync,
} from 'node:fs'
import path from 'node:path'

const invalid = /[\p{Cc}\p{Cs}<>:"/\\|?*]/u
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu
const staging = /^\.photocrow\/staging\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/part(?:-[1-9]\d*)?$/i
const published = /^\d{4}\/(?:0[1-9]|1[0-2])\/[^/]+$/
const big = { bigint: true }

export function key(rel) {
  return rel.normalize('NFC').toLowerCase().normalize('NFC')
}

function shorten(text, maxChars, maxBytes) {
  let result = ''
  for (const char of text) {
    maxBytes -= Buffer.byteLength(char)
    if (--maxChars < 0 || maxBytes < 0) break
    result += char
  }
  return result.replace(/[. ]+$/, '')
}

export function safeName(name, n = 1) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid name index')
  let clean = name.normalize('NFC').replace(new RegExp(invalid, 'gu'), '_').replace(/[. ]+$/, '')
  if (device.test(clean)) clean = '_' + clean
  const extension = path.posix.extname(clean)
  const suffix = (n > 1 ? '-' + n : '') + shorten(extension, 32, 64)
  const stem = shorten(clean.slice(0, clean.length - extension.length), 120, 255 - Buffer.byteLength(suffix))
  return (stem || '_') + suffix
}

function lookup(file) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false })
}

// Validate actual spelling on disk. key() is for reservations only.
export function inside(root, rel) {
  const parts = rel.split('/')
  if (parts.some(p => !p || invalid.test(p) || device.test(p) || /[. ]$/.test(p) || Buffer.byteLength(p) > 255)) {
    throw new Error('Invalid vault path')
  }
  const base = path.resolve(root)
  if (!lstatSync(base).isDirectory() || path.relative(base, realpathSync.native(base))) {
    throw new Error('Invalid vault root')
  }
  const result = path.join(base, ...parts)
  if (result.length > 32760) throw new Error('Vault path too long')
  let current = base
  for (const part of parts) {
    current = path.join(current, part)
    const st = lookup(current)
    if (!st) break
    if (st.isSymbolicLink() || (!st.isDirectory() && !(current === result && st.isFile())) ||
        path.relative(current, realpathSync.native(current))) {
      throw new Error('Indirect or invalid vault path')
    }
  }
  return result
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

function stable(before, after) {
  if (!after || !sameFile(before, after) || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error('File changed during read')
  }
}

// Do not even open aliases of the lock file or SQLite sidecars for hashing.
const privateNames = ['vault.lock', 'vault.json', ...['vault.lock.db', 'library.db'].flatMap(
  db => ['', '-journal', '-wal', '-shm'].map(suffix => db + suffix),
)]

function checkInput(root, st) {
  if (!st.isFile() || st.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid file')
  const system = inside(root, '.photocrow')
  for (const name of privateNames) {
    const entry = lookup(path.join(system, name))
    if (entry && sameFile(st, entry)) throw new Error('Protected vault file')
  }
}

function withInput(root, file, before, read) {
  checkInput(root, before)
  const fd = openSync(file, 'r')
  try {
    stable(before, fstatSync(fd, big))
    const result = read(fd)
    stable(before, fstatSync(fd, big))
    stable(before, lookup(file))
    return result
  } finally {
    closeSync(fd)
  }
}

function digest(fd, size, consume) {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(64 * 1024)
  let offset = 0
  while (offset < size) {
    const count = readSync(fd, buf, 0, Math.min(buf.length, size - offset))
    if (!count) throw new Error('Unexpected end of file')
    const bytes = buf.subarray(0, count)
    hash.update(bytes)
    consume?.(bytes, offset)
    offset += count
  }
  return hash.digest('hex')
}

export function inspect(root, rel) {
  const file = inside(root, rel)
  const st = lookup(file)
  if (!st) return null
  const size = Number(st.size)
  const sha256 = withInput(root, file, st, fd => digest(fd, size))
  return { dev: String(st.dev), ino: String(st.ino), size, sha256 }
}

function destination(root, rel) {
  mkdirSync(path.dirname(inside(root, rel)), { recursive: true })
  return inside(root, rel)
}

// wx owns the name, even on a filesystem without links. Failures leave
// evidence for the journal. Never unlink a path based only on its name.
function copyExclusive(root, source, rel, hook, point) {
  const before = lstatSync(source, big)
  return withInput(root, source, before, input => {
    const file = destination(root, rel)
    const volume = statfsSync(path.dirname(file), big)
    if (before.size > volume.bavail * volume.bsize) {
      throw Object.assign(new Error('Not enough free space'), { code: 'ENOSPC' })
    }
    const output = openSync(file, 'wx')
    let expected, created
    try {
      created = fstatSync(output, big)
      expected = digest(input, Number(before.size), (bytes, offset) => {
        let written = 0
        while (written < bytes.length) {
          const count = writeSync(output, bytes, written, bytes.length - written)
          if (!count) throw new Error('Short write')
          written += count
        }
        if (offset === 0) hook(point)
      })
      fsyncSync(output)
    } finally {
      closeSync(output)
    }
    const proof = inspect(root, rel)
    if (!proof || proof.dev !== String(created.dev) || proof.ino !== String(created.ino) ||
        proof.size !== Number(before.size) || proof.sha256 !== expected) {
      throw new Error('Copy verification failed')
    }
    return proof
  })
}

export function stage(root, rel, source, hook = () => {}) {
  if (!staging.test(rel) || !path.isAbsolute(source) || !lstatSync(source).isFile()) {
    throw new Error('Invalid staging request')
  }
  const external = realpathSync.native(source)
  const relative = path.relative(realpathSync.native(root), external)
  if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) {
    throw new Error('Source inside vault')
  }
  return copyExclusive(root, external, rel, hook, 'mid-stage')
}

export function publish(root, from, to, method, hook = () => {}) {
  if (!staging.test(from) || !published.test(to)) throw new Error('Invalid publication path')
  const source = inside(root, from)
  const st = lstatSync(source, big)
  checkInput(root, st)
  const file = destination(root, to)
  if (st.dev !== lstatSync(path.dirname(file), big).dev) throw new Error('Cross-volume publication')
  if (method === 'copy') return copyExclusive(root, source, to, hook, 'mid-copy')
  if (method !== 'link') throw new Error('Unknown publication method')
  linkSync(source, file)
  const proof = inspect(root, to)
  if (!proof || proof.dev !== String(st.dev) || proof.ino !== String(st.ino)) {
    throw new Error('Link verification failed')
  }
  return proof
}
