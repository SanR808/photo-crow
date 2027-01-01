import { rgbHex, rgbToOklab } from './color'
import { parseCustomShortcuts } from './shortcuts'

export const SUPPORTED_LOCALES = ['ru', 'en', 'ja', 'zh-CN', 'ko'] as const
export type AppLocale = typeof SUPPORTED_LOCALES[number]

export function isAppLocale(value: unknown): value is AppLocale {
  return SUPPORTED_LOCALES.some(locale => locale === value)
}
export type AppTheme = 'dark' | 'light' | 'oled'
export type ViewerDefaultBg = 'dark' | 'gray' | 'light'
export type ImportMode = 'copy' | 'move'

export type AppPreferences = {
  version: 1
  locale: AppLocale
  theme: AppTheme
  accentHex: string
  canvasHex: string | null
  panelHex: string | null
  viewerDefaultBg: ViewerDefaultBg
  importMode: ImportMode
  mouseBackClosesViewer: boolean
  mouseSideNavFolders: boolean
  mouseForwardReopensViewer: boolean
  showImportFiles: boolean
  showImportFolder: boolean
  showImportUrl: boolean
  showImportEagle: boolean
  showReconcile: boolean
  showDiagnostics: boolean
  showExportJson: boolean
  showCommands: boolean
  showRegenThumbs: boolean
  wholeCardDrag: boolean
  savedAccents: string[]
  hoverPreview: boolean
  cardBorder: boolean
  closeToTray: boolean
  launchAtLogin: boolean
  customShortcuts: Record<string, string>
}

export type AppPreferencesPatch = Partial<Omit<AppPreferences, 'version'>>

export type OklchColor = {
  l: number
  c: number
  h: number
}

export type AccentPreset = {
  id: string
  hex: string
  labels: Record<AppLocale, string>
}

export type AccentParseResult =
  | { ok: true; hex: string; format: 'hex' | 'oklch'; oklch: OklchColor; clipped: boolean }
  | { ok: false; reason: 'EMPTY' | 'INVALID_FORMAT' | 'OUT_OF_RANGE' }

export const DEFAULT_ACCENT_HEX = '#8AB4F8'

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  version: 1,
  locale: 'ru',
  theme: 'dark',
  accentHex: DEFAULT_ACCENT_HEX,
  canvasHex: null,
  panelHex: null,
  viewerDefaultBg: 'dark',
  importMode: 'copy',
  mouseBackClosesViewer: true,
  mouseSideNavFolders: true,
  mouseForwardReopensViewer: true,
  showImportFiles: true,
  showImportFolder: true,
  showImportUrl: true,
  showImportEagle: true,
  showReconcile: true,
  showDiagnostics: true,
  showExportJson: true,
  showCommands: true,
  showRegenThumbs: true,
  wholeCardDrag: true,
  savedAccents: [],
  hoverPreview: true,
  cardBorder: false,
  closeToTray: false,
  launchAtLogin: false,
  customShortcuts: {},
}

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  { id: 'sky', hex: '#8AB4F8', labels: { ru: 'Небесный', en: 'Sky', ja: 'スカイブルー', 'zh-CN': '天蓝', ko: '하늘색' } },
  { id: 'cobalt', hex: '#5B8DEF', labels: { ru: 'Кобальт', en: 'Cobalt', ja: 'コバルトブルー', 'zh-CN': '钴蓝', ko: '코발트블루' } },
  { id: 'teal', hex: '#4ECDC4', labels: { ru: 'Бирюза', en: 'Teal', ja: 'ターコイズ', 'zh-CN': '青绿', ko: '청록색' } },
  { id: 'sage', hex: '#7BC89C', labels: { ru: 'Шалфей', en: 'Sage', ja: 'セージグリーン', 'zh-CN': '鼠尾草绿', ko: '세이지그린' } },
  { id: 'amber', hex: '#E8B059', labels: { ru: 'Янтарь', en: 'Amber', ja: 'アンバー', 'zh-CN': '琥珀色', ko: '호박색' } },
  { id: 'coral', hex: '#E87A64', labels: { ru: 'Коралл', en: 'Coral', ja: 'コーラル', 'zh-CN': '珊瑚色', ko: '산호색' } },
  { id: 'lavender', hex: '#A78BFA', labels: { ru: 'Лаванда', en: 'Lavender', ja: 'ラベンダー', 'zh-CN': '薰衣草紫', ko: '라벤더' } },
  { id: 'slate', hex: '#9CA3AF', labels: { ru: 'Графит', en: 'Slate', ja: 'スレートグレー', 'zh-CN': '石板灰', ko: '슬레이트그레이' } },
]

