import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THUMB_RECIPE, type ThumbProgress } from '@photo-crow/shared-types'
import { openVault } from './index'
import { probeImage } from './media-probe'
import { exifCorners, exifFixture, invalidProfileFixture } from './med01-fixtures'
import {
  createThumbnailService,
  renderRasterWebp,
  thumbRelPath,
  thumbShard,
  type ThumbAssetRecord,
  type ThumbVaultAccess,
} from './thumbs'

const SCRATCH_ROOT = resolve(import.meta.dirname, '../../../.scratch')

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function writeVaultFile(root: string, rel: string, data: Buffer): string {
  const full = join(root, ...rel.split('/'))
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, data)
  return full
}

function makeAsset(
  id: string,
  relPath: string,
  buf: Buffer,
  overrides: Partial<ThumbAssetRecord> = {},
): ThumbAssetRecord {
  return {
    id,
    contentRev: 1,
    relPath,
    mimeType: 'image/jpeg',
    status: 'ok',
    isTrashed: 0,
    fileSize: buf.length,
    sha256: sha256(buf),
    fileIdentity: null,
    ...overrides,
  }
}

function injectCorruptIccMarker(jpeg: Buffer): Buffer {
  // Build a JPEG APP2 segment with a valid ICC_PROFILE header and corrupt payload.
  const identifier = Buffer.from('ICC_PROFILE\0', 'ascii')
  const seqHeader = Buffer.from([1, 1])
  const corruptPayload = Buffer.from('CORRUPT-ICC-PROFILE-HEADER-NOT-VALID-BINARY-DATA', 'ascii')
  const body = Buffer.concat([identifier, seqHeader, corruptPayload])
  const segmentLength = Buffer.alloc(2)
  segmentLength.writeUInt16BE(body.length + 2, 0)
  const app2 = Buffer.concat([Buffer.from([0xff, 0xe2]), segmentLength, body])
  // Insert right after SOI (FF D8).
  return Buffer.concat([jpeg.subarray(0, 2), app2, jpeg.subarray(2)])
}

