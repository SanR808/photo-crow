import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import type {
  AssetStatus,
  CollectionExportResult,
  MediaKind,
  MetadataExportResult,
  OsFolderExportMultiMode,
  OsFolderExportProgress,
  OsFolderExportResult,
  SmartFolder,
} from '@photo-crow/shared-types'
import { type MetadataV1, readSmartFolderQuery, validateMetadataExport } from './export-contract'
import { checkFreeSpace, fileIdentity, inspect, uuid7 } from './files'
import { safeDomainError } from './fts'
import { pathKey, safeName, safePath } from './path'

const EXPORT_OVERHEAD_BYTES = 1024 * 1024

type AssetExportRow = {
  id: string
  rel_path: string
  file_name: string
  ext: string
  media_kind: MediaKind
  mime_type: string
  file_size: number
  width: number | null
  height: number | null
  duration_ms: number | null
  sha256: string
  content_rev: number
  status: AssetStatus
  title: string
  author: string
  notes: string
  rating: number
  reviewed_at: number | null
  is_trashed: number
  trashed_at: number | null
  added_at: number
  created_at: number
  modified_at: number
}

type AssetCollectionRow = Omit<AssetExportRow, 'is_trashed' | 'trashed_at'> & {
  rel_path_raw: string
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
}

type TagGroupRow = {
  id: string
  name: string
  name_norm: string
  color: string | null
  sort_order: number
}

type TagRow = {
  id: string
  name: string
  name_norm: string
  group_id: string | null
  color: string | null
  created_at: number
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

type AssetFolderRow = {
  added_at: number
  asset_id: string
  folder_id: string
}

type AssetTagRow = {
  asset_id: string
  tag_id: string
  name: string
  source: 'user' | 'ai' | 'eagle'
  confidence: number | null
}

function toPosixRelative(relPath: string): string {
  return relPath.replaceAll('\\', '/').replace(/^[a-zA-Z]:/, '').replace(/^\/+/, '')
}

function isInsideOrEqual(basePath: string, candidatePath: string): boolean {
  const rel = relative(basePath, candidatePath)
  if (rel === '') return true
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    return true
  }
  if (process.platform === 'win32') {
    const relFolded = relative(pathKey(basePath), pathKey(candidatePath))
    return relFolded === '' || (!isAbsolute(relFolded) && relFolded !== '..' && !relFolded.startsWith('..' + sep))
  }
  return false
}

function resolveForBoundaryCheck(targetPath: string): string {
  let current = targetPath
  const tail: string[] = []
  while (true) {
    const st = lstatSync(current, { throwIfNoEntry: false })
    if (st) {
      return join(realpathSync.native(current), ...tail.reverse())
    }
    const parent = dirname(current)
    if (parent === current) {
      return targetPath
    }
    tail.push(current.slice(parent.length).replace(/^[\\/]+/, ''))
    current = parent
  }
}

function hasSystemDirSegment(targetPath: string): boolean {
  return targetPath
    .split(/[\\/]+/)
    .some(seg => seg.length > 0 && pathKey(seg.replace(/[. ]+$/, '')) === '.photocrow')
}

function assertSafeExportDestination(vaultRoot: string, destPath: string, expectFile: boolean): void {
  if (!isAbsolute(destPath)) {
    throw safeDomainError('EXPORT_FAILED', 'Destination path must be absolute')
  }
  if (hasSystemDirSegment(destPath)) {
    throw safeDomainError('EXPORT_FAILED', 'Export destination cannot target a .photocrow directory')
  }

  let vaultReal: string
  let destResolved: string
  try {
    vaultReal = realpathSync.native(vaultRoot)
    destResolved = resolveForBoundaryCheck(destPath)
  } catch {
    throw safeDomainError('EXPORT_FAILED', 'Export destination boundary check failed')
  }

  if (hasSystemDirSegment(destResolved)) {
    throw safeDomainError('EXPORT_FAILED', 'Export destination resolves into a .photocrow directory')
  }
  if (isInsideOrEqual(vaultReal, destResolved)) {
    throw safeDomainError('EXPORT_FAILED', 'Export destination must be outside the Vault')
  }

  const st = lstatSync(destPath, { throwIfNoEntry: false })
  if (st) {
    if (st.isSymbolicLink()) {
      throw safeDomainError('EXPORT_FAILED', 'Export destination cannot be a symbolic link')
    }
    if (expectFile && !st.isFile()) {
      throw safeDomainError('EXPORT_FAILED', 'Export destination must be a file path')
    }
    if (!expectFile && !st.isDirectory()) {
      throw safeDomainError('EXPORT_FAILED', 'Export destination must be a directory path')
    }
  }
}

function isAccessDeniedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
}

function publishJsonExclusive(destDir: string, baseFileName: string, payload: unknown): string {
  try {
    mkdirSync(destDir, { recursive: true })
  } catch (err) {
    if (isAccessDeniedError(err)) throw safeDomainError('EXPORT_ACCESS_DENIED')
    throw err
  }
  const text = JSON.stringify(payload, null, 2)
  const buf = Buffer.from(text, 'utf8')
  checkFreeSpace(destDir, buf.length + EXPORT_OVERHEAD_BYTES)

  // ERR-052: the buffer stays in memory until written through our own exclusive
  // descriptor. Never reopen a temporary path or delete a failed public write.
  for (let i = 1; ; i++) {
    const name = i === 1 ? baseFileName : safeName(baseFileName, i)
    const path = join(destDir, name)
    let fd: number
    try {
      fd = openSync(path, 'wx+')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      if (isAccessDeniedError(err)) throw safeDomainError('EXPORT_ACCESS_DENIED')
      throw safeDomainError('EXPORT_FAILED')
    }

    try {
      let identity: string
      try {
        let written = 0
        while (written < buf.length) {
          const count = writeSync(fd, buf, written, buf.length - written)
          if (!count) throw new Error('Short write')
          written += count
        }
        fsyncSync(fd)
        const opened = fstatSync(fd, { bigint: true })
        identity = fileIdentity(opened)
        const chunk = Buffer.allocUnsafe(64 * 1024)
        for (let offset = 0; offset < buf.length;) {
          const count = readSync(fd, chunk, 0, Math.min(chunk.length, buf.length - offset), offset)
          if (!count || !chunk.subarray(0, count).equals(buf.subarray(offset, offset + count))) {
            throw new Error('Export bytes changed')
          }
          offset += count
        }
        const after = fstatSync(fd, { bigint: true })
        if (opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs) {
          throw new Error('Export changed during verification')
        }
      } finally {
        closeSync(fd)
      }
      const current = lstatSync(path, { bigint: true })
      if (!current.isFile() || current.nlink !== 1n || fileIdentity(current) !== identity ||
          current.size !== BigInt(buf.length)) throw new Error('Export file replaced')
      return name
    } catch {
      throw safeDomainError('EXPORT_FAILED', 'Export verification failed. The output may be incomplete.')
    }
  }
}

