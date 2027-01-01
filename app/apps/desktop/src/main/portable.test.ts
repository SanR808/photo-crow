import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { portablePaths } from './portable'

it('P1.2 · ERR-095 refuses nested cache junctions and hard links before Chromium starts', () => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, 'portable-cache-'))
  try {
    const outside = join(dir, 'Roaming')
    mkdirSync(outside)
    for (const name of ['GPUCache', 'Cache', 'Code Cache', 'Code Cache/js/index-dir']) {
      const root = mkdtempSync(join(dir, 'copy-'))
      const exe = join(root, 'Photo Crow.exe')
      writeFileSync(exe, '')
      const link = join(portablePaths(exe).sessionData, name)
      mkdirSync(join(link, '..'), { recursive: true })
      symlinkSync(outside, link, 'junction')
      expect(() => portablePaths(exe)).toThrow()
      expect(readdirSync(outside)).toEqual([])
    }
    const exe = join(dir, 'Photo Crow.exe')
    writeFileSync(exe, '')
    const cache = join(portablePaths(exe).sessionData, 'Code Cache', 'js')
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, 'index'), 'cache')
    expect(portablePaths(exe).sessionData).toBe(join(dir, 'Data', 'Session'))
    linkSync(join(cache, 'index'), join(outside, 'index'))
    expect(() => portablePaths(exe)).toThrow('INVALID_PORTABLE_FILE')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('P1.2 refuses redirected directories and a bridge profile with a second name', () => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, 'portable-paths-'))
  try {
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    for (const name of ['Data', 'Data/Profile', 'Data/Temp', 'Data/Logs', 'Data/Session', 'Data/CrashDumps']) {
      const root = join(dir, 'test-' + name.replace('/', '-'))
      mkdirSync(name === 'Data' ? root : join(root, 'Data'), { recursive: true })
      const exe = join(root, 'Photo Crow.exe')
      writeFileSync(exe, '')
      symlinkSync(outside, join(root, name), 'junction')
      expect(() => portablePaths(exe)).toThrow()
      expect(readdirSync(outside)).toEqual([])
    }
    const exe = join(dir, 'Photo Crow.exe')
    writeFileSync(exe, '')
    const paths = portablePaths(exe)
    const other = join(outside, 'other.json')
    writeFileSync(other, '{}')
    linkSync(other, join(paths.userData, 'clip-bridge.json'))
    expect(() => portablePaths(exe)).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
