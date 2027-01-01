import type Database from 'better-sqlite3'
import type {
  AddSourceResult,
  AssetDetail,
  AssetMetaPatch,
  AssetSource,
  AssetStatus,
  AssetTagRef,
  CreateFolderInput,
  FolderDeletePreview,
  FolderItem,
  MediaKind,
  SourceInput,
  SourceUpdateInput,
  TagGroup,
  TagItem,
  TaxonomySnapshot,
} from '@photo-crow/shared-types'
import { isQueryUuid } from '@photo-crow/shared-types'
import { uuid7 } from './files'
import { normalizeTagName, safeDomainError, syncAssetFts } from './fts'
import { pathKey } from './path'

type DetailAssetRow = {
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
  created_at: number
  modified_at: number
  rel_path: string
  status: AssetStatus
  title: string
  author: string
  notes: string
  rating: number
  reviewed_at: number | null
  is_trashed: number
  trashed_at: number | null
}

type SourceRow = {
  id: string
  asset_id: string
  url: string
  domain: string
  author: string
  kind: string
  is_primary: number
  added_at: number
}

type FolderRow = {
  id: string
  parent_id: string | null
  name: string
  description: string
  color: string | null
  icon: string | null
  sort_order: number
  created_at: number
  asset_count: number
}

type TagRow = {
  id: string
  name: string
  name_norm: string
  group_id: string | null
  color: string | null
  created_at: number
  asset_count: number
}

const groupFields = 'id, name, name_norm AS nameNorm, color, sort_order AS sortOrder'

function normalizeGroupName(raw: string) {
  if (typeof raw !== 'string' || raw.length > 100) throw safeDomainError('INVALID_TAG_GROUP_NAME')
  const name = raw.trim().normalize('NFC')
  if (!name || name.length > 100 || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(name)) {
    throw safeDomainError('INVALID_TAG_GROUP_NAME')
  }
  return { name, nameNorm: pathKey(name) }
}

function withTransaction<T>(db: Database.Database, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = body()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function normalizeFolderName(raw: string): string {
  const name = raw.trim().normalize('NFC')
  if (!name || [...name].length > 120) {
    throw safeDomainError('INVALID_FOLDER_NAME')
  }
  return name
}

function validateUrl(raw: string): { url: string; domain: string } {
  const url = raw.trim()
  if (!url || url.length > 2048) {
    throw safeDomainError('INVALID_URL')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw safeDomainError('INVALID_URL')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw safeDomainError('INVALID_URL')
  }
  return { url, domain: parsed.hostname.toLowerCase() }
}

function validateRating(rating: number): number {
  if (!Number.isInteger(rating) || rating < 0 || rating > 5) {
    throw new Error('Invalid rating')
  }
  return rating
}

function mapSourceRow(row: SourceRow): AssetSource {
  return {
    id: row.id,
    assetId: row.asset_id,
    url: row.url,
    domain: row.domain,
    author: row.author,
    kind: row.kind,
    isPrimary: row.is_primary === 1,
    addedAt: row.added_at,
  }
}

function mapFolderRow(row: FolderRow): FolderItem {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    description: row.description,
    color: row.color,
    icon: row.icon,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    assetCount: Number(row.asset_count ?? 0),
  }
}

function mapTagRow(row: TagRow): TagItem {
  return {
    id: row.id,
    name: row.name,
    nameNorm: row.name_norm,
    groupId: row.group_id,
    color: row.color,
    createdAt: row.created_at,
    assetCount: Number(row.asset_count ?? 0),
  }
}

export type MetadataUndoSink = {
  isReplaying(): boolean
  push(entry:
    | { kind: 'meta'; label: string; groupId?: string; changes: Array<{ assetId: string; before: { title: string; author: string; notes: string; rating: number }; after: { title: string; author: string; notes: string; rating: number } }> }
    | { kind: 'rating'; label: string; groupId?: string; changes: Array<{ assetId: string; before: number; after: number }> }
    | { kind: 'reviewed'; label: string; groupId?: string; changes: Array<{ assetId: string; before: number | null; after: number | null }> }
    | { kind: 'folder'; label: string; groupId?: string; folderId: string; changes: Array<{ assetId: string; before: boolean; after: boolean }> }
    | { kind: 'tag'; label: string; groupId?: string; tagId: string; changes: Array<{ assetId: string; before: boolean; after: boolean }> }
  ): void
}

