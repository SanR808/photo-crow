import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { AssetDetail, ClipStatus, DuplicateRule, ExactChoice, ExactPreview } from '@photo-crow/shared-types'
import { inspect, sameFile, uuid7 } from './files'
import { safeDomainError, syncAssetFts, verifyFtsConsistency } from './fts'
import { readDuplicateRule, sourceDomain } from './import'
import { resolveFolderPath } from './tree'
import type { openCoreVault, openReadOnlySnapshotVault } from './vault'

type Writer = ReturnType<typeof openCoreVault>
type Access = Writer | ReturnType<typeof openReadOnlySnapshotVault>
type Folder = { id: string; parent: string | null; name: string }

function check(value: unknown): asserts value {
  if (!value) throw safeDomainError('CONFLICT_STALE')
}

function links(db: Writer['db'], id: string) {
  return {
    tags: db.prepare('SELECT tag_id, source, confidence FROM asset_tags WHERE asset_id=? ORDER BY tag_id').all(id),
    folders: db.prepare('SELECT folder_id, added_at FROM asset_folders WHERE asset_id=? ORDER BY folder_id').all(id),
  }
}

// Compute the same plan twice, retaining only generated IDs and timestamps.
// No tentative writes (even rolled-back writes) during preview.
function plan(vault: Writer, choice: ExactChoice, now: number, ids: string[]) {
  const { db } = vault
  const { opId, assetId, notes, rating, useRating } = choice
  check(typeof notes === 'string' && notes.length <= 50_000 && !notes.includes('\0') &&
    typeof useRating === 'boolean' && (rating === null ? !useRating :
      Number.isInteger(rating) && rating >= 0 && rating <= 5))
  const input = vault.exactInput(opId, assetId)
  const { p } = input
  const before = vault.getAssetDetail(assetId)
  check(before && before.sha256 === p.stage?.sha256)
  const after = structuredClone(before)
  const warnings: string[] = []
  let n = 0
  function nextId() {
    if (n === ids.length) ids.push(uuid7())
    return ids[n++]
  }
  const { clip, targetFolderId, treePath } = p
  for (const [field, label] of [['title', 'Название'], ['author', 'Автор']] as const) {
    const incoming = clip?.[field]
    if (!incoming || incoming === before[field]) continue
    if (before[field]) warnings.push(`${label} из клипа «${incoming}» не заменит поле карточки.`)
    else after[field] = incoming
  }
  if (notes.trim() && notes !== before.notes) {
    if (before.notes) warnings.push('Прежняя заметка останется. Новый текст добавится с новой строки.')
    after.notes = before.notes ? before.notes + '\n' + notes : notes
    check(after.notes.length <= 50_000)
  }
  if (rating !== null && rating !== before.rating) {
    warnings.push(useRating ? `Рейтинг изменится с ${before.rating} на ${rating}.` : 'Останется прежний рейтинг.')
    if (useRating) after.rating = rating
  }

  for (const url of new Set([clip?.pageUrl, clip?.url])) {
    if (!url || !clip) continue
    const prior = before.sources.find(s => s.url === url)
    if (prior) {
      if (clip.author && prior.author !== clip.author) warnings.push(`У источника ${url} сохранится прежний автор.`)
      continue
    }
    after.sources.push({
      id: nextId(), assetId, url, domain: sourceDomain(url), author: clip.author ?? '',
      kind: url === clip.pageUrl ? 'page' : 'image', isPrimary: !after.sources.length, addedAt: now,
    })
  }
  for (const id of new Set(clip?.tagIds)) {
    if (before.tags.some(t => t.id === id)) continue
    const tag = db.prepare<[string], { name: string }>('SELECT name FROM tags WHERE id=?').get(id)
    if (!tag) warnings.push('Удалённый тег будет пропущен.')
    else after.tags.push({ id, name: tag.name, source: 'user' })
  }

  const folderPaths: Record<string, string> = {}
  const created: Folder[] = []
  for (const id of new Set([...before.folderIds, ...(clip?.folderIds ?? [])])) {
    const names = resolveFolderPath(db, id)
    if (!names) {
      check(!before.folderIds.includes(id))
      warnings.push('Удалённая папка будет пропущена.')
      continue
    }
    folderPaths[id] = names.join(' / ')
    if (!after.folderIds.includes(id)) after.folderIds.push(id)
  }
  if (targetFolderId || treePath) {
    const names = targetFolderId ? resolveFolderPath(db, targetFolderId) : []
    if (!names) warnings.push('Папка назначения удалена. Ветка не будет создана.')
    else {
      let parent: string | null = targetFolderId ?? null
      const find = db.prepare<[string | null, string], string>(
        'SELECT id FROM folders WHERE parent_id IS ? AND name=? ORDER BY sort_order, id LIMIT 2').pluck()
      for (const name of treePath ?? []) {
        const existing: string[] = find.all(parent, name)
        check(existing.length <= 1)
        const id: string = existing[0] ?? nextId()
        if (!existing.length) created.push({ id, name, parent })
        names.push(name)
        parent = id
      }
      check(parent)
      folderPaths[parent] = names.join(' / ')
      if (!after.folderIds.includes(parent)) after.folderIds.push(parent)
    }
  }
  return { input, before, after, folderPaths, created, warnings, links: links(db, assetId) }
}

