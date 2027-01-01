import { lstatSync, readFileSync } from 'node:fs'
import Database from 'better-sqlite3'

// A readonly SQLite handle on a WAL database can still create or modify -shm.
// Inspect only an in-memory image under the Vault lock. Never open a sidecar
// through SQLite until the committed state (including WAL-only DDL) is admitted.
function pageSize(data: Buffer) {
  if (data.length < 100 || data.toString('latin1', 0, 16) !== 'SQLite format 3\0' ||
      data[18] !== data[19] || ![1, 2].includes(data[18])) throw new Error('Invalid SQLite header')
  const size = data.readUInt16BE(16)
  const bytes = size === 1 ? 65536 : size
  if (bytes < 512 || (bytes & (bytes - 1)) || data.length % bytes) throw new Error('Invalid SQLite pages')
  return bytes
}

function committedImage(base: Buffer, wal: Buffer, size: number): Buffer {
  const invalid = () => new Error('Invalid catalog WAL')
  if (base[18] !== 2 || wal.length < 32 || wal.readUInt32BE(4) !== 3007000 ||
      wal.readUInt32BE(8) !== size) throw invalid()
  const magic = wal.readUInt32BE(0)
  if (magic !== 0x377f0682 && magic !== 0x377f0683) throw invalid()
  // SQLite WAL format, rolling checksum over the header, then the first
  // eight bytes and the page contents of each frame in this generation.
  const word = magic & 1 ? (i: number) => wal.readUInt32BE(i) : (i: number) => wal.readUInt32LE(i)
  let a = 0, b = 0
  function update(start: number, end: number) {
    for (let i = start; i < end; i += 8) {
      a = (a + word(i) + b) >>> 0
      b = (b + word(i + 4) + a) >>> 0
    }
  }
  function check(offset: number) {
    if (wal.readUInt32BE(offset) !== a || wal.readUInt32BE(offset + 4) !== b) throw invalid()
  }
  update(0, 24)
  check(24)
  const stride = size + 24
  let last = 0, pages = 0
  for (let i = 32; i + stride <= wal.length; i += stride) {
    if (!wal.subarray(i + 8, i + 16).equals(wal.subarray(16, 24))) break // recycled tail
    if (!wal.readUInt32BE(i)) throw invalid()
    update(i, i + 8)
    update(i + 24, i + stride)
    check(i + 16)
    const commit = wal.readUInt32BE(i + 4)
    if (commit) {
      last = i
      pages = commit
    }
  }
  if (!last) return base
  // Never allocate based on an unbounded page number in a foreign WAL.
  if (pages * size > base.length + wal.length) throw invalid()
  const image = pages * size <= base.length ? base.subarray(0, pages * size) : Buffer.alloc(pages * size)
  if (image.length > base.length) base.copy(image)
  for (let i = 32; i <= last; i += stride) {
    const page = wal.readUInt32BE(i)
    if (page <= pages) wal.copy(image, (page - 1) * size, i + 24, i + stride)
  }
  if (pageSize(image) !== size || image[18] !== 2) throw invalid()
  return image
}

export function readCatalogImage(file: string, kind: 'catalog' | 'lock' | 'snapshot' = 'snapshot'): Database.Database {
  const sidecar = (suffix: string) => lstatSync(file + suffix, { throwIfNoEntry: false })
  const wal = sidecar('-wal')
  // A fresh owner in EXCLUSIVE mode may retain a zeroed DELETE journal
  // until it closes. Let the actual lock arbitrate that case (VAULT_BUSY).
  const journal = sidecar('-journal')
  if ((journal && (kind !== 'lock' || journal.size > 4096 || readFileSync(file + '-journal').some(Boolean))) ||
      (kind !== 'catalog' && (wal || sidecar('-shm')))) {
    throw new Error('Unexpected SQLite sidecar')
  }
  const data = readFileSync(file)
  const size = pageSize(data)
  if (kind === 'lock' && data[18] !== 1) throw new Error('Unexpected lock mode')
  const image = wal?.size ? committedImage(data, readFileSync(file + '-wal'), size) : data
  // sqlite3_deserialize requires rollback format. Only change our private buffer.
  image[18] = image[19] = 1
  const db = new Database(image, { readonly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
