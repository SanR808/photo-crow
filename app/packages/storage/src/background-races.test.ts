import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThumbProgress } from '@photo-crow/shared-types'
import { openVault, thumbRelPath, type VaultHandle } from './index'
import * as media from './media-probe'

const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#ff0000"/></svg>'
const revised = drawing.replace('ff0000', '00ff00')
const fixedTime = new Date('2026-01-01T00:00:00Z')

describe.runIf(process.platform === 'win32')('F1 · publication after asynchronous decode', () => {
  let dir: string, root: string, id: string, original: string
  let vault: VaultHandle
  let release: () => void
  let run: Promise<ThumbProgress>
  let paths: string[]
  let progress: ThumbProgress[]

  function checkNoPublication() {
    expect(paths.filter(existsSync)).toEqual([])
    const tmp = join(root, '.photocrow/thumbs/.tmp')
    if (existsSync(tmp)) expect(readdirSync(tmp)).toEqual([])
  }

  beforeEach(async () => {
    const scratch = resolve(import.meta.dirname, '../../../.scratch')
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'background-'))
    root = join(dir, 'vault')
    progress = []
    vault = openVault(root, {
      method: 'copy',
      onEvent(event) { if (event.type === 'thumb:progress') progress.push(event.progress) },
    })
    const source = join(dir, 'a.svg')
    writeFileSync(source, drawing)
    const [item] = (await vault.importFiles([source])).items
    expect(item.outcome).toBe('imported')
    id = item.assetId!
    original = join(root, item.relPath!)
    paths = []
    for (const size of ['sm', 'md'] as const) {
      const grant = await vault.authorizeThumb(vault.sessionId, id, 1, size, vault.snapshot().thumbRecipe)
      paths.push(join(root, grant.rel))
    }
    // Make exact NTFS mtime restoration possible for the hidden replacement.
    utimesSync(original, fixedTime, fixedTime)
    expect((await vault.reconcile('full')).updatedContent).toBe(0)
    for (const path of paths) unlinkSync(path)

    // Hold real WebP bytes after both decoders finish, before either can publish.
    const gate = new Promise<void>(resolve => { release = resolve })
    const decode = media.withDecodeBudget
    let decoded = 0
    const spy = vi.spyOn(media, 'withDecodeBudget').mockImplementation(async (bytes, work) => {
      const result = await decode(bytes, work)
      // F1 also decodes raw palette and pHash pixels. Hold only the two
      // completed WebP encodes whose publication this test interrupts.
      if (result && typeof result === 'object' && 'buffer' in result && Buffer.isBuffer(result.buffer) &&
          result.buffer.toString('ascii', 8, 12) === 'WEBP') {
        decoded++
        await gate
      }
      return result
    })
    run = vault.regenerateThumbnails()
    await vi.waitFor(() => expect(decoded).toBe(2), { timeout: 2500 })
    spy.mockRestore()
    checkNoPublication()
  })

  afterEach(() => {
    release?.()
    vi.restoreAllMocks()
    vault?.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  it.each(['hidden edit', 'replacement', 'new revision', 'delete', 'trash'])('FS-07/09 rejects %s before rename', async change => {
    if (change === 'delete') unlinkSync(original)
    else if (change === 'trash') vault.trashAssets([id])
    else {
      const before = statSync(original, { bigint: true })
      if (change === 'replacement') renameSync(original, join(dir, 'parked.svg'))
      writeFileSync(original, revised)
      utimesSync(original, fixedTime, fixedTime)
      const after = statSync(original, { bigint: true })
      expect(after.ino === before.ino).toBe(change !== 'replacement')
      expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs])
      if (change === 'new revision') expect((await vault.reconcile('full')).updatedContent).toBe(1)
    }
    release()
    await expect(run).resolves.toMatchObject({ phase: 'done', total: 2, done: 0 })
    checkNoPublication()
    await expect(vault.authorizeThumb(vault.sessionId, id, 1, 'sm', vault.snapshot().thumbRecipe)).rejects.toThrow()
    checkNoPublication()
    if (change === 'hidden edit') expect((await vault.reconcile('full')).updatedContent).toBe(1)
    if (change === 'trash') vault.restoreAssets([id])
    if (change !== 'delete' && change !== 'replacement') {
      const rev = change === 'trash' ? 1 : 2
      const grant = await vault.authorizeThumb(vault.sessionId, id, rev, 'sm', vault.snapshot().thumbRecipe)
      expect(grant.rel).toBe(thumbRelPath(id, rev, 'sm'))
      expect(readFileSync(original, 'utf8')).toBe(rev === 1 ? drawing : revised)
    }
  })

  it('FS-07 never resumes a revoked generation on immediate trash and restore', async () => {
    vault.trashAssets([id])
    vault.restoreAssets([id])
    release()
    await expect(run).resolves.toMatchObject({ phase: 'done', total: 2, done: 0 })
    await setImmediate()
    checkNoPublication()
    await expect(vault.authorizeThumb(vault.sessionId, id, 1, 'sm', vault.snapshot().thumbRecipe))
      .resolves.toMatchObject({ kind: 'thumb' })
  })

  it('F1.2 cancels a running generation during import and retries without blocking either queue', async () => {
    const source = join(dir, 'b.svg')
    writeFileSync(source, revised)
    const importing = vault.importFiles([source])
    const retry = vault.regenerateThumbnails()
    const cancelled = await run
    expect(cancelled).toMatchObject({ phase: 'done', total: 2, done: 0, failed: 0, cancelled: 2 })
    const imported = await importing
    expect(imported.imported).toBe(1)
    release()
    const next = await retry
    expect(next).toMatchObject({ generation: cancelled.generation + 1, total: 2, done: 2, failed: 0 })
    expect(progress.filter(p => p.generation === next.generation).map(p => p.done)).toEqual([0, 1, 2])
    const other = imported.items[0].assetId!
    await expect(vault.authorizeThumb(vault.sessionId, other, 1, 'sm', vault.snapshot().thumbRecipe))
      .resolves.toMatchObject({ kind: 'thumb' })
    expect(readFileSync(original, 'utf8')).toBe(drawing)
  })

  it('FS-07 drops work on switch and recreates missing files after reopening without an explicit request', async () => {
    const previous = vault.sessionId
    vault.close()
    vault = openVault(join(dir, 'other'))
    release()
    await expect(run).resolves.toMatchObject({ phase: 'done', done: 0, cancelled: 2 })
    await setImmediate()
    checkNoPublication()
    expect(vault.getAssetDetail(id)).toBeNull()
    vault.close()
    vault = openVault(root, { allowCreate: false })
    expect(vault.sessionId).not.toBe(previous)
    await vi.waitFor(() => expect(paths.every(existsSync)).toBe(true))
    await expect(vault.authorizeThumb(previous, id, 1, 'sm', vault.snapshot().thumbRecipe)).rejects.toThrow()
    expect(readFileSync(original, 'utf8')).toBe(drawing)
  })
})
