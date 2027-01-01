import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import type {
  AssetDetail, MergeChoice, MergePreview, MergeResult, SimilarComparison, SimilarPair,
} from '@photo-crow/shared-types'
import { syncAssetFts, verifyFtsConsistency } from './fts'
import { PHASH_VERSION } from './phash'
import { readPair } from './similar'
import { verifyBeforeCommit } from './thumbs'
import type { openCoreVault, openReadOnlySnapshotVault } from './vault'

type Access = ReturnType<typeof openCoreVault | typeof openReadOnlySnapshotVault>
type TagLink = { id: string; source: string; confidence: number | null }
type FolderLink = { id: string; addedAt: number }
type Card = { detail: AssetDetail; tags: TagLink[]; folders: FolderLink[]; hash: string }
type State = { left: Card; right: Card; folderPaths: Record<string, string> }

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new Error('INVALID_OR_STALE_MERGE')
}

function readState(access: Access, pair: SimilarPair): State {
  const { db } = access
  const { left, right } = readPair(access, pair)
  const folderPaths: Record<string, string> = {}
  const folder = db.prepare<[string], { name: string; parent: string | null }>(
    'SELECT name, parent_id AS parent FROM folders WHERE id=?')
  function card(detail: AssetDetail): Card {
    for (const folderId of detail.folderIds) {
      const names: string[] = [], seen = new Set<string>()
      let id: string | null = folderId
      while (id) {
        const row = folder.get(id)
        requireValid(row && !seen.has(id))
        seen.add(id)
        names.push(row.name)
        id = row.parent
      }
      folderPaths[folderId] = names.reverse().join(' / ')
    }
    const hash = db.prepare<[string, string], string>(
      'SELECT hex(hash_blob) FROM asset_phashes WHERE asset_id=? AND algorithm=?').pluck().get(detail.id, PHASH_VERSION)
    requireValid(hash)
    return {
      detail, hash,
      tags: db.prepare<[string], TagLink>(
        'SELECT tag_id AS id, source, confidence FROM asset_tags WHERE asset_id=? ORDER BY tag_id').all(detail.id),
      folders: db.prepare<[string], FolderLink>(
        'SELECT folder_id AS id, added_at AS addedAt FROM asset_folders WHERE asset_id=? ORDER BY folder_id').all(detail.id),
    }
  }
  return { left: card(left), right: card(right), folderPaths }
}

function verifyOriginals(access: Access, state: State) {
  requireValid(!access.readOnly)
  const conflict = access.db.prepare(`SELECT 1 FROM fs_conflicts c, json_each(c.candidates_json, '$.assetIds') ids
    WHERE c.resolved_at IS NULL AND ids.value=? LIMIT 1`)
  for (const { detail } of [state.left, state.right]) {
    const asset = access.getAssetForThumb(detail.id, detail.contentRev)
    requireValid(asset && !conflict.get(detail.id) && asset.sha256 === detail.sha256)
    verifyBeforeCommit(access.root, asset)
  }
}

function sides(state: State, id: string) {
  if (state.left.detail.id === id) return { primary: state.left, secondary: state.right }
  requireValid(state.right.detail.id === id)
  return { primary: state.right, secondary: state.left }
}

// Only transfer whole existing rows. A colliding URL may have a different
// author or kind, so it must remain on its original card, even for forged IPC.
function transfer<T extends { id: string }>(to: T[], from: T[], ids: string[]) {
  const available = new Set(from.map(row => row.id))
  const taken = new Set(to.map(row => row.id))
  const selected = new Set(ids)
  requireValid(selected.size === ids.length && ids.every(id => available.has(id) && !taken.has(id)))
  to.push(...from.filter(row => selected.has(row.id)))
  return from.filter(row => !selected.has(row.id))
}

function plan(before: State, choice: MergeChoice): State {
  const { sourceIds, tagIds, folderIds, appendNotes, useRating } = choice
  requireValid([sourceIds, tagIds, folderIds].every(Array.isArray) &&
    typeof appendNotes === 'boolean' && typeof useRating === 'boolean')
  const count = sourceIds.length + tagIds.length + folderIds.length
  requireValid(count <= 500 && (count || appendNotes || useRating))
  const after = structuredClone(before)
  const { primary, secondary } = sides(after, choice.primaryId)
  const a = primary.detail, b = secondary.detail
  const urls = new Set(a.sources.map(row => row.url))
  const oldCount = a.sources.length
  b.sources = transfer(a.sources, b.sources, sourceIds)
  for (const row of a.sources.slice(oldCount)) {
    requireValid(!urls.has(row.url))
    row.assetId = a.id
    row.isPrimary = row === a.sources[0]
  }
  if (b.sources.length) b.sources[0].isPrimary = true
  secondary.tags = transfer(primary.tags, secondary.tags, tagIds)
  secondary.folders = transfer(primary.folders, secondary.folders, folderIds)
  b.tags = transfer(a.tags, b.tags, tagIds)
  a.folderIds = primary.folders.map(row => row.id)
  b.folderIds = secondary.folders.map(row => row.id)
  if (appendNotes) {
    requireValid(b.notes.trim() && a.notes !== b.notes)
    a.notes = a.notes ? a.notes + '\n' + b.notes : b.notes
    requireValid(a.notes.length <= 50_000)
  }
  if (useRating) {
    requireValid(a.rating !== b.rating)
    a.rating = b.rating
  }
  return after
}

