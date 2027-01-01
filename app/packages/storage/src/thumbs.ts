import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import sharp, { type ResizeOptions } from 'sharp'
import { MEDIA_FORMATS, THUMB_RECIPE, THUMB_SIZES, type MediaGrant, type ThumbProgress, type ThumbSize } from '@photo-crow/shared-types'
import { BackgroundScheduler } from './background'
import { safePath } from './path'
import { checkInput, fileIdentity, inspect } from './files'
import { checkedImageMetadata, isIccError, MAX_INPUT_PIXELS, withDecodeBudget } from './media-probe'

// Always disable libvips cache so Windows does not hold open file handles.
sharp.cache(false)

const MAX_SOURCE_BYTES = 256 * 1024 * 1024
export const ALLOWED_THUMB_MIMES: ReadonlySet<string> = new Set(
  Object.values(MEDIA_FORMATS).filter(format => format.thumbnail).map(format => format.mime),
)
const WEBP_QUALITY = 82
const STRIP_ASPECT_THRESHOLD = 2.5
const TMP_REL_DIR = '.photocrow/thumbs/.tmp'
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DEV_INO_RE = /^\d+:\d+$/

export type ThumbAssetRecord = {
  id: string
  contentRev: number
  relPath: string
  mimeType: string
  status: string
  isTrashed: number
  sha256: string
  fileSize: number
  fileMtimeMs?: number
  fileIdentity: string | null
}

export type ThumbVaultAccess = {
  root: string
  vaultId: string
  sessionId: string
  getAssetForThumb(id: string, rev: number): ThumbAssetRecord | null
  listAllImageAssets(): ThumbAssetRecord[]
  onProgress?: (p: ThumbProgress) => void
}

export type ThumbDiagnostics = {
  iccFallbacks: number
  lastError: string | null
}

type Thumbnail = { assetId: string; contentRev: number; variant: string; size: ThumbSize; force: boolean }
type SourceStamp = ReturnType<typeof verifiedSource>['st']
type VerifiedThumb = { rel: string; asset: ThumbAssetRecord; source: SourceStamp }
type Prepared = {
  targetRel: string
  asset: ThumbAssetRecord
  rendered?: { buffer: Buffer; iccFallback: boolean; source: SourceStamp }
}

function assertSafeToken(value: string, label: string): void {
  if (!SAFE_TOKEN.test(value) || value.includes('..') || value.endsWith('.')) {
    throw new Error(`Invalid thumbnail ${label}`)
  }
}

function assertSize(size: string): asserts size is ThumbSize {
  if (size !== 'sm' && size !== 'md') {
    throw new Error('Invalid thumbnail size')
  }
}

function assertRev(rev: number): void {
  if (!Number.isInteger(rev) || rev < 1) {
    throw new Error('Invalid thumbnail revision')
  }
}

export function thumbShard(assetId: string): string {
  return createHash('sha256').update(assetId, 'utf8').digest('hex').slice(0, 2)
}

export function thumbRelPath(
  assetId: string,
  rev: number,
  size: ThumbSize,
  recipe: string = THUMB_RECIPE,
): string {
  assertSafeToken(assetId, 'assetId')
  assertRev(rev)
  assertSize(size)
  assertSafeToken(recipe, 'recipe')
  return `.photocrow/thumbs/${size}/${thumbShard(assetId)}/${assetId}-${rev}-${recipe}.webp`
}

export function isUsableImageAsset(asset: ThumbAssetRecord | null, expectedId: string, expectedRev: number): asset is ThumbAssetRecord {
  if (!asset) return false
  return (
    asset.id === expectedId &&
    asset.contentRev === expectedRev &&
    asset.status === 'ok' &&
    asset.isTrashed === 0 &&
    ALLOWED_THUMB_MIMES.has(asset.mimeType)
  )
}

function ensureDir(root: string, relDir: string): string {
  const full = safePath(root, relDir)
  mkdirSync(full, { recursive: true })
  return safePath(root, relDir)
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Ignore cleanup errors for already-removed or missing temp files.
  }
}

function formatErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.slice(0, 300)
}

