import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { hexToOklab, PALETTE_VERSION, type AssetQuery, type AssetQueryCursor } from '@photo-crow/shared-types'
import { migrations } from './catalog'
import { createQueryEngine } from './query'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const color = { hex: '#457CA4', tolerance: 0 }
const random = (seed: number): AssetQuery => ({ scope: 'all', discovery: { kind: 'random', seed } })

describe('T1 · discovery across cursor pages', () => {
  let db: Database.Database
  beforeEach(() => {
    db = new Database(':memory:')
    for (const migration of migrations) db.exec(migration.sql)
    db.exec('PRAGMA user_version=2; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    db.prepare("INSERT INTO kv_meta VALUES ('paletteVersion', ?)").run(PALETTE_VERSION)
    const insert = db.prepare(`INSERT INTO assets
      (id,rel_path,rel_path_raw,rel_path_ci,file_name,ext,media_kind,mime_type,
       file_size,file_mtime_ms,width,height,sha256,rating,added_at,created_at,modified_at)
      VALUES (@id,@name,@name,@name,@name,'png','image','image/png',
        1,1,@width,10,@hash,@rating,1,1,1)`)
    const swatch = db.prepare('INSERT INTO asset_colors VALUES(?,1,0,?,?,?,?,1)')
    for (let n = 1; n <= 103; n++) {
      insert.run({ id: uuid(n), name: n + '.png', width: n, hash: 'a'.repeat(64), rating: n % 2 })
      if (n % 3) swatch.run(uuid(n), color.hex, ...hexToOklab(color.hex))
    }
    db.pragma('query_only = ON')
  })
  afterEach(() => { db.close() })

  function all(query: AssetQuery, size: number) {
    const { queryAssets } = createQueryEngine(db)
    const ids: number[] = []
    let cursor: AssetQueryCursor | null = null
    let total: number | undefined
    do {
      const page = queryAssets(query, cursor, size)
      total ??= page.total
      expect(page.total).toBe(total)
      ids.push(...page.items.map(item => item.docid))
      expect(ids.length).toBeLessThanOrEqual(total)
      cursor = page.nextCursor
      if (cursor) expect(page.items).toHaveLength(size)
    } while (cursor)
    expect(new Set(ids).size).toBe(total)
    return ids
  }

  it('T1.2 · shuffles all matches, independently of page size, retaining filters and seed zero', () => {
    const order = all(random(0), 7)
    expect(order).toHaveLength(103)
    expect(all(random(0), 500)).toEqual(order)
    expect(all(random(0xffffffff), 11)).not.toEqual(order)
    expect(all({ ...random(0), ratingFilter: '1+', sort: 'rating_desc',
      advanced: { match: 'all', children: [{ field: 'width', op: 'range', max: 41 }] },
    }, 1)).toEqual(order.filter(n => n % 2 && n <= 41))
  })

  it('T1.2 · shuffles the entire palette result before slicing ranked pages', () => {
    const order = all(random(42), 13)
    expect(all({ ...random(42), color }, 5)).toEqual(order.filter(n => n % 3))
  })

  it('T1.2 · refuses malformed seeds and a cursor from another shuffle', () => {
    const { queryAssets } = createQueryEngine(db)
    const cursor = queryAssets(random(0), null, 2).nextCursor!
    expect(cursor).toMatchObject({ sort: 'added_desc', seed: 0, shuffleKey: expect.any(Number) })
    expect(() => queryAssets(random(1), cursor)).toThrow('INVALID_QUERY')
    expect(() => queryAssets(random(0), { ...cursor, shuffleKey: undefined })).toThrow('INVALID_QUERY')
    for (const bad of [-1, 0.1, 2 ** 32]) expect(() => queryAssets(random(bad))).toThrow('INVALID_QUERY')
  })

  it('T1.3 · subtracts recently viewed IDs from counts and pages without changing color order', () => {
    const base: AssetQuery = { scope: 'all', color }
    const order = all(base, 500)
    const discovery = { kind: 'old', before: 1 } as const
    const { queryAssets } = createQueryEngine(db)
    expect(() => queryAssets({ ...base, discovery })).toThrow('INVALID_QUERY')
    expect(all({ ...base, discovery: { ...discovery, recentIds: [] } }, 7)).toEqual(order)
    expect(all({ ...base, discovery: { ...discovery, recentIds: [uuid(1), uuid(2), uuid(105)] } }, 7))
      .toEqual(order.filter(n => n > 2))
  })
})
