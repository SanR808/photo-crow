import type Database from 'better-sqlite3'
import { hexToOklab, normalizeColorFilter, PALETTE_VERSION, type ColorFilter } from '@photo-crow/shared-types'

type Card = { id: string; docid: number; addedAt: number }
type Hit = Card & { score: number }
type Swatch = [string, number, number, number, number, number, number, number]

function byRelevance(x: Hit, y: Hit) {
  return x.score - y.score || y.addedAt - x.addedAt || y.docid - x.docid
}

function rankHits(hits: Hit[]) {
  if (hits.length < 4096) return hits.sort(byRelevance)

  // Broad radii can match the entire catalog. The largest legal score
  // (ΔE 0.3, weight 0) is < 2^45. Stable counting passes over three
  // 15-bit digits avoid comparing every pair of scores in a merge sort.
  const radix = 1 << 15
  const counts = new Uint32Array(radix)
  let target = new Array<Hit>(hits.length)
  for (const scale of [1, radix, radix * radix]) {
    counts.fill(0)
    for (const hit of hits) counts[(hit.score / scale) & (radix - 1)]++
    let offset = 0
    for (let digit = 0; digit < radix; digit++) {
      const n = counts[digit]
      counts[digit] = offset
      offset += n
    }
    for (const hit of hits) target[counts[(hit.score / scale) & (radix - 1)]++] = hit
    const source = hits
    hits = target
    target = source
  }

  // Preserve the SQL cursor's secondary keys even for identical swatches.
  for (let i = 0; i < hits.length;) {
    let end = i + 1
    while (end < hits.length && hits[end].score === hits[i].score) end++
    if (end > i + 1) {
      const tied = hits.slice(i, end).sort(byRelevance)
      for (let j = i; j < end; j++) hits[j] = tied[j - i]
    }
    i = end
  }
  return hits
}

// One packed block of six OKLab + weight tuples per card. Never narrow to
// Float32: a zero radius must still match the exact HEX that produced the row.
const stride = 6 * 4

class PaletteIndex {
  private cards: Card[] = []
  private slots = new Map<string, number>()
  private samples = new Float64Array(0)

  load(rows: Iterable<Swatch>) {
    for (const [id, docid, addedAt, rank, l, a, b, weight] of rows) {
      if (!Number.isInteger(rank) || rank < 0 || rank > 5 || !(weight > 0)) continue
      let slot = this.slots.get(id)
      if (slot === undefined) {
        slot = this.cards.length
        if (slot * stride === this.samples.length) {
          const next = new Float64Array(Math.max(1024, slot * 2) * stride)
          next.set(this.samples)
          this.samples = next
        }
        this.cards.push({ id, docid, addedAt })
        this.slots.set(id, slot)
      }
      const i = slot * stride + rank * 4
      this.samples[i] = l
      this.samples[i + 1] = a
      this.samples[i + 2] = b
      this.samples[i + 3] = weight
    }
  }

  remove(id: string) {
    const slot = this.slots.get(id)
    if (slot === undefined) return
    this.slots.delete(id)
    const last = this.cards.pop()!
    const end = this.cards.length * stride
    if (last.id !== id) {
      this.slots.set(last.id, slot)
      this.cards[slot] = last
      this.samples.copyWithin(slot * stride, end, end + stride)
    }
    this.samples.fill(0, end, end + stride)
  }

  find({ hex, tolerance }: ColorFilter): Hit[] {
    const [l, a, b] = hexToOklab(hex)
    const hits: Hit[] = []
    const s = this.samples
    for (let slot = 0; slot < this.cards.length; slot++) {
      let best = Infinity
      const end = (slot + 1) * stride
      for (let i = end - stride; i < end; i += 4) {
        const weight = s[i + 3]
        if (!weight) continue
        const dl = s[i] - l
        if (Math.abs(dl) > tolerance) continue
        const da = s[i + 1] - a
        const db = s[i + 2] - b
        const distance = Math.sqrt(dl * dl + da * da + db * db)
        if (distance <= tolerance) {
          // Check the exact radius first. A stable integer key fits the existing
          // relevance cursor and keeps weight subordinate to distance.
          const score = Math.round(distance * 1e8) * 1_000_001 + Math.round((1 - weight) * 1e6)
          if (score < best) best = score
        }
      }
      if (best !== Infinity) {
        const { id, docid, addedAt } = this.cards[slot]
        hits.push({ id, docid, addedAt, score: best })
      }
    }
    return rankHits(hits)
  }
}

const rows = `
  SELECT a.id, a.docid, a.added_at, c.rank, c.ok_l, c.ok_a, c.ok_b, c.weight
  FROM assets a JOIN asset_colors c ON c.asset_id = a.id AND c.content_rev = a.content_rev
  WHERE a.is_trashed = 0 AND a.status = 'ok' AND a.media_kind IN ('image','animation')`

const cache = new WeakMap<Database.Database, { index: PaletteIndex; version: number; writable: boolean }>()

// TEMP state belongs to the single writer connection only. Rollback undoes
// dirty markers with the original change, including deletes via FK cascade.
function trackChanges(db: Database.Database) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS palette_dirty(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TRIGGER IF NOT EXISTS palette_insert AFTER INSERT ON main.asset_colors BEGIN
      INSERT OR IGNORE INTO palette_dirty VALUES (new.asset_id);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS palette_delete AFTER DELETE ON main.asset_colors BEGIN
      INSERT OR IGNORE INTO palette_dirty VALUES (old.asset_id);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS palette_update AFTER UPDATE ON main.asset_colors BEGIN
      INSERT OR IGNORE INTO palette_dirty VALUES (old.asset_id), (new.asset_id);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS palette_state
      AFTER UPDATE OF content_rev, status, is_trashed, media_kind, added_at ON main.assets BEGIN
      INSERT OR IGNORE INTO palette_dirty VALUES (new.id);
    END;
  `)
}

export function findColorIds(db: Database.Database, input: ColorFilter): Hit[] {
  const color = normalizeColorFilter(input)
  if (!color) throw new Error('INVALID_QUERY')
  if (db.pragma('user_version', { simple: true }) !== 2 ||
      db.prepare("SELECT value FROM kv_meta WHERE key='paletteVersion'").pluck().get() !== PALETTE_VERSION) {
    return []
  }

  // Never cache uncommitted rows or consume rollback-sensitive dirty markers.
  const version = Number(db.pragma('data_version', { simple: true }))
  const writable = !db.readonly && !db.pragma('query_only', { simple: true })
  const entry = cache.get(db)
  if (db.inTransaction || !entry || entry.version !== version || entry.writable !== writable) {
    const index = new PaletteIndex()
    index.load(db.prepare<[], Swatch>(rows).raw().iterate())
    if (!db.inTransaction) {
      if (writable) {
        trackChanges(db)
        db.exec('DELETE FROM temp.palette_dirty')
      }
      cache.set(db, { index, version, writable })
    }
    return index.find(color)
  }

  if (writable && db.prepare('SELECT 1 FROM temp.palette_dirty LIMIT 1').get()) {
    const changed = db.prepare<[], string>('SELECT id FROM temp.palette_dirty').pluck()
    for (const id of changed.iterate()) entry.index.remove(id)
    entry.index.load(db.prepare<[], Swatch>(rows + ' AND a.id IN (SELECT id FROM temp.palette_dirty)').raw().iterate())
    db.exec('DELETE FROM temp.palette_dirty')
  }
  return entry.index.find(color)
}
