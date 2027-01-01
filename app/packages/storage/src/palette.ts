import type Database from 'better-sqlite3'
import { PALETTE_VERSION, type PaletteColor } from '@photo-crow/shared-types'
import type { BackgroundScheduler } from './background'
import { extractPalette, type Swatch } from './palette-sample'
import {
  assertCurrentSource, isUsableImageAsset, readVerifiedOriginal, verifyBeforeCommit,
  type ThumbAssetRecord, type ThumbVaultAccess,
} from './thumbs'

type Access = Pick<ThumbVaultAccess, 'root' | 'vaultId' | 'sessionId' | 'getAssetForThumb'> & { db: Database.Database }
type Item = { id: string; contentRev: number }
type Request = { assetId: string; contentRev: number; variant: string }
type Computed = {
  asset: ThumbAssetRecord
  source: ReturnType<typeof readVerifiedOriginal>['source']
  colors: Swatch[]
}

const versionSql = "SELECT value FROM kv_meta WHERE key='paletteVersion'"

function project(colors: PaletteColor[]) {
  return colors.map(({ hex, weight }) => ({ hex, weight }))
}

// A snapshot may expose its own current cache, never the live Vault's originals.
export function readPalette(db: Database.Database, id: string, rev: number): PaletteColor[] {
  if (Number(db.pragma('user_version', { simple: true })) < 2 ||
      db.prepare(versionSql).pluck().get() !== PALETTE_VERSION) return []
  const rows = db.prepare<[string, number], PaletteColor & { rank: number }>(`
    SELECT c.rank, c.hex, c.weight FROM asset_colors c
    JOIN assets a ON a.id = c.asset_id AND a.content_rev = c.content_rev
    WHERE a.id = ? AND a.content_rev = ? AND a.status = 'ok' AND a.is_trashed = 0
      AND a.media_kind IN ('image','animation')
    ORDER BY c.rank LIMIT 7`).all(id, rev)
  if (rows.length > 6 || rows.some((row, i) => row.rank !== i || !/^#[0-9a-f]{6}$/i.test(row.hex) ||
      !(row.weight > 0 && row.weight <= 1)) ||
      Math.abs(rows.reduce((sum, c) => sum + c.weight, 0) - 1) > 1e-6) return []
  return project(rows)
}

export function createPaletteService(access: Access, scheduler: BackgroundScheduler, onPublished?: (id: string) => void) {
  const { db, root, sessionId, vaultId } = access
  if (db.readonly || Number(db.pragma('user_version', { simple: true })) < 2) {
    return { get: async (_id: string, _rev: number): Promise<PaletteColor[]> => [],
      enqueue(_items: Item[]) {}, cancelAssets(_ids: string[]) {}, stop() {} }
  }

  // One recipe owns this entire derived table. Switch the marker and evict
  // previous results atomically, even for entries currently in the trash.
  const version = db.prepare(versionSql).pluck()
  if (version.get() !== PALETTE_VERSION) {
    db.transaction(() => {
      db.exec('DELETE FROM asset_colors')
      db.prepare("INSERT OR REPLACE INTO kv_meta(key,value) VALUES ('paletteVersion',?)").run(PALETTE_VERSION)
    })()
  }
  const present = db.prepare('SELECT 1 FROM asset_colors WHERE asset_id=? AND rank=0 AND content_rev=?')
  const remove = db.prepare('DELETE FROM asset_colors WHERE asset_id=?')
  const insert = db.prepare(`INSERT INTO asset_colors(asset_id,content_rev,rank,hex,ok_l,ok_a,ok_b,weight)
                             VALUES (?,?,?,?,?,?,?,?)`)
  const save = db.transaction((id: string, rev: number, colors: Swatch[]) => {
    remove.run(id)
    colors.forEach(({ hex, lab, weight }, rank) => insert.run(id, rev, rank, hex, ...lab, weight))
  })
  let stopped = false
  function current(id: string, rev: number) {
    if (stopped || sessionId !== access.sessionId || vaultId !== access.vaultId ||
        !db.open || version.get() !== PALETTE_VERSION) return null
    const asset = access.getAssetForThumb(id, rev)
    return isUsableImageAsset(asset, id, rev) ? asset : null
  }

  const worker = scheduler.worker<Request, Computed, Computed>({
    algorithmVersion: () => PALETTE_VERSION,
    current: ({ assetId, contentRev }) => !!current(assetId, contentRev),
    retryable: error => ['EBUSY', 'EAGAIN', 'EMFILE'].includes((error as NodeJS.ErrnoException)?.code ?? ''),
    async compute({ assetId, contentRev }) {
      const asset = current(assetId, contentRev)!
      const { input, source } = readVerifiedOriginal(root, asset)
      return { asset, source, colors: await extractPalette(input) }
    },
    publish({ assetId, contentRev }, result) {
      const latest = current(assetId, contentRev)
      if (!latest || latest.relPath !== result.asset.relPath || latest.sha256 !== result.asset.sha256 ||
          latest.mimeType !== result.asset.mimeType) throw new Error('Palette superseded')
      verifyBeforeCommit(root, latest, result.source)
      save(assetId, contentRev, result.colors)
      if (result.colors.length) onPublished?.(assetId)
      return result
    },
  })

  function schedule(assetId: string, contentRev: number, priority: boolean) {
    return worker.enqueue({ assetId, contentRev, variant: 'palette' }, priority)
  }

  async function get(id: string, rev: number) {
    const asset = current(id, rev)
    if (!asset) throw new Error('Palette unavailable')
    const cached = readPalette(db, id, rev)
    if (cached.length) {
      verifyBeforeCommit(root, asset)
      return cached
    }
    const { colors, source } = await schedule(id, rev, true)
    const latest = current(id, rev)
    if (!latest || latest.sha256 !== asset.sha256 || latest.relPath !== asset.relPath) throw new Error('Palette superseded')
    assertCurrentSource(root, latest, source)
    return project(colors)
  }

  // Keep startup work bounded. Each failed decoder releases its slot, and
  // the next page is admitted only when all work on this page has settled.
  function enqueue(items: Item[]) {
    function page(start: number) {
      if (stopped || !db.open) return
      const end = Math.min(start + 32, items.length)
      const jobs: Promise<Computed>[] = []
      for (let i = start; i < end; i++) {
        const { id, contentRev } = items[i]
        if (!present.get(id, contentRev)) jobs.push(schedule(id, contentRev, false))
      }
      void Promise.allSettled(jobs).then(() => {
        if (!stopped && end < items.length) setImmediate(page, end)
      })
    }
    page(0)
  }

  return {
    get, enqueue,
    cancelAssets(ids: string[]) { worker.cancel(new Set(ids)) },
    stop() { stopped = true; worker.cancel() },
  }
}