export const SUPPORTED_THEMES: readonly AppTheme[] = ['dark', 'light', 'oled']

export function themeDefaults(theme: AppTheme) {
  if (theme === 'light') return { canvas: '#f2f3f5', panel: '#e4e6eb' }
  if (theme === 'oled') return { canvas: '#000000', panel: '#000000' }
  return { canvas: '#141416', panel: '#17171a' }
}
export const SUPPORTED_VIEWER_BGS: readonly ViewerDefaultBg[] = ['dark', 'gray', 'light']

const SHORT_HEX_RE = /^#([0-9a-fA-F]{3})$/
const FULL_HEX_RE = /^#([0-9a-fA-F]{6})$/
const OKLCH_RE = /^oklch\(\s*([^\s/]+)\s+([^\s/]+)\s+([^\s/)]+)\s*\)$/i

/** Strict HEX parser accepting only #RGB or #RRGGBB (no alpha or extra chars). */
export function parseHexColor(input: string): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  const shortMatch = SHORT_HEX_RE.exec(trimmed)
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].toUpperCase()
    return `#${r}${r}${g}${g}${b}${b}`
  }
  const fullMatch = FULL_HEX_RE.exec(trimmed)
  if (fullMatch) {
    return `#${fullMatch[1].toUpperCase()}`
  }
  return null
}

function oklabToLinearSrgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
}

function linearToSrgbByte(x: number): number {
  const clamped = x <= 0 ? 0 : x >= 1 ? 1 : x
  const srgb = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, Math.round(srgb * 255)))
}

function inLinearSrgbGamut(rgb: [number, number, number]): boolean {
  const eps = 1e-4
  return rgb[0] >= -eps && rgb[0] <= 1 + eps &&
    rgb[1] >= -eps && rgb[1] <= 1 + eps &&
    rgb[2] >= -eps && rgb[2] <= 1 + eps
}

function normalizeHue(h: number): number {
  const mod = h % 360
  return mod < 0 ? mod + 360 : mod
}

/** Converts OKLCH (L in [0,1], C in [0,0.4], H in degrees) to sRGB with binary-search chroma gamut mapping. */
export function oklchToSrgb(l: number, c: number, h: number): { r: number; g: number; b: number; hex: string; clipped: boolean } {
  const L = l <= 0 ? 0 : l >= 1 ? 1 : l
  const C = Math.max(0, c)
  const rad = (normalizeHue(h) * Math.PI) / 180
  const cosH = Math.cos(rad)
  const sinH = Math.sin(rad)

  if (L <= 0 || L >= 1) {
    const v = L <= 0 ? 0 : 255
    return { r: v, g: v, b: v, hex: rgbHex(v, v, v), clipped: C > 0.001 }
  }

  let lin = oklabToLinearSrgb(L, C * cosH, C * sinH)
  let clipped = false
  if (!inLinearSrgbGamut(lin)) {
    clipped = true
    let lo = 0
    let hi = C
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) * 0.5
      const probe = oklabToLinearSrgb(L, mid * cosH, mid * sinH)
      if (inLinearSrgbGamut(probe)) lo = mid
      else hi = mid
    }
    lin = oklabToLinearSrgb(L, lo * cosH, lo * sinH)
  }

  const r = linearToSrgbByte(lin[0])
  const g = linearToSrgbByte(lin[1])
  const b = linearToSrgbByte(lin[2])
  return { r, g, b, hex: rgbHex(r, g, b), clipped }
}

