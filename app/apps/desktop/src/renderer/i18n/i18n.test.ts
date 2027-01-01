import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AssetDetail, VaultSnapshot } from '@photo-crow/shared-types'
import * as preferences from '../preferences-store'
import { Inspector } from '../Inspector'
import { SimilarPreview } from '../SimilarDialog'
import { DiscoveryDialog } from '../Discovery'
import { advancedSummary } from '../AdvancedFilters'
import { Sidebar } from '../Sidebar'
import { SmartFolders } from '../SmartFolders'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { FOLDER_COLORS, FOLDER_ICONS, SUPPORTED_LOCALES } from '@photo-crow/shared-types'
import { DICTIONARIES, formatBytes, formatDate, pluralForm, translate, type MessageKey } from './index'
import { ru } from './ru'

const state = vi.hoisted(() => ({
  thumbGen: 3, regenerating: false, snapshot: { schema: 2 }, query: {},
}))
vi.mock('../store', () => ({ useAppStore: (select: (s: typeof state) => unknown) => select(state) }))
afterEach(() => { vi.restoreAllMocks() })

it.each(['ru', 'en'] as const)('ERR-093 · empty inspector explains range selection in %s', locale => {
  const t: ReturnType<typeof preferences.getT> = (key, params) => translate(locale, key, params)
  vi.spyOn(preferences, 'useI18n').mockReturnValue({
    t, locale, formatBytes: n => formatBytes(locale, n), formatDate: String,
  })
  const props = { selectedIds: [] as string[] } as Parameters<typeof Inspector>[0]
  const html = renderToStaticMarkup(createElement(Inspector, props))
  const label = locale === 'ru' ? 'Выделить диапазон' : 'Select a range'
  expect(html).toContain('<kbd>Shift+→</kbd></dt><dd>' + label + '</dd>')
})

it('ERR-088 · H1.3 uses the live thumbnail generation, skips rebuilds and snapshots', () => {
  const asset = { id: 'a', contentRev: 5, ext: 'png', fileSize: 120 } as AssetDetail
  const snapshot = { thumbRecipe: 'v1', thumbGen: 1, sessionId: 's' } as VaultSnapshot
  const preview = () => renderToStaticMarkup(createElement(SimilarPreview, { asset, snapshot }))
  expect(preview()).toContain('session=s&amp;g=3')
  state.regenerating = true
  expect(preview()).not.toContain('crow-media:')
  state.regenerating = false
  state.thumbGen = 4
  expect(preview()).toContain('session=s&amp;g=4')
  state.thumbGen = 3
  expect(renderToStaticMarkup(createElement(SimilarPreview, { asset, snapshot: { ...snapshot, readOnly: true } })))
    .not.toContain('crow-media:')
})

it.each(['ru', 'en'] as const)('ERR-090/091 · renders discovery, summaries and all sidebar actions in %s', locale => {
  const t: ReturnType<typeof preferences.getT> = (key, params) => translate(locale, key, params)
  vi.spyOn(preferences, 'useI18n').mockReturnValue({
    t, locale, formatBytes: n => formatBytes(locale, n), formatDate: String,
  })
  const discovery = renderToStaticMarkup(createElement(DiscoveryDialog, {
    sessionId: 's', mode: 'masonry', readOnly: false, setMode: vi.fn(), close: vi.fn(),
  }))
  expect(discovery).toContain(locale === 'en' ? 'View &amp; picks' : 'Вид и подборки')
  expect(discovery).toContain(locale === 'en' ? 'Masonry' : 'Мозаика')
  expect(advancedSummary({ match: 'all', children: [{ field: 'fileSize', op: 'range', min: 4 }] }, [], t))
    .toBe(locale === 'en' ? 'File size, bytes from 4' : 'Размер файла, байт от 4')
  const noop = vi.fn()
  const sidebar = renderToStaticMarkup(createElement(Sidebar, {
    ready: true, scope: 'all', activeFolderId: null, activeTagIds: [],
    taxonomy: { tags: [], folders: [], counts: { all: 0, inbox: 0, untagged: 0, unfoldered: 0, missing: 0, trash: 0 } },
    onOpenFolderJump: noop, onSelectScope: noop, onSelectFolder: noop, onToggleTagFilter: noop,
    onCreateFolder: noop, onRenameFolder: noop, onMoveFolder: noop, onDeleteFolder: noop,
    onCreateTag: noop, onRenameTag: noop, onDeleteTag: noop,
    smartFolders: createElement(SmartFolders, { onFlushSearch: vi.fn() }),
  }))
  for (const key of ['sidebar.smartSave', 'sidebar.findFolder', 'sidebar.addFolder',
    'sidebar.addTagGroup', 'sidebar.addTag'] as const) expect(sidebar).toContain(t(key))
  if (locale === 'en') expect(sidebar + discovery).not.toMatch(/[А-Яа-яёЁ]/)
})

function extractPlaceholders(str: string): string[] {
  return Array.from(str.matchAll(/\{([^{}]*)\}/g), m => m[1]).sort()
}

