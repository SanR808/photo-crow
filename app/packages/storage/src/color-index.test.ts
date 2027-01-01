import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { compileSavedQuery, hexToOklab, PALETTE_VERSION, toSavedQuery, type AssetQuery } from '@photo-crow/shared-types'
import { migrations, schemaHash } from './catalog'
import { findColorIds } from './color-index'
import { createQueryEngine } from './query'
import { createSmartFolderRepo } from './smart-folders'

const uid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const color = { hex: '#CC0033', tolerance: 0.05 }
const red: AssetQuery = { scope: 'all', color }
const tagId = uid(10)

describe('G1.3 · OKLab palette index and catalog', () => {
  let db: Database.Database
  function swatch(n: number, hex: string, weight: number, rank = 0) {
    db.prepare('INSERT INTO asset_colors VALUES(?,1,?,?,?,?,?,?)')
      .run(uid(n), rank, hex, ...hexToOklab(hex), weight)
  }
  function ids(query = red) {
    return createQueryEngine(db).queryAssets(query).items.map(item => item.id)
  }

  beforeEach(() => {
    db = new Database(':memory:')
    for (const migration of migrations) db.exec(migration.sql)
    db.exec('PRAGMA user_version=2; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    db.prepare("INSERT INTO kv_meta VALUES ('paletteVersion', ?)").run(PALETTE_VERSION)
    db.prepare("INSERT INTO tags(id, name, name_norm, created_at) VALUES(?, 'red', 'red', 1)").run(tagId)
    for (let i = 1; i <= 5; i++) {
      const id = uid(i)
      db.prepare(`INSERT INTO assets
        (id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
         file_size, file_mtime_ms, width, height, sha256, rating, added_at, created_at, modified_at)
         VALUES (@id,@name,@name,@name,@name,'png','image','image/png',1,1,100,200,@hash,@i,1,1,1)`)
        .run({ id, name: i + '.png', hash: 'f'.repeat(64), i })
      db.prepare("INSERT INTO asset_sources (id, asset_id, domain, url, added_at) VALUES(?,?,'example.org','https://example.org',1)")
        .run(id, id)
      if (i !== 3) db.prepare('INSERT INTO asset_tags(asset_id, tag_id) VALUES(?,?)').run(id, tagId)
    }
    swatch(1, color.hex, 0.2)
    swatch(1, '#000000', 0.8, 1)
    swatch(2, '#CC0034', 1)
    swatch(3, color.hex, 1)
    swatch(4, '#0011EE', 1)
    swatch(5, color.hex, 1)
  })
  afterEach(() => { db.close() })

  it('uses the best swatch once, exact distance before weight, inclusive radius, and stable keyset pagination', () => {
    const engine = createQueryEngine(db)
    const order = [5, 3, 1, 2].map(uid)
    expect(ids()).toEqual(order)
    expect(ids({ ...red, color: { ...color, tolerance: 0 } })).toEqual(order.slice(0, 3))
    const first = engine.queryAssets(red, null, 2)
    expect(first).toMatchObject({ effectiveSort: 'relevance', total: 4 })
    expect(first.items.map(i => i.id)).toEqual(order.slice(0, 2))
    db.prepare('DELETE FROM assets WHERE id=?').run(uid(3))
    const rest = engine.queryAssets(red, first.nextCursor, 2)
    expect(rest.items.map(i => i.id)).toEqual(order.slice(2))
    expect(rest.nextCursor).toBeNull()
    expect(rest.total).toBe(3)
    expect(ids({ ...red, sort: 'name_asc' })).toEqual([1, 2, 5].map(uid))
    expect(ids({ ...red, search: 'red' })).toEqual([5, 2, 1].map(uid))
  })

  it('compiles all six conditions from a saved folder by ID after reopening a read-only snapshot', () => {
    const query: AssetQuery = { ...red, orientation: 'portrait', domain: 'example.org',
      format: 'png', ratingFilter: '2+', tagIds: [tagId] }
    const folder = createSmartFolderRepo(db).createSmartFolder('Red', toSavedQuery(query))
    const snapshot = new Database(db.serialize(), { readonly: true })
    try {
      snapshot.pragma('query_only=ON')
      const before = snapshot.serialize()
      const saved = createSmartFolderRepo(snapshot).getSmartFolder(folder.id)
      expect(saved.query.conditions).toHaveLength(6)
      const result = compileSavedQuery(saved.query)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const engine = createQueryEngine(snapshot)
      const first = engine.queryAssets(result.assetQuery, null, 1)
      expect(first.total).toBe(2)
      expect(first.items[0].id).toBe(uid(5))
      expect(engine.queryAssets(result.assetQuery, first.nextCursor, 1).items[0].id).toBe(uid(2))
      expect(snapshot.prepare('SELECT count(*) FROM sqlite_temp_schema').pluck().get()).toBe(0)
      expect(snapshot.serialize().equals(before)).toBe(true)
    } finally {
      snapshot.close()
    }
    for (const patch of [{ format: 'jpg' }, { domain: 'other.org' }, { orientation: 'square' as const },
      { tagIds: [uid(11)] }, { color: { ...color, hex: '#00FF00' } }]) {
      expect(ids({ ...query, ...patch })).toEqual([])
    }
  })

  it('tracks replacement, trash, restore, missing, regeneration and rollback without changing the pinned schema', () => {
    const schema = schemaHash(db)
    expect(ids()).toHaveLength(4)
    db.prepare('UPDATE assets SET content_rev=2 WHERE id=?').run(uid(1))
    db.prepare("UPDATE assets SET status='missing' WHERE id=?").run(uid(2))
    db.prepare(`UPDATE assets SET is_trashed=1, trashed_at=1, trash_sha256=sha256, trash_snapshot_json='{}'
      WHERE id=?`).run(uid(3))
    expect(ids()).toEqual([uid(5)])
    expect(ids({ ...red, scope: 'trash' })).toEqual([])
    db.prepare('UPDATE asset_colors SET content_rev=2 WHERE asset_id=?').run(uid(1))
    db.prepare("UPDATE assets SET status='ok' WHERE id=?").run(uid(2))
    db.prepare(`UPDATE assets SET is_trashed=0, trashed_at=NULL, trash_sha256=NULL, trash_snapshot_json=NULL
      WHERE id=?`).run(uid(3))
    expect(ids()).toEqual([5, 3, 1, 2].map(uid))
    db.exec('BEGIN; DELETE FROM asset_colors')
    expect(ids()).toEqual([])
    db.exec('ROLLBACK')
    expect(ids()).toEqual([5, 3, 1, 2].map(uid))
    db.exec('DELETE FROM asset_colors')
    expect(ids()).toEqual([])
    swatch(2, color.hex, 1)
    expect(ids()).toEqual([uid(2)])
    expect(schemaHash(db)).toBe(schema)
  })

  it('fails closed for invalid input, a different algorithm, or a v1 catalog', () => {
    expect(ids()).toHaveLength(4)
    expect(() => ids({ ...red, color: { hex: '#GGFF00', tolerance: 0.05 } })).toThrow('INVALID_QUERY')
    db.exec("UPDATE kv_meta SET value='future' WHERE key='paletteVersion'")
    expect(ids()).toEqual([])
    const legacy = new Database(':memory:')
    try {
      legacy.exec(migrations[0].sql)
      legacy.pragma('user_version=1')
      expect(findColorIds(legacy, color)).toEqual([])
    } finally {
      legacy.close()
    }
  })

  it('matches an independent full sort for broad radii, equal scores and all three cursor keys', () => {
    db.exec('DELETE FROM assets')
    const add = db.prepare(`INSERT INTO assets
      (id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
       file_size, file_mtime_ms, sha256, added_at, created_at, modified_at)
      VALUES (@id,@id,@id,@id,@id,'png','image','image/png',1,1,@hash,@date,1,1)`)
    const insert = db.prepare("INSERT INTO asset_colors VALUES(?,1,0,'#000000',?,?,?,?)")
    const expected: { id: string; date: number; n: number; distance: number; weight: number }[] = []
    db.transaction(() => {
      for (let n = 1; n <= 6000; n++) {
        const id = uid(n)
        const date = n % 11
        const distance = ((n * 919) % 301) / 1000
        const weight = (1 + n % 7) / 7
        add.run({ id, hash: 'f'.repeat(64), date })
        insert.run(id, distance, 0, 0, weight)
        expected.push({ id, n, date, distance, weight })
      }
    })()
    expected.sort((x, y) => x.distance - y.distance || y.weight - x.weight || y.date - x.date || y.n - x.n)
    const hits = findColorIds(db, { hex: '#000000', tolerance: 0.3 })
    expect(hits.map(item => item.id)).toEqual(expected.map(item => item.id))
  })
})

if (process.env.PHOTO_CROW_P03 === '1') {
  it('P03 · 100k × 6, three warm series of 120 prepared queries', async () => {
    const { measureP03 } = await import('./color-index.p03')
    const result = measureP03()
    console.log('P03_RESULT ' + JSON.stringify(result))
    expect(result.swatches).toBe(600_000)
    for (const series of result.series) {
      expect(series.samples.some(sample => sample.hits === 0)).toBe(true)
      expect(series.samples.some(sample => sample.hits > 20_000)).toBe(true)
      expect(series.p95).toBeLessThan(30)
    }
  }, 180_000)
}