function verifiedSource(root: string, asset: ThumbAssetRecord) {
  if (/^\.photocrow(?:\/|$)/i.test(asset.relPath)) {
    throw new Error('Original path cannot reside inside .photocrow')
  }
  const srcPath = safePath(root, asset.relPath)
  const st = lstatSync(srcPath, { bigint: true })
  // Published originals may have nlink >= 1 on NTFS while staging hardlinks are retained (DEBT-003).
  if (!st.isFile() || st.nlink < 1n) {
    throw new Error('Original file is not a regular file')
  }
  if (st.size <= 0n || st.size > BigInt(MAX_SOURCE_BYTES)) {
    throw new Error('Original file size out of bounds')
  }
  if (asset.fileSize > 0 && st.size !== BigInt(asset.fileSize)) {
    throw new Error('Original file size mismatch')
  }
  if (asset.fileIdentity && DEV_INO_RE.test(asset.fileIdentity)) {
    const actualId = fileIdentity(st)
    if (actualId !== asset.fileIdentity) {
      throw new Error('Original file identity mismatch')
    }
  }
  if (typeof asset.fileMtimeMs === 'number' && Number(st.mtimeMs) !== asset.fileMtimeMs) {
    throw new Error('Original file modified')
  }
  checkInput(root, st)
  return { srcPath, st }
}

export function readVerifiedOriginal(root: string, asset: ThumbAssetRecord) {
  const { srcPath, st } = verifiedSource(root, asset)
  const fd = openSync(srcPath, 'r')
  try {
    const openSt = fstatSync(fd, { bigint: true })
    if (
      !openSt.isFile() ||
      openSt.dev !== st.dev ||
      openSt.ino !== st.ino ||
      openSt.nlink < 1n ||
      openSt.size !== st.size ||
      openSt.mtimeNs !== st.mtimeNs ||
      openSt.ctimeNs !== st.ctimeNs
    ) {
      throw new Error('Original file changed while opening')
    }
    const input = readFileSync(fd)
    if (createHash('sha256').update(input).digest('hex') !== asset.sha256) {
      throw new Error('Original content mismatch')
    }
    return { input, source: openSt }
  } finally {
    closeSync(fd)
  }
}

export function assertCurrentSource(root: string, asset: ThumbAssetRecord, source: SourceStamp) {
  const { st } = verifiedSource(root, asset)
  if (st.dev !== source.dev || st.ino !== source.ino ||
      st.size !== source.size || st.mtimeNs !== source.mtimeNs || st.ctimeNs !== source.ctimeNs) {
    throw new Error('Original changed before publication')
  }
}

// Check the actual bytes after decoding too. A writer may restore mtime and
// keep the file ID and size. Do not allocate another full original here.
export function verifyBeforeCommit(root: string, asset: ThumbAssetRecord, source: SourceStamp = verifiedSource(root, asset).st) {
  assertCurrentSource(root, asset, source)
  const proof = inspect(root, asset.relPath)
  if (proof?.sha256 !== asset.sha256 || proof.dev !== String(source.dev) || proof.ino !== String(source.ino) ||
      proof.size !== Number(source.size)) throw new Error('Original content changed before publication')
}

export async function renderRasterWebp(
  input: Buffer,
  size: ThumbSize,
): Promise<{ buffer: Buffer; iccFallback: boolean }> {
  // Check the bytes again, even for a catalog entry marked as raster.
  const { meta, invalidIcc, decodedBytes } = await checkedImageMetadata(input)
  const maxSide = THUMB_SIZES[size]
  const orientation = meta.orientation ?? 1
  const swapped = orientation >= 5 && orientation <= 8
  const orientedW = swapped ? (meta.height ?? 0) : (meta.width ?? 0)
  const orientedH = swapped ? (meta.width ?? 0) : (meta.height ?? 0)
  const resizeOptions: ResizeOptions =
    orientedW > 0 && orientedH > 0 && orientedH / orientedW > STRIP_ASPECT_THRESHOLD
      ? (() => {
          const targetW = Math.min(orientedW, maxSide)
          const targetH = Math.min(orientedH, Math.round(targetW * STRIP_ASPECT_THRESHOLD))
          return { width: targetW, height: targetH, fit: 'cover', position: 'top', withoutEnlargement: true }
        })()
      : orientedW > 0 && orientedH > 0 && orientedW / orientedH > STRIP_ASPECT_THRESHOLD
        ? (() => {
            const targetH = Math.min(orientedH, maxSide)
            const targetW = Math.min(orientedW, Math.round(targetH * STRIP_ASPECT_THRESHOLD))
            return { width: targetW, height: targetH, fit: 'cover', position: 'left', withoutEnlargement: true }
          })()
        : { width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true }
  const buildPipeline = (preserveIcc: boolean) => {
    let pipeline = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', ignoreIcc: invalidIcc })
      .autoOrient()
      .resize(resizeOptions)
    if (preserveIcc) {
      pipeline = pipeline.keepIccProfile()
    } else {
      pipeline = pipeline.toColorspace('srgb')
    }
    return pipeline.webp({ quality: WEBP_QUALITY }).toBuffer()
  }

  return withDecodeBudget(decodedBytes, async () => {
    if (!invalidIcc) {
      try {
        const out = await buildPipeline(true)
        // libvips can silently discard an incompatible profile during WebP encode.
        if (!meta.icc || (await sharp(out).metadata()).icc?.equals(meta.icc)) {
          return { buffer: out, iccFallback: false }
        }
      } catch (error) {
        if (!isIccError(error)) throw error
      }
    }
    const fallback = await buildPipeline(false)
    return { buffer: fallback, iccFallback: true }
  })
}

