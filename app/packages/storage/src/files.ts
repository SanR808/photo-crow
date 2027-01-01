import { createHash, randomBytes } from 'node:crypto'
import {
  type BigIntStats,
  closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, rmdirSync, statfsSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { safePath } from './path'

export type FileProof = {
  dev: string
  ino: string
  size: number
  sha256: string
}

type FileStamp = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
// Ephemeral scan evidence only. It is never reconstructed from file_ops.
export type TreeStamp = FileStamp & { directories: readonly string[]; viewedSha256?: string }
export type ViewedStamp = TreeStamp & { viewedSha256: string }

export const STAGING_REL_RE = /^\.photocrow\/staging\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/part(?:-[1-9]\d*)?$/i
export const PENDING_TRASH_REL_RE = /^\.photocrow\/pending-trash\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[^/\\]+$/i
export const PUBLISHED_REL_RE = /^\d{4}\/(?:0[1-9]|1[0-2])\/[^/]+$/

const big = { bigint: true as const }
const bigOptional = { bigint: true as const, throwIfNoEntry: false as const }

// Do not even open aliases of the lock file, manifest, or SQLite sidecars for hashing.
const privateNames = [
  'vault.lock',
  'vault.json',
  ...['vault.lock.db', 'library.db'].flatMap(db => ['', '-journal', '-wal', '-shm'].map(suffix => db + suffix)),
]

export function uuid7(): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return bytes.toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
}

export function currentMonth(now = Date.now()): string {
  const d = new Date(now)
  const year = d.getUTCFullYear()
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  return `${year}/${month}`
}

export function fileIdentity(st: { dev: bigint | number; ino: bigint | number }): string {
  return `${st.dev}:${st.ino}`
}

export function sameFile(a: FileProof | null | undefined, b: FileProof | null | undefined): boolean {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.sha256 === b.sha256
}

