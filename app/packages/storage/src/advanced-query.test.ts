import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { hexToOklab, PALETTE_VERSION, type AdvancedNode, type AssetQuery } from '@photo-crow/shared-types'
import { migrations } from './catalog'
import { createQueryEngine } from './query'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const [a, b, c] = [11, 12, 13].map(uuid)
const color = { hex: '#CC0033', tolerance: 0 }

describe('J3 · advanced filters on 0001/0002', () => {
  let db: Database.Database
  beforeEach(() => {
    db = new Database(':memory:')
    for (const migration of migrations) db.exec(migration.sql)
    db.exec('PRAGMA user_version=2; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    db.prepare("INSERT INTO kv_meta VALUES ('paletteVersion', ?)").run(PALETTE_VERSION)
    for (const [i, name] of ['ёж', 'еж', '空 🌿'].entries()) {
      db.prepare('INSERT INTO tags(id,name,name_norm,created_at) VALUES(?,?,?,1)').run(uuid(11 + i), name, name)
    }
    for (const [i, ids] of [[a], [a, b], [a, b, c], [c], []].entries()) {
      const id = uuid(i + 1)
      db.prepare(`INSERT INTO assets
        (id,rel_path,rel_path_raw,rel_path_ci,file_name,ext,media_kind,mime_type,
         file_size,file_mtime_ms,width,height,sha256,rating,notes,added_at,created_at,modified_at)
        VALUES (@id,@name,@name,@name,@name,'png','image','image/png',
          @i,@i-2,@w,10,@hash,@i,@notes,@i,1,1)`).run({
        id, name: i + '.png', i, w: i === 4 ? null : i + 1, hash: 'f'.repeat(64),
        notes: ['', '\t\n\u00a0\u3000', '0', '文字', '🦉'][i],
      })
      for (const tag of ids) db.prepare('INSERT INTO asset_tags(asset_id,tag_id) VALUES(?,?)').run(id, tag)
      if (i) db.prepare(`INSERT INTO asset_sources(id,asset_id,domain,url,added_at)
        VALUES(?,?,'example.org',?,1)`).run(id, id, i === 4 ? '' : 'https://example.org')
      db.prepare('INSERT INTO asset_colors VALUES(?,1,0,?,?,?,?,1)').run(id, color.hex, ...hexToOklab(color.hex))
    }
  })
  afterEach(() => { db.close() })

  function ids(...children: AdvancedNode[]) {
    const page = createQueryEngine(db).queryAssets({ scope: 'all', sort: 'added_asc', advanced: { match: 'all', children } })
    expect(page.total).toBe(page.items.length)
    return page.items.map(row => row.docid)
  }

  it('J3.2 · matches the roadmap example by ID, keeping ё and е distinct and excluding extras for exact', () => {
    const pair: AdvancedNode = { field: 'tag', op: 'any', ids: [a, b] }
    expect(ids(pair)).toEqual([1, 2, 3])
    expect(ids({ ...pair, op: 'all' })).toEqual([2, 3])
    expect(ids({ ...pair, op: 'exact' })).toEqual([2])
    expect(ids(pair, { field: 'tag', op: 'none', ids: [c] })).toEqual([1, 2])
    expect(ids({ field: 'tag', op: 'none', ids: [b] })).toEqual([1, 4, 5])
  })

  it('J3.1 · inclusive byte, pixel and millisecond bounds, zero, negative mtime and unknown width', () => {
    expect(ids({ field: 'fileSize', op: 'range', min: 0, max: 0 })).toEqual([1])
    expect(ids({ field: 'pixels', op: 'range', min: 20, max: 30 })).toEqual([2, 3])
    expect(ids({ field: 'width', op: 'range', min: 0 })).toEqual([1, 2, 3, 4])
    expect(ids({ field: 'height', op: 'range', max: 9 })).toEqual([])
    expect(ids({ field: 'addedAt', op: 'range', max: 0 })).toEqual([1])
    expect(ids({ field: 'modifiedAt', op: 'range', min: -1, max: 0 })).toEqual([2, 3])
  })

  it('J3.1 · ignores blank notes and source, distinguishes rating zero from literal zero and Unicode', () => {
    expect(ids({ field: 'notes', op: 'present' })).toEqual([3, 4, 5])
    expect(ids({ field: 'source', op: 'absent' })).toEqual([1, 5])
    expect(ids({ field: 'tags', op: 'absent' })).toEqual([5])
    expect(ids({ field: 'rating', op: 'absent' })).toEqual([1])
  })

  it('J3.3 · missing or invalid descendants cannot widen OR, even with exclusion and a matching sibling', () => {
    const group: AdvancedNode = { match: 'any', children: [
      { field: 'rating', op: 'present' }, { field: 'tag', op: 'none', ids: [c] },
    ] }
    expect(ids(group)).toEqual([1, 2, 3, 4, 5])
    db.prepare('DELETE FROM tags WHERE id=?').run(c)
    expect(ids(group)).toEqual([])
    expect(() => ids({ match: 'any', children: [group, { field: 'width', op: 'range', min: 3, max: 1 }] }))
      .toThrow('INVALID_QUERY')
  })

  it('J3.3 · preserves all six J2 filters, G1 order and exact counts across cursors and FTS', () => {
    const engine = createQueryEngine(db)
    const q: AssetQuery = {
      scope: 'all', format: 'png', orientation: 'portrait', ratingFilter: '1+', tagIds: [a], domain: 'example.org', color,
      advanced: { match: 'all', children: [{ match: 'any', children: [
        { field: 'notes', op: 'present' }, { field: 'tag', op: 'exact', ids: [a, b] },
      ] }] },
    }
    const first = engine.queryAssets(q, null, 1)
    expect(first.total).toBe(2)
    expect(first.items[0].docid).toBe(3)
    const next = engine.queryAssets(q, first.nextCursor, 1)
    expect(next.total).toBe(2)
    expect(next.items[0].docid).toBe(2)
    expect(next.nextCursor).toBeNull()
    expect(engine.queryAssets({ ...q, search: 'ёж' }).total).toBe(2)
    expect(engine.queryAssets({ ...q, advanced: { match: 'all', children: [{ field: 'notes', op: 'present' }] } })
      .items.map(row => row.docid)).toEqual([3])
  })
})
