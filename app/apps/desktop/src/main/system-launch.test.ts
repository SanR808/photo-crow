import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { parseLaunch, forwardedLaunch, createLoginSetting, viewerSaveResult } from './system-launch'
import { readViewedFile } from './view-file'
import { systemLabels } from '../system-labels'

describe('R1.1', () => {
  it('ERR-094 · consumes a queued duplicate but permits retries after a failed save', () => {
    const file = { opId: 'one', fileName: 'view.png' }
    const duplicate = { ...file, outcome: 'attention' as const, errorCode: 'DUPLICATE_SHA256' }
    expect(viewerSaveResult({ imported: 1, items: [{ ...file, outcome: 'imported' }] })).toBe(true)
    expect(viewerSaveResult({ imported: 0, items: [duplicate] })).toBe('duplicate')
    expect(viewerSaveResult({ imported: 0, items: [{ ...duplicate, outcome: 'failed' }] })).toBe(false)
    expect(viewerSaveResult({ imported: 0, items: [{ ...duplicate, errorCode: 'FILE_CHANGED' }] })).toBe(false)
    expect(viewerSaveResult({ imported: 0, items: [] })).toBe(false)
  })

  it('parses one file at the caller and forwards only a resolved path', () => {
    const path = 'проверка 1.png'
    const request = parseLaunch(['--user-data-dir=test', '--view', path])
    expect(request).toEqual({ mode: 'view', path: resolve(path) })
    expect(forwardedLaunch(request)).toEqual(request)
    expect(parseLaunch([])).toEqual({ mode: 'desktop' })
    expect(parseLaunch(['--hidden'])).toEqual({ mode: 'hidden' })
    for (const input of [null, {}, { mode: 'view', path }, { mode: 'view', path: 7 }]) {
      expect(forwardedLaunch(input).mode).toBe('invalid')
    }
    for (const args of [[], ['--hidden'], [path, path], [path, '--view', path], ['//server/file.png'], ['file\0.jpg']]) {
      expect(parseLaunch(['--view', ...args]).mode).toBe('invalid')
    }
    expect(parseLaunch(['--view=bad']).mode).toBe('invalid')
  })

  it('keeps the real login adapter off in tests and passes only --hidden to Windows', () => {
    const set = vi.fn()
    createLoginSetting(false, set)(true)
    createLoginSetting(false, set)(false)
    expect(set).not.toHaveBeenCalled()
    const apply = createLoginSetting(true, set)
    apply(true)
    apply(false)
    expect(set.mock.calls).toEqual([[{ openAtLogin: true, args: ['--hidden'] }], [{ openAtLogin: false, args: ['--hidden'] }]])
    expect(Object.keys(systemLabels.ru)).toEqual(Object.keys(systemLabels.en))
  })

  const dirs: string[] = []
  function directory() {
    mkdirSync('.scratch', { recursive: true })
    const dir = mkdtempSync(resolve('.scratch/system-'))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  const sample = () => sharp({ create: { width: 20, height: 15, channels: 3, background: '#18181a' } })
  it.each(['png', 'jpeg', 'webp', 'gif', 'avif'] as const)('probes the actual %s, leaves bytes intact', async format => {
    const path = join(directory(), 'original.' + format)
    const bytes = await sample()[format]().toBuffer()
    writeFileSync(path, bytes)
    const viewed = await readViewedFile(path)
    expect(viewed.bytes).toEqual(bytes)
    expect(viewed.mime).toBe('image/' + format)
  })

  it('rejects disguised, truncated and oversized content, streams, links and junctions', async () => {
    const dir = directory()
    const path = join(dir, 'sample.png')
    const png = await sample().png().toBuffer()
    for (const bad of [await sample().jpeg().toBuffer(), png.subarray(0, 40), Buffer.from('<svg/>')]) {
      writeFileSync(path, bad)
      await expect(readViewedFile(path)).rejects.toThrow()
    }
    truncateSync(path, 64 * 1024 * 1024 + 1)
    await expect(readViewedFile(path)).rejects.toThrow()
    writeFileSync(path, png)
    await expect(readViewedFile(path + ':data.png')).rejects.toThrow()
    const junction = join(directory(), 'redirect')
    symlinkSync(dir, junction, 'junction')
    await expect(readViewedFile(join(junction, 'sample.png'))).rejects.toThrow()
    linkSync(path, join(dir, 'second.png'))
    await expect(readViewedFile(path)).rejects.toThrow()
  })
})