export function createMetadataRepo(db: Database.Database, undo?: MetadataUndoSink) {
  type MetadataChange = Parameters<MetadataUndoSink['push']>[0]

  // A failed COMMIT must neither add an Undo entry nor clear existing Redo.
  function commitEdit(body: () => MetadataChange | undefined): void {
    const change = withTransaction(db, body)
    if (change && undo && !undo.isReplaying()) undo.push(change)
  }

  function getFolderById(folderId: string): FolderItem {
    const row = db
      .prepare<[string], FolderRow>(`
        SELECT f.id, f.parent_id, f.name, f.description, f.color, f.icon, f.sort_order, f.created_at,
               (SELECT count(*) FROM asset_folders af
                JOIN assets a ON a.id = af.asset_id
                WHERE af.folder_id = f.id AND a.is_trashed = 0) AS asset_count
        FROM folders f
        WHERE f.id = ?
      `)
      .get(folderId)
    if (!row) throw safeDomainError('NOT_FOUND')
    return mapFolderRow(row)
  }

  function getTagById(tagId: string): TagItem {
    const row = db
      .prepare<[string], TagRow>(`
        SELECT t.id, t.name, t.name_norm, t.group_id, t.color, t.created_at,
               (SELECT count(*) FROM asset_tags at
                JOIN assets a ON a.id = at.asset_id
                WHERE at.tag_id = t.id AND a.is_trashed = 0) AS asset_count
        FROM tags t
        WHERE t.id = ?
      `)
      .get(tagId)
    if (!row) throw safeDomainError('NOT_FOUND')
    return mapTagRow(row)
  }

  function getAssetDetail(assetId: string): AssetDetail | null {
    const row = db
      .prepare<[string], DetailAssetRow>(`
        SELECT id, docid, file_name, ext, media_kind, mime_type, width, height,
               file_size, sha256, content_rev, added_at, created_at, modified_at,
               rel_path, status, title, author, notes, rating, reviewed_at, is_trashed, trashed_at
        FROM assets
        WHERE id = ?
      `)
      .get(assetId)
    if (!row) return null

    const sources = db
      .prepare<[string], SourceRow>(`
        SELECT id, asset_id, url, domain, author, kind, is_primary, added_at
        FROM asset_sources
        WHERE asset_id = ?
        ORDER BY is_primary DESC, added_at ASC, id ASC
      `)
      .all(assetId)
      .map(mapSourceRow)

    const folderIds = db
      .prepare<[string], string>(
        'SELECT folder_id FROM asset_folders WHERE asset_id = ? ORDER BY added_at ASC, folder_id ASC',
      )
      .pluck()
      .all(assetId)

    const tags = db
      .prepare<[string], AssetTagRef>(`
        SELECT t.id, t.name, at.source
        FROM asset_tags at
        JOIN tags t ON t.id = at.tag_id
        WHERE at.asset_id = ?
        ORDER BY t.name_norm ASC, t.id ASC
      `)
      .all(assetId)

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
      createdAt: row.created_at,
      modifiedAt: row.modified_at,
      relPath: row.rel_path,
      status: row.status,
      title: row.title,
      author: row.author,
      notes: row.notes,
      rating: row.rating,
      reviewedAt: row.reviewed_at,
      isTrashed: row.is_trashed === 1,
      trashedAt: row.trashed_at,
      sources,
      folderIds,
      tags,
    }
  }

  function getTaxonomy(): TaxonomySnapshot {
    const countsRow = db
      .prepare<
        [],
        {
          all_count: number
          inbox_count: number
          untagged_count: number
          unfoldered_count: number
          missing_count: number
          trash_count: number
        }
      >(`
        SELECT
          sum(CASE WHEN a.is_trashed = 0 THEN 1 ELSE 0 END) AS all_count,
          sum(CASE WHEN a.is_trashed = 0 AND a.reviewed_at IS NULL THEN 1 ELSE 0 END) AS inbox_count,
          sum(CASE WHEN a.is_trashed = 0 AND NOT EXISTS (SELECT 1 FROM asset_tags at WHERE at.asset_id = a.id) THEN 1 ELSE 0 END) AS untagged_count,
          sum(CASE WHEN a.is_trashed = 0 AND NOT EXISTS (SELECT 1 FROM asset_folders af WHERE af.asset_id = a.id) THEN 1 ELSE 0 END) AS unfoldered_count,
          sum(CASE WHEN a.is_trashed = 0 AND a.status = 'missing' THEN 1 ELSE 0 END) AS missing_count,
          sum(CASE WHEN a.is_trashed = 1 THEN 1 ELSE 0 END) AS trash_count
        FROM assets a
      `)
      .get()

    const folders = db
      .prepare<[], FolderRow>(`
        SELECT f.id, f.parent_id, f.name, f.description, f.color, f.icon, f.sort_order, f.created_at,
               (SELECT count(*) FROM asset_folders af
                JOIN assets a ON a.id = af.asset_id
                WHERE af.folder_id = f.id AND a.is_trashed = 0) AS asset_count
        FROM folders f
        ORDER BY f.sort_order ASC, f.name COLLATE NOCASE ASC, f.id ASC
      `)
      .all()
      .map(mapFolderRow)

    const tagGroups = db.prepare<[], TagGroup>(
      `SELECT ${groupFields} FROM tag_groups ORDER BY sort_order, id`,
    ).all()

    const tags = db
      .prepare<[], TagRow>(`
        SELECT t.id, t.name, t.name_norm, t.group_id, t.color, t.created_at,
               (SELECT count(*) FROM asset_tags at
                JOIN assets a ON a.id = at.asset_id
                WHERE at.tag_id = t.id AND a.is_trashed = 0) AS asset_count
        FROM tags t
        ORDER BY t.name_norm ASC, t.id ASC
      `)
      .all()
      .map(mapTagRow)

    return {
      counts: {
        all: Number(countsRow?.all_count ?? 0),
        inbox: Number(countsRow?.inbox_count ?? 0),
        untagged: Number(countsRow?.untagged_count ?? 0),
        unfoldered: Number(countsRow?.unfoldered_count ?? 0),
        missing: Number(countsRow?.missing_count ?? 0),
        trash: Number(countsRow?.trash_count ?? 0),
      },
      folders,
      tagGroups,
      tags,
    }
  }

  function updateAssetMeta(assetId: string, patch: AssetMetaPatch): AssetDetail {
    commitEdit(() => {
      const existing = db
        .prepare<[string], { docid: number; title: string; author: string; notes: string; rating: number }>(
          'SELECT docid, title, author, notes, rating FROM assets WHERE id = ? AND is_trashed = 0',
        )
        .get(assetId)
      if (!existing) throw safeDomainError('NOT_FOUND')

      let title = existing.title
      let author = existing.author
      let notes = existing.notes
      let rating = existing.rating
      let ftsChanged = false

      if (patch.title !== undefined) {
        if (typeof patch.title !== 'string' || patch.title.length > 500) {
          throw new Error('Invalid title')
        }
        title = patch.title.normalize('NFC')
        if (title !== existing.title) ftsChanged = true
      }
      if (patch.author !== undefined) {
        if (typeof patch.author !== 'string' || patch.author.length > 300) {
          throw new Error('Invalid author')
        }
        author = patch.author.normalize('NFC')
        if (author !== existing.author) ftsChanged = true
      }
      if (patch.notes !== undefined) {
        if (typeof patch.notes !== 'string' || patch.notes.length > 50_000) {
          throw new Error('Invalid notes')
        }
        notes = patch.notes.normalize('NFC')
        if (notes !== existing.notes) ftsChanged = true
      }
      if (patch.rating !== undefined) {
        rating = validateRating(patch.rating)
      }

      db.prepare(
        'UPDATE assets SET title = ?, author = ?, notes = ?, rating = ?, modified_at = ? WHERE id = ?',
      ).run(title, author, notes, rating, Date.now(), assetId)

      if (ftsChanged) {
        syncAssetFts(db, [existing.docid])
      }
      if (ftsChanged || rating !== existing.rating) {
        return {
          kind: 'meta',
          label: 'Правка метаданных',
          changes: [{
            assetId,
            before: { title: existing.title, author: existing.author, notes: existing.notes, rating: existing.rating },
            after: { title, author, notes, rating },
          }],
        }
      }
    })

    const detail = getAssetDetail(assetId)
    if (!detail) throw safeDomainError('NOT_FOUND')
    return detail
  }

  function appendAssetNotes(assetIds: string[], text: string, undoGroupId?: string): void {
    const addition = text.normalize('NFC').trim()
    if (!addition || text.length > 1000 || assetIds.length > 500) throw new Error('Invalid note')
    commitEdit(() => {
      const read = db.prepare<[string], Pick<DetailAssetRow, 'docid' | 'title' | 'author' | 'notes' | 'rating'>>(
        'SELECT docid, title, author, notes, rating FROM assets WHERE id = ? AND is_trashed = 0',
      )
      const write = db.prepare('UPDATE assets SET notes = ?, modified_at = ? WHERE id = ?')
      const docids: number[] = []
      const now = Date.now()
      const changes = Array.from(new Set(assetIds), assetId => {
        const row = read.get(assetId)
        if (!row) throw safeDomainError('NOT_FOUND')
        const { docid, ...before } = row
        const notes = before.notes ? before.notes + '\n' + addition : addition
        if (notes.length > 50_000) throw new Error('Invalid notes')
        write.run(notes, now, assetId)
        docids.push(docid)
        return { assetId, before, after: { ...before, notes } }
      })
      if (!changes.length) return
      syncAssetFts(db, docids)
      return { kind: 'meta', label: 'Добавить к заметкам', groupId: undoGroupId, changes }
    })
  }

  function setAssetsRating(assetIds: string[], rating: number, undoGroupId?: string): void {
    const safeRating = validateRating(rating)
    const unique = Array.from(new Set(assetIds))
    if (unique.length === 0) return
    const now = Date.now()
    commitEdit(() => {
      const read = db.prepare<[string], { rating: number }>('SELECT rating FROM assets WHERE id = ? AND is_trashed = 0')
      const stmt = db.prepare(
        'UPDATE assets SET rating = ?, modified_at = ? WHERE id = ? AND is_trashed = 0',
      )
      const changes: Array<{ assetId: string; before: number; after: number }> = []
      for (const id of unique) {
        const cur = read.get(id)
        if (!cur || cur.rating === safeRating) continue
        stmt.run(safeRating, now, id)
        changes.push({ assetId: id, before: cur.rating, after: safeRating })
      }
      if (changes.length > 0) {
        return { kind: 'rating', label: `Рейтинг ${safeRating}`, ...(undoGroupId ? { groupId: undoGroupId } : {}), changes }
      }
    })
  }

  function setAssetsReviewed(assetIds: string[], reviewed: boolean, undoGroupId?: string): void {
    const unique = Array.from(new Set(assetIds))
    if (unique.length === 0) return
    const now = Date.now()
    commitEdit(() => {
      const read = db.prepare<[string], { reviewed_at: number | null }>('SELECT reviewed_at FROM assets WHERE id = ? AND is_trashed = 0')
      const changes: Array<{ assetId: string; before: number | null; after: number | null }> = []
      if (reviewed) {
        const stmt = db.prepare(
          'UPDATE assets SET reviewed_at = COALESCE(reviewed_at, ?), modified_at = ? WHERE id = ? AND is_trashed = 0',
        )
        for (const id of unique) {
          const cur = read.get(id)
          if (!cur || cur.reviewed_at !== null) continue
          stmt.run(now, now, id)
          changes.push({ assetId: id, before: null, after: now })
        }
      } else {
        const stmt = db.prepare(
          'UPDATE assets SET reviewed_at = NULL, modified_at = ? WHERE id = ? AND is_trashed = 0',
        )
        for (const id of unique) {
          const cur = read.get(id)
          if (!cur || cur.reviewed_at === null) continue
          stmt.run(now, id)
          changes.push({ assetId: id, before: cur.reviewed_at, after: null })
        }
      }
      if (changes.length > 0) {
        return { kind: 'reviewed', label: reviewed ? 'Разобрано' : 'В Inbox', ...(undoGroupId ? { groupId: undoGroupId } : {}), changes }
      }
    })
  }

  function addAssetSource(assetId: string, input: SourceInput): AddSourceResult {
    const { url, domain } = validateUrl(input.url)
    const author = (input.author ?? '').trim().normalize('NFC')
    const kind = (input.kind ?? 'page').trim() || 'page'
    if (author.length > 300 || kind.length > 40) {
      throw new Error('Invalid source fields')
    }

    let duplicate: SourceRow | undefined
    let insertedId = ''

    withTransaction(db, () => {
      const asset = db
        .prepare<[string], { docid: number }>('SELECT docid FROM assets WHERE id = ? AND is_trashed = 0')
        .get(assetId)
      if (!asset) throw safeDomainError('NOT_FOUND')

      const existing = db
        .prepare<[string, string], SourceRow>(
          'SELECT id, asset_id, url, domain, author, kind, is_primary, added_at FROM asset_sources WHERE asset_id = ? AND url = ?',
        )
        .get(assetId, url)
      if (existing) {
        duplicate = existing
        return
      }

      const sourceCount = Number(
        db.prepare<[string], number>('SELECT count(*) FROM asset_sources WHERE asset_id = ?').pluck().get(assetId) ?? 0,
      )
      const shouldBePrimary = sourceCount === 0 || input.isPrimary === true
      if (shouldBePrimary && sourceCount > 0) {
        db.prepare('UPDATE asset_sources SET is_primary = 0 WHERE asset_id = ? AND is_primary = 1').run(assetId)
      }

      insertedId = uuid7()
      const now = Date.now()
      db.prepare(
        'INSERT INTO asset_sources(id, asset_id, url, domain, author, kind, is_primary, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(insertedId, assetId, url, domain, author, kind, shouldBePrimary ? 1 : 0, now)
      db.prepare('UPDATE assets SET modified_at = ? WHERE id = ?').run(now, assetId)
      syncAssetFts(db, [asset.docid])
    })

    if (duplicate) {
      return { status: 'duplicate', existing: mapSourceRow(duplicate) }
    }

    const detail = getAssetDetail(assetId)
    const source = detail?.sources.find(s => s.id === insertedId)
    if (!detail || !source) throw safeDomainError('NOT_FOUND')
    return { status: 'added', detail, source }
  }

  function updateAssetSource(sourceId: string, patch: SourceUpdateInput): AssetDetail {
    let assetId = ''
    withTransaction(db, () => {
      const existing = db
        .prepare<[string], SourceRow>(
          'SELECT id, asset_id, url, domain, author, kind, is_primary, added_at FROM asset_sources WHERE id = ?',
        )
        .get(sourceId)
      if (!existing) throw safeDomainError('NOT_FOUND')
      assetId = existing.asset_id

      const asset = db
        .prepare<[string], { docid: number }>('SELECT docid FROM assets WHERE id = ? AND is_trashed = 0')
        .get(assetId)
      if (!asset) throw safeDomainError('NOT_FOUND')

      let url = existing.url
      let domain = existing.domain
      let author = existing.author
      let kind = existing.kind
      let isPrimary = existing.is_primary

      if (patch.url !== undefined) {
        const validated = validateUrl(patch.url)
        url = validated.url
        domain = validated.domain
        if (url !== existing.url) {
          const conflict = db
            .prepare<[string, string, string]>(
              'SELECT 1 FROM asset_sources WHERE asset_id = ? AND url = ? AND id <> ?',
            )
            .get(assetId, url, sourceId)
          if (conflict) throw safeDomainError('SOURCE_DUPLICATE')
        }
      }
      if (patch.author !== undefined) {
        author = patch.author.trim().normalize('NFC')
        if (author.length > 300) throw new Error('Invalid author')
      }
      if (patch.kind !== undefined) {
        kind = patch.kind.trim() || 'page'
        if (kind.length > 40) throw new Error('Invalid kind')
      }
      if (patch.isPrimary === true && existing.is_primary === 0) {
        db.prepare('UPDATE asset_sources SET is_primary = 0 WHERE asset_id = ? AND is_primary = 1').run(assetId)
        isPrimary = 1
      }

      db.prepare(
        'UPDATE asset_sources SET url = ?, domain = ?, author = ?, kind = ?, is_primary = ? WHERE id = ?',
      ).run(url, domain, author, kind, isPrimary, sourceId)
      db.prepare('UPDATE assets SET modified_at = ? WHERE id = ?').run(Date.now(), assetId)
      syncAssetFts(db, [asset.docid])
    })

    const detail = getAssetDetail(assetId)
    if (!detail) throw safeDomainError('NOT_FOUND')
    return detail
  }

  function removeAssetSource(sourceId: string): AssetDetail {
    let assetId = ''
    withTransaction(db, () => {
      const existing = db
        .prepare<[string], { id: string; asset_id: string; is_primary: number }>(
          'SELECT id, asset_id, is_primary FROM asset_sources WHERE id = ?',
        )
        .get(sourceId)
      if (!existing) throw safeDomainError('NOT_FOUND')
      assetId = existing.asset_id

      const asset = db
        .prepare<[string], { docid: number }>('SELECT docid FROM assets WHERE id = ? AND is_trashed = 0')
        .get(assetId)
      if (!asset) throw safeDomainError('NOT_FOUND')

      db.prepare('DELETE FROM asset_sources WHERE id = ?').run(sourceId)

      // DATA 4.4: deleting primary promotes another remaining source in the same transaction.
      if (existing.is_primary === 1) {
        const nextId = db
          .prepare<[string], string>(
            'SELECT id FROM asset_sources WHERE asset_id = ? ORDER BY added_at ASC, id ASC LIMIT 1',
          )
          .pluck()
          .get(assetId)
        if (nextId) {
          db.prepare('UPDATE asset_sources SET is_primary = 1 WHERE id = ?').run(nextId)
        }
      }

      db.prepare('UPDATE assets SET modified_at = ? WHERE id = ?').run(Date.now(), assetId)
      syncAssetFts(db, [asset.docid])
    })

    const detail = getAssetDetail(assetId)
    if (!detail) throw safeDomainError('NOT_FOUND')
    return detail
  }

  function createFolder(input: CreateFolderInput): FolderItem {
    const name = normalizeFolderName(input.name)
    const parentId = input.parentId ?? null
    let id = ''
    withTransaction(db, () => {
      if (parentId !== null) {
        const parentExists = db.prepare<[string]>('SELECT 1 FROM folders WHERE id = ?').get(parentId)
        if (!parentExists) throw safeDomainError('NOT_FOUND')
      }
      const maxOrder = Number(
        (parentId === null
          ? db.prepare<[], number | null>('SELECT MAX(sort_order) FROM folders WHERE parent_id IS NULL').pluck().get()
          : db
              .prepare<[string], number | null>('SELECT MAX(sort_order) FROM folders WHERE parent_id = ?')
              .pluck()
              .get(parentId)) ?? -1,
      )
      id = uuid7()
      db.prepare(
        'INSERT INTO folders(id, parent_id, name, description, color, icon, sort_order, created_at) VALUES (?, ?, ?, \'\', NULL, NULL, ?, ?)',
      ).run(id, parentId, name, maxOrder + 1, Date.now())
    })
    return getFolderById(id)
  }

  function renameFolder(folderId: string, rawName: string): FolderItem {
    const name = normalizeFolderName(rawName)
    withTransaction(db, () => {
      const info = db.prepare('UPDATE folders SET name = ? WHERE id = ?').run(name, folderId)
      if (info.changes === 0) throw safeDomainError('NOT_FOUND')
    })
    return getFolderById(folderId)
  }

  function moveFolder(folderId: string, newParentId: string | null): FolderItem {
    withTransaction(db, () => {
      const folder = db
        .prepare<[string], { id: string; parent_id: string | null }>('SELECT id, parent_id FROM folders WHERE id = ?')
        .get(folderId)
      if (!folder) throw safeDomainError('NOT_FOUND')
      if (newParentId === folderId) {
        throw safeDomainError('FOLDER_CYCLE')
      }

      if (newParentId !== null) {
        const target = db
          .prepare<[string], { id: string; parent_id: string | null }>('SELECT id, parent_id FROM folders WHERE id = ?')
          .get(newParentId)
        if (!target) throw safeDomainError('NOT_FOUND')

        // DATA 4.4: walk the entire ancestor chain to prevent nested cycles.
        const visited = new Set<string>([folderId])
        let current: string | null = newParentId
        const parentStmt = db.prepare<[string], string | null>('SELECT parent_id FROM folders WHERE id = ?').pluck()
        while (current !== null) {
          if (visited.has(current)) {
            throw safeDomainError('FOLDER_CYCLE')
          }
          visited.add(current)
          const next = parentStmt.get(current)
          current = next === undefined ? null : next
        }
      }

      const maxOrder = Number(
        (newParentId === null
          ? db.prepare<[], number | null>('SELECT MAX(sort_order) FROM folders WHERE parent_id IS NULL').pluck().get()
          : db
              .prepare<[string], number | null>('SELECT MAX(sort_order) FROM folders WHERE parent_id = ?')
              .pluck()
              .get(newParentId)) ?? -1,
      )

      db.prepare('UPDATE folders SET parent_id = ?, sort_order = ? WHERE id = ?').run(
        newParentId,
        maxOrder + 1,
        folderId,
      )
    })
    return getFolderById(folderId)
  }

  function previewDeleteFolder(folderId: string): FolderDeletePreview {
    const folder = db
      .prepare<[string], { id: string; name: string }>('SELECT id, name FROM folders WHERE id = ?')
      .get(folderId)
    if (!folder) throw safeDomainError('NOT_FOUND')

    const descendantFolderCount = Number(
      db
        .prepare<[string, string], number>(`
          WITH RECURSIVE tree(id) AS (
            SELECT id FROM folders WHERE id = ?
            UNION ALL
            SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id
          )
          SELECT count(*) FROM tree WHERE id <> ?
        `)
        .pluck()
        .get(folderId, folderId) ?? 0,
    )

    const stats = db
      .prepare<[string], { membership_count: number; affected_asset_count: number }>(`
        WITH RECURSIVE tree(id) AS (
          SELECT id FROM folders WHERE id = ?
          UNION ALL
          SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id
        )
        SELECT
          count(*) AS membership_count,
          count(DISTINCT af.asset_id) AS affected_asset_count
        FROM asset_folders af
        JOIN assets a ON a.id = af.asset_id
        WHERE af.folder_id IN (SELECT id FROM tree) AND a.is_trashed = 0
      `)
      .get(folderId)

    return {
      folderId: folder.id,
      folderName: folder.name,
      descendantFolderCount,
      membershipCount: Number(stats?.membership_count ?? 0),
      affectedAssetCount: Number(stats?.affected_asset_count ?? 0),
    }
  }

  function deleteFolder(folderId: string): void {
    // ON DELETE CASCADE deletes descendant folders and asset_folders memberships only;
    // assets, reviewed_at, and originals on disk remain untouched.
    withTransaction(db, () => {
      const info = db.prepare('DELETE FROM folders WHERE id = ?').run(folderId)
      if (info.changes === 0) throw safeDomainError('NOT_FOUND')
    })
  }

  function setAssetsFolder(assetIds: string[], folderId: string, assign: boolean, undoGroupId?: string): void {
    const unique = Array.from(new Set(assetIds))
    if (unique.length === 0) return
    const now = Date.now()
    commitEdit(() => {
      const folderRow = db.prepare<[string], { name: string }>('SELECT name FROM folders WHERE id = ?').get(folderId)
      if (!folderRow) throw safeDomainError('NOT_FOUND')

      const changes: Array<{ assetId: string; before: boolean; after: boolean }> = []
      if (assign) {
        const assetExists = db.prepare<[string]>('SELECT 1 FROM assets WHERE id = ? AND is_trashed = 0')
        const insert = db.prepare(
          'INSERT OR IGNORE INTO asset_folders(asset_id, folder_id, added_at) VALUES (?, ?, ?)',
        )
        for (const id of unique) {
          if (assetExists.get(id)) {
            const info = insert.run(id, folderId, now)
            if (info.changes > 0) changes.push({ assetId: id, before: false, after: true })
          }
        }
      } else {
        const del = db.prepare('DELETE FROM asset_folders WHERE asset_id = ? AND folder_id = ?')
        for (const id of unique) {
          const info = del.run(id, folderId)
          if (info.changes > 0) changes.push({ assetId: id, before: true, after: false })
        }
      }
      if (changes.length > 0) {
        return {
          kind: 'folder',
          label: assign ? `В папку «${folderRow.name}»` : `Убрать из «${folderRow.name}»`,
          ...(undoGroupId ? { groupId: undoGroupId } : {}),
          folderId,
          changes,
        }
      }
    })
  }

  function writeTagGroup(id: string, rawName: string, create: boolean): TagGroup {
    if (!isQueryUuid(id)) throw safeDomainError('INVALID_TAG_GROUP_ID')
    const { name, nameNorm } = normalizeGroupName(rawName)
    return withTransaction(db, () => {
      const conflict = db.prepare('SELECT 1 FROM tag_groups WHERE name_norm = ? AND id <> ?').get(nameNorm, id)
      if (conflict) throw safeDomainError('TAG_GROUP_ALREADY_EXISTS')
      if (create) {
        db.prepare(`
          INSERT INTO tag_groups(id, name, name_norm, sort_order)
          SELECT ?, ?, ?, COALESCE(MAX(sort_order), -1) + 1 FROM tag_groups
        `).run(id, name, nameNorm)
      } else {
        db.prepare('UPDATE tag_groups SET name = ?, name_norm = ? WHERE id = ?').run(name, nameNorm, id)
      }
      const group = db.prepare<[string], TagGroup>(`SELECT ${groupFields} FROM tag_groups WHERE id = ?`).get(id)
      if (!group) throw safeDomainError('NOT_FOUND')
      return group
    })
  }

  function deleteTagGroup(id: string): void {
    if (!isQueryUuid(id)) throw safeDomainError('INVALID_TAG_GROUP_ID')
    // 0001 sets tags.group_id to NULL. Membership never changes the tag text
    // or asset_tags, so neither search index needs to be rewritten.
    withTransaction(db, () => {
      if (!db.prepare('DELETE FROM tag_groups WHERE id = ?').run(id).changes) throw safeDomainError('NOT_FOUND')
    })
  }

  function setTagGroup(tagId: string, groupId: string | null): void {
    if (!isQueryUuid(tagId)) throw safeDomainError('INVALID_TAG_ID')
    if (groupId !== null && !isQueryUuid(groupId)) throw safeDomainError('INVALID_TAG_GROUP_ID')
    withTransaction(db, () => {
      if (groupId !== null && !db.prepare('SELECT 1 FROM tag_groups WHERE id = ?').get(groupId)) {
        throw safeDomainError('NOT_FOUND')
      }
      const result = db.prepare('UPDATE tags SET group_id = ? WHERE id = ?').run(groupId, tagId)
      if (!result.changes) throw safeDomainError('NOT_FOUND')
    })
  }

  function createTag(rawName: string): TagItem {
    const { name, nameNorm } = normalizeTagName(rawName)
    let id = ''
    withTransaction(db, () => {
      const existing = db
        .prepare<[string], string>('SELECT id FROM tags WHERE name_norm = ?')
        .pluck()
        .get(nameNorm)
      if (existing) {
        id = existing
        return
      }
      id = uuid7()
      db.prepare('INSERT INTO tags(id, name, name_norm, group_id, color, created_at) VALUES (?, ?, ?, NULL, NULL, ?)').run(
        id,
        name,
        nameNorm,
        Date.now(),
      )
    })
    return getTagById(id)
  }

  function renameTag(tagId: string, rawName: string): TagItem {
    const { name, nameNorm } = normalizeTagName(rawName)
    withTransaction(db, () => {
      const existing = db
        .prepare<[string], { id: string; name: string; name_norm: string }>(
          'SELECT id, name, name_norm FROM tags WHERE id = ?',
        )
        .get(tagId)
      if (!existing) throw safeDomainError('NOT_FOUND')

      const conflict = db
        .prepare<[string, string]>('SELECT 1 FROM tags WHERE name_norm = ? AND id <> ?')
        .get(nameNorm, tagId)
      if (conflict) throw safeDomainError('TAG_ALREADY_EXISTS')

      db.prepare('UPDATE tags SET name = ?, name_norm = ? WHERE id = ?').run(name, nameNorm, tagId)

      const docids = db
        .prepare<[string], number>(`
          SELECT a.docid FROM asset_tags at
          JOIN assets a ON a.id = at.asset_id
          WHERE at.tag_id = ?
        `)
        .pluck()
        .all(tagId)

      syncAssetFts(db, docids)
    })
    return getTagById(tagId)
  }

  function deleteTag(tagId: string): void {
    withTransaction(db, () => {
      const exists = db.prepare<[string]>('SELECT 1 FROM tags WHERE id = ?').get(tagId)
      if (!exists) throw safeDomainError('NOT_FOUND')

      // Collect affected docids BEFORE ON DELETE CASCADE deletes asset_tags rows.
      const docids = db
        .prepare<[string], number>(`
          SELECT a.docid FROM asset_tags at
          JOIN assets a ON a.id = at.asset_id
          WHERE at.tag_id = ?
        `)
        .pluck()
        .all(tagId)

      db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
      syncAssetFts(db, docids)
    })
  }

  function setAssetsTag(assetIds: string[], tagId: string, assign: boolean, undoGroupId?: string): void {
    const unique = Array.from(new Set(assetIds))
    if (unique.length === 0) return
    commitEdit(() => {
      const tagRow = db.prepare<[string], { name: string }>('SELECT name FROM tags WHERE id = ?').get(tagId)
      if (!tagRow) throw safeDomainError('NOT_FOUND')

      const assetStmt = db.prepare<[string], { docid: number }>(
        'SELECT docid FROM assets WHERE id = ? AND is_trashed = 0',
      )
      const docids: number[] = []
      const changes: Array<{ assetId: string; before: boolean; after: boolean }> = []

      if (assign) {
        const insert = db.prepare(
          "INSERT OR IGNORE INTO asset_tags(asset_id, tag_id, source, confidence) VALUES (?, ?, 'user', NULL)",
        )
        for (const id of unique) {
          const asset = assetStmt.get(id)
          if (asset) {
            const info = insert.run(id, tagId)
            if (info.changes > 0) {
              docids.push(asset.docid)
              changes.push({ assetId: id, before: false, after: true })
            }
          }
        }
      } else {
        const del = db.prepare('DELETE FROM asset_tags WHERE asset_id = ? AND tag_id = ?')
        for (const id of unique) {
          const asset = assetStmt.get(id)
          if (asset) {
            const info = del.run(id, tagId)
            if (info.changes > 0) {
              docids.push(asset.docid)
              changes.push({ assetId: id, before: true, after: false })
            }
          }
        }
      }

      if (docids.length > 0) {
        syncAssetFts(db, docids)
      }
      if (changes.length > 0) {
        return {
          kind: 'tag',
          label: assign ? `Тег «${tagRow.name}»` : `Снять тег «${tagRow.name}»`,
          ...(undoGroupId ? { groupId: undoGroupId } : {}),
          tagId,
          changes,
        }
      }
    })
  }

  function addTagByNameToAssets(assetIds: string[], rawName: string, undoGroupId?: string): TagItem {
    const { name, nameNorm } = normalizeTagName(rawName)
    const unique = Array.from(new Set(assetIds))
    let tagId = ''
    commitEdit(() => {
      const existing = db
        .prepare<[string], string>('SELECT id FROM tags WHERE name_norm = ?')
        .pluck()
        .get(nameNorm)
      if (existing) {
        tagId = existing
      } else {
        tagId = uuid7()
        db.prepare(
          'INSERT INTO tags(id, name, name_norm, group_id, color, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
        ).run(tagId, name, nameNorm, Date.now())
      }

      if (unique.length > 0) {
        const assetStmt = db.prepare<[string], { docid: number }>(
          'SELECT docid FROM assets WHERE id = ? AND is_trashed = 0',
        )
        const insert = db.prepare(
          "INSERT OR IGNORE INTO asset_tags(asset_id, tag_id, source, confidence) VALUES (?, ?, 'user', NULL)",
        )
        const docids: number[] = []
        const changes: Array<{ assetId: string; before: boolean; after: boolean }> = []
        for (const id of unique) {
          const asset = assetStmt.get(id)
          if (asset) {
            const info = insert.run(id, tagId)
            if (info.changes > 0) {
              docids.push(asset.docid)
              changes.push({ assetId: id, before: false, after: true })
            }
          }
        }
        if (docids.length > 0) {
          syncAssetFts(db, docids)
        }
        if (changes.length > 0) {
          return { kind: 'tag', label: `Тег «${name}»`, ...(undoGroupId ? { groupId: undoGroupId } : {}), tagId, changes }
        }
      }
    })
    return getTagById(tagId)
  }

  return {
    getTaxonomy,
    getAssetDetail,
    updateAssetMeta,
    setAssetsRating,
    appendAssetNotes,
    setAssetsReviewed,
    addAssetSource,
    updateAssetSource,
    removeAssetSource,
    createFolder,
    renameFolder,
    moveFolder,
    previewDeleteFolder,
    deleteFolder,
    setAssetsFolder,
    createTagGroup: (name: string) => writeTagGroup(uuid7(), name, true),
    renameTagGroup: (id: string, name: string) => writeTagGroup(id, name, false),
    deleteTagGroup,
    setTagGroup,
    createTag,
    renameTag,
    deleteTag,
    setAssetsTag,
    addTagByNameToAssets,
  }
}
