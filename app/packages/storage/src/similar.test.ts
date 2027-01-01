import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { openCoreVault } from './vault'
import { openVault } from './index'
import { PHASH_VERSION } from './phash'
import { createMergeService } from './merge'
import { createSimilarSearch } from './similar'

it.runIf(process.platform === 'win32')('H1.3 · resumes only the current search and reads snapshot-local pairs', async () => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const dir = mkdtempSync(join(scratch, 'similar-')), root = join(dir, 'vault')
  const v = openCoreVault(root, { method: 'copy' })
  try {
    const files = Array.from({ length: 10 }, (_, i) => {
      const file = join(dir, i + '.svg')
      writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="${20 + i}"><circle r="2"/></svg>`)
      return file
    })
    const items = (await v.importFiles(files)).items
    const put = v.db.prepare('INSERT INTO asset_phashes VALUES(?,?,?,?)')
    for (const [i, item] of items.entries()) {
      put.run(item.assetId, 1, 'older', Buffer.alloc(8))
      put.run(item.assetId, i === 9 ? 2 : 1, PHASH_VERSION, Buffer.alloc(8))
    }
    let pending = 3
    const search = createSimilarSearch(v, () => pending)
    const session = v.sessionId
    expect(search.similarPage(session, 8, null).pending).toBe(3)
    pending = 0
    const first = search.similarPage(session, 8, null)
    expect(first).toMatchObject({ total: 9, skipped: 1 })
    expect(first.pairs).toHaveLength(24)
    const cursor = first.cursor!
    expect(() => search.similarPage(randomUUID(), 8, cursor)).toThrow()
    expect(() => search.similarPage(session, 1, cursor)).toThrow()
    const second = search.similarPage(session, 8, cursor)
    expect(second.cursor).toBeNull()
    expect(new Set([...first.pairs, ...second.pairs].map(p => p.left.id + p.right.id)).size).toBe(36)
    expect(() => search.similarPage(session, 8, cursor)).toThrow()
    const fresh = search.similarPage(session, 0, null)
    search.cancelSimilar(session, fresh.cursor!)
    expect(() => search.similarPage(session, 0, fresh.cursor!)).toThrow()
    const pair = first.pairs[0]
    const snap = v.createSnapshot()
    v.trashAssets([pair.left.id])
    expect(() => createMergeService(v).inspectSimilar(session, pair)).toThrow()
    const ro = openVault(root, { readOnlySnapshot: snap.fileName })
    try {
      const page = ro.similarPage(ro.sessionId, 8, null)
      expect(page.pairs).toEqual(first.pairs)
      expect(ro.inspectSimilar(ro.sessionId, pair).left.id).toBe(pair.left.id)
      expect(() => ro.inspectSimilar(session, pair)).toThrow()
    } finally { ro.close() }
  } finally {
    v.close()
    rmSync(dir, { recursive: true, maxRetries: 5 })
  }
})
