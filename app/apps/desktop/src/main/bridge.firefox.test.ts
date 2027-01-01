import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

const target = mkdtempSync(join(tmpdir(), 'pc-firefox-'))
const archive = join(target, 'photo-crow.xpi')
const unpacked = join(target, 'extension')
const source = (file: string) => readFileSync(join('extension', file))
const manifest = () => JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'))

beforeAll(() => {
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "import {buildFirefox} from './scripts/package-firefox.mjs'; buildFirefox(process.argv[1])", target])
  expect(readFileSync(archive).subarray(0, 4)).toEqual(Buffer.from([80, 75, 3, 4]))
  execFileSync('tar', ['-xf', archive], { cwd: target })
})
afterAll(() => rmSync(target, { recursive: true, force: true }))

it('Gecko MV3 uses a module background page and retains the Chrome permission boundary', () => {
  const original = JSON.parse(source('manifest.json').toString())
  expect(original.background.service_worker).toBe('worker.js')
  expect(original.key).toBeTruthy()
  const built = manifest()
  expect(built.manifest_version).toBe(3)
  expect(built.background).toEqual({ scripts: ['worker.js'], type: 'module' })
  expect(built.browser_specific_settings.gecko).toEqual({
    id: 'photo-crow@photo-crow.local', strict_min_version: '140.0'
  })
  expect(built.key).toBeUndefined()
  expect(built.minimum_chrome_version).toBeUndefined()
  expect(built.host_permissions).toEqual(['http://127.0.0.1/*'])
  for (const key of ['version', 'action', 'icons', 'permissions', 'content_security_policy', 'content_scripts',
    'default_locale', 'description']) expect(built[key]).toEqual(original[key])
})

it('XPI root contains the shared scripts, pages, five translations and current PNGs byte-for-byte', () => {
  const files = ['manifest.json', 'background-storage.js', 'worker.js', 'queue.js', 'protocol.js',
    'content.js', 'sites.js', 'i18n.js', 'popup.js', 'popup.html', 'popup.css', 'batch.js', 'batch.html', 'batch.css',
    ...[16, 32, 48, 128].map(size => 'icons/icon-' + size + '.png'),
    ...['ru', 'en', 'ja', 'ko', 'zh_CN'].map(locale => '_locales/' + locale + '/messages.json')]
  const entries = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split(/\r?\n/)
  expect(entries.sort()).toEqual(files.sort())
  expect(readdirSync(unpacked)).toContain('manifest.json')
  for (const file of files) {
    const data = readFileSync(join(target, file))
    expect(data.equals(readFileSync(join(unpacked, file)))).toBe(true)
    if (file !== 'manifest.json') expect(data.equals(source(file))).toBe(true)
    if (file.endsWith('messages.json')) expect(JSON.parse(data.toString()).description.message).toBeTruthy()
    if (file.endsWith('.js')) {
      expect(data.toString()).not.toMatch(/\bchrome\./)
      execFileSync(process.execPath, ['--check', join(target, file)])
    }
  }
})

it('packaged worker starts with only browser API, rejects unsafe senders and avoids unrestricted storage', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    const id = 'photo-crow@photo-crow.local'
    let listener
    const event = { addListener() {} }
    globalThis.browser = {
      runtime: { id, getURL: p => 'moz-extension://synthetic/' + p, onInstalled: event,
        onMessage: { addListener(fn) { listener = fn } } },
      storage: { session: {}, get local() { throw Error('unrestricted') } },
      contextMenus: { onClicked: event }, tabs: { onRemoved: event }
    }
    await import('./worker.js')
    const page = { id, tab: { id: 1 }, url: 'https://example.invalid/', frameId: 0 }
    const quick = { action: 'quickOpen', documentNonce: 'a'.repeat(32) }
    assert.equal(listener({ action: 'quickOpen' }, page), false)
    assert.equal(listener(quick, { ...page, frameId: 1 }), false)
    assert.equal(listener(quick, { ...page, id: 'other' }), false)
    assert.equal(listener({ ...quick, action: 'pair' }, page), false)
    const { local } = await import('./background-storage.js')
    globalThis.indexedDB = { open() { throw Error('storage unavailable') } }
    await assert.rejects(local.get('pair'), /storage unavailable/)
  `], { cwd: target })
})
