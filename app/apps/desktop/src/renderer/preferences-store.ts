import { useCallback } from 'react'
import { create } from 'zustand'
import {
  DEFAULT_APP_PREFERENCES,
  accentContrastText,
  deriveAccentHover,
  deriveAccentText,
  normalizePreferences,
  surfacePalette,
  type AppLocale,
  type AppPreferences,
  type AppPreferencesPatch,
} from '@photo-crow/shared-types'
import { formatBytes as fmtBytes, formatDate as fmtDate, translate, type MessageKey, type TranslateParams } from './i18n'

export function applyThemeToDocument(prefs: AppPreferences) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.lang = prefs.locale
  root.dataset.theme = prefs.theme
  root.toggleAttribute('data-card-border', prefs.cardBorder)
  for (const surface of ['canvas', 'panel'] as const) {
    const hex = prefs[`${surface}Hex`]
    root.toggleAttribute(`data-custom-${surface}`, !!hex)
    const palette = surfacePalette(hex ?? '#000000', prefs.accentHex)
    for (const [key, value] of Object.entries(palette)) {
      const property = `--${surface}-${key}`
      if (hex) root.style.setProperty(property, value)
      else root.style.removeProperty(property)
    }
  }
  root.style.setProperty('--accent', prefs.accentHex)
  root.style.setProperty('--accent-hover', deriveAccentHover(prefs.accentHex, prefs.theme))
  const accentText = deriveAccentText(prefs.accentHex, prefs.theme)
  root.style.setProperty('--accent-text', accentText)
  root.style.setProperty('--accent-contrast', accentContrastText(prefs.accentHex))
  root.style.setProperty('color-scheme', prefs.theme === 'light' ? 'light' : 'dark')
}

type PreferencesState = {
  preferences: AppPreferences
  loaded: boolean
  saving: boolean
  loadPreferences: () => Promise<void>
  updatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences>
  resetPreferences: () => Promise<AppPreferences>
}

export const usePreferencesStore = create<PreferencesState>((set, get) => ({
  preferences: { ...DEFAULT_APP_PREFERENCES },
  loaded: false,
  saving: false,

  async loadPreferences() {
    try {
      const loaded = await window.photoCrow.getPreferences()
      const normalized = normalizePreferences(loaded)
      applyThemeToDocument(normalized)
      set({ preferences: normalized, loaded: true })
    } catch {
      const fallback = get().preferences
      applyThemeToDocument(fallback)
      set({ loaded: true })
    }
  },

  async updatePreferences(patch: AppPreferencesPatch) {
    const prev = get().preferences
    const optimistic = normalizePreferences({ ...prev, ...patch })
    applyThemeToDocument(optimistic)
    set({ preferences: optimistic, saving: true })
    try {
      const saved = normalizePreferences(await window.photoCrow.setPreferences(patch))
      applyThemeToDocument(saved)
      set({ preferences: saved, loaded: true, saving: false })
      return saved
    } catch (error) {
      applyThemeToDocument(prev)
      set({ preferences: prev, saving: false })
      throw error
    }
  },

  async resetPreferences() {
    const { version: _v, ...defaults } = DEFAULT_APP_PREFERENCES
    return get().updatePreferences(defaults)
  },
}))

export function useI18n() {
  const locale = usePreferencesStore(s => s.preferences.locale)
  const t = useCallback(
    (key: MessageKey, params?: TranslateParams) => translate(locale, key, params),
    [locale],
  )
  const formatBytes = useCallback((bytes: number) => fmtBytes(locale, bytes), [locale])
  const formatDate = useCallback((ms: number) => fmtDate(locale, ms), [locale])
  return { locale, t, formatBytes, formatDate }
}

export function getLocale(): AppLocale {
  return usePreferencesStore.getState().preferences.locale
}

export function getT() {
  const locale = getLocale()
  return (key: MessageKey, params?: TranslateParams) => translate(locale, key, params)
}