function ordered(detail: AssetDetail) {
  const copy = structuredClone(detail)
  copy.sources.sort((a,b) => a.id.localeCompare(b.id))
  copy.tags.sort((a,b) => a.id.localeCompare(b.id))
  copy.folderIds.sort()
  return copy
}

function apply(vault: Writer, state: ReturnType<typeof plan>) {
  const { db } = vault
  const { input: { p, row, matches }, before, after, created, folderPaths } = state
  const { id, docid } = after
  const now = Date.now()
  const tags = after.tags.slice(before.tags.length)
  const folders = after.folderIds.slice(before.folderIds.length)
  const sources = after.sources.slice(before.sources.length)
  for (const f of created) db.prepare(`INSERT INTO folders(id,parent_id,name,sort_order,created_at)
    SELECT ?,?,?,coalesce(max(sort_order),-1)+1,? FROM folders WHERE parent_id IS ?`)
    .run(f.id, f.parent, f.name, now, f.parent)
  for (const folder of folders) db.prepare('INSERT INTO asset_folders(asset_id,folder_id,added_at) VALUES(?,?,?)')
    .run(id, folder, now)
  for (const tag of tags) db.prepare("INSERT INTO asset_tags(asset_id,tag_id,source) VALUES(?,?,'user')").run(id, tag.id)
  for (const s of sources) db.prepare(`INSERT INTO asset_sources(id,asset_id,url,domain,author,kind,is_primary,added_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(s.id, id, s.url, s.domain, s.author, s.kind, Number(s.isPrimary), s.addedAt)
  after.modifiedAt = now
  check(db.prepare('UPDATE assets SET title=?,author=?,notes=?,rating=?,modified_at=? WHERE id=?')
    .run(after.title, after.author, after.notes, after.rating, now, id).changes === 1)
  syncAssetFts(db, [docid])

  // Keep the two terminal representations understood by older journals:
  // a clip adds sources, a local selection cancels publication of its copy.
  const outcome = p.clip ? 'source_added' : 'opened'
  const status = p.clip ? 'done' : 'cancelled'
  p.exactMerged = true
  const payload = JSON.stringify(p)
  check(db.prepare(`UPDATE file_ops SET state=?,outcome=?,result_asset_id=?,payload_json=?,updated_at=?,error_code=NULL
    WHERE op_id=? AND state='attention' AND error_code='DUPLICATE_SHA256' AND payload_json=?`)
    .run(status, outcome, id, payload, now, row.op_id, row.payload_json).changes === 1)
  check(db.prepare(`SELECT 1 FROM file_ops WHERE op_id=? AND state=? AND outcome=? AND result_asset_id=?
    AND payload_json=? AND error_code IS NULL`).get(row.op_id, status, outcome, id, payload))
  const actual = vault.getAssetDetail(id)
  check(actual && isDeepStrictEqual(ordered(actual), ordered(after)))
  const expected = state.links
  for (const t of tags) expected.tags.push({ tag_id: t.id, source: 'user', confidence: null })
  for (const f of folders) expected.folders.push({ folder_id: f, added_at: now })
  const saved = links(db, id)
  check(isDeepStrictEqual(new Set(saved.tags), new Set(expected.tags)) &&
    isDeepStrictEqual(new Set(saved.folders), new Set(expected.folders)))
  for (const folder of after.folderIds) check(resolveFolderPath(db, folder)?.join(' / ') === folderPaths[folder])
  check(verifyFtsConsistency(db, [docid]).ok)
  const target = matches.find(match => match.id === id)!
  const original = inspect(vault.root, target.rel_path_raw)
  check(original && original.sha256 === after.sha256 && `${original.dev}:${original.ino}` === target.file_identity &&
    sameFile(inspect(vault.root, p.temp), p.stage))
  return { opId: row.op_id, assetId: id, outcome } as ClipStatus
}

export function createExactService(access: Access) {
  const { db, sessionId, vaultId } = access
  let pending: { token: string; choice: ExactChoice; now: number; ids: string[]; state: ReturnType<typeof plan> } | undefined
  function current(session: string) {
    check(db.open && session === sessionId && session === access.sessionId && vaultId === access.vaultId)
  }
  function writer(session: string) {
    current(session)
    if (access.readOnly || db.readonly) throw safeDomainError('READ_ONLY')
    check(!db.inTransaction)
    return access
  }
  function getDuplicateRule(session: string): DuplicateRule {
    current(session)
    return readDuplicateRule(db)
  }
  function setDuplicateRule(session: string, rule: DuplicateRule): DuplicateRule {
    writer(session)
    check(rule === 'ask' || rule === 'copy')
    db.transaction(() => {
      if (rule === 'ask') db.prepare("DELETE FROM kv_meta WHERE key='duplicateRule.v1'").run()
      else db.prepare("INSERT OR REPLACE INTO kv_meta VALUES('duplicateRule.v1','copy')").run()
      check(getDuplicateRule(session) === rule)
    }).immediate()
    return rule
  }
  function previewExact(session: string, choice: ExactChoice): ExactPreview {
    const vault = writer(session)
    pending = undefined
    const now = Date.now(), token = randomUUID(), ids: string[] = []
    const state = plan(vault, choice, now, ids)
    pending = { token, choice: structuredClone(choice), now, ids, state }
    const { before, after, warnings, folderPaths } = state
    return structuredClone({ token, before, after, warnings, folderPaths })
  }
  function cancelExact(session: string, token: string) {
    writer(session)
    if (pending?.token === token) pending = undefined
  }
  function confirmExact(session: string, token: string): ClipStatus {
    const vault = writer(session)
    check(pending && pending.token === token)
    const { state, choice, now, ids } = pending
    pending = undefined
    const result = db.transaction(() => {
      check(isDeepStrictEqual(plan(vault, choice, now, ids), state))
      return apply(vault, state)
    }).immediate()
    const { before, after } = state
    vault.afterMerge({
      comparisonId: token, primaryId: after.id, sourceIds: [],
      tagIds: after.tags.slice(before.tags.length).map(t => t.id),
      folderIds: after.folderIds.slice(before.folderIds.length),
      appendNotes: after.notes !== before.notes || after.title !== before.title || after.author !== before.author,
      useRating: before.rating !== after.rating,
    }, after.id)
    vault.cleanUnusedStage(state.input.p)
    return result
  }
  return { getDuplicateRule, setDuplicateRule, previewExact, cancelExact, confirmExact }
}
