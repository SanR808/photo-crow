export const PALETTE_VERSION = 'oklab-1'
export const DEFAULT_COLOR_TOLERANCE = 0.05
export type PaletteColor = { hex: string; weight: number }
export type PixelSample = { hex: string; r: number; g: number; b: number; alpha: number }

export function rgbHex(r: number, g: number, b: number): string {
  return '#' + ((r << 16) | (g << 8) | b).toString(16).padStart(6, '0').toUpperCase()
}

const linear = Array.from({ length: 256 }, (_, byte) => {
  const x = byte / 255
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
})

// D65, 8-bit sRGB. Keep L in [0,1] throughout storage, filtering and ranking.
export function rgbToOklab(red: number, green: number, blue: number): [number, number, number] {
  const r = linear[red], g = linear[green], b = linear[blue]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ]
}

export function hexToOklab(hex: string) {
  const rgb = Number.parseInt(hex.slice(1), 16)
  return rgbToOklab(rgb >> 16, (rgb >> 8) & 255, rgb & 255)
}
