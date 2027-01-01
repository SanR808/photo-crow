import Ajv, { type ValidateFunction } from 'ajv'
import { isDeepStrictEqual } from 'node:util'
import {
  normalizeSmartName, parseSavedQuery,
  type AssetDetail, type AssetSource, type AssetTagRef, type FolderItem, type SmartFolder, type TagItem,
} from '@photo-crow/shared-types'
import schema from '../../../fixtures/metadata-export.schema.json'
import { safeDomainError } from './fts'

export type MetadataV1 = {
  formatVersion: 1
  vaultId: string
  vaultName: string
  exportedAt: string
  assets: Array<Omit<AssetDetail, 'docid' | 'tags' | 'sources'> & {
    isTrashed: boolean
    trashedAt: number | null
    durationMs: number | null
    tags: Array<AssetTagRef & { confidence: number | null }>
    sources: Array<Omit<AssetSource, 'assetId'>>
  }>
  folders: Array<Omit<FolderItem, 'assetCount'>>
  tags: Array<Omit<TagItem, 'assetCount'> & { groupId: string | null }>
  tagGroups: Array<Pick<TagItem, 'id' | 'name' | 'nameNorm' | 'color'> & { sortOrder: number }>
  sources: AssetSource[]
  extensions?: {
    folderMemberships?: { version: 1; items: Array<{ assetId: string; folderId: string; addedAt: number }> }
    smartFolders?: { version: 1; items: SmartFolder[] }
  }
}

let checkShape: ValidateFunction<MetadataV1> | undefined

function requireValid(valid: unknown, field: string): asserts valid {
  if (!valid) throw safeDomainError('EXPORT_FAILED', 'Invalid metadata export: ' + field)
}

function byId<T extends { id: string }>(rows: T[]) {
  const index = new Map(rows.map(row => [row.id, row]))
  requireValid(index.size === rows.length, 'duplicate ID')
  return index
}

export function readSmartFolderQuery(text: string) {
  const parsed = parseSavedQuery(text)
  requireValid(parsed.ok, 'smart folder query')
  return parsed.query
}

// The schema is shared with offline readers. Cross-record invariants need
// more than JSON Schema, in particular the two representations of each source.
export function validateMetadataExport(value: unknown): asserts value is MetadataV1 {
  checkShape ??= new Ajv({ strict: true, ownProperties: true }).compile<MetadataV1>(schema)
  requireValid(checkShape(value), 'schema or version')
  const time = Date.parse(value.exportedAt)
  requireValid(Number.isFinite(time) && new Date(time).toISOString() === value.exportedAt, 'exportedAt')
  byId(value.assets)
  const folders = byId(value.folders)
  const tags = byId(value.tags)
  const groups = byId(value.tagGroups)
  const sources = byId(value.sources)
  for (const tag of tags.values()) {
    requireValid(tag.groupId === null || groups.has(tag.groupId), 'groupId')
  }
  const visited = new Set<string>()
  for (const folder of folders.values()) {
    let id: string | null = folder.id
    const ancestors = new Set<string>()
    while (id !== null && !visited.has(id)) {
      const node = folders.get(id)
      requireValid(node && !ancestors.has(id), 'folder ancestry')
      ancestors.add(id)
      id = node.parentId
    }
    for (const ancestor of ancestors) visited.add(ancestor)
  }

  const membership = new Set<string>()
  for (const asset of value.assets) {
    requireValid(asset.isTrashed === (asset.trashedAt !== null), 'trash state')
    for (const id of asset.folderIds) {
      requireValid(folders.has(id), 'folderId')
      membership.add(JSON.stringify([asset.id, id]))
    }
    for (const tag of byId(asset.tags).values()) {
      requireValid(tags.get(tag.id)?.name === tag.name, 'tag')
    }
    const urls = new Set<string>()
    let primary = 0
    for (const source of asset.sources) {
      const url = URL.parse(source.url)
      requireValid(url && /^https?:$/.test(url.protocol) && !urls.has(source.url), 'source URL')
      urls.add(source.url)
      if (source.isPrimary) primary++
      requireValid(isDeepStrictEqual(sources.get(source.id), { ...source, assetId: asset.id }), 'source')
      sources.delete(source.id)
    }
    requireValid(primary <= 1, 'primary source')
  }
  requireValid(sources.size === 0, 'orphan source')
  const smartFolders = value.extensions?.smartFolders
  if (smartFolders) {
    for (const folder of byId(smartFolders.items).values()) {
      requireValid(folder.name === normalizeSmartName(folder.name), 'smart folder name')
      // Keep unresolved tag/folder IDs intact. Only executing a query needs a live taxonomy.
      readSmartFolderQuery(JSON.stringify(folder.query))
    }
  }
  const extension = value.extensions?.folderMemberships
  if (extension) {
    for (const row of extension.items) {
      requireValid(membership.delete(JSON.stringify([row.assetId, row.folderId])), 'membership')
    }
    requireValid(membership.size === 0, 'incomplete memberships')
  }
}

export function readMetadataExport(text: string): MetadataV1 {
  const value: unknown = JSON.parse(text)
  validateMetadataExport(value)
  return value
}