export function createThumbnailService(access: ThumbVaultAccess, scheduler = new BackgroundScheduler(access)) {
  sharp.cache(false)

  const capturedVaultId = access.vaultId
  const capturedSessionId = access.sessionId
  let stopped = false
  let iccFallbacks = 0
  let lastError: string | null = null

  const knownRevs = new Map<string, number>()

  function emitProgress(p: ThumbProgress): void {
    try {
      access.onProgress?.(p)
    } catch {
      // Never allow progress listener failures to break thumbnail workers.
    }
  }

  function assertSessionActive(): void {
    if (stopped) {
      throw new Error('Thumbnail service stopped')
    }
    if (access.vaultId !== capturedVaultId || access.sessionId !== capturedSessionId) {
      throw new Error('Thumbnail session mismatch')
    }
  }

  function verifyExistingThumb(rel: string): boolean {
    const full = safePath(access.root, rel)
    const st = lstatSync(full, { bigint: true, throwIfNoEntry: false })
    if (!st) return false
    if (!st.isFile() || st.nlink !== 1n) {
      throw new Error('Unsafe existing thumbnail file')
    }
    return st.size > 0n
  }

  const worker = scheduler.worker<Thumbnail, Prepared, VerifiedThumb | null>({
    algorithmVersion: () => THUMB_RECIPE,
    current: ({ assetId, contentRev }) =>
      !stopped && isUsableImageAsset(access.getAssetForThumb(assetId, contentRev), assetId, contentRev),
    retryable: error => ['EBUSY', 'EAGAIN', 'EMFILE'].includes((error as NodeJS.ErrnoException)?.code ?? ''),
    async compute({ assetId, contentRev, size, algorithmVersion, force }) {
      const asset = access.getAssetForThumb(assetId, contentRev)!
      const targetRel = thumbRelPath(assetId, contentRev, size, algorithmVersion)
      if (!force && verifyExistingThumb(targetRel)) return { targetRel, asset }
      const { input, source } = readVerifiedOriginal(access.root, asset)
      const rendered = await renderRasterWebp(input, size)
      return { targetRel, asset, rendered: { ...rendered, source } }
    },
    publish({ assetId, contentRev }, { targetRel, asset, rendered }) {
      if (!rendered) return null
      const tmpDir = ensureDir(access.root, TMP_REL_DIR)
      const tmpPath = safePath(access.root, TMP_REL_DIR + '/' + randomUUID() + '.webp')
      if (dirname(tmpPath) !== tmpDir) throw new Error('Invalid thumbnail temp path')
      let renamed = false
      try {
        writeFileSync(tmpPath, rendered.buffer, { flag: 'wx', flush: true })
        ensureDir(access.root, targetRel.slice(0, targetRel.lastIndexOf('/')))
        const latest = access.getAssetForThumb(assetId, contentRev)
        if (!isUsableImageAsset(latest, assetId, contentRev) || latest.relPath !== asset.relPath ||
            latest.sha256 !== asset.sha256 || latest.mimeType !== asset.mimeType) {
          throw new Error('Asset changed before thumbnail publish')
        }
        verifyBeforeCommit(access.root, latest, rendered.source)
        const target = safePath(access.root, targetRel)
        const existing = lstatSync(target, { bigint: true, throwIfNoEntry: false })
        if (existing && (!existing.isFile() || existing.nlink !== 1n)) {
          throw new Error('Refusing to overwrite unsafe thumbnail target')
        }
        renameSync(tmpPath, target)
        renamed = true
        if (rendered.iccFallback) {
          iccFallbacks++
          lastError = 'ICC fallback to sRGB: embedded ICC profile could not be preserved'
        }
        return { rel: targetRel, asset, source: rendered.source }
      } finally {
        if (!renamed) safeUnlink(tmpPath)
      }
    },
  })

  function schedule(assetId: string, contentRev: number, size: ThumbSize, priority: boolean, force = false) {
    const generation = worker.generation
    const variant = force ? 'rebuild-' + size : size
    return worker.enqueue({ assetId, contentRev, size, variant, force }, priority).catch(error => {
      if (!stopped && generation === worker.generation && error?.name !== 'AbortError') {
        lastError = formatErrorMessage(error)
      }
      throw error
    })
  }

  function clearTempDirOnly(): void {
    const tmpDir = safePath(access.root, TMP_REL_DIR)
    const st = lstatSync(tmpDir, { bigint: true, throwIfNoEntry: false })
    if (!st || !st.isDirectory()) return
    for (const entry of readdirSync(tmpDir)) {
      if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.webp$/i.test(entry)) {
        try {
          const candidate = safePath(access.root, `${TMP_REL_DIR}/${entry}`)
          const entrySt = lstatSync(candidate, { bigint: true, throwIfNoEntry: false })
          if (entrySt?.isFile() && entrySt.nlink === 1n) {
            safeUnlink(candidate)
          }
        } catch {
          // Skip invalid entries safely without affecting anything outside .tmp.
        }
      }
    }
  }

  async function ensureVerifiedThumb(
    assetId: string,
    rev: number,
    size: ThumbSize,
    recipe: string = THUMB_RECIPE,
  ): Promise<VerifiedThumb> {
    assertSessionActive()
    if (recipe !== THUMB_RECIPE) {
      throw new Error('Unsupported thumbnail recipe')
    }
    const rel = thumbRelPath(assetId, rev, size, recipe)
    const asset = access.getAssetForThumb(assetId, rev)
    if (!isUsableImageAsset(asset, assetId, rev)) {
      throw new Error('Asset unavailable or stale revision')
    }
    if (/^\.photocrow(?:\/|$)/i.test(asset.relPath)) {
      throw new Error('Original path cannot reside inside .photocrow')
    }
    // Validate original boundary even when serving a cached thumbnail (FS-08).
    safePath(access.root, asset.relPath)
    knownRevs.set(asset.id, asset.contentRev)

    if (!verifyExistingThumb(rel)) {
      const published = await schedule(assetId, rev, size, true)
      if (published) return published
      // A cache hit while queued skipped decoding. Only on-demand reads need its proof.
      assertSessionActive()
    }
    const { st: source } = verifiedSource(access.root, asset)
    verifyBeforeCommit(access.root, asset, source)
    return { rel, asset, source }
  }

  async function ensureThumb(assetId: string, rev: number, size: ThumbSize, recipe?: string): Promise<string> {
    return (await ensureVerifiedThumb(assetId, rev, size, recipe)).rel
  }

  async function authorizeThumb(
    session: string,
    id: string,
    rev: number,
    size: ThumbSize,
    recipe: string,
  ): Promise<MediaGrant> {
    assertSessionActive()
    if (session !== capturedSessionId) {
      throw new Error('Thumbnail session mismatch')
    }
    if (recipe !== THUMB_RECIPE) {
      throw new Error('Unsupported thumbnail recipe')
    }
    assertSize(size)

    const generation = worker.generation
    const { rel, asset, source } = await ensureVerifiedThumb(id, rev, size, recipe)
    assertSessionActive()
    if (generation !== worker.generation || recipe !== THUMB_RECIPE) throw new Error('Thumbnail superseded')

    const latest = access.getAssetForThumb(id, rev)
    if (!isUsableImageAsset(latest, id, rev) || latest.relPath !== asset.relPath ||
        latest.sha256 !== asset.sha256 || latest.mimeType !== asset.mimeType) {
      throw new Error('Asset became unavailable')
    }

    // Keep the stamp from the verified bytes across await, including the first cache grant.
    assertCurrentSource(access.root, latest, source)
    const fullPath = safePath(access.root, rel)
    const st = lstatSync(fullPath, { bigint: true })
    if (!st.isFile() || st.nlink !== 1n || st.size <= 0n) {
      throw new Error('Invalid thumbnail file')
    }

    return {
      kind: 'thumb',
      rel,
      dev: String(st.dev),
      ino: String(st.ino),
      size: Number(st.size),
      mime: 'image/webp',
      source: { rel: latest.relPath, dev: String(source.dev), ino: String(source.ino),
        size: Number(source.size), mtimeNs: String(source.mtimeNs), ctimeNs: String(source.ctimeNs) },
      recipe,
      gen: generation,
    }
  }

  function enqueue(items: Array<{ id: string; contentRev: number }>, priority = false): void {
    if (stopped) return
    const generation = worker.generation
    const pending: Promise<VerifiedThumb | null>[] = []
    // On reopen the list can be the entire Vault. Admit it one page at a time.
    function page(start: number) {
      if (stopped || generation !== worker.generation) return
      const end = Math.min(items.length, start + 64)
      for (let i = start; i < end; i++) {
        const { id, contentRev } = items[i]
        if (!isUsableImageAsset(access.getAssetForThumb(id, contentRev), id, contentRev)) {
          if ((knownRevs.get(id) ?? 0) <= contentRev) knownRevs.delete(id)
          continue
        }
        knownRevs.set(id, contentRev)
        for (const size of ['sm', 'md'] as const) pending.push(schedule(id, contentRev, size, priority))
      }
      void Promise.allSettled(pending).then(() => {
        pending.length = 0
        if (end < items.length) setImmediate(page, end)
      })
    }
    page(0)
  }

  function prioritize(assetIds: string[], size: ThumbSize): void {
    if (stopped || !assetIds.length) return
    assertSize(size)
    if (assetIds.some(id => !knownRevs.has(id))) {
      for (const asset of access.listAllImageAssets()) knownRevs.set(asset.id, asset.contentRev)
    }
    for (const id of new Set(assetIds)) {
      const rev = knownRevs.get(id)
      if (rev) void schedule(id, rev, size, true).catch(() => {})
    }
  }

  async function regenerateAll(): Promise<ThumbProgress> {
    assertSessionActive()
    clearTempDirOnly()
    const assets = access.listAllImageAssets().filter(a => isUsableImageAsset(a, a.id, a.contentRev))
    worker.cancel()
    const generation = worker.generation
    const total = assets.length * 2
    let done = 0, failed = 0, cursor = 0, cancelled = 0
    const active = () => !stopped && generation === worker.generation
    const progress = (phase: ThumbProgress['phase']): ThumbProgress =>
      ({ phase, generation, total, done, failed, ...(cancelled ? { cancelled } : {}) })
    if (total) emitProgress(progress('running'))
    // A sliding window avoids creating two promises per catalog entry at once.
    async function consume() {
      while (active() && cursor < total) {
        const index = cursor++
        const { id, contentRev } = assets[Math.floor(index / 2)]
        knownRevs.set(id, contentRev)
        try {
          await schedule(id, contentRev, index % 2 ? 'md' : 'sm', false, true)
          done++
        } catch (error) {
          if (!active() || (error as Error).name === 'AbortError') cancelled++
          else failed++
        }
        if (active() && done + failed + cancelled < total) emitProgress(progress('running'))
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, total) }, consume))
    cancelled += total - cursor
    const result = progress('done')
    if (active()) emitProgress(result)
    return result
  }

  function getGeneration(): number {
    return worker.generation
  }

  function getDiagnostics(): ThumbDiagnostics {
    return { iccFallbacks, lastError }
  }

  function stop(): void {
    stopped = true
    worker.cancel()
    knownRevs.clear()
  }

  try { clearTempDirOnly() } catch (error) { lastError = formatErrorMessage(error) }

  return {
    recipe: THUMB_RECIPE,
    getGeneration,
    cancelAssets(ids: string[]) {
      worker.cancel(new Set(ids))
      for (const id of ids) knownRevs.delete(id)
    },
    ensureThumb,
    authorizeThumb,
    enqueue,
    prioritize,
    regenerateAll,
    getDiagnostics,
    stop,
  }
}
