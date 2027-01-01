import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { hexToOklab, rgbHex } from '@photo-crow/shared-types'
import { exifCorners, exifFixture, invalidProfileFixture } from './med01-fixtures'
import { isDisplayP3 } from './display-p3'
import { sampleOriginal } from './pixel'

describe('G1.2 · ART-02 · original pixel', () => {
  it.each(exifCorners.map((corners, i) => ({ orientation: i + 1, corners })))(
    'EXIF $orientation maps the four corners to $corners', async ({ orientation, corners }) => {
      const file = await exifFixture(orientation)
      for (let i = 0; i < 4; i++) {
        const { r, g, b, alpha } = await sampleOriginal(file, i % 2 ? 0.99 : 0.01, i >= 2 ? 0.99 : 0.01)
        expect(alpha).toBe(255)
        for (const c of [r, g, b]) expect(Math.abs(c - 80 * Number(corners[i]))).toBeLessThanOrEqual(1)
      }
    },
  )

  it('converts tagged P3 and sRGB against independent D65 reference values, without matting alpha', async () => {
    // Obtain a valid P3 iCCP chunk, then tag the identical raw RGB bytes in
    // both files. This avoids testing a round trip through the same engine.
    const colors = [[185, 92, 97], [90, 162, 220], [117, 77, 160], [90, 160, 100], [255, 0, 0], [0, 255, 0], [0, 0, 255], [20, 20, 20]]
    const bytes = Buffer.from([...colors.flatMap(c => [...c, 255]), 16, 128, 224, 128, 60, 10, 20, 0])
    const make = () => sharp(bytes, { raw: { width: colors.length + 2, height: 1, channels: 4 } })
    const png = await make().png().toBuffer()
    const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    const encoded = (v: number) => Math.round(255 * Math.min(1, Math.max(0,
      v <= 0.0031308 ? 12.92 * v : 1.055 * (v ** (1 / 2.4)) - 0.055)))
    for (const profile of ['srgb', 'p3'] as const) {
      const template = await make().withIccProfile(profile).png().toBuffer()
      const offset = template.indexOf('iCCP') - 4
      expect(offset).toBeGreaterThan(0)
      const chunk = template.subarray(offset, offset + template.readUInt32BE(offset) + 12)
      const file = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)])
      expect(isDisplayP3((await sharp(file).metadata()).icc)).toBe(profile === 'p3')
      expect(await sharp(file, { ignoreIcc: true }).raw().toBuffer()).toEqual(bytes)
      const results = []
      for (const [i, rgb] of colors.entries()) {
        const [red, green, blue] = rgb.map(c => linear(c / 255))
        const expected = profile === 'srgb' ? rgb : [
          1.22494018 * red - 0.22494018 * green,
          -0.04205695 * red + 1.04205695 * green,
          -0.01963755 * red - 0.07863605 * green + 1.09827360 * blue,
        ].map(encoded)
        const { r, g, b, alpha, hex } = await sampleOriginal(file, (i + 0.5) / 10, 0)
        expect(alpha).toBe(255)
        expect(hex).toBe(rgbHex(r, g, b))
        const error = Math.max(...[r, g, b].map((c, j) => Math.abs(c - expected[j])))
        results.push({ rgb, expected, actual: [r, g, b], error })
      }
      console.log('ART-02', profile, JSON.stringify(results))
      expect(Math.max(...results.map(row => row.error))).toBeLessThanOrEqual(1)
      if (profile === 'srgb') {
        expect(await sampleOriginal(file, 0.85, 0)).toMatchObject({ hex: '#1080E0', alpha: 128 })
        expect(await sampleOriginal(file, 0.95, 0)).toMatchObject({ alpha: 0 })
      }
    }
  })

  it('rejects undecodable bytes, malformed ICC and off-image coordinates', async () => {
    await expect(sampleOriginal(Buffer.from('bad'), 0, 0)).rejects.toThrow()
    await expect(sampleOriginal(await invalidProfileFixture(), 0, 0)).rejects.toThrow()
    for (const x of [1, -0.1, NaN]) await expect(sampleOriginal(Buffer.alloc(0), x, 0)).rejects.toThrow('Invalid pixel')
  })

  it('uses the OKLab D65 scale for red, white and black', () => {
    expect(hexToOklab('#000000')).toEqual([0, 0, 0])
    expect(hexToOklab('#FFFFFF')[0]).toBeCloseTo(1, 6)
    const red = hexToOklab('#FF0000')
    ;[0.6279554, 0.2248631, 0.1258463].forEach((expected, i) => expect(red[i]).toBeCloseTo(expected, 6))
  })
})
