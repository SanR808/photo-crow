import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_APP_PREFERENCES,
  normalizePreferences,
  surfaceText,
  themeDefaults,
  type AppPreferences,
  type AppPreferencesPatch,
  type AppTheme,
} from '@photo-crow/shared-types'

const MAX_PREFS_BYTES = 16 * 1024

export type TitleBarOverlayColors = {
  color: string
  symbolColor: string
  height: number
}

export function getTitleBarOverlayColors(theme: AppTheme, panelHex: string | null = null): TitleBarOverlayColors {
  const surface = panelHex ?? themeDefaults(theme).panel
  const symbolColor = panelHex ? surfaceText(surface) : theme === 'light' ? '#17181c' : '#f1f1f4'
  // Keep overlay background transparent so .window-titlebar paints normally and modal backdrops dim the controls area.
  return { color: '#00000000', symbolColor, height: 34 }
}

export function getWindowBackgroundColor(theme: AppTheme): string {
  return themeDefaults(theme).canvas
}

function statRegularFile(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return null
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > MAX_PREFS_BYTES) {
    throw new Error('INVALID_PREFERENCES_FILE')
  }
  return st
}

export function createPreferencesStore(profileDir: string, portable = false) {
  const filePath = join(profileDir, 'ui-preferences-v1.json')
  const tempPath = join(profileDir, 'ui-preferences-v1.tmp')
  let cached: AppPreferences | null = null

  function load(): AppPreferences {
    if (cached) return { ...cached }
    try {
      const st = statRegularFile(filePath)
      if (!st) {
        cached = { ...DEFAULT_APP_PREFERENCES }
        return { ...cached }
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      cached = normalizePreferences(parsed)
      if (portable) cached.launchAtLogin = false
      return { ...cached }
    } catch {
      cached = { ...DEFAULT_APP_PREFERENCES }
      return { ...cached }
    }
  }

  function save(next: AppPreferences): AppPreferences {
    const normalized = normalizePreferences(next)
    const content = JSON.stringify(normalized, null, 2) + '\n'
    if (Buffer.byteLength(content, 'utf8') > MAX_PREFS_BYTES) {
      throw new Error('INVALID_PREFERENCES_FILE')
    }
    try {
      if (lstatSync(tempPath, { throwIfNoEntry: false })) {
        unlinkSync(tempPath)
      }
    } catch { /* ignore stale temp cleanup errors */ }
    writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx', flush: true })
    renameSync(tempPath, filePath)
    cached = normalized
    return { ...normalized }
  }

  return {
    get(): AppPreferences {
      return load()
    },
    update(patch: AppPreferencesPatch): AppPreferences {
      if (portable && patch.launchAtLogin === true) throw new Error('SETTINGS_UNAVAILABLE')
      const current = load()
      return save({
        ...current,
        ...patch,
        version: 1,
      })
    },
  }
}
