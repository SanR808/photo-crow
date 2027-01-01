import type Database from 'better-sqlite3'
import { pathKey } from './path'

export function searchFold(text: string): string {
  return pathKey(text).replaceAll('ё', 'е')
}

export function safeDomainError(code: string, message?: string): Error {
  return Object.assign(new Error(message ?? code), { code })
}

export function normalizeTagName(raw: string): { name: string; nameNorm: string } {
  const name = raw.trim().normalize('NFC')
  if (!name || [...name].length > 100) {
    throw safeDomainError('INVALID_TAG_NAME')
  }
  // DATA 4.4: keep 'ё' distinct from 'е' in name_norm; case and NFC are folded.
  const nameNorm = pathKey(name)
  if (!nameNorm.trim()) {
    throw safeDomainError('INVALID_TAG_NAME')
  }
  return { name, nameNorm }
}

export type FtsProjection = {
  docid: number
  title: string
  notes: string
  author: string
  sourceUrls: string
  fileName: string
  tagsText: string
  triFileName: string
  triTitle: string
}

type AssetProjectionRow = {
  docid: number
  id: string
  title: string
  notes: string
  author: string
  file_name: string
}

function buildProjection(db: Database.Database, asset: AssetProjectionRow): FtsProjection {
  const sources = db
    .prepare<[string], { url: string; author: string }>(`
      SELECT url, author FROM asset_sources
      WHERE asset_id = ?
      ORDER BY is_primary DESC, added_at ASC, id ASC
    `)
    .all(asset.id)

  const tags = db
    .prepare<[string], { name: string }>(`
      SELECT t.name FROM asset_tags at
      JOIN tags t ON t.id = at.tag_id
      WHERE at.asset_id = ?
      ORDER BY t.name_norm ASC, t.id ASC
    `)
    .all(asset.id)

  const authors = [asset.author, ...sources.map(s => s.author)]
    .map(part => part.trim())
    .filter(Boolean)
  const sourceUrls = sources
    .map(s => s.url.trim())
    .filter(Boolean)
  const tagNames = tags
    .map(t => t.name.trim())
    .filter(Boolean)

  const foldedFileName = searchFold(asset.file_name)
  const foldedTitle = searchFold(asset.title)

  return {
    docid: asset.docid,
    title: foldedTitle,
    notes: searchFold(asset.notes),
    author: searchFold(authors.join(' ')),
    sourceUrls: searchFold(sourceUrls.join(' ')),
    fileName: foldedFileName,
    tagsText: searchFold(tagNames.join(' ')),
    triFileName: foldedFileName,
    triTitle: foldedTitle,
  }
}

