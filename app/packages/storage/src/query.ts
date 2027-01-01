import { isOrientation, isQueryUuid, normalizeQueryFilter } from '@photo-crow/shared-types'
import type Database from 'better-sqlite3'
import type {
  AssetItem,
  AssetQuery,
  AssetQueryCursor,
  AssetQueryPage,
  AssetSort,
  AssetStatus,
  MediaKind,
} from '@photo-crow/shared-types'
import { searchFold } from './fts'
import { findColorIds } from './color-index'
import { advancedPredicate } from './advanced-query'

type QueryAssetRow = {
  id: string
  docid: number
  file_name: string
  ext: string
  media_kind: MediaKind
  mime_type: string
  width: number | null
  height: number | null
  file_size: number
  sha256: string
  content_rev: number
  added_at: number
  rel_path: string
  status: AssetStatus
  title: string
  author: string
  rating: number
  reviewed_at: number | null
  is_trashed: number
  trashed_at: number | null
  tier?: number
  score?: number
}

function escapeFtsPhrase(token: string): string {
  return '"' + token.replaceAll('"', '""') + '"'
}

function mapRow(row: QueryAssetRow): AssetItem {
  return {
    id: row.id,
    docid: row.docid,
    fileName: row.file_name,
    ext: row.ext,
    mediaKind: row.media_kind,
    mimeType: row.mime_type,
    width: row.width,
    height: row.height,
    fileSize: row.file_size,
    sha256: row.sha256,
    contentRev: row.content_rev,
    addedAt: row.added_at,
    relPath: row.rel_path,
    status: row.status,
    title: row.title,
    author: row.author,
    rating: row.rating,
    reviewedAt: row.reviewed_at,
    isTrashed: row.is_trashed === 1,
    trashedAt: row.trashed_at,
  }
}

// Stable per-card key. Mix the full UUID, including its time-ordered prefix,
// then spread nearby values across the unsigned 32-bit range.
function shuffleKey(id: string, seed: number) {
  let hash = seed ^ 0x811c9dc5
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193)
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return (hash ^ (hash >>> 16)) >>> 0
}

function uint32(value: unknown): value is number {
  return typeof value === 'number' && (value >>> 0) === value
}

