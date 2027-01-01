import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'

sharp.cache(false)

export type GeneratedFile = {
  path: string
  name: string
  sha256: string
  size: number
  width: number
  height: number
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function writeUniquePng(destPath: string, seed: number, width: number, height: number): Promise<Buffer> {
  const raw = Buffer.allocUnsafe(width * height * 3)
  const baseR = (seed * 53 + 17) & 0xff
  const baseG = (seed * 97 + 41) & 0xff
  const baseB = (seed * 131 + 83) & 0xff
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3
      raw[idx] = (baseR + x * 3 + ((y + seed) & 0x1f) * 2) & 0xff
      raw[idx + 1] = (baseG + y * 5 + ((x * 2 + seed) & 0x3f)) & 0xff
      raw[idx + 2] = (baseB + ((x ^ y) * 7) + seed * 3) & 0xff
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer()
  writeFileSync(destPath, png, { flag: 'wx' })
  return png
}

// Balanced aspect ratios so a 1280x820 viewport mounts ~20-40 cards (strictly < 100).
const DIMENSIONS: ReadonlyArray<[number, number]> = [
  [120, 120],
  [128, 96],
  [96, 128],
  [140, 105],
  [105, 140],
  [112, 112],
  [136, 102],
  [100, 132],
]

export async function generateCollidingPngs(
  baseDir: string,
  count: number,
  fileName = 'study.png',
): Promise<GeneratedFile[]> {
  mkdirSync(baseDir, { recursive: true })
  const results: GeneratedFile[] = []
  for (let i = 1; i <= count; i += 1) {
    const folder = join(baseDir, `src-${String(i).padStart(3, '0')}`)
    mkdirSync(folder, { recursive: true })
    const filePath = join(folder, fileName)
    const [width, height] = DIMENSIONS[(i - 1) % DIMENSIONS.length]
    const bytes = await writeUniquePng(filePath, i, width, height)
    results.push({
      path: filePath,
      name: fileName,
      sha256: sha256Hex(bytes),
      size: bytes.length,
      width,
      height,
    })
  }
  return results
}

export type MixedBatchFiles = {
  jpeg: GeneratedFile
  rotatedJpeg: GeneratedFile
  png: GeneratedFile
  staticWebp: GeneratedFile
  animatedWebp: GeneratedFile
  corruptJpeg: GeneratedFile
  allPaths: string[]
}

export async function generateMixedBatch(baseDir: string): Promise<MixedBatchFiles> {
  mkdirSync(baseDir, { recursive: true })

  const jpegPath = join(baseDir, 'photo.jpg')
  const jpegBuf = await sharp({
    create: { width: 120, height: 90, channels: 3, background: { r: 210, g: 75, b: 55 } },
  })
    .jpeg({ quality: 88 })
    .toBuffer()
  writeFileSync(jpegPath, jpegBuf, { flag: 'wx' })

  // Landscape buffer 120x60 tagged EXIF orientation 6 -> expected oriented 60x120.
  const rotatedPath = join(baseDir, 'rotated.jpg')
  const rotatedBuf = await sharp({
    create: { width: 120, height: 60, channels: 3, background: { r: 30, g: 185, b: 95 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 88 })
    .toBuffer()
  writeFileSync(rotatedPath, rotatedBuf, { flag: 'wx' })

  const pngPath = join(baseDir, 'plate.png')
  const pngBuf = await writeUniquePng(pngPath, 777, 100, 80)

  const staticWebpPath = join(baseDir, 'static.webp')
  const staticWebpBuf = await sharp({
    create: { width: 90, height: 70, channels: 3, background: { r: 65, g: 125, b: 225 } },
  })
    .webp({ quality: 85 })
    .toBuffer()
  writeFileSync(staticWebpPath, staticWebpBuf, { flag: 'wx' })

  // Two stacked 16x16 frames encoded as animated WebP (pages = 2).
  const frame1 = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .raw()
    .toBuffer()
  const frame2 = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
  })
    .raw()
    .toBuffer()
  const animatedWebpPath = join(baseDir, 'animated.webp')
  const animatedWebpBuf = await sharp(Buffer.concat([frame1, frame2]), {
    raw: { width: 16, height: 32, channels: 4, pageHeight: 16 },
  })
    .webp({ loop: 0, delay: [100, 100] })
    .toBuffer()
  const animMeta = await sharp(animatedWebpBuf).metadata()
  if ((animMeta.pages ?? 1) < 2) {
    throw new Error(`Expected animated WebP with >= 2 pages, got ${String(animMeta.pages)}`)
  }
  writeFileSync(animatedWebpPath, animatedWebpBuf, { flag: 'wx' })

  const corruptPath = join(baseDir, 'corrupt.jpg')
  const corruptBuf = Buffer.from('NOT-A-VALID-JPEG-FILE-HEADER-PHOTO-CROW-TEST-DATA', 'utf8')
  writeFileSync(corruptPath, corruptBuf, { flag: 'wx' })

  const record = (path: string, name: string, buf: Buffer, width: number, height: number): GeneratedFile => ({
    path,
    name,
    sha256: sha256Hex(buf),
    size: buf.length,
    width,
    height,
  })

  const jpeg = record(jpegPath, 'photo.jpg', jpegBuf, 120, 90)
  const rotatedJpeg = record(rotatedPath, 'rotated.jpg', rotatedBuf, 60, 120)
  const png = record(pngPath, 'plate.png', pngBuf, 100, 80)
  const staticWebp = record(staticWebpPath, 'static.webp', staticWebpBuf, 90, 70)
  const animatedWebp = record(animatedWebpPath, 'animated.webp', animatedWebpBuf, 16, 16)
  const corruptJpeg = record(corruptPath, 'corrupt.jpg', corruptBuf, 0, 0)

  return {
    jpeg,
    rotatedJpeg,
    png,
    staticWebp,
    animatedWebp,
    corruptJpeg,
    allPaths: [jpegPath, rotatedPath, pngPath, staticWebpPath, animatedWebpPath, corruptPath],
  }
}

export async function generateSinglePng(destPath: string, seed = 42, width = 96, height = 72): Promise<GeneratedFile> {
  const bytes = await writeUniquePng(destPath, seed, width, height)
  return {
    path: destPath,
    name: destPath.split(/[/\\]/).pop() ?? 'single.png',
    sha256: sha256Hex(bytes),
    size: bytes.length,
    width,
    height,
  }
}
