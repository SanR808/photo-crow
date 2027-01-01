import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssetDetail } from '@photo-crow/shared-types'
import { createExactService } from './exact'
import * as fts from './fts'
import { openCoreVault, openReadOnlySnapshotVault } from './vault'

const scratch = resolve('.scratch')
type Core = ReturnType<typeof openCoreVault>

function digest(path: string) {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
}

function links(detail: AssetDetail) {
  return {
    urls: detail.sources.map(s => s.url).sort(),
    tags: detail.tags.map(t => t.id).sort(),
    folders: detail.folderIds.toSorted(),
  }
}

async function seed(core: Core, dir: string) {
  const { db, sessionId: session, vaultId } = core
  const service = createExactService(core)
  const source = join(dir, 'test.svg')
  writeFileSync(source, '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><circle r="8" fill="red"/></svg>')
  const [item] = (await core.importFiles([source])).items
  expect(item.outcome).toBe('imported')
  const assetId = item.assetId!
  const original = join(core.root, item.relPath!)
  const manual = { title: 'SilverCanvas', author: 'Curator', notes: 'First', rating: 5 }
  core.updateAssetMeta(assetId, manual)
  const priorUrl = 'https://example.test/older'
  core.addAssetSource(assetId, { url: priorUrl, author: 'FirstArtist', kind: 'page' })
  const folder = core.createFolder({ name: 'Studies' }).id
  const incomingFolder = core.createFolder({ name: 'Studies', parentId: folder }).id
  core.setAssetsFolder([assetId], folder, true)
  db.prepare('UPDATE asset_folders SET added_at=42 WHERE folder_id=?').run(folder)
  const tag = core.addTagByNameToAssets([assetId], 'Pastel').id
  db.prepare("UPDATE asset_tags SET source='ai', confidence=0.75 WHERE tag_id=?").run(tag)
  const incomingTag = core.createTag('Ёлка').id
  const pairingId = randomUUID()
  function request(page: string) {
    const data = {
      pageUrl: 'https://example.test/' + page, url: 'https://cdn.example.test/art.svg',
      author: 'NewArtist', title: 'OriginalTitle', tagIds: [tag, incomingTag], folderIds: [folder, incomingFolder],
    }
    return {
      ...data, vaultId, sessionId: session, pairingId, opId: randomUUID(), path: source,
      fingerprint: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    }
  }
  const req = request('newpage')
  const stage = join(core.root, '.photocrow', 'staging', req.opId, 'part')
  const choice = { opId: req.opId, assetId, notes: 'Second', rating: 2, useRating: true }
  async function queue() {
    expect(await core.importClip(req)).toMatchObject({ outcome: 'attention', errorCode: 'DUPLICATE_SHA256' })
    expect(digest(stage)).toBe(digest(source))
  }
  function state() {
    return {
      meta: db.prepare('SELECT * FROM kv_meta ORDER BY key').all(),
      assets: db.prepare('SELECT * FROM assets ORDER BY docid').all(),
      sources: db.prepare('SELECT * FROM asset_sources ORDER BY id').all(),
      tags: db.prepare('SELECT * FROM asset_tags ORDER BY asset_id, tag_id').all(),
      folders: db.prepare('SELECT * FROM asset_folders ORDER BY asset_id, folder_id').all(),
      tagList: db.prepare('SELECT * FROM tags ORDER BY id').all(),
      folderList: db.prepare('SELECT * FROM folders ORDER BY id').all(),
      operations: db.prepare('SELECT * FROM file_ops ORDER BY op_id').all(),
      conflicts: db.prepare('SELECT * FROM fs_conflicts ORDER BY id').all(),
      full: db.prepare('SELECT rowid, * FROM assets_fts ORDER BY rowid').all(),
      tri: db.prepare('SELECT rowid, * FROM assets_trigram_fts ORDER BY rowid').all(),
      bytes: [source, original, stage].map(digest),
      undo: core.getUndoState(),
    }
  }
  function reject(token: string) {
    const before = state()
    expect(() => service.confirmExact(session, token)).toThrow()
    expect(db.inTransaction).toBe(false)
    expect(state()).toEqual(before)
  }
  return {
    db, session, service, original, source, stage, assetId, manual, priorUrl, folder, tag, incomingFolder,
    incomingTag, request, req, queue, choice, state, reject,
  }
}