export function hashFileSha256(filePath: string): string {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(filePath, 'r')
  try {
    while (true) {
      const count = readSync(fd, buf, 0, buf.length, null)
      if (!count) break
      hash.update(buf.subarray(0, count))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function chooseUniqueFileName(dir: string, rawName: string, reserved: Set<string>): string {
  let suffix = 1
  while (true) {
    const candidate = safeName(rawName, suffix)
    const lower = candidate.toLowerCase()
    if (!reserved.has(lower) && !lstatSync(join(dir, candidate), { throwIfNoEntry: false })) {
      reserved.add(lower)
      return candidate
    }
    suffix++
  }
}

export function exportMetadataJson(
  root: string,
  db: Database.Database,
  vaultId: string,
  vaultName: string,
  destFilePath: string,
): MetadataExportResult {
  assertSafeExportDestination(root, destFilePath, true)

  const payload = buildMetadataExport(db, vaultId, vaultName)
  validateMetadataExport(payload)
  const savedFileName = publishJsonExclusive(dirname(destFilePath), basename(destFilePath), payload)

  return {
    fileName: savedFileName,
    assetCount: payload.assets.length,
    folderCount: payload.folders.length,
    tagCount: payload.tags.length,
    sourceCount: payload.sources.length,
  }
}

// Explicit columns from main only. Temporary tables, derived projections
// and the operation journal cannot supply or shadow portable records.
function buildMetadataExport(db: Database.Database, vaultId: string, vaultName: string): MetadataV1 {
  const readSnapshot = db.transaction(() => {
    const assetRows = db
      .prepare<[], AssetExportRow>(`
        SELECT id, rel_path, file_name, ext, media_kind, mime_type, file_size,
               width, height, duration_ms, sha256, content_rev, status,
               title, author, notes, rating, reviewed_at,
               is_trashed, trashed_at, added_at, created_at, modified_at
        FROM main.assets
        ORDER BY added_at ASC, id ASC
      `)
      .all()

    const folderRows = db
      .prepare<[], FolderRow>(`
        SELECT id, parent_id, name, description, color, icon, sort_order, created_at
        FROM main.folders
        ORDER BY parent_id IS NOT NULL, sort_order ASC, created_at ASC, id ASC
      `)
      .all()

    const tagGroupRows = db
      .prepare<[], TagGroupRow>(`
        SELECT id, name, name_norm, color, sort_order
        FROM main.tag_groups
        ORDER BY sort_order ASC, id ASC
      `)
      .all()

    const tagRows = db
      .prepare<[], TagRow>(`
        SELECT id, name, name_norm, group_id, color, created_at
        FROM main.tags
        ORDER BY name_norm ASC, id ASC
      `)
      .all()

    const sourceRows = db
      .prepare<[], SourceRow>(`
        SELECT id, asset_id, url, domain, author, kind, is_primary, added_at
        FROM main.asset_sources
        ORDER BY asset_id ASC, is_primary DESC, added_at ASC, id ASC
      `)
      .all()

    const assetFolderRows = db
      .prepare<[], AssetFolderRow>(`
        SELECT asset_id, folder_id, added_at
        FROM main.asset_folders
        ORDER BY asset_id ASC, folder_id ASC
      `)
      .all()

    const assetTagRows = db
      .prepare<[], AssetTagRow>(`
        SELECT at.asset_id, at.tag_id, t.name, at.source, at.confidence
        FROM main.asset_tags at
        LEFT JOIN main.tags t ON t.id = at.tag_id
        ORDER BY at.asset_id ASC, t.name_norm ASC, at.tag_id ASC
      `)
      .all()

    // v1 has no saved queries. A missing table on v2 is an error, never an empty export.
    const smartFolders = db.pragma('main.user_version', { simple: true }) === 1 ? undefined : db
      .prepare<[], Omit<SmartFolder, 'query'> & { queryJson: string }>(`
        SELECT id, name, color, icon, sort_order AS sortOrder, query_json AS queryJson, created_at AS createdAt
        FROM main.smart_folders
        ORDER BY sort_order, created_at, id
      `)
      .all()
      .map(({ queryJson, ...folder }) => ({ ...folder, query: readSmartFolderQuery(queryJson) }))

    return { assetRows, folderRows, tagGroupRows, tagRows, sourceRows, assetFolderRows, assetTagRows, smartFolders }
  })

  const { assetRows, folderRows, tagGroupRows, tagRows, sourceRows, assetFolderRows, assetTagRows, smartFolders } =
    readSnapshot()

  const foldersByAsset = new Map<string, string[]>()
  for (const row of assetFolderRows) {
    let list = foldersByAsset.get(row.asset_id)
    if (!list) {
      list = []
      foldersByAsset.set(row.asset_id, list)
    }
    list.push(row.folder_id)
  }

  const tagsByAsset = new Map<
    string,
    Array<{ id: string; name: string; source: 'user' | 'ai' | 'eagle'; confidence: number | null }>
  >()
  for (const row of assetTagRows) {
    let list = tagsByAsset.get(row.asset_id)
    if (!list) {
      list = []
      tagsByAsset.set(row.asset_id, list)
    }
    list.push({
      id: row.tag_id,
      name: row.name,
      source: row.source,
      confidence: row.confidence,
    })
  }

  const sourcesByAsset = new Map<
    string,
    Array<{
      id: string
      url: string
      domain: string
      author: string
      kind: string
      isPrimary: boolean
      addedAt: number
    }>
  >()
  const sources = sourceRows.map(row => {
    const mapped = {
      id: row.id,
      assetId: row.asset_id,
      url: row.url,
      domain: row.domain,
      author: row.author,
      kind: row.kind,
      isPrimary: row.is_primary === 1,
      addedAt: row.added_at,
    }
    let list = sourcesByAsset.get(row.asset_id)
    if (!list) {
      list = []
      sourcesByAsset.set(row.asset_id, list)
    }
    list.push({
      id: row.id,
      url: row.url,
      domain: row.domain,
      author: row.author,
      kind: row.kind,
      isPrimary: row.is_primary === 1,
      addedAt: row.added_at,
    })
    return mapped
  })

  return {
    formatVersion: 1,
    vaultId,
    vaultName,
    exportedAt: new Date().toISOString(),
    assets: assetRows.map(row => ({
      id: row.id,
      relPath: row.rel_path.replaceAll('\\', '/'),
      fileName: row.file_name,
      ext: row.ext,
      mediaKind: row.media_kind,
      mimeType: row.mime_type,
      fileSize: row.file_size,
      width: row.width,
      height: row.height,
      durationMs: row.duration_ms,
      sha256: row.sha256,
      contentRev: row.content_rev,
      status: row.status,
      isTrashed: row.is_trashed === 1,
      trashedAt: row.trashed_at,
      reviewedAt: row.reviewed_at,
      rating: row.rating,
      title: row.title,
      author: row.author,
      notes: row.notes,
      addedAt: row.added_at,
      createdAt: row.created_at,
      modifiedAt: row.modified_at,
      folderIds: foldersByAsset.get(row.id) ?? [],
      tags: tagsByAsset.get(row.id) ?? [],
      sources: sourcesByAsset.get(row.id) ?? [],
    })),
    folders: folderRows.map(row => ({
      id: row.id,
      parentId: row.parent_id,
      name: row.name,
      description: row.description,
      color: row.color,
      icon: row.icon,
      sortOrder: row.sort_order,
      createdAt: row.created_at,
    })),
    tags: tagRows.map(row => ({
      id: row.id,
      name: row.name,
      nameNorm: row.name_norm,
      groupId: row.group_id,
      color: row.color,
      createdAt: row.created_at,
    })),
    tagGroups: tagGroupRows.map(row => ({
      id: row.id,
      name: row.name,
      nameNorm: row.name_norm,
      color: row.color,
      sortOrder: row.sort_order,
    })),
    sources,
    extensions: {
      folderMemberships: {
        version: 1,
        items: assetFolderRows.map(row => ({ assetId: row.asset_id, folderId: row.folder_id, addedAt: row.added_at })),
      },
      ...(smartFolders && { smartFolders: { version: 1 as const, items: smartFolders } }),
    },
  }
}

export function exportFolderCollection(
  root: string,
  db: Database.Database,
  vaultId: string,
  folderId: string,
  destDir: string,
): CollectionExportResult {
  assertSafeExportDestination(root, destDir, false)

  const rootFolder = db
    .prepare<[string], { id: string; name: string }>('SELECT id, name FROM folders WHERE id = ?')
    .get(folderId)
  if (!rootFolder) {
    throw safeDomainError('NOT_FOUND', 'Folder not found')
  }

  const subtreeFolders = db
    .prepare<[string], FolderRow>(`
      WITH RECURSIVE subtree(id) AS (
        SELECT id FROM folders WHERE id = ?
        UNION ALL
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
      )
      SELECT id, parent_id, name, description, color, icon, sort_order, created_at
      FROM folders
      WHERE id IN (SELECT id FROM subtree)
      ORDER BY parent_id IS NOT NULL, sort_order ASC, created_at ASC, id ASC
    `)
    .all(folderId)

  const assetRows = db
    .prepare<[string], AssetCollectionRow>(`
      WITH RECURSIVE subtree(id) AS (
        SELECT id FROM folders WHERE id = ?
        UNION ALL
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
      )
      SELECT DISTINCT a.id, a.rel_path, a.rel_path_raw, a.file_name, a.ext, a.media_kind,
                      a.mime_type, a.file_size, a.width, a.height, a.duration_ms,
                      a.sha256, a.content_rev, a.status, a.title, a.author, a.notes,
                      a.rating, a.reviewed_at, a.added_at, a.created_at, a.modified_at
      FROM assets a
      JOIN asset_folders af ON af.asset_id = a.id
      WHERE af.folder_id IN (SELECT id FROM subtree)
        AND a.is_trashed = 0
      ORDER BY a.added_at ASC, a.id ASC
    `)
    .all(folderId)

  const selectAssetFolders = db
    .prepare<[string], string>('SELECT folder_id FROM asset_folders WHERE asset_id = ? ORDER BY folder_id ASC')
    .pluck()
  const selectAssetTags = db.prepare<
    [string],
    { id: string; name: string; source: 'user' | 'ai' | 'eagle'; confidence: number | null }
  >(`
    SELECT t.id, t.name, at.source, at.confidence
    FROM asset_tags at
    JOIN tags t ON t.id = at.tag_id
    WHERE at.asset_id = ?
    ORDER BY t.name_norm ASC, t.id ASC
  `)
  const selectAssetSources = db.prepare<
    [string],
    { id: string; url: string; domain: string; author: string; kind: string; is_primary: number; added_at: number }
  >(`
    SELECT id, url, domain, author, kind, is_primary, added_at
    FROM asset_sources
    WHERE asset_id = ?
    ORDER BY is_primary DESC, added_at ASC, id ASC
  `)

  mkdirSync(destDir, { recursive: true })

  const requiredBytes =
    assetRows
      .filter(a => a.status === 'ok')
      .reduce((sum, a) => sum + a.file_size, 0) + EXPORT_OVERHEAD_BYTES
  checkFreeSpace(destDir, requiredBytes)

  const reservedNames = new Set<string>(['manifest.json'])
  const missingItems: Array<{ id: string; fileName: string; relPath: string }> = []
  const errors: Array<{ id: string; fileName: string; reason: string }> = []
  const exportedItems: Array<Record<string, unknown>> = []
  let exportedFiles = 0

  for (const asset of assetRows) {
    if (asset.status === 'missing') {
      missingItems.push({
        id: asset.id,
        fileName: asset.file_name,
        relPath: toPosixRelative(asset.rel_path),
      })
      continue
    }

    let srcPath: string
    let proof = null
    try {
      srcPath = safePath(root, asset.rel_path_raw)
      proof = inspect(root, asset.rel_path_raw)
    } catch {
      errors.push({ id: asset.id, fileName: asset.file_name, reason: 'SOURCE_UNAVAILABLE' })
      continue
    }

    if (!proof) {
      missingItems.push({
        id: asset.id,
        fileName: asset.file_name,
        relPath: toPosixRelative(asset.rel_path),
      })
      continue
    }

    if (proof.sha256 !== asset.sha256) {
      errors.push({ id: asset.id, fileName: asset.file_name, reason: 'HASH_MISMATCH' })
      continue
    }

    let exportedFile: string
    try {
      for (;;) {
        exportedFile = chooseUniqueFileName(destDir, asset.file_name, reservedNames)
        try {
          copyFileSync(srcPath, join(destDir, exportedFile), constants.COPYFILE_EXCL)
          break
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      }
      if (hashFileSha256(join(destDir, exportedFile)) !== asset.sha256) {
        errors.push({ id: asset.id, fileName: asset.file_name, reason: 'COPY_VERIFY_FAILED' })
        continue
      }
    } catch (error) {
      // Never unlink a public path on error. It may belong to a competing writer.
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'COPY_FAILED'
      errors.push({ id: asset.id, fileName: asset.file_name, reason: code })
      continue
    }

    exportedFiles++
    exportedItems.push({
      id: asset.id,
      exportedFile,
      relPath: toPosixRelative(asset.rel_path),
      fileName: asset.file_name,
      ext: asset.ext,
      mediaKind: asset.media_kind,
      mimeType: asset.mime_type,
      fileSize: asset.file_size,
      width: asset.width,
      height: asset.height,
      durationMs: asset.duration_ms,
      sha256: asset.sha256,
      contentRev: asset.content_rev,
      status: asset.status,
      title: asset.title,
      author: asset.author,
      notes: asset.notes,
      rating: asset.rating,
      reviewedAt: asset.reviewed_at,
      addedAt: asset.added_at,
      createdAt: asset.created_at,
      modifiedAt: asset.modified_at,
      folderIds: selectAssetFolders.all(asset.id),
      tags: selectAssetTags.all(asset.id),
      sources: selectAssetSources.all(asset.id).map(s => ({
        id: s.id,
        url: s.url,
        domain: s.domain,
        author: s.author,
        kind: s.kind,
        isPrimary: s.is_primary === 1,
        addedAt: s.added_at,
      })),
    })
  }

  const manifest = {
    formatVersion: 1,
    vaultId,
    exportedAt: new Date().toISOString(),
    rootFolderId: rootFolder.id,
    rootFolderName: rootFolder.name,
    folders: subtreeFolders.map(f => ({
      id: f.id,
      parentId: f.parent_id,
      name: f.name,
      description: f.description,
      color: f.color,
      icon: f.icon,
      sortOrder: f.sort_order,
      createdAt: f.created_at,
    })),
    items: exportedItems,
    missingItems,
    errors,
  }

  publishJsonExclusive(destDir, 'manifest.json', manifest)

  return {
    folderName: rootFolder.name,
    exportedFiles,
    missingCount: missingItems.length,
    errorCount: errors.length,
    missingItems,
    errors,
  }
}

const FOLDER_INVALID_RE = /[\p{Cc}\p{Cs}<>:"/\\|?*]/gu
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu

function shortenUtf8(text: string, maxChars: number, maxBytes: number): string {
  let out = ''
  let chars = 0
  let bytes = 0
  for (const ch of text) {
    const b = Buffer.byteLength(ch)
    if (chars + 1 > maxChars || bytes + b > maxBytes) break
    out += ch
    chars++
    bytes += b
  }
  return out.replace(/[. ]+$/, '')
}

export function safeOsFolderSegment(rawName: string, n = 1): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid folder suffix')
  let clean = rawName.normalize('NFC').replace(FOLDER_INVALID_RE, '_').replace(/[. ]+$/, '').trim()
  if (!clean || clean === '.' || clean === '..') clean = '_'
  if (WINDOWS_DEVICE_RE.test(clean)) clean = '_' + clean
  const suffix = n > 1 ? `-${n}` : ''
  let base = shortenUtf8(clean, 100 - suffix.length, 200 - Buffer.byteLength(suffix))
  if (!base || base === '.' || base === '..') base = '_'
  let result = base + suffix
  if (WINDOWS_DEVICE_RE.test(result)) {
    base = shortenUtf8('_' + base, 100 - suffix.length, 200 - Buffer.byteLength(suffix)) || '_'
    result = base + suffix
  }
  return result
}

function chooseUniqueFolderSegment(rawName: string, reserved: Set<string>): string {
  for (let n = 1; ; n++) {
    const candidate = safeOsFolderSegment(rawName, n)
    const key = pathKey(candidate)
    if (!reserved.has(key)) {
      reserved.add(key)
      return candidate
    }
  }
}

export type ExportOsFoldersCallOptions = {
  destDir: string
  multiFolderMode?: OsFolderExportMultiMode
  unfolderedFolderName?: string
  exportId?: string
  onProgress?: (progress: OsFolderExportProgress) => void
  shouldCancel?: () => boolean
}

/**
 * Zero Lock-in export: copies active (non-trashed) originals into real OS directories
 * mirroring the user's virtual folder tree. Strictly read-only on Vault originals and SQLite.
 */
export async function exportLibraryToOsFolders(
  root: string,
  db: Database.Database,
  options: ExportOsFoldersCallOptions,
): Promise<OsFolderExportResult> {
  const {
    destDir,
    multiFolderMode = 'first',
    unfolderedFolderName = '_Unfoldered',
    exportId = uuid7(),
    onProgress,
    shouldCancel,
  } = options

  assertSafeExportDestination(root, destDir, false)

  const existingStat = lstatSync(destDir, { throwIfNoEntry: false })
  if (existingStat) {
    let entries: string[]
    try {
      entries = readdirSync(destDir)
    } catch (err) {
      if (isAccessDeniedError(err)) throw safeDomainError('EXPORT_ACCESS_DENIED')
      throw safeDomainError('EXPORT_FAILED', 'Unable to inspect export destination')
    }
    if (entries.length > 0) {
      throw safeDomainError('EXPORT_NOT_EMPTY', 'Export destination folder must be empty')
    }
  } else {
    try {
      mkdirSync(destDir, { recursive: true })
    } catch (err) {
      if (isAccessDeniedError(err)) throw safeDomainError('EXPORT_ACCESS_DENIED')
      throw safeDomainError('EXPORT_FAILED', 'Unable to create export destination')
    }
  }

  const snapshotData = db.transaction(() => {
    const folders = db
      .prepare<[], Pick<FolderRow, 'id' | 'parent_id' | 'name' | 'sort_order' | 'created_at'>>(`
        SELECT id, parent_id, name, sort_order, created_at
        FROM main.folders
        ORDER BY parent_id IS NOT NULL, sort_order ASC, created_at ASC, id ASC
      `)
      .all()

    const assets = db
      .prepare<[], Pick<AssetCollectionRow, 'id' | 'rel_path' | 'rel_path_raw' | 'file_name' | 'file_size' | 'sha256' | 'status'>>(`
        SELECT id, rel_path, rel_path_raw, file_name, file_size, sha256, status
        FROM main.assets
        WHERE is_trashed = 0
        ORDER BY added_at ASC, id ASC
      `)
      .all()

    const memberships = db
      .prepare<[], { asset_id: string; folder_id: string }>(`
        SELECT af.asset_id, af.folder_id
        FROM main.asset_folders af
        JOIN main.folders f ON f.id = af.folder_id
        JOIN main.assets a ON a.id = af.asset_id
        WHERE a.is_trashed = 0
        ORDER BY af.added_at ASC, f.sort_order ASC, f.name ASC, af.folder_id ASC
      `)
      .all()

    return { folders, assets, memberships }
  })()

  // Build deterministic sanitized OS directory path per virtual folder.
  const folderById = new Map(snapshotData.folders.map(f => [f.id, f]))
  const childrenByParent = new Map<string | null, typeof snapshotData.folders>()
  for (const folder of snapshotData.folders) {
    const parentId = folder.parent_id && folderById.has(folder.parent_id) && folder.parent_id !== folder.id
      ? folder.parent_id
      : null
    let list = childrenByParent.get(parentId)
    if (!list) {
      list = []
      childrenByParent.set(parentId, list)
    }
    list.push(folder)
  }

  const rootReserved = new Set<string>()
  const unfolderedSegment = chooseUniqueFolderSegment(unfolderedFolderName || '_Unfoldered', rootReserved)
  const reservedByParentKey = new Map<string, Set<string>>([['', rootReserved]])
  const folderPathById = new Map<string, string[]>()

  const queue: Array<{ id: string | null; segments: string[]; key: string }> = [{ id: null, segments: [], key: '' }]
  const visitedFolders = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()!
    const children = childrenByParent.get(current.id) ?? []
    let siblings = reservedByParentKey.get(current.key)
    if (!siblings) {
      siblings = new Set<string>()
      reservedByParentKey.set(current.key, siblings)
    }
    for (const child of children) {
      if (visitedFolders.has(child.id)) continue
      visitedFolders.add(child.id)
      const seg = chooseUniqueFolderSegment(child.name, siblings)
      const childSegments = [...current.segments, seg]
      const childKey = childSegments.map(s => pathKey(s)).join('/')
      folderPathById.set(child.id, childSegments)
      queue.push({ id: child.id, segments: childSegments, key: childKey })
    }
  }

  const folderIdsByAsset = new Map<string, string[]>()
  for (const m of snapshotData.memberships) {
    if (!folderPathById.has(m.folder_id)) continue
    let list = folderIdsByAsset.get(m.asset_id)
    if (!list) {
      list = []
      folderIdsByAsset.set(m.asset_id, list)
    }
    if (!list.includes(m.folder_id)) list.push(m.folder_id)
  }

  type PlannedAsset = {
    asset: (typeof snapshotData.assets)[number]
    targets: Array<{ segments: string[]; isUnfoldered: boolean }>
  }

  const plan: PlannedAsset[] = []
  let totalSteps = 0
  let requiredBytes = EXPORT_OVERHEAD_BYTES

  for (const asset of snapshotData.assets) {
    const fids = folderIdsByAsset.get(asset.id) ?? []
    let targets: Array<{ segments: string[]; isUnfoldered: boolean }>
    if (fids.length === 0) {
      targets = [{ segments: [unfolderedSegment], isUnfoldered: true }]
    } else if (multiFolderMode === 'all') {
      targets = fids.map(fid => ({ segments: folderPathById.get(fid)!, isUnfoldered: false }))
    } else {
      targets = [{ segments: folderPathById.get(fids[0])!, isUnfoldered: false }]
    }
    plan.push({ asset, targets })
    if (asset.status === 'ok') {
      totalSteps += targets.length
      requiredBytes += asset.file_size * targets.length
    } else {
      totalSteps += 1
    }
  }

  checkFreeSpace(destDir, requiredBytes)

  const createdDirs = new Set<string>()
  const reservedFilesByDir = new Map<string, Set<string>>()
  const missingItems: Array<{ id: string; fileName: string; relPath: string }> = []
  const errors: Array<{ id: string; fileName: string; reason: string }> = []
  let exportedFiles = 0
  let unfolderedFiles = 0
  let doneSteps = 0
  let cancelled = false

  const emitProgress = (phase: OsFolderExportProgress['phase']) => {
    onProgress?.({
      exportId,
      phase,
      total: totalSteps,
      done: doneSteps,
      copied: exportedFiles,
      missing: missingItems.length,
      errors: errors.length,
    })
  }

  emitProgress('scanning')

  for (let i = 0; i < plan.length; i++) {
    if (i > 0) await setImmediate()
    if (shouldCancel?.()) {
      cancelled = true
      break
    }

    const { asset, targets } = plan[i]
    if (asset.status !== 'ok') {
      missingItems.push({
        id: asset.id,
        fileName: asset.file_name,
        relPath: toPosixRelative(asset.rel_path),
      })
      doneSteps++
      emitProgress('exporting')
      continue
    }

    let srcPath: string
    let proof: ReturnType<typeof inspect> = null
    try {
      srcPath = safePath(root, asset.rel_path_raw)
      proof = inspect(root, asset.rel_path_raw)
    } catch {
      errors.push({ id: asset.id, fileName: asset.file_name, reason: 'SOURCE_UNAVAILABLE' })
      doneSteps += targets.length
      emitProgress('exporting')
      continue
    }

    if (!proof) {
      missingItems.push({
        id: asset.id,
        fileName: asset.file_name,
        relPath: toPosixRelative(asset.rel_path),
      })
      doneSteps += targets.length
      emitProgress('exporting')
      continue
    }

    if (proof.sha256 !== asset.sha256) {
      errors.push({ id: asset.id, fileName: asset.file_name, reason: 'HASH_MISMATCH' })
      doneSteps += targets.length
      emitProgress('exporting')
      continue
    }

    for (const target of targets) {
      if (shouldCancel?.()) {
        cancelled = true
        break
      }
      const targetAbsDir = join(destDir, ...target.segments)
      const dirKey = target.segments.map(s => pathKey(s)).join('/')
      try {
        if (!createdDirs.has(dirKey)) {
          mkdirSync(targetAbsDir, { recursive: true })
          createdDirs.add(dirKey)
        }
        let reserved = reservedFilesByDir.get(dirKey)
        if (!reserved) {
          reserved = new Set<string>()
          reservedFilesByDir.set(dirKey, reserved)
        }
        let exportedFile: string
        for (;;) {
          exportedFile = chooseUniqueFileName(targetAbsDir, asset.file_name, reserved)
          try {
            copyFileSync(srcPath, join(targetAbsDir, exportedFile), constants.COPYFILE_EXCL)
            break
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
          }
        }
        if (hashFileSha256(join(targetAbsDir, exportedFile)) !== asset.sha256) {
          errors.push({ id: asset.id, fileName: asset.file_name, reason: 'COPY_VERIFY_FAILED' })
        } else {
          exportedFiles++
          if (target.isUnfoldered) unfolderedFiles++
        }
      } catch (error) {
        if (isAccessDeniedError(error)) {
          errors.push({ id: asset.id, fileName: asset.file_name, reason: 'EXPORT_ACCESS_DENIED' })
        } else {
          const code =
            error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
              ? error.code
              : 'COPY_FAILED'
          errors.push({ id: asset.id, fileName: asset.file_name, reason: code })
        }
      }
      doneSteps++
      emitProgress('exporting')
    }
    if (cancelled) break
  }

  emitProgress(cancelled ? 'cancelled' : 'done')

  return {
    exportId,
    cancelled,
    multiFolderMode,
    totalAssets: snapshotData.assets.length,
    exportedFiles,
    foldersCreated: createdDirs.size,
    unfolderedFiles,
    missingCount: missingItems.length,
    errorCount: errors.length,
    missingItems,
    errors,
  }
}
