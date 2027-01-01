import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackgroundScheduler } from './background'
import { createPhashService, PHASH_VERSION } from './phash'
import { hamming } from './mih'
import * as sample from './phash-sample'
import { openCoreVault, openReadOnlySnapshotVault } from './vault'

function pixels(pixel: (x: number, y: number) => number[]) {
  const rgba = Buffer.alloc(32 * 32 * 4)
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) rgba.set(pixel(x, y), (y * 32 + x) * 4)
  }
  return rgba
}

const raw = { width: 32, height: 32, channels: 4 } as const
const rightWhite = pixels(x => x < 16 ? [0, 0, 0, 255] : [255, 255, 255, 255])

describe('H1.1 · ART-01 phash-dct-1 vectors', () => {
  it('includes DC, compares strictly above ties and packs the first coefficient into the high bit', () => {
    expect(PHASH_VERSION).toBe('phash-dct-1')
    expect(sample.hashRgba(pixels(() => [0, 0, 0, 255])).toString('hex')).toBe('0000000000000000')
    expect(sample.hashRgba(pixels(() => [64, 64, 64, 255])).toString('hex')).toBe('8000000000000000')
    expect(sample.hashRgba(rightWhite).toString('hex')).toBe('9100000000000000')
  })

  it('matches the full 2D cosine sum on asymmetric RGB and partial alpha', () => {
    const pattern = (opaque: boolean) => pixels((x, y) => [
      (17 * x + 13 * y) & 255, (3 * x * y) & 255, (x * x + 7 * y) & 255,
      opaque ? 255 : ((x + 5 * y) * 31) & 255,
    ])
    expect(sample.hashRgba(pattern(true)).toString('hex')).toBe('800717273d797a7a')
    expect(sample.hashRgba(pattern(false)).toString('hex')).toBe('800717272e7d787b')
  })

  it.each([
    [1, '9100000000000000'], [2, 'c400000000000000'], [6, '8000008000000080'],
  ] as const)('applies EXIF orientation %i before hashing', async (orientation, hex) => {
    const png = await sharp(rightWhite, { raw }).withMetadata({ orientation }).png().toBuffer()
    expect((await sample.extractPhash(png)).toString('hex')).toBe(hex)
  })

  it('composites on white and ignores hidden colour', async () => {
    const masked = pixels((x, y) => x < 16 ? [0, 0, 0, 255] : [x, y, 120, 0])
    const png = await sharp(masked, { raw }).png().toBuffer()
    expect((await sample.extractPhash(png)).toString('hex')).toBe('9100000000000000')
    expect(sample.hashRgba(pixels(() => [0, 0, 0, 0])).toString('hex')).toBe('8000000000000000')
  })

  it('ART-01 · measures four labelled illustration pairs and unrelated controls', async () => {
    const shapes = [
      '<circle cx="80" cy="60" r="43"/><path d="M16 149L64 56L145 132Z"/>',
      '<path d="M3 50L126 4L100 54L135 145L58 114Z"/><circle cx="175" cy="66" r="46"/>',
      '<rect x="34" y="58" width="164" height="64"/><path d="M75 66L210 128L219 10Z"/>',
      '<path d="M45 10H143L88 77L188 145H94L16 88Z"/><ellipse cx="190" cy="30" rx="30" ry="14"/>',
    ]
    const studies = await Promise.all(shapes.map(async shape => {
      const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="224" height="154">
        <rect width="224" height="154" fill="#f7eac7"/><g fill="#193857">${shape}</g></svg>`)
      return [
        await sample.extractPhash(await sharp(svg).png().toBuffer()),
        await sample.extractPhash(await sharp(svg).resize(160).jpeg({ quality: 80 }).toBuffer()),
      ]
    }))
    const related: number[] = [], unrelated: number[] = []
    studies.forEach(([original], i) => studies.forEach(([, copy], j) => {
      (i === j ? related : unrelated).push(hamming(original, copy))
    }))
    console.log('PROBE_ART01_LABELS', JSON.stringify({ related, unrelated, count: related.length + unrelated.length }))
    expect(Math.max(...related)).toBeLessThanOrEqual(8)
    expect(Math.min(...unrelated)).toBeGreaterThan(8)
  })

  it('keeps the same image and SVG decoder boundaries as thumbnails', async () => {
    await expect(sample.extractPhash(Buffer.from('corrupt'))).rejects.toThrow()
    await expect(sample.extractPhash(Buffer.from('<svg><image href="file:///bogus"/></svg>'))).rejects.toThrow()
  })
})

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect x="16" width="16" height="32" fill="#000000"/></svg>'
const edited = svg.replace('x="16"', 'x="00"')
const fixed = new Date('2026-01-01T00:00:00Z')

describe.runIf(process.platform === 'win32')('H1.1 · F1 publication in the Vault writer', () => {
  let dir: string, root: string, id: string, original: string
  let core: ReturnType<typeof openCoreVault>
  let scheduler: BackgroundScheduler
  let service: ReturnType<typeof createPhashService>
  let release: (() => void) | undefined

  beforeEach(async () => {
    const scratch = resolve('.scratch')
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'phash-'))
    root = join(dir, 'vault')
    core = openCoreVault(root, { method: 'copy' })
    const source = join(dir, 'sample.svg')
    writeFileSync(source, svg)
    const [item] = (await core.importFiles([source])).items
    expect(item.outcome).toBe('imported')
    id = item.assetId!
    original = join(root, item.relPath!)
    utimesSync(original, fixed, fixed)
    await core.reconcile('full')
    scheduler = new BackgroundScheduler(core)
    service = createPhashService(core, scheduler)
  })

  afterEach(() => {
    release?.()
    release = undefined
    vi.restoreAllMocks()
    service?.stop()
    scheduler?.stop()
    core?.close()
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  function rows() {
    return core.db.prepare(`
      SELECT asset_id AS id, content_rev AS rev, algorithm, lower(hex(hash_blob)) AS hash
      FROM asset_phashes ORDER BY algorithm`).all()
  }

  async function idle() {
    await vi.waitFor(() => {
      expect(service.pending).toBe(0)
      expect(scheduler.progress).toEqual({ pending: 0, running: 0 })
    }, { timeout: 5000 })
  }

  it.each(['hidden edit', 'new identity', 'revision', 'unlink', 'trash', 'purge', 'restore', 'session', 'close'])(
    'FS-07/09 rejects %s after decoding and before publication', async change => {
      const gate = new Promise<void>(done => { release = done })
      let decoded = false
      const extract = sample.extractPhash
      vi.spyOn(sample, 'extractPhash').mockImplementationOnce(async input => {
        const result = await extract(input)
        decoded = true
        await gate
        return result
      })
      service.enqueue([{ id, contentRev: 1 }])
      await vi.waitFor(() => expect(decoded).toBe(true), { timeout: 3000 })
      expect(service.pending).toBe(1)
      if (change === 'hidden edit' || change === 'revision' || change === 'new identity') {
        if (change === 'new identity') renameSync(original, join(dir, 'other.svg'))
        writeFileSync(original, change === 'new identity' ? svg : edited)
        utimesSync(original, fixed, fixed)
        if (change === 'revision') expect((await core.reconcile('full')).updatedContent).toBe(1)
      } else if (change === 'unlink') unlinkSync(original)
      else if (change === 'trash' || change === 'restore') {
        core.trashAssets([id])
        if (change === 'restore') {
          service.cancelAssets([id])
          core.restoreAssets([id])
        }
      } else if (change === 'purge') core.db.prepare('DELETE FROM assets WHERE id=?').run(id)
      else if (change === 'session') core.sessionId = randomUUID()
      else {
        service.stop()
        scheduler.stop()
        core.close()
      }
      release!()
      await idle()
      if (change === 'close') core = openCoreVault(root)
      expect(rows()).toEqual([])
      expect(sample.extractPhash).toHaveBeenCalledTimes(1)
      if (change === 'close') {
        scheduler = new BackgroundScheduler(core)
        service = createPhashService(core, scheduler)
        service.enqueue(core.listAllImageAssets())
        await idle()
        expect(rows()).toHaveLength(1)
      }
    },
  )

  it.each(['in-place', 'new version', 'relink'])(
    'keeps versions separate, then invalidates them together on %s', async change => {
      const old = { id, rev: 1, algorithm: 'old', hash: '1122334455667788' }
      core.db.prepare('INSERT INTO asset_phashes VALUES (?,1,?,?)').run(id, old.algorithm, Buffer.from(old.hash, 'hex'))
      const spy = vi.spyOn(sample, 'extractPhash')
      service.enqueue([{ id, contentRev: 1 }])
      await idle()
      service.enqueue([{ id, contentRev: 1 }])
      await idle()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(rows()).toEqual([old, { id, rev: 1, algorithm: PHASH_VERSION, hash: 'c400000000000000' }])

      if (change === 'relink') {
        unlinkSync(original)
        expect((await core.reconcile('full')).markedMissing).toBe(1)
        const path = join(root, 'replacement.svg')
        writeFileSync(path, edited)
        await core.relinkMissingAsset(id, path)
      } else {
        if (change === 'new version') renameSync(original, join(dir, 'other.svg'))
        writeFileSync(original, edited)
        utimesSync(original, fixed, fixed)
        await core.reconcile('full')
        if (change === 'new version') {
          const [conflict] = core.listConflicts()
          expect(conflict.reason).toBe('EXTERNAL_REPLACE')
          await core.resolveConflict(conflict.id, { action: 'new_version', assetId: id, relPath: conflict.paths[0] })
        }
      }
      expect(core.getAssetDetail(id)?.contentRev).toBe(2)
      expect(rows()).toEqual([])
      service.enqueue([{ id, contentRev: 2 }, { id, contentRev: 1 }])
      await idle()
      expect(rows()).toEqual([{ id, rev: 2, algorithm: PHASH_VERSION, hash: '9100000000000000' }])
      core.db.prepare('DELETE FROM assets WHERE id=?').run(id)
      expect(rows()).toEqual([])
    },
  )

  it('counts later pages once, cancels undispatched jobs and continues after a decoder error', async () => {
    const source = join(dir, 'second.svg')
    writeFileSync(source, edited)
    const [second] = (await core.importFiles([source])).items
    expect(second.outcome).toBe('imported')
    const first = { id, contentRev: 1 }
    const next = { id: second.assetId!, contentRev: 1 }
    const missing = Array.from({ length: 32 }, () => ({ id: randomUUID(), contentRev: 1 }))
    const spy = vi.spyOn(sample, 'extractPhash').mockRejectedValueOnce(new Error('decode'))
    service.enqueue([first, ...missing, next])
    service.enqueue([first, next])
    expect(service.pending).toBe(34)
    expect(scheduler.progress.pending).toBe(32)
    service.cancelAssets([missing[31].id])
    expect(service.pending).toBe(33)
    await idle()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(rows()).toEqual([{ id: next.id, rev: 1, algorithm: PHASH_VERSION, hash: '9100000000000000' }])
    spy.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    service.enqueue([first])
    await idle()
    expect(spy).toHaveBeenCalledTimes(4)
    expect(rows()).toHaveLength(2)
  })

  it('leaves v1 and read-only databases untouched', () => {
    const legacy = openCoreVault(join(dir, 'legacy'), { initialSchema: 1 })
    try {
      const old = createPhashService(legacy, new BackgroundScheduler(legacy))
      old.enqueue([{ id, contentRev: 1 }])
      expect(old.pending).toBe(0)
      expect(legacy.db.pragma('user_version', { simple: true })).toBe(1)
    } finally { legacy.close() }
    const snapshot = openReadOnlySnapshotVault(root, core.createSnapshot().fileName)
    try {
      const getAssetForThumb = vi.fn(core.getAssetForThumb)
      const ro = createPhashService({ ...snapshot, getAssetForThumb }, new BackgroundScheduler(snapshot))
      ro.enqueue([{ id, contentRev: 1 }])
      expect(ro.pending).toBe(0)
      expect(getAssetForThumb).not.toHaveBeenCalled()
      expect(snapshot.db.prepare('SELECT count(*) FROM asset_phashes').pluck().get()).toBe(0)
    } finally { snapshot.close() }
  })
})
