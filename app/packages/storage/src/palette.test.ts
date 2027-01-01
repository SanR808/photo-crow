import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PALETTE_VERSION, hexToOklab } from '@photo-crow/shared-types'
import { BackgroundScheduler } from './background'
import { openVault } from './index'
import { createPaletteService, readPalette } from './palette'
import * as sample from './palette-sample'
import { openCoreVault } from './vault'

function png(...rgba: number[]) {
  return sharp(Buffer.from(rgba), { raw: { width: rgba.length / 4, height: 1, channels: 4 } }).png().toBuffer()
}

describe('G1.1 · alpha-weighted OKLab palette', () => {
  it('ART-02 ignores transparent pixels, ranks visible mass and keeps sRGB distances reproducible', async () => {
    const red = [255, 0, 0, 255]
    const input = await png(...red, ...red, 0, 255, 0, 128, 0, 0, 255, 0)
    const colors = await sample.extractPalette(input)
    expect(colors).toEqual([
      { hex: '#FF0000', lab: hexToOklab('#FF0000'), weight: 510 / 638 },
      { hex: '#00FF00', lab: hexToOklab('#00FF00'), weight: 128 / 638 },
    ])
    expect(await sample.extractPalette(await png(255, 255, 255, 0))).toEqual([])
  })

  it('limits the palette to six deterministic representatives from the sample', async () => {
    const input = await png(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
      0, 255, 255, 255, 255, 0, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255)
    const colors = await sample.extractPalette(input)
    expect(colors).toHaveLength(6)
    expect(colors.reduce((sum, c) => sum + c.weight, 0)).toBeCloseTo(1)
    expect(await sample.extractPalette(input)).toEqual(colors)
    for (const c of colors) expect(c.lab).toEqual(hexToOklab(c.hex))
  })

  it.each(['srgb', 'p3'])('converts the embedded %s profile to sRGB first', async profile => {
    const input = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#9B624E' } })
      .withIccProfile(profile).png().toBuffer()
    expect((await sharp(input).metadata()).icc).toBeDefined()
    const [swatch] = await sample.extractPalette(input)
    const actual = Buffer.from(swatch.hex.slice(1), 'hex')
    const expected = [155, 98, 78]
    for (const [i, value] of actual.entries()) expect(Math.abs(value - expected[i])).toBeLessThanOrEqual(1)
  })

  it('preserves decoder and static SVG boundaries', async () => {
    await expect(sample.extractPalette(Buffer.from('corrupt'))).rejects.toThrow()
    await expect(sample.extractPalette(Buffer.from('<svg><image href="file:///bogus"/></svg>'))).rejects.toThrow()
  })
})

const red = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><rect width="8" height="4" fill="#ff0000"/></svg>'
const green = red.replace('ff0000', '00ff00')
const fixed = new Date('2026-01-01T00:00:00Z')