/** Converts a valid #RGB or #RRGGBB HEX string to OKLCH. */
export function hexToOklch(hex: string): OklchColor {
  const normalized = parseHexColor(hex) ?? DEFAULT_ACCENT_HEX
  const rgb = Number.parseInt(normalized.slice(1), 16)
  const [L, a, b] = rgbToOklab((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255)
  const c = Math.sqrt(a * a + b * b)
  const h = c < 1e-5 ? 0 : normalizeHue((Math.atan2(b, a) * 180) / Math.PI)
  return {
    l: Math.round(L * 1000) / 1000,
    c: Math.round(c * 1000) / 1000,
    h: Math.round(h * 10) / 10,
  }
}

function parseNumberToken(token: string): { value: number; isPercent: boolean; hasDeg: boolean } | null {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(%|deg)?$/i.exec(token)
  if (!m) return null
  const value = Number(m[1])
  if (!Number.isFinite(value)) return null
  const suffix = (m[2] ?? '').toLowerCase()
  return { value, isPercent: suffix === '%', hasDeg: suffix === 'deg' }
}

/** Parses `oklch(L C H)` with L in [0,1] or 0%..100%, C in [0,0.4] or 0%..100%, finite H (optional deg). */
export function parseOklchColor(input: string): { hex: string; l: number; c: number; h: number; clipped: boolean } | null {
  const parsed = parseAccentInput(input)
  if (!parsed.ok || parsed.format !== 'oklch') return null
  return { hex: parsed.hex, l: parsed.oklch.l, c: parsed.oklch.c, h: parsed.oklch.h, clipped: parsed.clipped }
}

export function formatOklch(oklch: OklchColor): string {
  const lPct = Math.round(oklch.l * 1000) / 10
  const cVal = Math.round(oklch.c * 1000) / 1000
  const hVal = Math.round(normalizeHue(oklch.h) * 10) / 10
  return `oklch(${lPct}% ${cVal} ${hVal})`
}

/** Unified parser & validator for user-entered HEX or OKLCH accent color strings. */
export function parseAccentInput(input: string): AccentParseResult {
  if (typeof input !== 'string') return { ok: false, reason: 'INVALID_FORMAT' }
  const trimmed = input.trim()
  if (!trimmed) return { ok: false, reason: 'EMPTY' }
  if (trimmed.length > 80) return { ok: false, reason: 'INVALID_FORMAT' }

  const hex = parseHexColor(trimmed)
  if (hex) {
    return { ok: true, hex, format: 'hex', oklch: hexToOklch(hex), clipped: false }
  }

  const m = OKLCH_RE.exec(trimmed)
  if (!m) return { ok: false, reason: 'INVALID_FORMAT' }

  const lTok = parseNumberToken(m[1])
  const cTok = parseNumberToken(m[2])
  const hTok = parseNumberToken(m[3])
  if (!lTok || !cTok || !hTok) return { ok: false, reason: 'INVALID_FORMAT' }
  if (lTok.hasDeg || cTok.hasDeg || hTok.isPercent) return { ok: false, reason: 'INVALID_FORMAT' }

  const l = lTok.isPercent ? lTok.value / 100 : lTok.value
  const c = cTok.isPercent ? (cTok.value / 100) * 0.4 : cTok.value
  const h = normalizeHue(hTok.value)

  if (!Number.isFinite(l) || !Number.isFinite(c) || !Number.isFinite(h)) {
    return { ok: false, reason: 'OUT_OF_RANGE' }
  }
  if (l < 0 || l > 1 || c < 0 || c > 0.4) {
    return { ok: false, reason: 'OUT_OF_RANGE' }
  }

  const rgb = oklchToSrgb(l, c, h)
  return {
    ok: true,
    hex: rgb.hex,
    format: 'oklch',
    oklch: { l: Math.round(l * 1000) / 1000, c: Math.round(c * 1000) / 1000, h: Math.round(h * 10) / 10 },
    clipped: rgb.clipped,
  }
}

/** Always returns a strict uppercase #RRGGBB string safe for CSS variables and SVG substitution. */
export function sanitizeAccentHex(value: unknown, fallback: string = DEFAULT_ACCENT_HEX): string {
  if (typeof value === 'string') {
    const parsed = parseHexColor(value)
    if (parsed) return parsed
  }
  return parseHexColor(fallback) ?? DEFAULT_ACCENT_HEX
}

function srgbByteToLinear(byte: number): number {
  const x = byte / 255
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
}

/** Relative luminance per WCAG 2.1. */
export function relativeLuminance(hex: string): number {
  const safe = sanitizeAccentHex(hex)
  const rgb = Number.parseInt(safe.slice(1), 16)
  const r = srgbByteToLinear((rgb >> 16) & 255)
  const g = srgbByteToLinear((rgb >> 8) & 255)
  const b = srgbByteToLinear(rgb & 255)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function surfaceText(hex: string) {
  return relativeLuminance(hex) > 0.17913 ? '#000000' : '#FFFFFF'
}

// Keep as much of the requested tint as possible while meeting the contrast
// target. The two surfaces can have opposite luminance on the same screen.
export function surfacePalette(base: string, accent: string) {
  const text = surfaceText(base)
  const light = text === '#000000'
  const l = relativeLuminance(base)
  // Near white and black, move inset surfaces towards gray instead.
  const backdrop = light ? (l > 0.75 ? 180 : 255) : (l < 0.045 ? 80 : 0)
  function blend(source: string, target: number, fraction: number) {
    const rgb = Number.parseInt(source.slice(1), 16)
    const mix = (byte: number) => Math.round(byte + (target - byte) * fraction)
    return rgbHex(mix(rgb >> 16), mix((rgb >> 8) & 255), mix(rgb & 255))
  }
  const section = blend(base, backdrop, 0.12)
  const panel = blend(base, backdrop, 0.18)
  const elevated = blend(base, backdrop, 0.28)
  const worst = light ? Math.min : Math.max
  const luminance = worst(l, ...[section, panel, elevated].map(relativeLuminance)) + 0.05
  function tint(source: string, ratio: number) {
    for (let step = 0; step < 20; step++) {
      const color = blend(source, light ? 0 : 255, step / 20)
      const value = relativeLuminance(color) + 0.05
      if ((light ? luminance / value : value / luminance) >= ratio) return color
    }
    return text
  }
  return {
    base, text, section, panel, elevated, scheme: light ? 'light' : 'dark',
    muted: tint(base, 4.5), border: tint(base, 3), strong: tint(base, 4),
    accent: tint(accent, 4.5),
    ok: tint('#36AC77', 4.5), warn: tint('#EDAD35', 4.5), err: tint('#EA5149', 4.5),
  }
}

/** Picks dark or white text for maximum WCAG AA contrast against the accent background. */
export function accentContrastText(hex: string): '#101218' | '#FFFFFF' {
  return relativeLuminance(hex) > 0.19163 ? '#101218' : '#FFFFFF'
}

/** Derives a safe gamut-mapped hover accent color slightly lighter (dark theme) or darker (light theme). */
export function deriveAccentHover(hex: string, theme: AppTheme): string {
  const oklch = hexToOklch(sanitizeAccentHex(hex))
  const delta = theme === 'light' ? -0.07 : 0.08
  const nextL = Math.max(0.12, Math.min(0.92, oklch.l + delta))
  return oklchToSrgb(nextL, oklch.c, oklch.h).hex
}

/** Derives an accessible WCAG AA text accent color for tinted surfaces in dark and light themes. */
export function deriveAccentText(hex: string, theme: AppTheme): string {
  const oklch = hexToOklch(sanitizeAccentHex(hex))
  const nextL = theme === 'light' ? Math.min(0.44, oklch.l) : Math.max(0.76, oklch.l)
  return oklchToSrgb(nextL, oklch.c, oklch.h).hex
}

/** Safely normalizes persisted preferences read from disk with field-by-field defaults. */
export function parseSavedAccents(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 32) return null
  const colors = new Set<string>()
  for (const raw of value) {
    const hex = typeof raw === 'string' && parseHexColor(raw)
    if (!hex) return null
    colors.add(hex)
  }
  return [...colors]
}

export function normalizePreferences(raw: unknown): AppPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APP_PREFERENCES }
  }
  const obj = raw as Record<string, unknown>
  const locale: AppLocale = isAppLocale(obj.locale) ? obj.locale : 'ru'
  const theme: AppTheme = obj.theme === 'light' || obj.theme === 'oled' ? obj.theme : 'dark'
  const accentHex = sanitizeAccentHex(obj.accentHex, DEFAULT_ACCENT_HEX)
  const viewerDefaultBg: ViewerDefaultBg =
    obj.viewerDefaultBg === 'gray' || obj.viewerDefaultBg === 'light' || obj.viewerDefaultBg === 'dark'
      ? obj.viewerDefaultBg
      : 'dark'
  const importMode: ImportMode = obj.importMode === 'move' ? 'move' : 'copy'
  const boolOr = (val: unknown, def: boolean): boolean => (typeof val === 'boolean' ? val : def)
  return {
    version: 1,
    locale,
    theme,
    accentHex,
    canvasHex: typeof obj.canvasHex === 'string' ? parseHexColor(obj.canvasHex) : null,
    panelHex: typeof obj.panelHex === 'string' ? parseHexColor(obj.panelHex) : null,
    viewerDefaultBg,
    importMode,
    mouseBackClosesViewer: boolOr(obj.mouseBackClosesViewer, DEFAULT_APP_PREFERENCES.mouseBackClosesViewer),
    mouseSideNavFolders: boolOr(obj.mouseSideNavFolders, DEFAULT_APP_PREFERENCES.mouseSideNavFolders),
    mouseForwardReopensViewer: boolOr(obj.mouseForwardReopensViewer, DEFAULT_APP_PREFERENCES.mouseForwardReopensViewer),
    showImportFiles: boolOr(obj.showImportFiles, true),
    showImportFolder: boolOr(obj.showImportFolder, true),
    showImportUrl: boolOr(obj.showImportUrl, true),
    showImportEagle: boolOr(obj.showImportEagle, true),
    showReconcile: boolOr(obj.showReconcile, true),
    showDiagnostics: boolOr(obj.showDiagnostics, true),
    showExportJson: boolOr(obj.showExportJson, true),
    showCommands: boolOr(obj.showCommands, true),
    showRegenThumbs: boolOr(obj.showRegenThumbs, true),
    wholeCardDrag: boolOr(obj.wholeCardDrag, true),
    savedAccents: parseSavedAccents(obj.savedAccents) ?? [],
    hoverPreview: boolOr(obj.hoverPreview, DEFAULT_APP_PREFERENCES.hoverPreview),
    cardBorder: boolOr(obj.cardBorder, DEFAULT_APP_PREFERENCES.cardBorder),
    closeToTray: boolOr(obj.closeToTray, DEFAULT_APP_PREFERENCES.closeToTray),
    launchAtLogin: boolOr(obj.launchAtLogin, DEFAULT_APP_PREFERENCES.launchAtLogin),
    customShortcuts: parseCustomShortcuts(obj.customShortcuts),
  }
}
