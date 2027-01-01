import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DragGrant } from '@photo-crow/shared-types'
import { DragGrants } from './drag-grants'

describe('ADR-12 · prepared original files', () => {
  const session = randomUUID()
  const items = [1, 2].map(contentRev => ({ id: randomUUID(), contentRev }))
  let root: string
  let drag: DragGrants
  let grants: DragGrant[]

  beforeEach(() => {
    mkdirSync(resolve('.scratch'), { recursive: true })
    root = mkdtempSync(resolve('.scratch/drag-'))
    drag = new DragGrants(root)
    grants = items.map(item => {
      const rel = item.id + '.png'
      const file = join(root, rel)
      writeFileSync(file, 'sample')
      const st = statSync(file, { bigint: true })
      return {
        ...item, kind: 'drag', session, rel, file, dev: String(st.dev), ino: String(st.ino),
        size: Number(st.size), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs),
      }
    })
  })

  afterEach(() => rmSync(root, { recursive: true, maxRetries: 5 }))

  it('returns every path synchronously in selection order and revokes on reset', async () => {
    const request = vi.fn(async () => grants)
    expect(drag.files(session, items)).toBeNull()
    expect(await drag.prepare(session, items, request)).toBe(true)
    expect(drag.files(session, items)).toEqual(grants.map(g => g.file))
    expect(await drag.prepare(session, [], request)).toBe(false)
    expect(drag.files(session, items)).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('ignores late grants and refuses wrong order, revision, session and partial replies', async () => {
    let finish!: (reply: DragGrant[]) => void
    const late = drag.prepare(session, items, () => new Promise(resolve => { finish = resolve }))
    drag.reset()
    finish(grants)
    expect(await late).toBe(false)
    expect(drag.files(session, items)).toBeNull()
    expect(await drag.prepare(session, items, async () => grants.slice(0, 1))).toBe(false)
    expect(await drag.prepare(session, items, async () => [...grants].reverse())).toBe(false)
    await drag.prepare(session, items, async () => grants)
    expect(drag.files(session, [items[0], { ...items[1], contentRev: 3 }])).toBeNull()
    expect(drag.files(session, items)).toBeNull()
    await drag.prepare(session, items, async () => grants)
    expect(drag.files(randomUUID(), items)).toBeNull()
  })

  it.each(['replace', 'modify', 'escape', 'private'])('rejects the whole drag on %s', async action => {
    const g = grants[1]
    if (action === 'escape') g.rel = '../outside.png'
    if (action === 'private') g.rel = '.PhotoCrow/staging/part'
    await drag.prepare(session, items, async () => grants)
    if (action === 'replace') {
      renameSync(g.file, g.file + '.old')
      writeFileSync(g.file, 'sample')
    }
    if (action === 'modify') {
      writeFileSync(g.file, 'edited')
      utimesSync(g.file, 100, 100)
    }
    expect(drag.files(session, items)).toBeNull()
  })

  it('resolves against a dynamic root provider', async () => {
    const otherRoot = mkdtempSync(resolve('.scratch/drag-dyn-'))
    try {
      let currentRoot = root
      const dynamicDrag = new DragGrants(() => currentRoot)
      expect(await dynamicDrag.prepare(session, items, async () => grants)).toBe(true)
      expect(dynamicDrag.files(session, items)).toEqual(grants.map(g => g.file))

      currentRoot = otherRoot
      // Grants bound to the previous root must fail when the root changes.
      expect(dynamicDrag.files(session, items)).toBeNull()
    } finally {
      rmSync(otherRoot, { recursive: true, maxRetries: 5 })
    }
  })
})