describe.runIf(process.platform === 'win32')('G1.1 · publication in the sole writer', () => {
  let dir: string, root: string, id: string, original: string
  let core: ReturnType<typeof openCoreVault>
  let scheduler: BackgroundScheduler
  let service: ReturnType<typeof createPaletteService>
  let release: (() => void) | undefined

  beforeEach(async () => {
    const scratch = resolve('.scratch')
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'palette-'))
    root = join(dir, 'vault')
    core = openCoreVault(root, { method: 'copy' })
    const source = join(dir, 'sample.svg')
    writeFileSync(source, red)
    const [item] = (await core.importFiles([source])).items
    expect(item.outcome).toBe('imported')
    id = item.assetId!
    original = join(root, item.relPath!)
    utimesSync(original, fixed, fixed)
    await core.reconcile('full')
    scheduler = new BackgroundScheduler(core)
    service = createPaletteService(core, scheduler)
  })

  afterEach(() => {
    release?.()
    vi.restoreAllMocks()
    service?.stop()
    scheduler?.stop()
    core?.close()
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  function count() {
    return core.db.prepare('SELECT count(*) FROM asset_colors').pluck().get()
  }

  it.each(['hidden edit', 'revision', 'disk deletion', 'trash', 'purge', 'version', 'session', 'stop'])(
    'rejects %s between decode and publication', async change => {
      const gate = new Promise<void>(done => { release = done })
      let decoded = false
      const extract = sample.extractPalette
      vi.spyOn(sample, 'extractPalette').mockImplementationOnce(async input => {
        const result = await extract(input)
        decoded = true
        await gate
        return result
      })
      service.enqueue([{ id, contentRev: 1 }])
      const pending = expect(service.get(id, 1)).rejects.toThrow()
      await vi.waitFor(() => expect(decoded).toBe(true), { timeout: 3000 })
      if (change === 'hidden edit' || change === 'revision') {
        writeFileSync(original, green)
        utimesSync(original, fixed, fixed)
        if (change === 'revision') expect((await core.reconcile('full')).updatedContent).toBe(1)
      } else if (change === 'disk deletion') unlinkSync(original)
      else if (change === 'trash') core.trashAssets([id])
      else if (change === 'purge') core.db.prepare('DELETE FROM assets WHERE id=?').run(id)
      else if (change === 'version') core.db.exec("UPDATE kv_meta SET value='old' WHERE key='paletteVersion'")
      else if (change === 'session') core.sessionId = randomUUID()
      else service.stop()
      release!()
      await pending
      await vi.waitFor(() => expect(scheduler.progress).toEqual({ pending: 0, running: 0 }))
      expect(count()).toBe(0)
      expect(sample.extractPalette).toHaveBeenCalledTimes(1)
    },
  )

  it('closes a Vault during extraction and resumes only in the next session of the same Vault', async () => {
    service.stop()
    scheduler.stop()
    core.close()
    const gate = new Promise<void>(done => { release = done })
    let waiting = false
    const extract = sample.extractPalette
    vi.spyOn(sample, 'extractPalette').mockImplementationOnce(async input => {
      const result = await extract(input)
      waiting = true
      await gate
      return result
    })
    let live = openVault(root)
    const oldSession = live.sessionId
    try {
      const pending = expect(live.getPalette(oldSession, id, 1)).rejects.toThrow()
      await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 3000 })
      live.close()
      live = openVault(join(dir, 'other'))
      await pending
      release!()
      expect(await live.getPalette(oldSession, id, 1)).toEqual([])
      live.close()
      const observer = openCoreVault(root)
      try { expect(readPalette(observer.db, id, 1)).toEqual([]) } finally { observer.close() }
      live = openVault(root)
      expect(live.sessionId).not.toBe(oldSession)
      expect(await live.getPalette(oldSession, id, 1)).toEqual([])
      expect(await live.getPalette(live.sessionId, id, 1)).toEqual([{ hex: '#FF0000', weight: 1 }])
    } finally { live.close() }
  })

  it('invalidates cached rows on content_rev and version changes, regenerates and cascades deletion', async () => {
    const colors = await service.get(id, 1)
    expect(colors).toEqual([{ hex: '#FF0000', weight: 1 }])
    expect(readPalette(core.db, id, 1)).toEqual(colors)
    writeFileSync(original, green)
    utimesSync(original, fixed, fixed)
    await expect(service.get(id, 1)).rejects.toThrow()
    expect((await core.reconcile('full')).updatedContent).toBe(1)
    expect(count()).toBe(0)
    await expect(service.get(id, 1)).rejects.toThrow()
    const next = await service.get(id, 2)
    expect(next).toEqual([{ hex: '#00FF00', weight: 1 }])
    service.stop()
    core.db.exec("UPDATE kv_meta SET value='old' WHERE key='paletteVersion'")
    expect(readPalette(core.db, id, 2)).toEqual([])
    service = createPaletteService(core, scheduler)
    expect(count()).toBe(0)
    expect(core.db.prepare("SELECT value FROM kv_meta WHERE key='paletteVersion'").pluck().get()).toBe(PALETTE_VERSION)
    service.enqueue([{ id, contentRev: 2 }])
    await vi.waitFor(() => expect(readPalette(core.db, id, 2)).toEqual(next))
    core.db.prepare('DELETE FROM assets WHERE id=?').run(id)
    expect(count()).toBe(0)
    expect(core.db.pragma('foreign_key_check')).toEqual([])
  })

  it('reads only the snapshot cache after original deletion and leaves missing rows uncomputed', async () => {
    const cached = await service.get(id, 1)
    const snap = core.createSnapshot()
    core.db.exec('DELETE FROM asset_colors')
    const empty = core.createSnapshot()
    unlinkSync(original)
    for (const [file, colors] of [[snap, cached], [empty, []]] as const) {
      const path = join(root, '.photocrow', 'backups', file.fileName)
      const before = readFileSync(path)
      const ro = openVault(root, { readOnlySnapshot: file.fileName })
      try {
        expect(await ro.getPalette(ro.sessionId, id, 1)).toEqual(colors)
        await expect(ro.samplePixel(ro.sessionId, id, 1, 0.5, 0.5)).rejects.toMatchObject({ code: 'READ_ONLY' })
        expect(await ro.getPalette(core.sessionId, id, 1)).toEqual([])
      } finally { ro.close() }
      expect(readFileSync(path).equals(before)).toBe(true)
    }
    expect(count()).toBe(0)
  })

  it('v1 opens without writes, migration or attempts to access v2 tables', async () => {
    const legacy = openCoreVault(join(dir, 'legacy'), { initialSchema: 1 })
    try {
      const old = createPaletteService(legacy, new BackgroundScheduler(legacy))
      old.enqueue([{ id, contentRev: 1 }])
      expect(await old.get(id, 1)).toEqual([])
      expect(readPalette(legacy.db, id, 1)).toEqual([])
      expect(legacy.db.prepare("SELECT 1 FROM kv_meta WHERE key='paletteVersion'").get()).toBeUndefined()
      expect(legacy.db.pragma('user_version', { simple: true })).toBe(1)
    } finally { legacy.close() }
  })
})
