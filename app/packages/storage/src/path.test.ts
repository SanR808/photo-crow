import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathKey, safeName, safePath } from './path'

describe('FS-08 · shared Vault boundary', () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-boundary-'))
  const root = join(temp, 'vault')
  const outside = join(temp, 'outside')
  beforeAll(() => {
    mkdirSync(root)
    mkdirSync(outside)
    writeFileSync(join(outside, 'foreign.png'), 'foreign', { flag: 'wx' })
    writeFileSync(join(root, 'file'), 'inside', { flag: 'wx' })
    symlinkSync(outside, join(root, 'forward'), 'junction')
  })
  afterAll(() => rmSync(temp, { recursive: true }))

  it.each(['../outside/foreign.png', '2026/../../file', './file', 'a//b', '',
    'C:/elsewhere', '\\\\server\\folder', '/file', 'a\\b', 'foo:stream',
    'a/NUL.txt', 'a/COM1', 'conout$.png', 'LPT².webp', 'aux .jpg',
    'a.', 'a ', 'a/?.png', 'file/sub', 'x\u0000x', 'Я'.repeat(128),
    'forward', 'forward/foreign.png', 'forward/new.png',
  ])('denies %j', rel => expect(() => safePath(root, rel)).toThrow())

  it('refuses a junction as the root itself', () => {
    expect(() => safePath(join(root, 'forward'), 'foreign.png')).toThrow()
  })

  it('preserves the raw spelling while reserving an NFC lower-case key', () => {
    const rel = '2026/12/Ёж.png'.normalize('NFD')
    expect(safePath(root, rel)).toEqual(join(root, rel))
    expect(pathKey(rel)).toEqual('2026/12/ёж.png')
    expect(pathKey('Й')).not.toEqual(pathKey('И'))
    expect(safePath(root, 'file')).toEqual(join(root, 'file'))
  })
})

describe('FS-08 · safeName normalization and caps', () => {
  it.each([
    ['AUX.jpg', 1, '_AUX.jpg'],
    ['prn.', 1, '_prn'],
    ['COM1.png', 1, '_COM1.png'],
    ['nul', 1, '_nul'],
    ['LPT9', 1, '_LPT9'],
    ['conout$.webp', 1, '_conout$.webp'],
    ['LPT².png', 1, '_LPT².png'],
    ['CON' + '.'.repeat(10) + ' .png', 1, '_CON.png'],
    ['a*:b<>?|. ', 1, 'a__b____'],
    ['file.png', 2, 'file-2.png'],
    ['file.png', 100, 'file-100.png'],
    ['   . .  ', 1, '_'],
  ])('normalizes %j (n=%d) -> %j', (raw, n, expected) => {
    expect(safeName(raw, n)).toBe(expected)
  })

  it('caps stem at 120 code points and total UTF-8 bytes at 255 for Cyrillic', () => {
    const longCyrillic = 'Я'.repeat(300) + '.png'
    const n1 = safeName(longCyrillic, 1)
    expect(Buffer.byteLength(n1)).toBeLessThanOrEqual(255)
    expect([...n1.slice(0, -4)].length).toBeLessThanOrEqual(120)

    const n100 = safeName(longCyrillic, 100)
    expect(n100.endsWith('-100.png')).toBe(true)
    expect(Buffer.byteLength(n100)).toBeLessThanOrEqual(255)
    expect([...n100.slice(0, -8)].length).toBeLessThanOrEqual(120)

    const longExt = 'Я'.repeat(130) + '.longextensionnamehere12345'
    const nLongExt = safeName(longExt, 100)
    expect(Buffer.byteLength(nLongExt)).toBeLessThanOrEqual(255)
    expect(nLongExt).toContain('-100.')
  })

  it('rejects invalid collision indices', () => {
    expect(() => safeName('a.png', 0)).toThrow()
    expect(() => safeName('a.png', -1)).toThrow()
    expect(() => safeName('a.png', 1.5)).toThrow()
  })

  it('produces valid components accepted by safePath', () => {
    const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-safename-'))
    try {
      for (const raw of ['AUX.jpg', 'COM1 .png', 'CON.......... .png', 'Я'.repeat(300) + '.webp', 'a/b\\c:d*e?f"g<h>i|j']) {
        const name = safeName(raw)
        expect(() => safePath(temp, `2026/12/${name}`)).not.toThrow()
      }
    } finally {
      rmSync(temp, { recursive: true, maxRetries: 3 })
    }
  })
})
