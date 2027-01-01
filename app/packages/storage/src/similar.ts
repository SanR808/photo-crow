import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { AssetDetail, DragItem, SimilarComparison, SimilarPage, SimilarPair } from '@photo-crow/shared-types'
import { hamming, MihSearch } from './mih'
import { PHASH_VERSION } from './phash'

type Access = {
  db: Database.Database
  sessionId: string
  getAssetDetail(id: string): AssetDetail | null
}
type Row = DragItem & { hash: Buffer; docid: number }
type Scan = {
  cursor: string
  threshold: number
  rows: Row[]
  upper: number
  total: number
  index?: MihSearch
}

const hashes = `SELECT a.id, a.docid, a.content_rev AS contentRev, p.hash_blob AS hash
  FROM assets a JOIN asset_phashes p ON p.asset_id=a.id AND p.content_rev=a.content_rev
  WHERE p.algorithm=? AND a.status='ok' AND a.is_trashed=0 AND a.media_kind IN ('image','animation')`

function key({ id, contentRev }: Row): DragItem {
  return { id, contentRev }
}

export function readPair(access: Access, pair: SimilarPair): Pick<SimilarComparison, 'left' | 'right'> {
  const lookup = access.db.prepare<[string, string, number], Row>(hashes + ' AND a.id=? AND a.content_rev=?')
  function read({ id, contentRev }: DragItem) {
    const row = lookup.get(PHASH_VERSION, id, contentRev)
    const detail = row && access.getAssetDetail(id)
    if (!row || !detail || detail.contentRev !== contentRev) throw new Error('STALE_PAIR')
    return { detail, hash: row.hash }
  }
  const left = read(pair.left), right = read(pair.right)
  if (pair.left.id === pair.right.id || pair.distance > 9 || hamming(left.hash, right.hash) !== pair.distance) {
    throw new Error('STALE_PAIR')
  }
  return { left: left.detail, right: right.detail }
}

// A single, resumable iterator per open library. No SQLite statement or read
// transaction survives the call. Recheck both revisions when opening a pair.
export function createSimilarSearch(access: Access, pending: () => number) {
  const { db, sessionId } = access
  let scan: Scan | undefined

  function check(session: string) {
    if (!db.open || sessionId !== session || sessionId !== access.sessionId ||
        Number(db.pragma('user_version', { simple: true })) < 2) throw new Error('STALE_SEARCH')
  }

  function similarPage(session: string, threshold: number, cursor: string | null): SimilarPage {
    check(session)
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 9) throw new Error('INVALID_THRESHOLD')
    if (cursor === null) {
      scan = undefined
      const remaining = pending()
      if (remaining) return { pairs: [], cursor: null, pending: remaining, scanned: 0, total: 0, skipped: 0 }
      const bounds = db.prepare<[], { upper: number; total: number }>(`
        SELECT coalesce(max(docid),0) AS upper, count(*) AS total FROM assets
        WHERE status='ok' AND is_trashed=0 AND media_kind IN ('image','animation')`).get()!
      scan = { ...bounds, cursor: randomUUID(), threshold, rows: [] }
    } else if (!scan || scan.cursor !== cursor || scan.threshold !== threshold) {
      throw new Error('STALE_SEARCH')
    }
    const { rows, upper, total } = scan
    scan.cursor = randomUUID()
    if (!scan.index) {
      const batch = db.prepare<[string, number, number], Row>(
        hashes + ' AND a.docid>? AND a.docid<=? ORDER BY a.docid LIMIT 1024'
      ).all(PHASH_VERSION, rows.at(-1)?.docid ?? 0, upper)
      rows.push(...batch)
      if (batch.length === 1024) {
        return { pairs: [], cursor: scan.cursor, pending: 0, scanned: 0, total, skipped: 0 }
      }
      scan.index = new MihSearch(rows.map(row => row.hash), threshold)
    }
    const { pairs, scanned, done } = scan.index.next(24)
    const next = done ? null : scan.cursor
    if (done) scan = undefined
    return {
      pairs: pairs.map(({ left, right, distance }) => ({ left: key(rows[left]), right: key(rows[right]), distance })),
      cursor: next, pending: 0, scanned, total: rows.length, skipped: Math.max(0, total - rows.length),
    }
  }

  return {
    similarPage,
    cancelSimilar(session: string, cursor: string) {
      check(session)
      if (scan?.cursor === cursor) scan = undefined
    },
  }
}
