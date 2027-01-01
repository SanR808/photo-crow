import sharp from 'sharp'
import { convertDisplayP3, isDisplayP3 } from './display-p3'
import { checkedImageMetadata, MAX_INPUT_PIXELS, withDecodeBudget } from './media-probe'

const side = 32
const band = 8
// Orthonormal DCT-II, first eight frequencies of each axis.
const basis = Array.from({ length: band }, (_, k) =>
  Float64Array.from({ length: side }, (_, n) =>
    Math.sqrt((k === 0 ? 1 : 2) / side) * Math.cos(Math.PI * (2 * n + 1) * k / (2 * side))))

export function hashRgba(rgba: Buffer): Buffer {
  if (rgba.length !== side * side * 4) throw new Error('Expected 32x32 RGBA')
  const rows = new Float64Array(side * band)
  const line = new Float64Array(side)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = (y * side + x) * 4
      const alpha = rgba[i + 3]
      const luma = (299 * rgba[i] + 587 * rgba[i + 1] + 114 * rgba[i + 2]) / 1000
      line[x] = luma * alpha / 255 + (255 - alpha)
    }
    for (let u = 0; u < band; u++) {
      let sum = 0
      for (let x = 0; x < side; x++) sum += line[x] * basis[u][x]
      rows[y * band + u] = sum
    }
  }

  const coefficients = new Float64Array(band * band)
  for (let v = 0; v < band; v++) {
    for (let u = 0; u < band; u++) {
      let sum = 0
      for (let y = 0; y < side; y++) sum += rows[y * band + u] * basis[v][y]
      // Compare in millionths. Floating point noise must not break exact ties.
      coefficients[v * band + u] = Math.round(sum * 1e6)
    }
  }
  const sorted = coefficients.slice().sort()
  const median = (sorted[31] + sorted[32]) / 2
  const hash = Buffer.alloc(8)
  for (let i = 0; i < coefficients.length; i++) {
    if (coefficients[i] > median) hash[i >> 3] |= 0x80 >> (i & 7)
  }
  return hash
}

export async function extractPhash(input: Buffer): Promise<Buffer> {
  const { meta, decodedBytes, invalidIcc } = await checkedImageMetadata(input)
  if (invalidIcc) throw new Error('Invalid colour profile')
  const p3 = meta.depth === 'uchar' && isDisplayP3(meta.icc)
  const { data, info } = await withDecodeBudget(decodedBytes, () => {
    // Default page/frame 0. Match the palette and pixel sampler's sRGB conversion.
    const decoder = sharp(input, { failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS, ignoreIcc: p3 })
    if (!p3) decoder.withIccProfile('srgb')
    return decoder.autoOrient()
      .resize(side, side, { fit: 'fill', kernel: 'lanczos3', fastShrinkOnLoad: false })
      .ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true })
  })
  if (info.channels !== 4) throw new Error('Expected sRGB and alpha')
  if (p3) convertDisplayP3(data)
  return hashRgba(data)
}
