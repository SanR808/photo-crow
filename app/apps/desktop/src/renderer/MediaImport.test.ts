import { afterEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { formatBytes, translate } from './i18n'
import { MediaImport, mediaRows, runMediaBatch } from './MediaImport'
import { MediaToolSettings } from './SettingsDialog'
import * as preferences from './preferences-store'

afterEach(() => { vi.restoreAllMocks() })

it.each(['ru', 'en'] as const)('WEB-03 · T2 and explicit media import render in %s', locale => {
  const t: ReturnType<typeof preferences.getT> = (key, params) => translate(locale, key, params)
  vi.spyOn(preferences, 'useI18n').mockReturnValue({
    t, locale, formatBytes: n => formatBytes(locale, n), formatDate: String,
  })
  const settings = renderToStaticMarkup(createElement(MediaToolSettings, { readOnly: false }))
  expect(settings).toContain(t('mediaTool.install'))
  expect(settings).toContain(t('mediaTool.trust'))
  const snapshot = renderToStaticMarkup(createElement(MediaToolSettings, { readOnly: true }))
  expect(snapshot).not.toContain('<button')
  expect(snapshot).toContain(t('mediaUi.capture.snapshot'))
  const form = renderToStaticMarkup(createElement(MediaImport, {
    active: true, initialUrl: '', sessionId: 's', vaultName: 'Library', busy: false,
    run: vi.fn(), explain: vi.fn(), onSettings: vi.fn(),
  }))
  expect(form).toContain(t('mediaImport.start'))
  expect(form).toContain(t('mediaImport.hint', { vault: 'Library' }))
  if (locale === 'en') expect(form + settings).not.toMatch(/[А-Яа-яёЁ]/)
})

it('WEB-03 · partial failure, review and retry keep the correct operation identities', async () => {
  const rows = mediaRows('a\nb\r\na \n\nc\nd')
  expect(rows.map(row => row.url)).toEqual(['a', 'b', 'c', 'd'])
  let result = rows
  const signal = new AbortController().signal
  await runMediaBatch(rows, signal, async ({ opId, url }) => {
    if (url === 'b') throw new Error('MEDIA_UNAVAILABLE')
    return { opId, outcome: url === 'c' ? 'attention' : url === 'd' ? 'failed' : 'imported' }
  }, next => { result = next }, vi.fn())
  expect(result.map(row => row.message)).toEqual([
    'mediaImport.saved', 'mediaImport.unavailable', 'mediaImport.review', 'mediaUi.capture.importError',
  ])
  expect(result[1].opId).toEqual(rows[1].opId)
  expect(result[3].opId).not.toEqual(rows[3].opId)
  const retried: string[] = []
  await runMediaBatch(result, signal, async ({ opId, url }) => {
    retried.push(url)
    return { opId, outcome: 'imported' }
  }, next => { result = next }, vi.fn())
  expect(retried).toEqual(['b', 'd'])
  expect(result.every(row => row.done)).toBe(true)
})

it('WEB-03 · stop prevents dispatch of remaining URLs and preserves unfinished ids', async () => {
  const rows = mediaRows('a\nb\nc')
  let result = rows
  const controller = new AbortController()
  const sent: string[] = []
  await runMediaBatch(rows, controller.signal, async ({ opId, url }) => {
    sent.push(url)
    if (url === 'a') return { opId, outcome: 'imported' }
    controller.abort()
    throw new Error('DOWNLOAD_CANCELLED')
  }, next => { result = next }, () => 'mediaUi.capture.cancelled')
  expect(sent).toEqual(['a', 'b'])
  expect(result.filter(row => row.failed).map(row => row.opId)).toEqual([rows[1].opId, rows[2].opId])
})