export function syncAssetFts(db: Database.Database, docids: number[]): void {
  const unique = Array.from(new Set(docids.filter(d => Number.isSafeInteger(d) && d > 0))).sort((a, b) => a - b)
  if (unique.length === 0) return

  const selectAsset = db.prepare<[number], AssetProjectionRow>(
    'SELECT docid, id, title, notes, author, file_name FROM assets WHERE docid = ?',
  )
  const deleteFts = db.prepare('DELETE FROM assets_fts WHERE rowid = ?')
  const insertFts = db.prepare(
    'INSERT INTO assets_fts(rowid, title, notes, author, source_urls, file_name, tags_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const deleteTri = db.prepare('DELETE FROM assets_trigram_fts WHERE rowid = ?')
  const insertTri = db.prepare(
    'INSERT INTO assets_trigram_fts(rowid, file_name, title) VALUES (?, ?, ?)',
  )

  for (const docid of unique) {
    deleteFts.run(docid)
    deleteTri.run(docid)
    const asset = selectAsset.get(docid)
    if (!asset) continue
    const proj = buildProjection(db, asset)
    insertFts.run(
      proj.docid,
      proj.title,
      proj.notes,
      proj.author,
      proj.sourceUrls,
      proj.fileName,
      proj.tagsText,
    )
    insertTri.run(proj.docid, proj.triFileName, proj.triTitle)
  }
}

export function rebuildAllFts(db: Database.Database): number {
  let count = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DELETE FROM assets_fts; DELETE FROM assets_trigram_fts;')
    const docids = db
      .prepare<[], number>('SELECT docid FROM assets ORDER BY docid ASC')
      .pluck()
      .all()
    const insertFts = db.prepare(
      'INSERT INTO assets_fts(rowid, title, notes, author, source_urls, file_name, tags_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const insertTri = db.prepare(
      'INSERT INTO assets_trigram_fts(rowid, file_name, title) VALUES (?, ?, ?)',
    )
    const selectAsset = db.prepare<[number], AssetProjectionRow>(
      'SELECT docid, id, title, notes, author, file_name FROM assets WHERE docid = ?',
    )
    for (const docid of docids) {
      const asset = selectAsset.get(docid)
      if (!asset) continue
      const proj = buildProjection(db, asset)
      insertFts.run(
        proj.docid,
        proj.title,
        proj.notes,
        proj.author,
        proj.sourceUrls,
        proj.fileName,
        proj.tagsText,
      )
      insertTri.run(proj.docid, proj.triFileName, proj.triTitle)
      count++
    }
    // Reject incomplete projections while the previous indexes can still be restored.
    if (!verifyFtsConsistency(db).ok) throw new Error('FTS rebuild verification failed')
    db.exec('COMMIT')
    return count
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function verifyFtsConsistency(db: Database.Database, ids?: [number] | [number, number]): { ok: boolean; mismatches: string[] } {
  const mismatches: string[] = []
  const filter = ids?.length === 1 ? ' IN (?)' : ' IN (?, ?)'
  const rows = ids ? ' WHERE rowid' + filter : ''
  const assets = db
    .prepare<number[], AssetProjectionRow>('SELECT docid, id, title, notes, author, file_name FROM assets' + (ids ? ' WHERE docid' + filter : '') + ' ORDER BY docid ASC')
    .all(...(ids ?? []))
  if (ids && assets.length !== ids.length) mismatches.push('missing asset')

  const expectedByDocid = new Map<number, FtsProjection>()
  for (const asset of assets) {
    expectedByDocid.set(asset.docid, buildProjection(db, asset))
  }

  const ftsRows = db
    .prepare<
      number[],
      {
        rowid: number
        title: string
        notes: string
        author: string
        source_urls: string
        file_name: string
        tags_text: string
      }
    >('SELECT rowid, title, notes, author, source_urls, file_name, tags_text FROM assets_fts' + rows + ' ORDER BY rowid ASC')
    .all(...(ids ?? []))

  const ftsSeen = new Set<number>()
  for (const row of ftsRows) {
    ftsSeen.add(row.rowid)
    const expected = expectedByDocid.get(row.rowid)
    if (!expected) {
      mismatches.push(`assets_fts orphan rowid ${row.rowid}`)
      continue
    }
    if (
      row.title !== expected.title ||
      row.notes !== expected.notes ||
      row.author !== expected.author ||
      row.source_urls !== expected.sourceUrls ||
      row.file_name !== expected.fileName ||
      row.tags_text !== expected.tagsText
    ) {
      mismatches.push(`assets_fts content mismatch for docid ${row.rowid}`)
    }
  }
  for (const docid of expectedByDocid.keys()) {
    if (!ftsSeen.has(docid)) {
      mismatches.push(`assets_fts missing docid ${docid}`)
    }
  }

  const triRows = db
    .prepare<number[], { rowid: number; file_name: string; title: string }>(
      'SELECT rowid, file_name, title FROM assets_trigram_fts' + rows + ' ORDER BY rowid ASC',
    )
    .all(...(ids ?? []))

  const triSeen = new Set<number>()
  for (const row of triRows) {
    triSeen.add(row.rowid)
    const expected = expectedByDocid.get(row.rowid)
    if (!expected) {
      mismatches.push(`assets_trigram_fts orphan rowid ${row.rowid}`)
      continue
    }
    if (row.file_name !== expected.triFileName || row.title !== expected.triTitle) {
      mismatches.push(`assets_trigram_fts content mismatch for docid ${row.rowid}`)
    }
  }
  for (const docid of expectedByDocid.keys()) {
    if (!triSeen.has(docid)) {
      mismatches.push(`assets_trigram_fts missing docid ${docid}`)
    }
  }

  return { ok: mismatches.length === 0, mismatches }
}
