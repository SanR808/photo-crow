import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_APP_PREFERENCES } from '@photo-crow/shared-types'
import { createPreferencesStore, getTitleBarOverlayColors, getWindowBackgroundColor } from './preferences'

const dirs: string[] = []
function makeDir() {
  const d = mkdtempSync(join(tmpdir(), 'crow-prefs-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('preferences store & theme overlay colors (T2)', () => {
  it('UX 104 loads older profiles and isolates corrupt surface fields', () => {
    const dir = makeDir()
    const path = join(dir, 'ui-preferences-v1.json')
    writeFileSync(path, JSON.stringify({ version: 1, theme: 'light' }))
    expect(createPreferencesStore(dir).get()).toMatchObject({ theme: 'light', panelHex: null, canvasHex: null })
    writeFileSync(path, JSON.stringify({ panelHex: '#abc', canvasHex: 'url(x)' }))
    expect(createPreferencesStore(dir).get()).toMatchObject({ panelHex: '#AABBCC', canvasHex: null })
    expect(getTitleBarOverlayColors('oled', '#EEEEEE')).toEqual({ color: '#00000000', symbolColor: '#000000', height: 34 })
    expect(getTitleBarOverlayColors('light', '#222222').symbolColor).toBe('#FFFFFF')
  })
  it('P1.2 ignores a copied login preference and rejects enabling it without disabling the tray', () => {
    const dir = makeDir()
    createPreferencesStore(dir).update({ launchAtLogin: true })
    const portable = createPreferencesStore(dir, true)
    expect(portable.get().launchAtLogin).toBe(false)
    expect(() => portable.update({ launchAtLogin: true })).toThrow('SETTINGS_UNAVAILABLE')
    portable.update({ closeToTray: true })
    expect(createPreferencesStore(dir).get()).toMatchObject({ closeToTray: true, launchAtLogin: false })
  })

  it('R1.1 keeps both settings opt-in on older profiles and persists them independently', () => {
    const dir = makeDir()
    const path = join(dir, 'ui-preferences-v1.json')
    writeFileSync(path, JSON.stringify({ version: 1, locale: 'en' }))
    const store = createPreferencesStore(dir)
    expect(store.get()).toMatchObject({ locale: 'en', closeToTray: false, launchAtLogin: false })
    store.update({ launchAtLogin: true })
    expect(createPreferencesStore(dir).get()).toMatchObject({ closeToTray: false, launchAtLogin: true })
    store.update({ closeToTray: true, launchAtLogin: false })
    expect(createPreferencesStore(dir).get()).toMatchObject({ closeToTray: true, launchAtLogin: false })
    writeFileSync(path, JSON.stringify({ version: 1, closeToTray: 'true', launchAtLogin: 1 }))
    expect(createPreferencesStore(dir).get()).toMatchObject({ closeToTray: false, launchAtLogin: false })
  })

  it('returns defaults when file does not exist and persists updates atomically across instances', () => {
    const dir = makeDir()
    const first = createPreferencesStore(dir)
    expect(first.get()).toEqual(DEFAULT_APP_PREFERENCES)

    const updated = first.update({
      locale: 'en',
      theme: 'light',
      accentHex: '#e87a64',
      viewerDefaultBg: 'gray',
      hoverPreview: false,
      cardBorder: true,
    })
    expect(updated).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      locale: 'en',
      theme: 'light',
      accentHex: '#E87A64',
      viewerDefaultBg: 'gray',
      hoverPreview: false,
      cardBorder: true,
    })

    const second = createPreferencesStore(dir)
    expect(second.get()).toEqual(updated)
    const raw = JSON.parse(readFileSync(join(dir, 'ui-preferences-v1.json'), 'utf8'))
    expect(raw.version).toBe(1)
    expect(raw.accentHex).toBe('#E87A64')
  })

  it('recovers safely from corrupted JSON or invalid fields on disk', () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'ui-preferences-v1.json'), '{not-valid-json', 'utf8')
    const store1 = createPreferencesStore(dir)
    expect(store1.get()).toEqual(DEFAULT_APP_PREFERENCES)

    const dir2 = makeDir()
    writeFileSync(join(dir2, 'ui-preferences-v1.json'), JSON.stringify({
      locale: 'fr',
      theme: 'neon',
      accentHex: 'javascript:alert(1)',
      mouseBackClosesViewer: false,
    }), 'utf8')
    const store2 = createPreferencesStore(dir2)
    expect(store2.get()).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      mouseBackClosesViewer: false,
    })
  })

  it('T2.2 restores OLED and the original dark accent with a black window and light controls', () => {
    const dir = makeDir()
    createPreferencesStore(dir).update({ theme: 'oled', accentHex: '#010203' })
    const prefs = createPreferencesStore(dir).get()
    expect(prefs).toMatchObject({ theme: 'oled', accentHex: '#010203' })
    expect(getWindowBackgroundColor(prefs.theme)).toBe('#000000')
    expect(getTitleBarOverlayColors(prefs.theme)).toEqual({
      color: '#00000000', symbolColor: '#f1f1f4', height: 34,
    })
  })

  it('returns transparent titlebar overlay with theme-matched symbol colors and distinct window backgrounds', () => {
    const dark = getTitleBarOverlayColors('dark')
    const light = getTitleBarOverlayColors('light')
    expect(dark.color).toBe('#00000000')
    expect(light.color).toBe('#00000000')
    expect(dark.symbolColor).not.toBe(light.symbolColor)
    expect(dark.height).toBe(34)
    expect(light.height).toBe(34)
    expect(getWindowBackgroundColor('dark')).not.toBe(getWindowBackgroundColor('light'))
  })

  it('CUSTOM-KEYS-01 persists customShortcuts and recovers cleanly from older or corrupt profiles', () => {
    const dir = makeDir()
    const path = join(dir, 'ui-preferences-v1.json')
    writeFileSync(path, JSON.stringify({ version: 1, locale: 'en' }))
    expect(createPreferencesStore(dir).get().customShortcuts).toEqual({})

    const saved = createPreferencesStore(dir).update({
      customShortcuts: { assignFolder: 'KeyB', openSettings: 'Ctrl+Shift+KeyS' },
    })
    expect(saved.customShortcuts).toEqual({ assignFolder: 'KeyB', openSettings: 'Ctrl+Shift+KeyS' })
    expect(createPreferencesStore(dir).get().customShortcuts).toEqual({
      assignFolder: 'KeyB',
      openSettings: 'Ctrl+Shift+KeyS',
    })

    writeFileSync(path, JSON.stringify({
      version: 1,
      customShortcuts: {
        assignFolder: 'KeyB',
        badAction: 'KeyQ',
        assignTags: 'Escape',
        markReviewed: 'Tab',
        compare: 'ControlLeft',
      },
    }))
    expect(createPreferencesStore(dir).get().customShortcuts).toEqual({ assignFolder: 'KeyB' })

    writeFileSync(path, JSON.stringify({ version: 1, customShortcuts: 'corrupt' }))
    expect(createPreferencesStore(dir).get().customShortcuts).toEqual({})
  })
})