describe('i18n dictionaries (T2.1)', () => {
  it.each(SUPPORTED_LOCALES)('labels Eagle, folder presets and tag toggles in %s', locale => {
    const dict = DICTIONARIES[locale]
    expect(translate(locale, 'eagle.hint', { vault: 'MyVault' })).toContain('MyVault')
    for (const key of ['sidebar.expandFolder', 'sidebar.collapseFolder'] as const) {
      expect(translate(locale, key, { name: 'MyTags' })).toContain('MyTags')
    }
    for (const id of FOLDER_ICONS) expect(dict[`folderStyle.icon.${id}`].trim()).toBeTruthy()
    for (const id of Object.keys(FOLDER_COLORS) as Array<keyof typeof FOLDER_COLORS>) {
      expect(dict[`folderStyle.color.${id}`].trim()).toBeTruthy()
    }
  })

  it.each(SUPPORTED_LOCALES)('matches all keys and placeholder multiplicities in %s', locale => {
    const dict = DICTIONARIES[locale]
    expect(Object.keys(dict).sort()).toEqual(Object.keys(ru).sort())
    for (const key of Object.keys(ru) as MessageKey[]) {
      expect(dict[key].trim(), key).not.toBe('')
      expect(extractPlaceholders(dict[key]), key).toEqual(extractPlaceholders(ru[key]))
    }
    expect(formatDate(locale, 1700000000000)).toBe(new Date(1700000000000).toLocaleString(locale))
    expect(translate(locale, 'status.total', { count: 12345 })).toContain(new Intl.NumberFormat(locale).format(12345))
  })

  it('checks Chrome manifest dictionaries and every runtime translation including {} slots', () => {
    const source = readFileSync('extension/i18n.js', 'utf8')
    // Inspect the isolated classic script without exporting its data to content scripts.
    const context = runInNewContext(source.replace('const strings =', 'globalThis.strings =') + ';globalThis')
    const manifest = (locale: string) => JSON.parse(readFileSync(
      'extension/_locales/' + locale.replace('-', '_') + '/messages.json', 'utf8'))
    const baseline = manifest('ru')
    const keys = Object.keys(baseline).sort()
    for (const locale of SUPPORTED_LOCALES) {
      const messages = manifest(locale)
      expect(Object.keys(messages).sort()).toEqual(keys)
      for (const key of keys) {
        expect(messages[key].message.trim()).not.toBe('')
        expect(extractPlaceholders(messages[key].message)).toEqual(extractPlaceholders(baseline[key].message))
      }
      expect(context.pcLocale(locale)).toBe(locale)
      for (const [key, row] of Object.entries<string[]>(context.strings)) {
        expect(row, key).toHaveLength(SUPPORTED_LOCALES.length)
        const actual = context.pcText(locale, key, '{}')
        expect(actual.trim(), key).not.toBe('')
        expect(actual, key).toBe(row[SUPPORTED_LOCALES.indexOf(locale)])
        expect(extractPlaceholders(actual), key).toEqual(extractPlaceholders(row[0]))
      }
    }
    expect(context.pcLocale('zh_CN')).toBe('zh-CN')
    expect(context.pcLocale('ja-JP')).toBe('ja')
    expect(context.pcLocale('ko-KR')).toBe('ko')
    expect(context.pcLocale('fr')).toBe('ru')
  })

  it.each(['ja', 'zh-CN', 'ko'] as const)('uses Intl units and neutral plurals for %s', locale => {
    expect(formatBytes(locale, 1536)).toBe('1.5 KB')
    expect(pluralForm(locale, 1, 'one', 'few', 'other')).toBe('other')
  })

  it('interpolates parameters and formats bytes/plurals per locale', () => {
    expect(translate('en', 'settings.appearance.applied', { hex: '$&{oklch}', oklch: 'A' }))
      .toContain('$&{oklch} (A)')
    expect(translate('ru', 'status.total', { count: 42 })).toBe('Всего: 42')
    expect(translate('en', 'status.total', { count: 42 })).toBe('Total: 42')
    expect(translate('en', 'settings.appearance.applied', { hex: '#8AB4F8', oklch: 'oklch(75% 0.11 256)' }))
      .toContain('#8AB4F8')

    expect(formatBytes('ru', 512)).toBe('512 Б')
    expect(formatBytes('en', 512)).toBe('512 B')
    expect(formatBytes('en', 2048)).toBe('2.0 KB')

    expect(pluralForm('ru', 1, 'работа', 'работы', 'работ')).toBe('работа')
    expect(pluralForm('ru', 3, 'работа', 'работы', 'работ')).toBe('работы')
    expect(pluralForm('ru', 11, 'работа', 'работы', 'работ')).toBe('работ')
    expect(pluralForm('ru', 24, 'работа', 'работы', 'работ')).toBe('работы')
    expect(pluralForm('en', 1, 'item', 'items', 'items')).toBe('item')
    expect(pluralForm('en', 2, 'item', 'items', 'items')).toBe('items')
    expect(Object.keys(DICTIONARIES)).toEqual(['ru', 'en', 'ja', 'zh-CN', 'ko'])
  })
})