// SQL orders tags by name and folders by insertion time. Verify membership
// and all fields by stable ID regardless of presentation order.
function normalized(state: State) {
  const order = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  const result = structuredClone(state)
  for (const { detail, folders, tags } of [result.left, result.right]) {
    folders.sort(order)
    tags.sort(order)
    detail.sources.sort(order)
    detail.tags.sort(order)
    detail.folderIds.sort()
  }
  return result
}

function apply(db: Database.Database, after: State, choice: MergeChoice) {
  const { primary, secondary } = sides(after, choice.primaryId)
  const a = primary.detail, b = secondary.detail
  const moveSource = db.prepare('UPDATE asset_sources SET asset_id=?, is_primary=? WHERE id=? AND asset_id=?')
  for (const id of choice.sourceIds) {
    requireValid(moveSource.run(a.id, Number(a.sources[0].id === id), id, b.id).changes === 1)
  }
  if (choice.sourceIds.length && b.sources.length) {
    db.prepare('UPDATE asset_sources SET is_primary=1 WHERE asset_id=? AND id=?').run(b.id, b.sources[0].id)
  }
  const moveTag = db.prepare('UPDATE asset_tags SET asset_id=? WHERE asset_id=? AND tag_id=?')
  for (const id of choice.tagIds) requireValid(moveTag.run(a.id, b.id, id).changes === 1)
  const moveFolder = db.prepare('UPDATE asset_folders SET asset_id=? WHERE asset_id=? AND folder_id=?')
  for (const id of choice.folderIds) requireValid(moveFolder.run(a.id, b.id, id).changes === 1)
  a.modifiedAt = Date.now()
  db.prepare('UPDATE assets SET notes=?,rating=?,modified_at=? WHERE id=?').run(a.notes, a.rating, a.modifiedAt, a.id)
  if (choice.sourceIds.length || choice.tagIds.length || choice.folderIds.length) {
    b.modifiedAt = a.modifiedAt
    db.prepare('UPDATE assets SET modified_at=? WHERE id=?').run(b.modifiedAt, b.id)
  }
  syncAssetFts(db, [a.docid, b.docid])
}

export function createMergeService(access: Access) {
  const { db, sessionId, vaultId } = access
  let comparison: { id: string; pair: SimilarPair; before: State } | undefined
  let preview: { token: string; choice: MergeChoice; after: State } | undefined

  function check(session: string, write = true) {
    requireValid(db.open && session === sessionId && sessionId === access.sessionId && vaultId === access.vaultId)
    if (write && (access.readOnly || db.readonly)) throw Object.assign(new Error('READ_ONLY'), { code: 'READ_ONLY' })
  }

  function inspectSimilar(session: string, pair: SimilarPair): SimilarComparison {
    check(session, false)
    preview = comparison = undefined
    const before = readState(access, pair)
    if (!access.readOnly) comparison = { id: randomUUID(), pair: structuredClone(pair), before }
    return structuredClone({
      left: before.left.detail, right: before.right.detail,
      folderPaths: before.folderPaths, comparisonId: comparison?.id ?? null,
    })
  }

  function validate(id: string) {
    requireValid(comparison && comparison.id === id)
    const { before, pair } = comparison
    requireValid(isDeepStrictEqual(readState(access, pair), before))
    verifyOriginals(access, before)
    return { before, pair }
  }

  function previewMerge(session: string, choice: MergeChoice): MergePreview {
    check(session)
    preview = undefined
    const { before } = validate(choice.comparisonId)
    const after = plan(before, choice)
    const { primary, secondary } = sides(after, choice.primaryId)
    preview = { token: randomUUID(), choice: structuredClone(choice), after }
    return structuredClone({ token: preview.token, primary: primary.detail, secondary: secondary.detail })
  }

  function cancelMerge(session: string, token: string) {
    check(session)
    if (preview?.token === token) preview = undefined
  }

  function confirmMerge(session: string, token: string): MergeResult {
    check(session)
    requireValid(preview && preview.token === token && !db.inTransaction)
    const { choice, after } = preview
    preview = undefined
    const result = db.transaction(() => {
      const { pair } = validate(choice.comparisonId)
      apply(db, after, choice)
      const actual = readState(access, pair)
      requireValid(isDeepStrictEqual(normalized(actual), normalized(after)))
      const { primary, secondary } = sides(actual, choice.primaryId)
      requireValid(verifyFtsConsistency(db, [primary.detail.docid, secondary.detail.docid]).ok)
      verifyOriginals(access, actual)
      return { primary: primary.detail, secondary: secondary.detail }
    }).immediate()
    comparison = undefined
    if (!access.readOnly) access.afterMerge(choice, result.secondary.id)
    return result
  }

  return { inspectSimilar, previewMerge, confirmMerge, cancelMerge }
}
