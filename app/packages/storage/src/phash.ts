import type Database from 'better-sqlite3'
import type { BackgroundScheduler } from './background'
import { extractPhash } from './phash-sample'
import {
  isUsableImageAsset, readVerifiedOriginal, verifyBeforeCommit,
  type ThumbAssetRecord, type ThumbVaultAccess,
} from './thumbs'

export const PHASH_VERSION = 'phash-dct-1'

type Access = Pick<ThumbVaultAccess, 'root' | 'vaultId' | 'sessionId' | 'getAssetForThumb'> & { db: Database.Database }
type Item = { id: string; contentRev: number }
type Request = { assetId: string; contentRev: number; variant: string }
type Computed = {
  asset: ThumbAssetRecord
  source: ReturnType<typeof readVerifiedOriginal>['source']
  hash: Buffer
}

export function createPhashService(access: Access, scheduler: BackgroundScheduler) {
  const { db, root, sessionId, vaultId } = access
  if (db.readonly || Number(db.pragma('user_version', { simple: true })) < 2) {
    return { pending: 0, enqueue(_items: Item[]) {}, cancelAssets(_ids: string[]) {}, stop() {} }
  }

  const present = db.prepare('SELECT 1 FROM asset_phashes WHERE asset_id=? AND content_rev=? AND algorithm=?')
  const save = db.prepare(`
    INSERT INTO asset_phashes(asset_id,content_rev,algorithm,hash_blob) VALUES (?,?,?,?)
    ON CONFLICT(asset_id,algorithm) DO UPDATE SET content_rev=excluded.content_rev, hash_blob=excluded.hash_blob`)
  const pending = new Map<string, Item>()
  let stopped = false, draining = false

  function active() {
    return !stopped && db.open && sessionId === access.sessionId && vaultId === access.vaultId
  }

  function current(id: string, rev: number) {
    if (!active() || pending.get(id)?.contentRev !== rev) return null
    const asset = access.getAssetForThumb(id, rev)
    return isUsableImageAsset(asset, id, rev) ? asset : null
  }

  const worker = scheduler.worker<Request, Computed, void>({
    algorithmVersion: () => PHASH_VERSION,
    current: ({ assetId, contentRev }) => !!current(assetId, contentRev),
    retryable: error => ['EBUSY', 'EAGAIN', 'EMFILE'].includes((error as NodeJS.ErrnoException)?.code ?? ''),
    async compute({ assetId, contentRev }) {
      const asset = current(assetId, contentRev)!
      const { input, source } = readVerifiedOriginal(root, asset)
      return { asset, source, hash: await extractPhash(input) }
    },
    publish({ assetId, contentRev, algorithmVersion }, { asset, source, hash }) {
      const latest = current(assetId, contentRev)
      if (!latest || latest.relPath !== asset.relPath || latest.sha256 !== asset.sha256 ||
          latest.mimeType !== asset.mimeType) throw new Error('pHash superseded')
      verifyBeforeCommit(root, latest, source)
      save.run(assetId, contentRev, algorithmVersion, hash)
    },
  })

  async function processItem(item: Item) {
    const { id, contentRev } = item
    try {
      if (!present.get(id, contentRev, PHASH_VERSION)) {
        await worker.enqueue({ assetId: id, contentRev, variant: 'phash' })
      }
    } finally {
      // A quick restore can already own a new request for the same revision.
      if (pending.get(id) === item) pending.delete(id)
    }
  }

  // Include all pages in progress, but admit at most 32 jobs to F1 at a time.
  async function page() {
    if (!active()) pending.clear()
    const jobs: Promise<void>[] = []
    for (const item of pending.values()) {
      jobs.push(processItem(item))
      if (jobs.length === 32) break
    }
    await Promise.allSettled(jobs)
    if (pending.size) setImmediate(page)
    else draining = false
  }

  function enqueue(items: Item[]) {
    if (!active()) return
    for (const { id, contentRev } of items) {
      const prior = pending.get(id)
      if (!prior || contentRev > prior.contentRev) pending.set(id, { id, contentRev })
    }
    if (pending.size && !draining) {
      draining = true
      void page()
    }
  }

  return {
    get pending() { return pending.size },
    enqueue,
    cancelAssets(ids: string[]) {
      for (const id of ids) pending.delete(id)
      worker.cancel(new Set(ids))
    },
    stop() {
      stopped = true
      pending.clear()
      worker.cancel()
    },
  }
}