describe('ThumbnailService', () => {
  let root: string

  beforeEach(() => {
    mkdirSync(SCRATCH_ROOT, { recursive: true })
    root = mkdtempSync(join(SCRATCH_ROOT, 'thumbs-test-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('computes 2-char lowercase hex shards and DATA.md 4.1 paths', () => {
    const id = '0194b12c-8d1a-7abc-8def-1234567890ab'
    const shard = thumbShard(id)
    expect(shard).toMatch(/^[0-9a-f]{2}$/)
    expect(shard).toBe(createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 2))
    expect(thumbRelPath(id, 2, 'sm')).toBe(`.photocrow/thumbs/sm/${shard}/${id}-2-${THUMB_RECIPE}.webp`)
    expect(thumbRelPath(id, 1, 'md', 'v1')).toBe(`.photocrow/thumbs/md/${shard}/${id}-1-v1.webp`)

    // Confirm hashing spreads across multiple buckets instead of prefix-clustering.
    const shards = new Set<string>()
    for (let i = 0; i < 40; i += 1) {
      shards.add(thumbShard(`0194b12c-8d1a-7abc-8def-${String(i).padStart(12, '0')}`))
    }
    expect(shards.size).toBeGreaterThan(15)
  })

  it.runIf(process.platform === 'win32')('ERR-060: relinking and modifying a video leave thumbnail diagnostics clean', async () => {
    const dir = join(root, 'vault')
    const video = resolve(import.meta.dirname, '../../../fixtures/flight.mp4')
    const vault = openVault(dir, { method: 'copy' })
    try {
      const [item] = (await vault.importFiles([video])).items
      expect(item.outcome).toBe('imported')
      const id = item.assetId!
      const original = join(dir, item.relPath!)
      expect(vault.getAssetDetail(id)?.mediaKind).toBe('video')
      expect(vault.getThumbDiagnostics().lastError).toBeNull()
      renameSync(original, join(root, 'parked.mp4'))
      await vault.reconcile('full')
      expect(vault.getAssetDetail(id)?.status).toBe('missing')
      const candidate = join(dirname(original), 'relinked.mp4')
      writeFileSync(candidate, readFileSync(video), { flag: 'wx' })
      const restored = await vault.relinkMissingAsset(id, candidate)
      expect(restored).toMatchObject({ id, mediaKind: 'video', status: 'ok' })
      // The stale-revision error is raised before decoding and reported by a promise handler.
      await setImmediate()
      expect(vault.getThumbDiagnostics().lastError).toBeNull()

      // A valid empty MP4 free box changes the hash while preserving the file ID.
      appendFileSync(candidate, Buffer.from('0000000866726565', 'hex'))
      expect((await vault.reconcile('full')).updatedContent).toBe(1)
      expect(vault.getAssetDetail(id)).toMatchObject({ mediaKind: 'video', contentRev: restored.contentRev + 1 })
      vault.prioritizeThumbnails([id], 'md')
      await setImmediate()
      expect(vault.getDiagnostics().thumbDiagnostics.lastError).toBeNull()
      expect(await vault.regenerateThumbnails()).toMatchObject({ total: 0, failed: 0 })
    } finally {
      vault.close()
    }
  })

  it('MED-01 imports all eight EXIF orientations past corrupt and oversized files, renders both sizes once', async () => {
    const dir = join(root, 'vault')
    const sources = [
      writeVaultFile(root, 'corrupt.jpg', Buffer.from([255, 216, 255, 0])),
      writeVaultFile(root, 'oversized.svg', Buffer.from('<svg width="30000" height="30000"><rect width="4" height="4"/></svg>')),
    ]
    for (let i = 1; i <= 8; i++) sources.push(writeVaultFile(root, i + '.jpg', await exifFixture(i)))
    const vault = openVault(dir, { method: 'copy' })
    try {
      const result = await vault.importFiles(sources)
      expect(result).toMatchObject({ failed: 2, imported: 8, attention: 0, skipped: 0 })
      expect(result.items.slice(0, 2).map(i => i.errorCode)).toEqual(['CORRUPT_IMAGE', 'IMAGE_TOO_LARGE'])
      for (let i = 1; i <= 8; i++) {
        const { assetId, relPath } = result.items[i + 1]
        const asset = vault.getAssetDetail(assetId!)!
        const dims = (side: number) => i <= 4 ? [side, side / 2] : [side / 2, side]
        expect([asset.width, asset.height]).toEqual(dims(960))
        for (const size of ['sm', 'md'] as const) {
          const grant = await vault.authorizeThumb(vault.sessionId, asset.id, asset.contentRev, size, vault.snapshot().thumbRecipe)
          const thumb = sharp(readFileSync(join(dir, grant.rel)))
          const meta = await thumb.metadata()
          expect([meta.width, meta.height]).toEqual(dims(size === 'sm' ? 320 : 720))
          expect(meta.orientation ?? 1).toBe(1)
          const dots = await thumb.resize(2, 2, { fit: 'fill', kernel: 'nearest' }).greyscale().raw().toBuffer()
          expect([...dots].map(x => Math.round(x / 80)).join('')).toBe(exifCorners[i - 1])
        }
        expect(readFileSync(join(dir, relPath!)).equals(readFileSync(sources[i + 1]))).toBe(true)
      }
    } finally {
      vault.close()
    }
  })

  it('F2.3 · MED-01 a corrupt decoder input fails both sizes without poisoning the next image or a retry', async () => {
    const broken = Buffer.from([0xff, 0xd8, 0xff, 0])
    const good = await sharp({ create: { width: 24, height: 18, channels: 3, background: 'green' } }).jpeg().toBuffer()
    const assets = [makeAsset('broken', '2026/12/a.jpg', broken), makeAsset('ok', '2026/12/b.jpg', good)]
    const first = writeVaultFile(root, assets[0].relPath, broken)
    writeVaultFile(root, assets[1].relPath, good)
    const service = createThumbnailService({
      root, vaultId: 'test', sessionId: 'test',
      getAssetForThumb: (id, rev) => assets.find(a => a.id === id && a.contentRev === rev) ?? null,
      listAllImageAssets: () => assets,
    })
    try {
      expect(await service.regenerateAll()).toMatchObject({ total: 4, failed: 2, done: 2 })
      expect(existsSync(join(root, thumbRelPath('broken', 1, 'sm')))).toBe(false)
      expect(readFileSync(first)).toEqual(broken)
      expect(await service.authorizeThumb('test', 'ok', 1, 'md', THUMB_RECIPE)).toMatchObject({ mime: 'image/webp' })
      writeFileSync(first, good)
      assets[0] = makeAsset('broken', assets[0].relPath, good, { contentRev: 2 })
      expect(await service.regenerateAll()).toMatchObject({ total: 4, failed: 0, done: 4 })
      expect(existsSync(join(root, thumbRelPath('broken', 2, 'sm')))).toBe(true)
    } finally {
      service.stop()
    }
  })

  it('auto-orients EXIF orientation 6 JPEGs into portrait thumbnails', async () => {
    const oriented = await sharp({
      create: { width: 400, height: 200, channels: 3, background: { r: 220, g: 80, b: 40 } },
    })
      .jpeg({ quality: 90 })
      .withMetadata({ orientation: 6 })
      .toBuffer()

    const srcMeta = await sharp(oriented).metadata()
    expect(srcMeta.orientation).toBe(6)
    expect(srcMeta.width).toBe(400)
    expect(srcMeta.height).toBe(200)

    const id = '0194b12c-0001-7000-8000-000000000001'
    const rel = '2026/12/orient6.jpg'
    writeVaultFile(root, rel, oriented)
    const asset = makeAsset(id, rel, oriented)

    const service = createThumbnailService({
      root,
      vaultId: 'vault-1',
      sessionId: 'sess-1',
      getAssetForThumb: (aid, rev) => (aid === id && rev === 1 ? asset : null),
      listAllImageAssets: () => [asset],
    })

    try {
      const smRel = await service.ensureThumb(id, 1, 'sm')
      const mdRel = await service.ensureThumb(id, 1, 'md')
      const smMeta = await sharp(join(root, ...smRel.split('/'))).metadata()
      const mdMeta = await sharp(join(root, ...mdRel.split('/'))).metadata()

      expect(smMeta.format).toBe('webp')
      expect(smMeta.height).toBeGreaterThan(smMeta.width!)
      expect(smMeta.height).toBe(320)
      expect(smMeta.width).toBe(160)

      expect(mdMeta.format).toBe('webp')
      expect(mdMeta.height).toBeGreaterThan(mdMeta.width!)
      expect(mdMeta.height).toBe(400)
      expect(mdMeta.width).toBe(200)
    } finally {
      service.stop()
    }
  })

  it('preserves valid ICC profiles and falls back to sRGB on corrupt ICC profiles', async () => {
    const brokenHeader = writeVaultFile(root, 'broken-header.jpg', await invalidProfileFixture())
    expect((await probeImage(brokenHeader)).iccWarning).toMatch(/sRGB/)
    const p3Jpeg = await sharp({
      create: { width: 360, height: 240, channels: 3, background: { r: 20, g: 180, b: 120 } },
    })
      .withIccProfile('p3')
      .jpeg({ quality: 92 })
      .toBuffer()

    const badIccJpeg = injectCorruptIccMarker(
      await sharp({
        create: { width: 360, height: 240, channels: 3, background: { r: 100, g: 100, b: 220 } },
      })
        .jpeg({ quality: 90 })
        .toBuffer(),
    )

    const idGood = '0194b12c-0002-7000-8000-000000000002'
    const idBad = '0194b12c-0003-7000-8000-000000000003'
    writeVaultFile(root, '2026/12/p3.jpg', p3Jpeg)
    writeVaultFile(root, '2026/12/bad-icc.jpg', badIccJpeg)
    expect((await probeImage(join(root, '2026/12/p3.jpg'))).iccWarning).toBeNull()
    expect((await probeImage(join(root, '2026/12/bad-icc.jpg'))).iccWarning).toMatch(/sRGB/)

    const goodAsset = makeAsset(idGood, '2026/12/p3.jpg', p3Jpeg)
    const badAsset = makeAsset(idBad, '2026/12/bad-icc.jpg', badIccJpeg)
    const byId = new Map([
      [idGood, goodAsset],
      [idBad, badAsset],
    ])

    const service = createThumbnailService({
      root,
      vaultId: 'vault-icc',
      sessionId: 'sess-icc',
      getAssetForThumb: (aid, rev) => {
        const rec = byId.get(aid)
        return rec && rec.contentRev === rev ? rec : null
      },
      listAllImageAssets: () => [...byId.values()],
    })

    try {
      const goodRel = await service.ensureThumb(idGood, 1, 'sm')
      const goodMeta = await sharp(join(root, ...goodRel.split('/'))).metadata()
      expect(goodMeta.format).toBe('webp')
      expect(goodMeta.icc).toBeDefined()
      expect(goodMeta.icc!.length).toBeGreaterThan(0)
      expect(goodMeta.icc).toEqual((await sharp(p3Jpeg).metadata()).icc)
      expect(service.getDiagnostics().iccFallbacks).toBe(0)

      const badRel = await service.ensureThumb(idBad, 1, 'sm')
      const badMeta = await sharp(join(root, ...badRel.split('/'))).metadata()
      expect(badMeta.format).toBe('webp')
      expect(badMeta.width).toBe(320)
      expect(badMeta.icc).toBeUndefined()

      const diag = service.getDiagnostics()
      expect(diag.iccFallbacks).toBeGreaterThanOrEqual(1)
      expect(diag.lastError).toMatch(/ICC fallback/i)
    } finally {
      service.stop()
    }
  })

  it('F1.2 keeps the current generation if preparation fails and accepts a later retry', async () => {
    let blocked = true
    const service = createThumbnailService({
      root, vaultId: 'test', sessionId: 'test',
      getAssetForThumb: () => null,
      listAllImageAssets() {
        if (blocked) throw new Error('catalog unavailable')
        return []
      },
    })
    try {
      const generation = service.getGeneration()
      await expect(service.regenerateAll()).rejects.toThrow('catalog unavailable')
      expect(service.getGeneration()).toBe(generation)
      blocked = false
      expect(await service.regenerateAll()).toMatchObject({ generation: generation + 1, total: 0 })
    } finally {
      service.stop()
    }
  })

  it('regenerateAll increments generation, rebuilds thumbs, and leaves originals & staging untouched', async () => {
    const imgBuf = await sharp({
      create: { width: 500, height: 300, channels: 3, background: { r: 60, g: 120, b: 200 } },
    })
      .png()
      .toBuffer()

    const id = '0194b12c-0004-7000-8000-000000000004'
    const origRel = '2026/12/orig.png'
    const origPath = writeVaultFile(root, origRel, imgBuf)
    const origHash = sha256(imgBuf)

    const stagingFile = writeVaultFile(root, '.photocrow/staging/op-123/part.bin', Buffer.from('keep-me'))
    const asset = makeAsset(id, origRel, imgBuf, { mimeType: 'image/png' })
    const events: ThumbProgress[] = []

    const service = createThumbnailService({
      root,
      vaultId: 'vault-regen',
      sessionId: 'sess-regen',
      getAssetForThumb: (aid, rev) => (aid === id && rev === 1 ? asset : null),
      listAllImageAssets: () => [asset],
      onProgress: p => events.push(p),
    })

    try {
      const genBefore = service.getGeneration()
      const smRel = await service.ensureThumb(id, 1, 'sm')
      const smPath = join(root, ...smRel.split('/'))

      // Corrupt the cached thumbnail on disk to confirm regenerateAll actually rewrites it.
      writeFileSync(smPath, Buffer.from('stale-corrupted-thumb'))
      expect(readFileSync(smPath).toString()).toBe('stale-corrupted-thumb')

      const result = await service.regenerateAll()
      expect(result.phase).toBe('done')
      expect(result.generation).toBe(genBefore + 1)
      expect(result.total).toBe(2)
      expect(result.done).toBe(2)
      expect(result.failed).toBe(0)
      expect(service.getGeneration()).toBe(genBefore + 1)
      expect(events.some(e => e.phase === 'running')).toBe(true)

      const rebuiltMeta = await sharp(smPath).metadata()
      expect(rebuiltMeta.format).toBe('webp')
      expect(rebuiltMeta.width).toBe(320)

      // Originals and staging must remain completely intact.
      expect(sha256(readFileSync(origPath))).toBe(origHash)
      expect(existsSync(stagingFile)).toBe(true)
      expect(readFileSync(stagingFile, 'utf8')).toBe('keep-me')
    } finally {
      service.stop()
    }
  })

  it.each(['cached', 'rendered', 'queued'])('ERR-085 · FS-09 rejects a hidden edit before the first %s WebP grant', async mode => {
    const red = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="#ff0000"/></svg>')
    const green = Buffer.from(red.toString().replace('ff0000', '00ff00'))
    const asset = makeAsset('art', '2026/12/a.svg', red, { mimeType: 'image/svg+xml' })
    const original = writeVaultFile(root, asset.relPath, red)
    const fixed = new Date('2026-01-01T00:00:00Z')
    utimesSync(original, fixed, fixed)
    const before = statSync(original, { bigint: true })
    const webp = join(root, thumbRelPath(asset.id, 1, 'sm'))
    let armed = false
    const service = createThumbnailService({
      root, vaultId: 'test', sessionId: 'test',
      listAllImageAssets: () => [asset],
      getAssetForThumb() {
        // Change the original at the next catalog read with a WebP present.
        if (armed && existsSync(webp)) {
          armed = false
          writeFileSync(original, green)
          utimesSync(original, fixed, fixed)
        }
        return asset
      },
    })
    try {
      if (mode !== 'rendered') await service.ensureThumb(asset.id, 1, 'sm')
      const parked = join(root, 'parked.webp')
      if (mode === 'queued') renameSync(webp, parked)
      // Wait for a distinct filesystem tick before starting the race, including on NTFS.
      await vi.waitFor(() => {
        const clock = writeVaultFile(root, 'clock', Buffer.from('tick'))
        expect(statSync(clock, { bigint: true }).ctimeNs).toBeGreaterThan(before.ctimeNs)
      }, { interval: 5 })
      const read = () => service.authorizeThumb('test', asset.id, 1, 'sm', THUMB_RECIPE)
      const first = read()
      if (mode === 'queued') renameSync(parked, webp)
      armed = true
      await expect(first).rejects.toThrow()
      const after = statSync(original, { bigint: true })
      expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([before.dev, before.ino, before.size, before.mtimeNs])
      expect(after.ctimeNs).not.toBe(before.ctimeNs)
      expect(readFileSync(original)).toEqual(green)
      await expect(read()).rejects.toThrow()
    } finally {
      service.stop()
    }
  })

  it('regenerates deleted .photocrow/thumbs/ on demand via authorizeThumb', async () => {
    const imgBuf = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 200, g: 160, b: 40 } },
    })
      .webp()
      .toBuffer()

    const id = '0194b12c-0005-7000-8000-000000000005'
    writeVaultFile(root, '2026/12/sample.webp', imgBuf)
    const asset = makeAsset(id, '2026/12/sample.webp', imgBuf, { mimeType: 'image/webp' })

    const service = createThumbnailService({
      root,
      vaultId: 'vault-del',
      sessionId: 'sess-del',
      getAssetForThumb: (aid, rev) => (aid === id && rev === 1 ? asset : null),
      listAllImageAssets: () => [asset],
    })

    try {
      const first = await service.authorizeThumb('sess-del', id, 1, 'sm', THUMB_RECIPE)
      expect(first.kind).toBe('thumb')
      expect(first.mime).toBe('image/webp')
      expect(first.recipe).toBe(THUMB_RECIPE)
      expect(existsSync(join(root, ...first.rel.split('/')))).toBe(true)

      rmSync(join(root, '.photocrow', 'thumbs'), { recursive: true, force: true })
      expect(existsSync(join(root, ...first.rel.split('/')))).toBe(false)

      const second = await service.authorizeThumb('sess-del', id, 1, 'sm', THUMB_RECIPE)
      expect(second.rel).toBe(first.rel)
      expect(existsSync(join(root, ...second.rel.split('/')))).toBe(true)
      const meta = await sharp(join(root, ...second.rel.split('/'))).metadata()
      expect(meta.format).toBe('webp')
    } finally {
      service.stop()
    }
  })

  it('rejects stale revision, wrong session, trashed/missing asset and never overwrites newer version', async () => {
    const v1Buf = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .png()
      .toBuffer()
    const v2Buf = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 0, g: 255, b: 0 } },
    })
      .png()
      .toBuffer()

    const id = '0194b12c-0006-7000-8000-000000000006'
    const idTrashed = '0194b12c-0007-7000-8000-000000000007'
    writeVaultFile(root, '2026/12/v1.png', v1Buf)
    writeVaultFile(root, '2026/12/v2.png', v2Buf)
    writeVaultFile(root, '2026/12/trashed.png', v1Buf)

    const currentV2 = makeAsset(id, '2026/12/v2.png', v2Buf, {
      contentRev: 2,
      mimeType: 'image/png',
    })
    const trashed = makeAsset(idTrashed, '2026/12/trashed.png', v1Buf, {
      mimeType: 'image/png',
      isTrashed: 1,
    })

    const access: ThumbVaultAccess = {
      root,
      vaultId: 'vault-sec',
      sessionId: 'sess-good',
      getAssetForThumb: (aid, rev) => {
        if (aid === id && rev === 2) return currentV2
        if (aid === idTrashed && rev === 1) return trashed
        return null
      },
      listAllImageAssets: () => [currentV2],
    }

    const service = createThumbnailService(access)
    try {
      // Generate valid v2 thumbnail first.
      const v2Grant = await service.authorizeThumb('sess-good', id, 2, 'sm', THUMB_RECIPE)
      const v2Path = join(root, ...v2Grant.rel.split('/'))
      const v2Hash = sha256(readFileSync(v2Path))

      // Stale revision rejected.
      await expect(service.authorizeThumb('sess-good', id, 1, 'sm', THUMB_RECIPE)).rejects.toThrow()
      // Wrong session rejected.
      await expect(service.authorizeThumb('sess-wrong', id, 2, 'sm', THUMB_RECIPE)).rejects.toThrow()
      // Wrong recipe rejected.
      await expect(service.authorizeThumb('sess-good', id, 2, 'sm', 'v999')).rejects.toThrow()
      // Trashed asset rejected.
      await expect(service.authorizeThumb('sess-good', idTrashed, 1, 'sm', THUMB_RECIPE)).rejects.toThrow()
      // Missing asset rejected.
      await expect(
        service.authorizeThumb('sess-good', '0194b12c-9999-7000-8000-000000009999', 1, 'sm', THUMB_RECIPE),
      ).rejects.toThrow()

      // Newer v2 thumbnail must be completely untouched.
      expect(sha256(readFileSync(v2Path))).toBe(v2Hash)
    } finally {
      service.stop()
    }
  })

  it('rejects hardlinked thumbnail files (nlink !== 1) in authorizeThumb', async () => {
    const imgBuf = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 80, g: 80, b: 80 } },
    })
      .png()
      .toBuffer()

    const id = '0194b12c-0008-7000-8000-000000000008'
    writeVaultFile(root, '2026/12/hl.png', imgBuf)
    const asset = makeAsset(id, '2026/12/hl.png', imgBuf, { mimeType: 'image/png' })

    const service = createThumbnailService({
      root,
      vaultId: 'vault-hl',
      sessionId: 'sess-hl',
      getAssetForThumb: (aid, rev) => (aid === id && rev === 1 ? asset : null),
      listAllImageAssets: () => [asset],
    })

    try {
      const rel = await service.ensureThumb(id, 1, 'sm')
      const thumbPath = join(root, ...rel.split('/'))
      const aliasPath = join(root, 'hardlink-alias.webp')
      linkSync(thumbPath, aliasPath)

      await expect(service.authorizeThumb('sess-hl', id, 1, 'sm', THUMB_RECIPE)).rejects.toThrow()
    } finally {
      service.stop()
    }
  })

  it('crops tall vertical strips from top and wide panoramas from left at aspect > 2.5:1', async () => {
    const red = { r: 220, g: 30, b: 30 }
    const blue = { r: 30, g: 60, b: 220 }
    const green = { r: 30, g: 200, b: 50 }

    const topStrip = await sharp({ create: { width: 400, height: 1000, channels: 3, background: red } }).png().toBuffer()
    const bottomStrip = await sharp({ create: { width: 400, height: 1000, channels: 3, background: blue } }).png().toBuffer()
    const tallBuf = await sharp({ create: { width: 400, height: 2000, channels: 3, background: blue } })
      .composite([{ input: topStrip, top: 0, left: 0 }, { input: bottomStrip, top: 1000, left: 0 }])
      .png()
      .toBuffer()

    const tallThumb = await renderRasterWebp(tallBuf, 'sm')
    const tallMeta = await sharp(tallThumb.buffer).metadata()
    expect([tallMeta.width, tallMeta.height]).toEqual([320, 800])
    const tallTopPixel = await sharp(tallThumb.buffer).extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer()
    expect(tallTopPixel[0]).toBeGreaterThan(180)
    expect(tallTopPixel[2]).toBeLessThan(80)

    const leftBand = await sharp({ create: { width: 1000, height: 400, channels: 3, background: green } }).png().toBuffer()
    const rightBand = await sharp({ create: { width: 1000, height: 400, channels: 3, background: blue } }).png().toBuffer()
    const wideBuf = await sharp({ create: { width: 2000, height: 400, channels: 3, background: blue } })
      .composite([{ input: leftBand, top: 0, left: 0 }, { input: rightBand, top: 0, left: 1000 }])
      .png()
      .toBuffer()

    const wideThumb = await renderRasterWebp(wideBuf, 'sm')
    const wideMeta = await sharp(wideThumb.buffer).metadata()
    expect([wideMeta.width, wideMeta.height]).toEqual([800, 320])
    const wideLeftPixel = await sharp(wideThumb.buffer).extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer()
    expect(wideLeftPixel[1]).toBeGreaterThan(150)
    expect(wideLeftPixel[2]).toBeLessThan(100)

    const normalBuf = await sharp({ create: { width: 1200, height: 800, channels: 3, background: red } }).png().toBuffer()
    const normalThumb = await renderRasterWebp(normalBuf, 'sm')
    const normalMeta = await sharp(normalThumb.buffer).metadata()
    expect([normalMeta.width, normalMeta.height]).toEqual([320, 213])
  })
})
