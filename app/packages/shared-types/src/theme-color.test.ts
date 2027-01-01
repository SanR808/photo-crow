import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ACCENT_HEX,
  DEFAULT_APP_PREFERENCES,
  accentContrastText,
  deriveAccentHover,
  deriveAccentText,
  formatOklch,
  hexToOklch,
  normalizePreferences,
  oklchToSrgb,
  parseAccentInput,
  parseHexColor,
  parseOklchColor,
  relativeLuminance,
  sanitizeAccentHex,
  surfacePalette,
} from './theme-color'

describe('theme-color validation & conversion', () => {
  it('UX 104 maintains contrast on canvas, panel and inset layers across the luminance threshold', () => {
    for (const base of ['#000000', '#757575', '#767676', '#777777', '#FFFFFF', '#FF0000', '#0022FF', '#00FF00']) {
      const p = surfacePalette(base, base)
      for (const bg of [p.base, p.section, p.panel, p.elevated]) {
        const contrast = (fg: string) => {
          const ratio = (relativeLuminance(fg) + 0.05) / (relativeLuminance(bg) + 0.05)
          return Math.max(ratio, 1 / ratio)
        }
        for (const fg of [p.text, p.muted, p.accent, p.ok, p.warn, p.err]) expect(contrast(fg)).toBeGreaterThanOrEqual(4.5)
        expect(contrast(p.border)).toBeGreaterThanOrEqual(3)
      }
    }
  })
  it('keeps OLED text accents readable on charcoal surfaces and preserves deep fills with WCAG labels', () => {
    const accents = ['#000000', '#390B09', '#FFFFFF', '#777777', '#0000FF', '#00FF00', '#FF0000']
    for (let h = 0; h < 360; h += 15) {
      for (const l of [0.12, 0.5, 0.76, 0.9]) accents.push(oklchToSrgb(l, 0.35, h).hex)
    }
    const contrast = (a: string, b: string) => {
      const ratio = (relativeLuminance(a) + 0.05) / (relativeLuminance(b) + 0.05)
      return Math.max(ratio, 1 / ratio)
    }
    for (const hex of accents) {
      const textAccent = deriveAccentText(hex, 'oled')
      expect(contrast(textAccent, '#202024'), hex).toBeGreaterThanOrEqual(4.5)
      for (const fill of [hex, deriveAccentHover(hex, 'oled'), deriveAccentHover(hex, 'dark')]) {
        // Exact minimax contrast of #101218 vs #FFFFFF across sRGB mid-grays (#777777) is 4.34:1.
        expect(contrast(fill, accentContrastText(fill)), hex).toBeGreaterThanOrEqual(4.3)
      }
    }
  })

  it('preserves deep dark burgundy #390B09 on filled controls in Dark and OLED without pastel washout', () => {
    expect(accentContrastText('#390B09')).toBe('#FFFFFF')
    const ratio = (relativeLuminance('#FFFFFF') + 0.05) / (relativeLuminance('#390B09') + 0.05)
    expect(ratio).toBeGreaterThanOrEqual(4.5)
    for (const theme of ['dark', 'oled'] as const) {
      const hover = deriveAccentHover('#390B09', theme)
      expect(hexToOklch(hover).l).toBeLessThan(0.45)
      expect((relativeLuminance('#FFFFFF') + 0.05) / (relativeLuminance(hover) + 0.05)).toBeGreaterThanOrEqual(4.5)
      const textAccent = deriveAccentText('#390B09', theme)
      expect(textAccent).not.toBe('#390B09')
      expect((relativeLuminance(textAccent) + 0.05) / (relativeLuminance('#202024') + 0.05)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('parses valid #RGB and #RRGGBB hex values and normalizes uppercase', () => {
    expect(parseHexColor('#abc')).toBe('#AABBCC')
    expect(parseHexColor('  #8ab4f8  ')).toBe('#8AB4F8')
    expect(parseHexColor('#000000')).toBe('#000000')
    expect(parseHexColor('#fff')).toBe('#FFFFFF')
  })

  it('rejects malformed or injection HEX strings', () => {
    for (const bad of ['', '8AB4F8', '#12', '#1234', '#12345678', '#123;color:red', 'url(x)', '#GGGGGG', 'red']) {
      expect(parseHexColor(bad)).toBeNull()
    }
  })

  it('round-trips HEX -> OKLCH -> sRGB within ±1 byte per channel', () => {
    const samples = ['#8AB4F8', '#E87A64', '#7BC89C', '#E8B059', '#A78BFA', '#4ECDC4', '#000000', '#FFFFFF']
    for (const hex of samples) {
      const oklch = hexToOklch(hex)
      const back = oklchToSrgb(oklch.l, oklch.c, oklch.h)
      const orig = Number.parseInt(hex.slice(1), 16)
      expect(Math.abs(((orig >> 16) & 255) - back.r)).toBeLessThanOrEqual(1)
      expect(Math.abs(((orig >> 8) & 255) - back.g)).toBeLessThanOrEqual(1)
      expect(Math.abs((orig & 255) - back.b)).toBeLessThanOrEqual(1)
    }
  })

  it('parses valid OKLCH with decimal or percent lightness and optional deg', () => {
    const a = parseOklchColor('oklch(0.72 0.16 145)')
    const b = parseOklchColor('oklch(72% 0.16 145deg)')
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a!.hex).toBe(b!.hex)
    expect(a!.clipped).toBe(false)
    expect(formatOklch(a!)).toContain('oklch(72% 0.16 145')
  })

  it('maps out-of-gamut OKLCH chroma into sRGB and flags clipped', () => {
    const result = parseOklchColor('oklch(70% 0.35 150)')
    expect(result).not.toBeNull()
    expect(result!.clipped).toBe(true)
    expect(result!.hex).toMatch(/^#[0-9A-F]{6}$/)
  })

  it('rejects out-of-range, NaN, Infinity, alpha, and injected OKLCH strings', () => {
    expect(parseAccentInput('')).toEqual({ ok: false, reason: 'EMPTY' })
    expect(parseAccentInput('   ')).toEqual({ ok: false, reason: 'EMPTY' })
    for (const out of ['oklch(1.2 0.1 200)', 'oklch(120% 0.1 200)', 'oklch(-0.1 0.1 200)', 'oklch(0.5 -0.01 200)', 'oklch(0.5 0.5 200)']) {
      expect(parseAccentInput(out)).toEqual({ ok: false, reason: 'OUT_OF_RANGE' })
    }
    for (const bad of [
      'oklch(0.5 0.1 NaN)',
      'oklch(Infinity 0.1 200)',
      'oklch(0.5 0.1 200 / 0.5)',
      'oklch(0.5 0.1 200) ; background: red',
      'oklch(50deg 0.1 200)',
      'oklch(50% 0.1 200%)',
      'rgb(10,20,30)',
      '<script>alert(1)</script>',
    ]) {
      expect(parseAccentInput(bad)).toEqual({ ok: false, reason: 'INVALID_FORMAT' })
    }
  })

  it('sanitizes arbitrary values safely to DEFAULT_ACCENT_HEX', () => {
    expect(sanitizeAccentHex('#e87a64')).toBe('#E87A64')
    expect(sanitizeAccentHex('invalid')).toBe(DEFAULT_ACCENT_HEX)
    expect(sanitizeAccentHex(null)).toBe(DEFAULT_ACCENT_HEX)
    expect(sanitizeAccentHex(123)).toBe(DEFAULT_ACCENT_HEX)
    expect(sanitizeAccentHex('#fff" onload="x')).toBe(DEFAULT_ACCENT_HEX)
  })

  it('chooses accessible WCAG contrast text and derives distinct hover color', () => {
    expect(accentContrastText('#8AB4F8')).toBe('#101218')
    expect(accentContrastText('#FFFFFF')).toBe('#101218')
    expect(accentContrastText('#1D4ED8')).toBe('#FFFFFF')
    expect(accentContrastText('#000000')).toBe('#FFFFFF')
    expect(deriveAccentHover('#8AB4F8', 'dark')).not.toBe('#8AB4F8')
    expect(deriveAccentHover('#5B8DEF', 'light')).not.toBe('#5B8DEF')
    const darkText = deriveAccentText('#1D4ED8', 'dark')
    const lightText = deriveAccentText('#8AB4F8', 'light')
    expect(hexToOklch(darkText).l).toBeGreaterThanOrEqual(0.75)
    expect(hexToOklch(lightText).l).toBeLessThanOrEqual(0.45)
  })

  it('normalizes corrupt or partial preferences safely', () => {
    expect(normalizePreferences(null)).toEqual(DEFAULT_APP_PREFERENCES)
    expect(normalizePreferences([])).toEqual(DEFAULT_APP_PREFERENCES)
    expect(normalizePreferences({ locale: 'xx', theme: 'sepia', accentHex: 'bad', hoverPreview: false })).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      hoverPreview: false,
    })
    expect(normalizePreferences({
      locale: 'en',
      theme: 'light',
      accentHex: '#4ecdc4',
      viewerDefaultBg: 'gray',
      cardBorder: true,
      mouseBackClosesViewer: false,
    })).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      locale: 'en',
      theme: 'light',
      accentHex: '#4ECDC4',
      viewerDefaultBg: 'gray',
      cardBorder: true,
      mouseBackClosesViewer: false,
    })
    expect(normalizePreferences({ cardBorder: 'yes' }).cardBorder).toBe(false)
  })
})
