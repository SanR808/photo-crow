import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isCandidateImageExt, isProbeFormat, orientedDimensions, probeImage, withDecodeBudget } from './media-probe'
import { createThumbnailService } from './thumbs'

describe('v0.0.5 media', () => {
  let root: string
  beforeEach(() => {
    const scratch = resolve('.scratch')
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    root = mkdtempSync(join(scratch, 'media-probe-'))
  })
  afterEach(() => rmSync(root, { recursive: true, maxRetries: 5 }))

  const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><path fill="#c85442" d="M0 0H64V32Z"/></svg>'
  it('MED-01 maps zero axes to NULL independently, including the EXIF fallback', () => {
    expect(orientedDimensions({ width: 800, height: 0, orientation: 6 })).toEqual({
      width: null, height: 800, exifOrientation: 6,
    })
    expect(orientedDimensions({ width: 20, height: 10, autoOrient: { width: 0, height: 0 } })).toEqual({
      width: null, height: null, exifOrientation: null,
    })
  })

  it('MED-01 serializes expensive decodes and releases the shared budget even after failure', async () => {
    const mib = 1024 * 1024
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const order: number[] = []
    const first = withDecodeBudget(300 * mib, async () => { order.push(1); await gate; throw Error('test') })
    const second = withDecodeBudget(220 * mib, async () => { order.push(2) })
    const third = withDecodeBudget(mib, async () => { order.push(3) })
    expect(order).toEqual([1])
    finish()
    await expect(first).rejects.toThrow('test')
    await Promise.all([second, third])
    expect(order).toEqual([1, 2, 3])
    await expect(withDecodeBudget(513 * mib, async () => {})).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' })
    await expect(withDecodeBudget(512 * mib, async () => 'released')).resolves.toBe('released')
  })

  it('MED-01 rejects a truncated JPEG with readable metadata', async () => {
    const original = await sharp(Buffer.from(drawing)).jpeg().toBuffer()
    const truncated = original.subarray(0, -10)
    expect((await sharp(truncated).metadata()).width).toBe(64)
    const path = join(root, 'part')
    writeFileSync(path, truncated)
    await expect(probeImage(path)).rejects.toMatchObject({ code: 'CORRUPT_IMAGE' })
  })

  it('MED-01 validates the second frame even when the WebP poster decodes', async () => {
    const bytes = await sharp(Buffer.concat([Buffer.alloc(64 * 32 * 3), Buffer.alloc(64 * 32 * 3, 255)]),
      { raw: { width: 64, height: 64, channels: 3, pageHeight: 32 } }).webp({ delay: [100, 100] }).toBuffer()
    const frame = bytes.lastIndexOf('VP8 ')
    expect(frame).toBeGreaterThan(bytes.lastIndexOf('ANMF'))
    bytes.fill(0, frame + 18)
    expect((await sharp(bytes).metadata()).pages).toBe(2)
    expect((await sharp(bytes).raw().toBuffer()).length).toBeGreaterThan(0)
    const path = join(root, 'part')
    writeFileSync(path, bytes)
    await expect(probeImage(path)).rejects.toMatchObject({ code: 'CORRUPT_IMAGE' })
  })

  it.each(['avif', 'tiff', 'svg', 'gif', 'webp'] as const)('probes %s without extension and generates a static WebP', async ext => {
    const animated = ext === 'gif' || ext === 'webp'
    const input = animated
      ? await sharp(Buffer.concat([Buffer.alloc(64 * 32 * 3), Buffer.alloc(64 * 32 * 3, 255)]),
        { raw: { width: 64, height: 64, channels: 3, pageHeight: 32 } })[ext]({ delay: [100, 100] }).toBuffer()
      : ext === 'svg' ? Buffer.from(drawing) : await sharp(Buffer.from(drawing))[ext]().toBuffer()
    const path = join(root, 'part')
    writeFileSync(path, input)
    const probe = await probeImage(path)
    expect(probe).toMatchObject({ ext, mediaKind: animated ? 'animation' : 'image', width: 64, height: 32 })
    expect(isCandidateImageExt('FILE.' + ext.toUpperCase())).toBe(true)
    expect(isProbeFormat(probe.mediaKind, probe.mimeType, ext)).toBe(true)
    expect(isProbeFormat('video', probe.mimeType, ext)).toBe(false)
    const asset = { id: 'test', relPath: 'part', mimeType: probe.mimeType, fileSize: input.length,
      sha256: createHash('sha256').update(input).digest('hex'),
      fileIdentity: null, isTrashed: 0, status: 'ok', contentRev: 1 }
    const service = createThumbnailService({
      root, sessionId: 'session', vaultId: 'vault',
      getAssetForThumb: () => asset, listAllImageAssets: () => [asset],
    })
    try {
      const rel = await service.ensureThumb(asset.id, 1, 'md')
      const meta = await sharp(readFileSync(join(root, rel))).metadata()
      expect(meta).toMatchObject({ format: 'webp', width: 64, height: 32 })
      expect(meta.pages ?? 1).toBe(1)
      expect(readFileSync(path).equals(input)).toBe(true)
    } finally { service.stop() }
  })

  it.each([
    '<svg onload="alert(1)"></svg>', '<svg><script/></svg>', '<svg><image href="file:///test"/></svg>',
    '<svg><style>@import "test";</style></svg>', '<svg><rect fill="url(#paint)"/></svg>',
    '<svg><foreignObject/></svg>', '<!DOCTYPE svg [<!ENTITY foo "bad">]><svg/>',
    '<svg><use href="#shape"/></svg>', '<svg><rect fill="u&#114;l(#paint)"/></svg>',
  ])('refuses active or indirect SVG %s', async contents => {
    const path = join(root, 'part')
    writeFileSync(path, contents)
    await expect(probeImage(path)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
  })

  it('does not grant video metadata from the file name or an empty container', async () => {
    const path = join(root, 'demo.mp4')
    writeFileSync(path, Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex'))
    await expect(probeImage(path)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    expect(isProbeFormat('video', 'video/quicktime', 'mp4')).toBe(false)
    expect(isCandidateImageExt('demo.mp4.exe')).toBe(false)
  })

  it('rejects oversized SVG canvases and byte payloads before drawing', async () => {
    const path = join(root, 'part')
    writeFileSync(path, drawing.replace('width="64" height="32"', 'width="30000" height="30000"'))
    await expect(probeImage(path)).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' })
    writeFileSync(path, drawing + ' '.repeat(2 * 1024 * 1024))
    await expect(probeImage(path)).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' })
  })

  it('rejects an active SVG in the thumbnail path even when the catalog claims PNG', async () => {
    const input = Buffer.from('<svg width="50" height="50" onload="alert(1)"><rect width="50" height="50"/></svg>')
    writeFileSync(join(root, 'plate.png'), input)
    const asset = { id: 'test', relPath: 'plate.png', mimeType: 'image/png', fileSize: input.length,
      sha256: createHash('sha256').update(input).digest('hex'),
      fileIdentity: null, isTrashed: 0, status: 'ok', contentRev: 1 }
    const service = createThumbnailService({
      root, sessionId: 'session', vaultId: 'vault',
      getAssetForThumb: () => asset, listAllImageAssets: () => [asset],
    })
    try {
      await expect(service.ensureThumb(asset.id, 1, 'sm')).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
    } finally { service.stop() }
  })

  it.runIf(process.platform === 'win32')('MED-02 recognizes real H264, VP8, VP9 and ProRes containers from staged bytes', async () => {
    console.log(execFileSync(process.execPath, ['scripts/fixtures-media.mjs', root], { encoding: 'utf8', windowsHide: true }))
    for (const [file, mimeType] of [['h264.mp4', 'video/mp4'], ['vp8.webm', 'video/webm'],
      ['vp9.webm', 'video/webm'], ['prores.mov', 'video/quicktime']]) {
      const part = join(root, 'part')
      writeFileSync(part, readFileSync(join(root, file)))
      const probe = await probeImage(part)
      expect(probe).toMatchObject({ mediaKind: 'video', mimeType })
      expect(isProbeFormat('video', mimeType, probe.ext)).toBe(true)
    }
  }, 45_000)
})