function sameObject(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function assertStable(before: FileStamp, after: FileStamp | undefined): void {
  if (
    !after ||
    !sameObject(before, after) ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new Error('File changed during read')
  }
}

// Check the marker only above the selected root. Within the selected tree
// also bind each directory (leaf first) to the object seen during enumeration.
export function isExternalTreeEntry(path: string, directories: readonly string[] = []): boolean {
  let index = 0
  for (let current = path; dirname(current) !== current; current = dirname(current)) {
    const parent = dirname(current)
    if (index < directories.length) {
      const st = lstatSync(parent, big)
      if (!st.isDirectory() || fileIdentity(st) !== directories[index++]) return false
    }
    if (lstatSync(join(parent, '.photocrow'), { throwIfNoEntry: false })) return false
  }
  return index === directories.length
}

function assertTreeLocation(file: string, stamp: TreeStamp): void {
  try {
    if (!relative(file, realpathSync.native(file)) && isExternalTreeEntry(file, stamp.directories)) return
  } catch {
    // A vanished or inaccessible ancestor can no longer authorize this read.
  }
  throw Object.assign(new Error('Tree source changed'), { code: 'SOURCE_CHANGED' })
}

export function checkInput(root: string, st: { isFile(): boolean; size: bigint; dev: bigint; ino: bigint }): void {
  if (!st.isFile() || st.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Invalid file')
  }
  const system = safePath(root, '.photocrow')
  for (const name of privateNames) {
    const entry = lstatSync(join(system, name), bigOptional)
    if (entry && sameObject(st, entry)) {
      throw new Error('Protected vault file')
    }
  }
}

function withInput<T>(
  root: string,
  file: string,
  before: FileStamp & { isFile(): boolean },
  read: (fd: number) => T,
  scanned?: TreeStamp,
  verifyStage?: (result: T, handle: BigIntStats, path: BigIntStats | undefined) => void,
): T {
  if (scanned) assertStable(scanned, before)
  checkInput(root, before)
  const fd = openSync(file, 'r')
  try {
    assertStable(scanned ?? before, fstatSync(fd, big))
    if (scanned) assertTreeLocation(file, scanned)
    const result = read(fd)
    const handle = fstatSync(fd, big)
    const path = lstatSync(file, bigOptional)
    if (verifyStage) verifyStage(result, handle, path)
    else {
      assertStable(before, handle)
      assertStable(before, path)
    }
    return result
  } finally {
    closeSync(fd)
  }
}

function digest(fd: number, size: number, consume?: (bytes: Buffer, offset: number) => void): string {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(64 * 1024)
  let offset = 0
  while (offset < size) {
    const count = readSync(fd, buf, 0, Math.min(buf.length, size - offset), null)
    if (!count) throw new Error('Unexpected end of file')
    const bytes = buf.subarray(0, count)
    hash.update(bytes)
    consume?.(bytes, offset)
    offset += count
  }
  return hash.digest('hex')
}

// Bound the extra read on video seeks to the signature and the ftyp major brand.
export function readVideoHeader(root: string, rel: string, before: FileStamp & { isFile(): boolean }) {
  return withInput(root, safePath(root, rel), before, fd => {
    const head = Buffer.alloc(12)
    return head.subarray(0, readSync(fd, head, 0, head.length, 0))
  })
}

export function inspect(root: string, rel: string): FileProof | null {
  const file = safePath(root, rel)
  const st = lstatSync(file, bigOptional)
  if (!st) return null
  const size = Number(st.size)
  const sha256 = withInput(root, file, st, fd => digest(fd, size))
  return { dev: String(st.dev), ino: String(st.ino), size, sha256 }
}

// Return a short-lived stamp for Main only after hashing this individual queued item.
export function verifyPendingDispatch(root: string, grant: FileProof & { pendingRel: string; opId: string }) {
  const rel = grant.pendingRel
  if (!PENDING_TRASH_REL_RE.test(rel) || rel.split('/')[2] !== grant.opId) throw new Error('Invalid pending path')
  const file = safePath(root, rel)
  const before = lstatSync(file, big)
  if (!sameFile(inspect(root, rel), grant)) throw new Error('Pending content changed')
  assertStable(before, lstatSync(file, bigOptional))
  return { mtimeNs: String(before.mtimeNs), ctimeNs: String(before.ctimeNs) }
}

export function checkFreeSpace(dir: string, requiredBytes: number): void {
  if (!Number.isFinite(requiredBytes) || requiredBytes < 0) {
    throw Object.assign(new Error('Invalid free-space check size'), { code: 'ENOSPC' })
  }
  const volume = statfsSync(dir, big)
  if (BigInt(Math.trunc(requiredBytes)) > volume.bavail * volume.bsize) {
    throw Object.assign(new Error('Not enough free space'), { code: 'ENOSPC' })
  }
}

/**
 * Safely removes a verified staging file in Node without native C++ addons (ADR-13 / DEBT-003).
 * Never unlinks private Vault metadata, symlinks, swapped files, or unexpected link counts.
 */
export function safeUnlinkVerified(
  root: string,
  rel: string,
  expected: FileProof,
  linkCheck: 'hardlinked' | 'standalone',
): boolean {
  if (!STAGING_REL_RE.test(rel)) return false
  let file: string
  try {
    file = safePath(root, rel)
  } catch {
    return false
  }
  const st = lstatSync(file, bigOptional)
  if (!st || !st.isFile() || st.isSymbolicLink()) return false
  try {
    checkInput(root, st)
  } catch {
    return false
  }
  if (String(st.dev) !== expected.dev || String(st.ino) !== expected.ino || Number(st.size) !== expected.size) {
    return false
  }
  if (linkCheck === 'hardlinked' && st.nlink < 2n) return false
  if (linkCheck === 'standalone' && st.nlink !== 1n) return false
  const proof = inspect(root, rel)
  if (!sameFile(proof, expected)) return false
  const recheck = lstatSync(file, bigOptional)
  if (
    !recheck ||
    !recheck.isFile() ||
    recheck.isSymbolicLink() ||
    String(recheck.dev) !== expected.dev ||
    String(recheck.ino) !== expected.ino ||
    recheck.size !== st.size ||
    recheck.mtimeNs !== st.mtimeNs ||
    recheck.ctimeNs !== st.ctimeNs ||
    (linkCheck === 'hardlinked' ? recheck.nlink < 2n : recheck.nlink !== 1n)
  ) {
    return false
  }
  try {
    unlinkSync(file)
  } catch {
    return false
  }
  try {
    rmdirSync(dirname(file))
  } catch {
    // Directory may contain other attempts or remain locked; leave it untouched.
  }
  return true
}

function ensureDestination(root: string, rel: string): string {
  mkdirSync(dirname(safePath(root, rel)), { recursive: true })
  return safePath(root, rel)
}

function writeVerified(
  root: string,
  rel: string,
  size: number,
  produce: (write: (bytes: Uint8Array) => void) => string,
): FileProof {
  const file = ensureDestination(root, rel)
  const volume = statfsSync(dirname(file), big)
  if (BigInt(size) > volume.bavail * volume.bsize) {
    throw Object.assign(new Error('Not enough free space'), { code: 'ENOSPC' })
  }
  const output = openSync(file, 'wx')
  let expected: string
  let created: { dev: bigint; ino: bigint }
  try {
    created = fstatSync(output, big)
    expected = produce(bytes => {
      let written = 0
      while (written < bytes.length) {
        const count = writeSync(output, bytes, written, bytes.length - written)
        if (!count) throw new Error('Short write')
        written += count
      }
    })
    fsyncSync(output)
  } finally {
    closeSync(output)
  }
  const proof = inspect(root, rel)
  if (!proof || proof.dev !== String(created.dev) || proof.ino !== String(created.ino) ||
      proof.size !== size || proof.sha256 !== expected) {
    throw new Error('Copy verification failed')
  }
  return proof
}

export function stagePng(root: string, rel: string, png: Uint8Array): FileProof {
  if (!STAGING_REL_RE.test(rel)) throw new Error('Invalid staging request')
  return writeVerified(root, rel, png.byteLength, write => {
    write(png)
    return createHash('sha256').update(png).digest('hex')
  })
}

export class HydrationRetry extends Error {
  readonly code = 'SOURCE_CHANGED'
  constructor(readonly path: string, readonly stamp: BigIntStats, readonly sha256: string) {
    super('Source metadata changed during read')
  }
}

export type VerifiedSourceInfo = {
  path: string
  dev: string
  ino: string
  size: number
  mtimeNs: string
  ctimeNs: string
}

function copyExclusive(
  root: string,
  source: string,
  rel: string,
  hook: ((point: string) => void) | undefined,
  point: 'mid-stage' | 'mid-copy',
  scanned?: TreeStamp,
  retry?: HydrationRetry,
  onSourceVerified?: (info: VerifiedSourceInfo) => void,
): FileProof {
  const before = lstatSync(source, big)
  if (retry && (source !== retry.path || before.nlink !== 1n)) throw new Error('File changed during read')
  if (retry) assertStable(retry.stamp, before)
  const stamp = scanned && retry ? { ...retry.stamp, directories: scanned.directories } : scanned
  return withInput(root, source, before, input => {
    return writeVerified(root, rel, Number(before.size), write =>
      digest(input, Number(before.size), (bytes, offset) => {
        write(bytes)
        if (offset === 0) hook?.(point)
      }),
    )
  }, stamp, point !== 'mid-stage' ? undefined : (proof, handle, path) => {
    // Only a complete, verified copy can authorize another read. A renamed
    // replacement cannot supply evidence for the still-open descriptor.
    try {
      if (retry && retry.sha256 !== proof.sha256) throw new Error('File changed during read')
      assertStable(handle, path)
      if (scanned) assertTreeLocation(source, scanned)
      if (!scanned?.viewedSha256 && before.dev === handle.dev && before.size === handle.size &&
          before.nlink === 1n && handle.nlink === 1n && path?.nlink === 1n && path.isFile() &&
          (before.ino !== handle.ino || before.mtimeNs !== handle.mtimeNs || before.ctimeNs !== handle.ctimeNs)) {
        throw new HydrationRetry(source, handle, proof.sha256)
      }
      assertStable(before, handle)
      onSourceVerified?.({
        path: source,
        dev: String(handle.dev),
        ino: String(handle.ino),
        size: Number(handle.size),
        mtimeNs: String(handle.mtimeNs),
        ctimeNs: String(handle.ctimeNs),
      })
    } catch (error) {
      if (!safeUnlinkVerified(root, rel, proof, 'standalone')) throw new Error('File changed during read')
      throw error
    }
  })
}

export function stageExclusive(
  root: string,
  rel: string,
  externalAbsPath: string,
  hook?: (point: string) => void,
  scanned?: TreeStamp,
  retry?: HydrationRetry,
  onSourceVerified?: (info: VerifiedSourceInfo) => void,
): FileProof {
  if (!STAGING_REL_RE.test(rel) || !isAbsolute(externalAbsPath)) {
    throw new Error('Invalid staging request')
  }
  if (retry) assertStable(retry.stamp, lstatSync(externalAbsPath, bigOptional))
  if (scanned) assertTreeLocation(externalAbsPath, scanned)
  else if (!lstatSync(externalAbsPath).isFile()) throw new Error('Invalid staging request')
  const external = scanned ? externalAbsPath : realpathSync.native(externalAbsPath)
  const relToRoot = relative(realpathSync.native(root), external)
  if (!isAbsolute(relToRoot) && relToRoot !== '..' && !relToRoot.startsWith('..' + sep)) {
    throw new Error('Source inside vault')
  }
  return copyExclusive(root, external, rel, hook, 'mid-stage', scanned, retry, onSourceVerified)
}

export function publishExclusive(
  root: string,
  fromRel: string,
  toRel: string,
  method: 'link' | 'copy',
  hook?: (point: string) => void,
): FileProof {
  if (!STAGING_REL_RE.test(fromRel) || !PUBLISHED_REL_RE.test(toRel)) {
    throw new Error('Invalid publication path')
  }
  const source = safePath(root, fromRel)
  const st = lstatSync(source, big)
  checkInput(root, st)
  const file = ensureDestination(root, toRel)
  if (st.dev !== lstatSync(dirname(file), big).dev) {
    throw new Error('Cross-volume publication')
  }
  if (method === 'copy') return copyExclusive(root, source, toRel, hook, 'mid-copy')
  if (method !== 'link') throw new Error('Unknown publication method')
  linkSync(source, file)
  const proof = inspect(root, toRel)
  if (!proof || proof.dev !== String(st.dev) || proof.ino !== String(st.ino)) {
    throw new Error('Link verification failed')
  }
  return proof
}
