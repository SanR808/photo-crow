import Database from 'better-sqlite3'
import { cpus, release, totalmem } from 'node:os'
import { performance } from 'node:perf_hooks'
import { hexToOklab, PALETTE_VERSION } from '@photo-crow/shared-types'
import { migrations } from './catalog'
import { findColorIds } from './color-index'
import { createQueryEngine } from './query'

const id = (n: number) => '00000000-0000-4000-8000-' + n.toString().padStart(12, '0')
const ms = (elapsed: number) => Number(elapsed.toFixed(4))
const seed = 0x50c03
const count = 100_000

// Launched explicitly by color-index.test.ts in an otherwise idle worker.
// Measure the same function the catalog consumes, down to materialized UUIDs.
// Keep cold build, a complete first-page query and synthetic seeding separate.
export function measureP03() {
  let state = seed
  function hex() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return '#' + (state >>> 8).toString(16).padStart(6, '0').toUpperCase()
  }
  const db = new Database(':memory:')
  try {
    for (const migration of migrations) db.exec(migration.sql)
    db.pragma('user_version = 2')
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    db.prepare("INSERT INTO kv_meta VALUES ('paletteVersion', ?)").run(PALETTE_VERSION)
    const asset = db.prepare(`INSERT INTO assets
      (id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
       file_size, file_mtime_ms, width, height, sha256, rating, added_at, created_at, modified_at)
       VALUES (@id,@name,@name,@name,@name,'png','image','image/png',8192,1,
               @w,1024,@sha,@rating,@n,@n,@n)`)
    const tag = db.prepare('INSERT INTO tags(id,name,name_norm,created_at) VALUES(?,?,?,1)')
    const folder = db.prepare('INSERT INTO folders(id,name,created_at) VALUES(?,?,1)')
    const link = db.prepare('INSERT INTO asset_tags(asset_id, tag_id) VALUES(?,?)')
    const member = db.prepare('INSERT INTO asset_folders VALUES(?,?,1)')
    const source = db.prepare(`INSERT INTO asset_sources (id,asset_id,url,domain,added_at)
      VALUES (?,?,?,'example.org',1)`)
    const insert = db.prepare('INSERT INTO asset_colors VALUES(?,1,?,?,?,?,?,?)')
    const startSeed = performance.now()
    db.transaction(() => {
      for (let i = 0; i < 500; i++) {
        tag.run(id(i), 'tag' + i, 'tag' + i)
        if (i < 100) folder.run(id(i), 'folder' + i)
      }
      for (let n = 1; n <= count; n++) {
        const uuid = id(n)
        asset.run({ id: uuid, name: n + '.png', w: n % 2 ? 768 : 1536, n,
          sha: n.toString(16).padStart(64, '0'), rating: n % 6 })
        link.run(uuid, id(n % 500))
        link.run(uuid, id((n + 23) % 500))
        member.run(uuid, id(n % 100))
        if (!(n % 2)) source.run(uuid, uuid, 'https://example.org/' + n)
        for (let rank = 0; rank < 6; rank++) {
          // Include a recurring neutral swatch, with varying weights and many ties.
          const rgb = n % 5 === 0 && rank === n % 6 ? '#808080' : hex()
          insert.run(uuid, rank, rgb, ...hexToOklab(rgb), (6 - rank) / 21)
        }
      }
    })()
    const seedMs = ms(performance.now() - startSeed)
    const queries = Array.from({ length: 120 }, (_, i) => ({
      hex: i % 20 === 1 ? '#808080' : hex(),
      tolerance: [0, 0.05, 0.02, 0.05, 0.1, 0.05, 0.01, 0.05, 0.15, 0.05,
        0, 0.05, 0.02, 0.05, 0.1, 0.05, 0.01, 0.05, 0.3, 0.05][i % 20],
    }))
    const startCold = performance.now()
    findColorIds(db, queries[1])
    const coldMs = ms(performance.now() - startCold)
    const engine = createQueryEngine(db)
    for (let i = 0; i < 20; i++) findColorIds(db, queries[i])
    const series = [0, 1, 2].map(run => {
      const samples = queries.map((_, i) => {
        const color = queries[(i + run * 37) % queries.length]
        const start = performance.now()
        const ids = findColorIds(db, color).map(hit => hit.id)
        return { ...color, ms: ms(performance.now() - start), hits: ids.length, first: ids[0] ?? null }
      })
      const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b)
      const percentile = (q: number) => sorted[Math.ceil(q * sorted.length) - 1]
      return { run: run + 1, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1), samples }
    })
    const pages = queries.slice(0, 20).map((color, i) => {
      const start = performance.now()
      const page = engine.queryAssets({ scope: 'all', color })
      const elapsed = ms(performance.now() - start)
      const sample = series[0].samples[i]
      if (page.total !== sample.hits || (page.items[0]?.id ?? null) !== sample.first) {
        throw new Error('P03 index / page mismatch')
      }
      return { ...color, ms: elapsed, total: page.total }
    })
    return {
      seed, count, swatches: db.prepare('SELECT count(*) FROM asset_colors').pluck().get(),
      cpu: cpus()[0].model, ram: totalmem(), os: process.platform + '-' + release(),
      node: process.version, sqlite: db.prepare('SELECT sqlite_version()').pluck().get(),
      seedMs, coldMs, series, pages,
    }
  } finally {
    db.close()
  }
}