export function createQueryEngine(db: Database.Database) {
  db.function('crow_shuffle', { deterministic: true, directOnly: true }, shuffleKey)

  function queryAssets(
    query: AssetQuery,
    cursor?: AssetQueryCursor | null,
    limit = 100,
  ): AssetQueryPage {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 100))
    const rawSearch = typeof query.search === 'string' ? query.search : ''
    const folded = searchFold(rawSearch).trim()
    const tokens = folded ? folded.split(/\s+/) : []
    const hasSearch = tokens.length > 0
    const ranked = hasSearch || query.color !== undefined

    let effectiveSort: AssetSort
    if (ranked) {
      effectiveSort = query.sort ?? 'relevance'
    } else if (!query.sort || query.sort === 'relevance') {
      effectiveSort = 'added_desc'
    } else {
      effectiveSort = query.sort
    }

    const cteParts: string[] = []
    const cteParams: Array<string | number> = []

    if (query.scope === 'folder' && query.folderId) {
      if (query.includeSubfolders !== false) {
        cteParts.push(`
          folder_tree(id) AS (
            SELECT id FROM folders WHERE id = ?
            UNION ALL
            SELECT f.id FROM folders f JOIN folder_tree ft ON f.parent_id = ft.id
          )
        `)
        cteParams.push(query.folderId)
      }
    }

    if (hasSearch) {
      const ftsExact = tokens.map(escapeFtsPhrase).join(' ')
      const ftsPrefix = tokens.map(t => `${escapeFtsPhrase(t)}*`).join(' ')
      const useTrigram = [...folded].length >= 3
      const triQuery = tokens.every(t => [...t].length >= 3)
        ? tokens.map(escapeFtsPhrase).join(' ')
        : escapeFtsPhrase(folded)

      const unionBranches = [
        `SELECT a.docid AS docid, 0 AS tier, 0 AS score
         FROM assets a
         JOIN asset_tags at ON at.asset_id = a.id
         JOIN tags t ON t.id = at.tag_id
         WHERE replace(t.name_norm, 'ё', 'е') = ?`,
        `SELECT rowid AS docid, 1 AS tier,
                CAST(ROUND(bm25(assets_fts, 4.0, 1.0, 2.0, 1.5, 3.0, 5.0) * 1000000) AS INTEGER) AS score
         FROM assets_fts
         WHERE assets_fts MATCH ?`,
        `SELECT rowid AS docid, 2 AS tier,
                CAST(ROUND(bm25(assets_fts, 4.0, 1.0, 2.0, 1.5, 3.0, 5.0) * 1000000) AS INTEGER) AS score
         FROM assets_fts
         WHERE assets_fts MATCH ?`,
      ]
      cteParams.push(folded, ftsExact, ftsPrefix)

      if (useTrigram) {
        unionBranches.push(
          `SELECT rowid AS docid, 3 AS tier,
                  CAST(ROUND(bm25(assets_trigram_fts, 2.0, 3.0) * 1000000) AS INTEGER) AS score
           FROM assets_trigram_fts
           WHERE assets_trigram_fts MATCH ?`,
        )
        cteParams.push(triQuery)
      }

      cteParts.push(`
        raw_hits(docid, tier, score) AS (
          ${unionBranches.join('\n          UNION ALL\n          ')}
        )
      `)
      cteParts.push(`
        hits AS (
          SELECT docid, MIN(tier) AS tier, MIN(score) AS score
          FROM raw_hits
          GROUP BY docid
        )
      `)
    }

    const withClause = cteParts.length > 0 ? `WITH RECURSIVE ${cteParts.join(',\n')}\n` : ''
    let fromClause = hasSearch
      ? 'FROM hits h JOIN assets a ON a.docid = h.docid'
      : 'FROM assets a'

    const whereParts: string[] = [query.scope === 'trash' ? 'a.is_trashed = 1' : 'a.is_trashed = 0']
    const whereParams: Array<string | number> = []

    const discovery = query.discovery
    const seed = discovery?.kind === 'random' ? discovery.seed : undefined
    if (discovery?.kind === 'random') {
      if (!uint32(seed) || (cursor && (cursor.sort !== effectiveSort ||
          cursor.seed !== seed || !uint32(cursor.shuffleKey)))) throw new Error('INVALID_QUERY')
    } else if (discovery?.kind === 'old') {
      const { before, recentIds } = discovery
      if (!Number.isSafeInteger(before) || !Array.isArray(recentIds) ||
          !recentIds.every(isQueryUuid)) throw new Error('INVALID_QUERY')
      if (recentIds.length) {
        whereParts.push('a.id NOT IN (SELECT value FROM json_each(?))')
        whereParams.push(JSON.stringify(recentIds))
      }
    } else if (discovery !== undefined) throw new Error('INVALID_QUERY')

    switch (query.scope) {
      case 'all':
      case 'trash':
        break
      case 'batch':
        if (query.batchId) {
          whereParts.push(
            "EXISTS (SELECT 1 FROM file_ops fo WHERE COALESCE(fo.batch_id, fo.op_id) = ? AND fo.state = 'done' AND fo.result_asset_id = a.id)",
          )
          whereParams.push(query.batchId)
        } else {
          whereParts.push('1 = 0')
        }
        break
      case 'inbox':
        whereParts.push('a.reviewed_at IS NULL')
        break
      case 'untagged':
        whereParts.push('NOT EXISTS (SELECT 1 FROM asset_tags at WHERE at.asset_id = a.id)')
        break
      case 'unfoldered':
        whereParts.push('NOT EXISTS (SELECT 1 FROM asset_folders af WHERE af.asset_id = a.id)')
        break
      case 'missing':
        whereParts.push("a.status = 'missing'")
        break
      case 'folder':
        if (query.folderId) {
          if (query.includeSubfolders !== false) {
            whereParts.push(
              'EXISTS (SELECT 1 FROM asset_folders af WHERE af.asset_id = a.id AND af.folder_id IN (SELECT id FROM folder_tree))',
            )
          } else {
            whereParts.push(
              'EXISTS (SELECT 1 FROM asset_folders af WHERE af.asset_id = a.id AND af.folder_id = ?)',
            )
            whereParams.push(query.folderId)
          }
        } else {
          whereParts.push('1 = 0')
        }
        break
    }

    const tagIds = Array.from(new Set(query.tagIds ?? []))
    for (const tagId of tagIds) {
      whereParts.push(
        'EXISTS (SELECT 1 FROM asset_tags at WHERE at.asset_id = a.id AND at.tag_id = ?)',
      )
      whereParams.push(tagId)
    }

    switch (query.ratingFilter ?? 'any') {
      case 'any':
        break
      case 'unrated':
        whereParts.push('a.rating = 0')
        break
      case '1+':
        whereParts.push('a.rating >= 1')
        break
      case '2+':
        whereParts.push('a.rating >= 2')
        break
      case '3+':
        whereParts.push('a.rating >= 3')
        break
      case '4+':
        whereParts.push('a.rating >= 4')
        break
      case '5':
        whereParts.push('a.rating = 5')
        break
    }

    if (query.mediaKind) {
      whereParts.push('a.media_kind = ?')
      whereParams.push(query.mediaKind)
    }

    if (query.orientation != null) {
      if (!isOrientation(query.orientation)) throw new Error('INVALID_QUERY')
      const comparison = { portrait: '<', landscape: '>', square: '=' }[query.orientation]
      whereParts.push(`a.width ${comparison} a.height`)
    }
    for (const field of ['domain', 'format'] as const) {
      if (query[field] === undefined) continue
      const value = normalizeQueryFilter(field, query[field])
      if (!value) throw new Error('INVALID_QUERY')
      whereParts.push(field === 'domain'
        ? 'EXISTS (SELECT 1 FROM asset_sources s WHERE s.asset_id = a.id AND s.domain = ?)'
        : 'a.ext = ?')
      whereParams.push(value)
    }

    // Include the entire predicate in both the count and every cursor page.
    // Validate before color lookup, including when the color index has no hits.
    if (query.advanced !== undefined) {
      const filter = advancedPredicate(query.advanced)
      whereParts.push(filter.sql)
      whereParams.push(...filter.params)
    }

    let total: number | undefined
    if (query.color !== undefined) {
      let matches = findColorIds(db, query.color)
      if (!matches.length) return { items: [], nextCursor: null, total: 0, effectiveSort }
      if (hasSearch) {
        // Text keeps its established FTS relevance order.
        whereParts.push('a.id IN (SELECT value FROM json_each(?))')
        whereParams.push(JSON.stringify(matches.map(hit => hit.id)))
      } else {
        // With no further filters the index already gives the exact count and
        // cursor order. Only hydrate the requested page, even for a broad hue.
        if (seed === undefined && effectiveSort === 'relevance' && query.scope === 'all' && whereParts.length === 1) {
          total = matches.length
          let start = 0
          if (cursor?.sort === 'relevance' && cursor.tier === 0 &&
              cursor.score !== undefined && cursor.addedAt !== undefined) {
            const { score, addedAt, docid } = cursor
            while (start < total) {
              const hit = matches[start]
              if (hit.score > score || (hit.score === score &&
                (hit.addedAt < addedAt || (hit.addedAt === addedAt && hit.docid < docid)))) break
              start++
            }
          }
          matches = matches.slice(start, start + safeLimit + 1)
        }
        // A bound JSON table keeps snapshot reads free of temp writes and
        // avoids a variable-length IN list above SQLite's bind limit.
        fromClause = 'FROM (SELECT key AS id, 0 AS tier, value AS score FROM json_each(?)) h CROSS JOIN assets a ON a.id = h.id'
        cteParams.push(JSON.stringify(Object.fromEntries(matches.map(hit => [hit.id, hit.score]))))
      }
    }
    if (total === undefined) {
      const countSql = `${withClause}SELECT count(*) ${fromClause} WHERE ${whereParts.join(' AND ')}`
      total = Number(db.prepare(countSql).pluck().get(...cteParams, ...whereParams) ?? 0)
    }

    const pageWhereParts = [...whereParts]
    const pageParams = [...whereParams]

    if (cursor && seed !== undefined) {
      // The docid tie-breaker keeps even colliding keys on exactly one page.
      pageWhereParts.push('(crow_shuffle(a.id, ?), a.docid) > (?, ?)')
      pageParams.push(seed, cursor.shuffleKey!, cursor.docid)
    } else if (cursor && cursor.sort === effectiveSort) {
      switch (effectiveSort) {
        case 'relevance':
          if (
            ranked &&
            typeof cursor.tier === 'number' &&
            typeof cursor.score === 'number' &&
            typeof cursor.addedAt === 'number'
          ) {
            pageWhereParts.push(
              `(h.tier > ?
                OR (h.tier = ? AND h.score > ?)
                OR (h.tier = ? AND h.score = ? AND a.added_at < ?)
                OR (h.tier = ? AND h.score = ? AND a.added_at = ? AND a.docid < ?))`,
            )
            pageParams.push(
              cursor.tier,
              cursor.tier,
              cursor.score,
              cursor.tier,
              cursor.score,
              cursor.addedAt,
              cursor.tier,
              cursor.score,
              cursor.addedAt,
              cursor.docid,
            )
          }
          break
        case 'added_desc':
          if (typeof cursor.addedAt === 'number') {
            pageWhereParts.push('(a.added_at < ? OR (a.added_at = ? AND a.docid < ?))')
            pageParams.push(cursor.addedAt, cursor.addedAt, cursor.docid)
          }
          break
        case 'added_asc':
          if (typeof cursor.addedAt === 'number') {
            pageWhereParts.push('(a.added_at > ? OR (a.added_at = ? AND a.docid > ?))')
            pageParams.push(cursor.addedAt, cursor.addedAt, cursor.docid)
          }
          break
        case 'rating_desc':
          if (typeof cursor.rating === 'number' && typeof cursor.addedAt === 'number') {
            pageWhereParts.push(
              `(a.rating < ?
                OR (a.rating = ? AND a.added_at < ?)
                OR (a.rating = ? AND a.added_at = ? AND a.docid < ?))`,
            )
            pageParams.push(
              cursor.rating,
              cursor.rating,
              cursor.addedAt,
              cursor.rating,
              cursor.addedAt,
              cursor.docid,
            )
          }
          break
        case 'name_asc':
          if (typeof cursor.fileName === 'string') {
            pageWhereParts.push(
              '(a.file_name COLLATE NOCASE > ? OR (a.file_name COLLATE NOCASE = ? AND a.docid > ?))',
            )
            pageParams.push(cursor.fileName, cursor.fileName, cursor.docid)
          }
          break
      }
    }

    let orderBy: string
    if (seed !== undefined) {
      orderBy = 'crow_shuffle(a.id, ?) ASC, a.docid ASC'
      pageParams.push(seed)
    } else switch (effectiveSort) {
      case 'relevance':
        orderBy = ranked
          ? 'h.tier ASC, h.score ASC, a.added_at DESC, a.docid DESC'
          : 'a.added_at DESC, a.docid DESC'
        break
      case 'added_desc':
        orderBy = 'a.added_at DESC, a.docid DESC'
        break
      case 'added_asc':
        orderBy = 'a.added_at ASC, a.docid ASC'
        break
      case 'rating_desc':
        orderBy = 'a.rating DESC, a.added_at DESC, a.docid DESC'
        break
      case 'name_asc':
        orderBy = 'a.file_name COLLATE NOCASE ASC, a.docid ASC'
        break
    }

    const selectCols = ranked
      ? `a.id, a.docid, a.file_name, a.ext, a.media_kind, a.mime_type, a.width, a.height,
         a.file_size, a.sha256, a.content_rev, a.added_at, a.rel_path, a.status,
         a.title, a.author, a.rating, a.reviewed_at, a.is_trashed, a.trashed_at, h.tier, h.score`
      : `a.id, a.docid, a.file_name, a.ext, a.media_kind, a.mime_type, a.width, a.height,
         a.file_size, a.sha256, a.content_rev, a.added_at, a.rel_path, a.status,
         a.title, a.author, a.rating, a.reviewed_at, a.is_trashed, a.trashed_at`

    const pageSql = `
      ${withClause}SELECT ${selectCols}
      ${fromClause}
      WHERE ${pageWhereParts.join(' AND ')}
      ORDER BY ${orderBy}
      LIMIT ?
    `

    const rows = db.prepare(pageSql).all(...cteParams, ...pageParams, safeLimit + 1) as QueryAssetRow[]
    const hasMore = rows.length > safeLimit
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows
    const last = hasMore ? pageRows[pageRows.length - 1] : undefined

    let nextCursor: AssetQueryCursor | null = null
    if (last && seed !== undefined) {
      nextCursor = { sort: effectiveSort, docid: last.docid, seed, shuffleKey: shuffleKey(last.id, seed) }
    } else if (last) {
      switch (effectiveSort) {
        case 'relevance':
          nextCursor = {
            sort: 'relevance',
            docid: last.docid,
            addedAt: last.added_at,
            tier: last.tier ?? 0,
            score: last.score ?? 0,
          }
          break
        case 'added_desc':
        case 'added_asc':
          nextCursor = {
            sort: effectiveSort,
            docid: last.docid,
            addedAt: last.added_at,
          }
          break
        case 'rating_desc':
          nextCursor = {
            sort: 'rating_desc',
            docid: last.docid,
            rating: last.rating,
            addedAt: last.added_at,
          }
          break
        case 'name_asc':
          nextCursor = {
            sort: 'name_asc',
            docid: last.docid,
            fileName: last.file_name,
          }
          break
      }
    }

    return {
      items: pageRows.map(mapRow),
      nextCursor,
      total,
      effectiveSort,
    }
  }

  return { queryAssets }
}
