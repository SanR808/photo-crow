import { convertDisplayP3, isDisplayP3 } from './display-p3'
import sharp from 'sharp'
import { rgbHex, rgbToOklab, type PaletteColor } from '@photo-crow/shared-types'
import { checkedImageMetadata, MAX_INPUT_PIXELS, withDecodeBudget } from './media-probe'

type Lab = [number, number, number]
type Point = { rgb: number; mass: number; lab: Lab }
export type Swatch = PaletteColor & { lab: Lab }

function distance2(a: Lab, b: Lab) {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2
}

function mean(group: Point[], mass: number): Lab {
  const sum: Lab = [0, 0, 0]
  for (const { lab, mass: weight } of group) {
    for (let i = 0; i < 3; i++) sum[i] += lab[i] * weight
  }
  return [sum[0] / mass, sum[1] / mass, sum[2] / mass]
}

// Weighted Lloyd iterations in OKLab. Use actual sample colours for the final
// swatches so gamut clipping cannot change a colour between display and search.
function cluster(points: Point[], total: number): Swatch[] {
  if (!points.length) return []
  const centres = [points.reduce((a, b) => a.mass >= b.mass ? a : b).lab]
  while (centres.length < 6) {
    let best = 0
    let next: Lab | undefined
    for (const point of points) {
      let d = Infinity
      for (const c of centres) d = Math.min(d, distance2(point.lab, c))
      if (d >= 0.02 ** 2 && d * point.mass > best) {
        best = d * point.mass
        next = point.lab
      }
    }
    if (!next) break
    centres.push(next)
  }

  const result: Swatch[] = []
  for (let pass = 0; pass < 4; pass++) {
    const groups = centres.map(() => [] as Point[])
    for (const point of points) {
      let winner = 0, nearest = Infinity
      for (let i = 0; i < centres.length; i++) {
        const d = distance2(point.lab, centres[i])
        if (d < nearest) {
          nearest = d
          winner = i
        }
      }
      groups[winner].push(point)
    }
    for (const [i, group] of groups.entries()) {
      if (!group.length) continue
      const mass = group.reduce((sum, point) => sum + point.mass, 0)
      const centre = mean(group, mass)
      centres[i] = centre
      if (pass === 3) {
        const { rgb, lab } = group.reduce((a, b) => distance2(a.lab, centre) <= distance2(b.lab, centre) ? a : b)
        result.push({ hex: rgbHex(rgb >> 16, (rgb >> 8) & 255, rgb & 255), lab, weight: mass / total })
      }
    }
  }
  return result.sort((a, b) => b.weight - a.weight || (a.hex < b.hex ? -1 : 1))
}

export async function extractPalette(input: Buffer): Promise<Swatch[]> {
  const { meta, decodedBytes, invalidIcc } = await checkedImageMetadata(input)
  if (invalidIcc) throw new Error('Invalid colour profile')
  const p3 = meta.depth === 'uchar' && isDisplayP3(meta.icc)
  const { data: rgba, info } = await withDecodeBudget(decodedBytes, () => {
    const decoder = sharp(input, { failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS, ignoreIcc: p3 })
    if (!p3) decoder.withIccProfile('srgb')
    return decoder
      .autoOrient()
      .resize({ width: 96, height: 96, fit: 'inside', withoutEnlargement: true, kernel: 'nearest' })
      .ensureAlpha()
      .raw({ depth: 'uchar' })
      .toBuffer({ resolveWithObject: true })
  })
  if (info.channels !== 4) throw new Error('Expected sRGB and alpha')
  if (p3) convertDisplayP3(rgba)
  const masses = new Map<number, number>()
  let total = 0
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = rgba[i + 3]
    if (alpha === 0) continue
    const rgb = rgba.readUIntBE(i, 3)
    masses.set(rgb, (masses.get(rgb) ?? 0) + alpha)
    total += alpha
  }
  const points = Array.from(masses, ([rgb, mass]) => ({
    rgb, mass, lab: rgbToOklab(rgb >> 16, (rgb >> 8) & 255, rgb & 255),
  }))
  return cluster(points, total)
}