describe.runIf(process.platform === 'win32')('H3 · exact SHA-256 decisions', () => {
  let dir: string
  let core: Core
  let f: Awaited<ReturnType<typeof seed>>
  beforeEach(async () => {
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'exact-'))
    core = openCoreVault(join(dir, 'vault'), { method: 'copy' })
    f = await seed(core, dir)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    core?.close()
    expect(dirname(realpathSync.native(dir))).toBe(scratch)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  it('H3.1 · persists the rule in one Vault, resets it, and never auto-merges multiple matches', async () => {
    const { service, session, source, assetId, req, choice } = f
    expect(service.getDuplicateRule(session)).toBe('ask')
    expect(() => service.setDuplicateRule(randomUUID(), 'copy')).toThrow()
    service.setDuplicateRule(session, 'copy')
    const other = openCoreVault(join(dir, 'other'))
    try {
      expect(createExactService(other).getDuplicateRule(other.sessionId)).toBe('ask')
    } finally { other.close() }
    core.close()
    core = openCoreVault(join(dir, 'vault'), { method: 'copy' })
    const api = createExactService(core)
    const now = core.sessionId
    expect(api.getDuplicateRule(now)).toBe('copy')
    const [copy] = (await core.importFiles([source])).items
    expect(copy.outcome).toBe('imported')
    expect(copy.assetId).not.toBe(assetId)
    expect(digest(join(core.root, copy.relPath!))).toBe(digest(source))
    const initial = core.getAssetDetail(assetId)
    expect((await core.importClip({ ...req, sessionId: now })).outcome).toBe('attention')
    expect(core.listDuplicates()[0].matches).toHaveLength(2)
    expect(() => api.previewExact(now, { ...choice, assetId: '' })).toThrow()
    const plan = api.previewExact(now, { ...choice, assetId: copy.assetId! })
    expect(plan.after.id).toBe(copy.assetId)
    expect(api.confirmExact(now, plan.token).assetId).toBe(copy.assetId)
    expect(core.getAssetDetail(assetId)).toEqual(initial)
    expect(core.assetCount()).toBe(2)
    api.setDuplicateRule(now, 'ask')
    core.close()
    core = openCoreVault(join(dir, 'vault'))
    expect(createExactService(core).getDuplicateRule(core.sessionId)).toBe('ask')
  })

  it.each(['trashed', 'unavailable', 'conflict', 'wrong bytes', 'same hash, new identity'])(
    'H3.1 · copy rule asks when the only match is %s', async reason => {
      const { service, session, db, assetId, original, source } = f
      service.setDuplicateRule(session, 'copy')
      switch (reason) {
        case 'trashed': core.trashAssets([assetId]); break
        case 'unavailable': renameSync(original, join(dir, 'held')); break
        case 'wrong bytes': writeFileSync(original, readFileSync(original, 'utf8').replace('red', 'tan')); break
        case 'same hash, new identity':
          renameSync(original, join(dir, 'held'))
          writeFileSync(original, readFileSync(source))
          break
        case 'conflict':
          db.prepare("INSERT INTO fs_conflicts VALUES (?, 'AMBIGUOUS_MOVE', ?, ?, NULL)")
            .run(randomUUID(), JSON.stringify({ assetIds: [assetId] }), Date.now())
          break
      }
      const previous = core.getAssetDetail(assetId)
      expect((await core.importFiles([source])).attention).toBe(1)
      expect(core.getAssetDetail(assetId)).toEqual(previous)
      expect(f.state().assets).toHaveLength(1)
    },
  )

  it('H3.2 · preserves rating by default, cancels without writes and refuses stale sessions and invalid plans', async () => {
    const { service, session, choice, manual } = f
    await f.queue()
    const before = f.state()
    const plan = service.previewExact(session, { ...choice, useRating: false })
    expect(plan.before).toMatchObject(manual)
    expect(plan.after).toMatchObject({ ...manual, notes: 'First\nSecond' })
    expect(plan.warnings.length).toBeGreaterThan(0)
    expect(plan.folderPaths[f.incomingFolder]).toContain('Studies')
    expect(plan.folderPaths[f.incomingFolder]).not.toBe(plan.folderPaths[f.folder])
    expect(() => service.confirmExact(randomUUID(), plan.token)).toThrow()
    service.cancelExact(session, plan.token)
    f.reject(plan.token)
    for (const bad of [
      { assetId: randomUUID() }, { opId: randomUUID() }, { notes: 'x'.repeat(50_000) },
      { rating: 6 }, { rating: 3.5 },
    ]) expect(() => service.previewExact(session, { ...choice, ...bad })).toThrow()
    expect(f.state()).toEqual(before)
    const next = service.previewExact(session, { ...choice, useRating: false })
    service.confirmExact(session, next.token)
    expect(core.getAssetDetail(choice.assetId)?.rating).toBe(5)
  })

  it('H3.2–3 · readOnlySnapshot cannot save a setting, prepare a merge or use a live confirmation token', async () => {
    await f.queue()
    const { service, session, choice } = f
    const { token } = service.previewExact(session, choice)
    const snap = core.createSnapshot()
    const path = join(core.root, '.photocrow', 'backups', snap.fileName)
    const hash = digest(path)
    const live = f.state()
    const ro = openReadOnlySnapshotVault(core.root, snap.fileName, core.vaultId)
    try {
      const api = createExactService(ro)
      expect(() => api.setDuplicateRule(ro.sessionId, 'copy')).toThrow()
      expect(() => api.previewExact(ro.sessionId, choice)).toThrow()
      expect(() => api.confirmExact(ro.sessionId, token)).toThrow()
      expect(() => api.confirmExact(session, token)).toThrow()
    } finally { ro.close() }
    expect(hash).not.toBeNull()
    expect(digest(path)).toEqual(hash)
    expect(f.state()).toEqual(live)
  })

  it('H3.3 / WEB-02 · compares the durable receipt, replay and new source after a restart', async () => {
    const { service, session, choice, req, manual, folder, incomingFolder, tag, incomingTag, priorUrl, assetId } = f
    await f.queue()
    const before = f.state()
    const prior = core.getAssetDetail(assetId)!
    const plan = service.previewExact(session, choice)
    const fields = { ...manual, rating: 2, notes: 'First\nSecond' }
    const expected = {
      urls: [priorUrl, req.url, req.pageUrl].sort(),
      tags: [tag, incomingTag].sort(),
      folders: [folder, incomingFolder].sort(),
    }
    expect(plan.before).toEqual(prior)
    expect(plan.after).toMatchObject(fields)
    expect(links(plan.after)).toEqual(expected)
    expect(f.state()).toEqual(before)
    const result = service.confirmExact(session, plan.token)
    expect(result).toMatchObject({ assetId, opId: req.opId, outcome: 'source_added' })
    const card = core.getAssetDetail(assetId)!
    expect(card).toMatchObject(fields)
    expect(links(card)).toEqual(expected)
    expect(card.sources.filter(s => s.isPrimary)).toEqual(prior.sources)
    const first = f.state()
    expect(first.assets).toHaveLength(1)
    expect(first.bytes).toEqual([prior.sha256, prior.sha256, null])
    expect(first.tags).toEqual(expect.arrayContaining(before.tags))
    expect(first.folders).toEqual(expect.arrayContaining(before.folders))
    expect(first.sources).toEqual(expect.arrayContaining(before.sources))
    expect(first.operations).toContainEqual(expect.objectContaining({
      op_id: req.opId, state: 'done', outcome: 'source_added', result_asset_id: assetId, error_code: null,
    }))
    expect(first.tri).toEqual(before.tri)
    const hits = core.db.prepare('SELECT rowid FROM assets_fts WHERE assets_fts MATCH ?').pluck()
    for (const term of ['notes:first', 'notes:second', 'source_urls:newpage', 'author:newartist', 'tags_text:елка']) {
      expect(hits.all(term)).toEqual([prior.docid])
    }
    expect(core.db.prepare("SELECT rowid FROM assets_trigram_fts WHERE assets_trigram_fts MATCH 'vercan'").pluck().all())
      .toEqual([prior.docid])
    expect(fts.verifyFtsConsistency(core.db).mismatches).toEqual([])
    expect(await core.importClip(req)).toEqual(result)
    await expect(core.importClip({ ...req, fingerprint: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'OP_CONFLICT' })
    expect(f.state()).toEqual(first)
    core.close()
    core = openCoreVault(join(dir, 'vault'))
    const next = createExactService(core)
    const now = core.sessionId
    expect(await core.importClip({ ...req, sessionId: now })).toEqual(result)
    expect(core.getAssetDetail(assetId)).toEqual(card)
    const extra = { ...f.request('anotherpage'), sessionId: now }
    expect((await core.importClip(extra)).outcome).toBe('attention')
    const again = next.previewExact(now, { ...choice, opId: extra.opId, notes: '', useRating: false, rating: null })
    expect(again.before).toEqual(card)
    expect(links(again.after)).toEqual({ ...expected, urls: [...expected.urls, extra.pageUrl].sort() })
    const more = next.confirmExact(now, again.token)
    expect(more).toMatchObject({ assetId, opId: extra.opId, outcome: 'source_added' })
    const final = core.getAssetDetail(assetId)!
    expect(final).toMatchObject(fields)
    expect(final.sources).toEqual(expect.arrayContaining(card.sources))
    expect(links(final)).toEqual(links(again.after))
    expect(core.assetCount()).toBe(1)
    expect(digest(f.original)).toBe(prior.sha256)
    expect(fts.verifyFtsConsistency(core.db).mismatches).toEqual([])
    console.log('PROBE_H3', JSON.stringify({
      sameId: more.assetId === result.assetId, sourcesBefore: prior.sources.length, afterMerge: card.sources.length,
      afterReplay: again.before.sources.length, newOperation: final.sources.length, assets: core.assetCount(),
    }))
  })

  it('H3.3 · stale Undo and Redo cannot erase committed notes and rating', async () => {
    await f.queue()
    const { service, session, assetId, choice } = f
    core.setAssetsRating([assetId], 3)
    expect(core.undo().applied).toBe(true)
    const { token } = service.previewExact(session, choice)
    service.confirmExact(session, token)
    expect(core.redo().applied).toBe(false)
    for (let n = core.getUndoState().undoCount; n > 0; n--) core.undo()
    expect(core.getAssetDetail(assetId)).toMatchObject({ rating: 2, notes: 'First\nSecond' })
  })

  it.each([
    'revision', 'trashed', 'missing flag', 'missing file', 'changed hash', 'changed identity', 'staging bytes',
    'source', 'manual edit', 'tag confidence', 'folder membership', 'destination removed', 'ancestor renamed',
    'another match', 'another operation', 'path conflict', 'asset conflict', 'changed journal',
  ])('H3.3 · refuses stale preview after %s, preserving intervening changes', async change => {
    const { db, service, session, assetId, original, stage, choice, source, req } = f
    await f.queue()
    const fixed = new Date('2026-01-01T00:00:00Z')
    if (change === 'changed hash') {
      utimesSync(original, fixed, fixed)
      db.prepare('UPDATE assets SET file_mtime_ms=? WHERE id=?').run(fixed.getTime(), assetId)
    }
    const { token } = service.previewExact(session, choice)
    switch (change) {
      case 'revision': db.prepare('UPDATE assets SET content_rev=content_rev+1 WHERE id=?').run(assetId); break
      case 'trashed': core.trashAssets([assetId]); break
      case 'missing flag': db.prepare("UPDATE assets SET status='missing' WHERE id=?").run(assetId); break
      case 'missing file': renameSync(original, join(dir, 'held')); break
      case 'changed hash':
        writeFileSync(original, readFileSync(source, 'utf8').replace('red', 'tan'))
        utimesSync(original, fixed, fixed)
        expect(digest(original)).not.toBe(digest(source))
        expect(statSync(original)).toMatchObject({ size: statSync(source).size, mtimeMs: fixed.getTime() })
        break
      case 'changed identity': {
        const ino = statSync(original, { bigint: true }).ino
        renameSync(original, join(dir, 'held'))
        writeFileSync(original, readFileSync(source))
        expect(statSync(original, { bigint: true }).ino).not.toBe(ino)
        expect(digest(original)).toBe(digest(source))
        break
      }
      case 'staging bytes': writeFileSync(stage, readFileSync(stage, 'utf8').replace('red', 'tan')); break
      case 'source': db.exec("UPDATE asset_sources SET author='Later'"); break
      case 'manual edit': core.updateAssetMeta(assetId, { rating: 4, notes: 'Later' }); break
      case 'tag confidence': db.exec('UPDATE asset_tags SET confidence=0.25'); break
      case 'folder membership': db.exec('DELETE FROM asset_folders'); break
      case 'destination removed': core.deleteFolder(f.incomingFolder); break
      case 'ancestor renamed': core.renameFolder(f.folder, 'Later'); break
      case 'another match':
        expect((await core.importFiles([source], { keepCopies: true })).imported).toBe(1)
        break
      case 'another operation':
        db.prepare(`INSERT INTO file_ops(op_id,kind,asset_id,state,result_asset_id,payload_json,created_at,updated_at)
          VALUES (?,'import',?,'attention',?,'{}',1,1)`).run(randomUUID(), randomUUID(), assetId)
        break
      case 'path conflict':
      case 'asset conflict': {
        const path = db.prepare('SELECT rel_path_ci FROM assets WHERE id=?').pluck().get(assetId)
        const candidates = change === 'path conflict' ? { paths: [path] } : { assetIds: [assetId] }
        db.prepare("INSERT INTO fs_conflicts VALUES (?, 'AMBIGUOUS_MOVE', ?, ?, NULL)")
          .run(randomUUID(), JSON.stringify(candidates), Date.now())
        break
      }
      case 'changed journal':
        db.prepare("UPDATE file_ops SET payload_json=json_set(payload_json,'$.clip.author','Later') WHERE op_id=?")
          .run(req.opId)
        break
    }
    f.reject(token)
  })

  it.each([
    ['ABORT on receipt', "SELECT RAISE(ABORT, 'interrupted');"],
    ['silent source rewrite', "UPDATE asset_sources SET author='oops';"],
    ['deferred constraint at COMMIT', 'INSERT INTO child VALUES(1);'],
  ])('H3.3 · rolls back the receipt, links and both projections on %s, then allows a fresh plan', async (_name, sql) => {
    await f.queue()
    const { service, session, db, choice } = f
    const { token } = service.previewExact(session, choice)
    let fired = false
    db.function('observed', () => { fired = true; return 1 })
    db.exec(`
      CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child(id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER disrupt AFTER UPDATE OF state ON file_ops WHEN NEW.state='done' BEGIN
        SELECT observed();
        ${sql}
      END;
    `)
    f.reject(token)
    expect(fired).toBe(true)
    db.exec('DROP TRIGGER disrupt')
    f.reject(token)
    const retry = service.previewExact(session, choice)
    expect(service.confirmExact(session, retry.token).assetId).toBe(choice.assetId)
    expect(core.getAssetDetail(choice.assetId)?.notes).toBe('First\nSecond')
  })

  it.each(['assets_fts', 'assets_trigram_fts'])('H3.3 · refuses silent damage to %s', async table => {
    await f.queue()
    const { service, session, choice } = f
    const { token } = service.previewExact(session, choice)
    const sync = fts.syncAssetFts
    let changed = 0
    vi.spyOn(fts, 'syncAssetFts').mockImplementation((db, ids) => {
      sync(db, ids)
      changed += db.prepare(`UPDATE ${table} SET title='oops' WHERE rowid=(SELECT docid FROM assets WHERE id=?)`)
        .run(choice.assetId).changes
    })
    f.reject(token)
    expect(changed).toBeGreaterThan(0)
  })
})
