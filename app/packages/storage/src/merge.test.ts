import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssetDetail } from '@photo-crow/shared-types'
import * as fts from './fts'
import { openVault } from './index'
import { createMergeService } from './merge'
import { PHASH_VERSION } from './phash'
import { openCoreVault } from './vault'

type Core = ReturnType<typeof openCoreVault>
const scratch = resolve('.scratch')

function digest(file: string) {
  return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null
}

// The SQL reader orders links for display. Compare the plan by ID, including all fields except commit time.
function comparable({ modifiedAt, tags, sources, folderIds, ...card }: AssetDetail) {
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
  return { ...card, tags: tags.toSorted(byId), sources: sources.toSorted(byId), folderIds: folderIds.toSorted() }
}

async function seed(core: Core, dir: string) {
  const { db, sessionId: session } = core
  const files = ['red', 'tan'].map(fill => {
    const path = join(dir, fill + '.svg')
    writeFileSync(path, `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle r="6" fill="${fill}"/></svg>`)
    return path
  })
  const { items } = await core.importFiles(files)
  expect(items.map(i => i.outcome)).toEqual(['imported', 'imported'])
  const [a, b] = items.map(i => i.assetId!)
  const paths = items.map(i => join(core.root, i.relPath!))
  for (const id of [a, b]) {
    db.prepare('INSERT INTO asset_phashes VALUES(?,?,?,?)').run(id, 1, PHASH_VERSION, Buffer.alloc(8))
  }
  const pair = { left: { id: b, contentRev: 1 }, right: { id: a, contentRev: 1 }, distance: 0 }
  core.updateAssetMeta(a, { title: 'CopperCanvas', author: 'Primary', notes: 'Amber', rating: 5 })
  core.updateAssetMeta(b, { title: 'WaterStudy', author: 'Secondary', notes: 'Blue', rating: 2 })

  function source(id: string, name: string, author: string) {
    const added = core.addAssetSource(id, { url: 'https://example.test/' + name, author, kind: 'image' })
    if (added.status !== 'added') throw new Error('Fixture source collision')
    return added.source.id
  }
  const original = source(a, 'shared', 'First')
  const transfer = source(b, 'transferurl', 'Painter')
  const duplicate = source(b, 'shared', 'Second')
  source(b, 'untouched', 'Third')
  const commonTag = core.addTagByNameToAssets([a, b], 'Shared').id
  const tag = core.addTagByNameToAssets([b], 'Ёлка').id
  core.addTagByNameToAssets([b], 'Untouched')
  db.prepare("UPDATE asset_tags SET source='ai', confidence=0.75 WHERE tag_id=?").run(tag)
  const commonFolder = core.createFolder({ name: 'Group' }).id
  const folder = core.createFolder({ name: 'Study', parentId: commonFolder }).id
  core.setAssetsFolder([a, b], commonFolder, true)
  core.setAssetsFolder([b], folder, true)
  core.setAssetsFolder([b], core.createFolder({ name: 'Study' }).id, true)
  db.prepare('UPDATE asset_folders SET added_at=42 WHERE folder_id=?').run(folder)

  const service = createMergeService(core)
  function choice() {
    const { comparisonId, left, right } = service.inspectSimilar(session, pair)
    expect(left).toEqual(core.getAssetDetail(b))
    expect(right).toEqual(core.getAssetDetail(a))
    expect(comparisonId).toBeTruthy()
    return {
      comparisonId: comparisonId!, primaryId: a, sourceIds: [transfer], tagIds: [tag], folderIds: [folder],
      appendNotes: true, useRating: true,
    }
  }
  function state() {
    return {
      assets: db.prepare<[], { id: string }>('SELECT * FROM assets ORDER BY docid').all(),
      sources: db.prepare<[], { id: string }>('SELECT * FROM asset_sources ORDER BY id').all(),
      tags: db.prepare<[], { tag_id: string }>('SELECT * FROM asset_tags ORDER BY tag_id, asset_id').all(),
      folders: db.prepare<[], { folder_id: string }>('SELECT * FROM asset_folders ORDER BY folder_id, asset_id').all(),
      tagList: db.prepare('SELECT * FROM tags ORDER BY id').all(),
      folderList: db.prepare('SELECT * FROM folders ORDER BY id').all(),
      hashes: db.prepare('SELECT * FROM asset_phashes ORDER BY asset_id').all(),
      fullText: db.prepare('SELECT rowid, * FROM assets_fts ORDER BY rowid').all(),
      trigrams: db.prepare('SELECT rowid, * FROM assets_trigram_fts ORDER BY rowid').all(),
      operations: db.prepare('SELECT * FROM file_ops ORDER BY op_id').all(),
      conflicts: db.prepare('SELECT * FROM fs_conflicts ORDER BY id').all(),
      bytes: paths.map(digest),
      undo: core.getUndoState(),
    }
  }
  function reject(token: string) {
    const before = state()
    expect(() => service.confirmMerge(session, token)).toThrow()
    expect(db.inTransaction).toBe(false)
    expect(state()).toEqual(before)
  }
  expect(fts.verifyFtsConsistency(db).mismatches).toEqual([])
  return {
    db, session, pair, service, choice, state, reject, a, b, original, duplicate, transfer, tag, folder,
    commonTag, commonFolder, paths,
  }
}

describe.runIf(process.platform === 'win32')('H2 · transfer selected links between similar cards', () => {
  let dir: string
  let core: Core
  let f: Awaited<ReturnType<typeof seed>>
  beforeEach(async () => {
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'merge-'))
    core = openCoreVault(join(dir, 'vault'), { method: 'copy' })
    f = await seed(core, dir)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    core?.close()
    expect(dirname(realpathSync.native(dir))).toBe(scratch)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  it('previews without writes, commits exact IDs to the right card and preserves both originals and search indexes', () => {
    const { db, service, session, a, b, transfer, tag, folder } = f
    const [first, second] = [core.getAssetDetail(a)!, core.getAssetDetail(b)!]
    const before = f.state()
    expect(before.bytes).toEqual([first.sha256, second.sha256])
    const preview = service.previewMerge(session, f.choice())
    expect(f.state()).toEqual(before)
    expect(preview.primary).toMatchObject({ id: a, notes: 'Amber\nBlue', rating: 2, title: 'CopperCanvas', author: 'Primary' })
    expect(preview.secondary).toMatchObject({ id: b, notes: 'Blue', rating: 2, title: 'WaterStudy', author: 'Secondary' })
    const result = service.confirmMerge(session, preview.token)
    expect(result.primary).toEqual(core.getAssetDetail(a))
    expect(result.secondary).toEqual(core.getAssetDetail(b))
    expect(comparable(result.primary)).toEqual(comparable(preview.primary))
    expect(comparable(result.secondary)).toEqual(comparable(preview.secondary))

    const after = f.state()
    expect(after.bytes).toEqual(before.bytes)
    expect(after.hashes).toEqual(before.hashes)
    expect(after.operations).toEqual(before.operations)
    expect(after.tagList).toEqual(before.tagList)
    expect(after.folderList).toEqual(before.folderList)
    expect(after.assets).toEqual(before.assets.map(row => row.id === a
      ? { ...row, notes: 'Amber\nBlue', rating: 2, modified_at: result.primary.modifiedAt }
      : { ...row, modified_at: result.secondary.modifiedAt }))
    const promoted = second.sources[1].id
    expect(after.sources).toEqual(before.sources.map(s => {
      if (s.id === transfer) return { ...s, asset_id: a, is_primary: 0 }
      if (s.id === promoted) return { ...s, is_primary: 1 }
      return s
    }))
    expect(after.tags).toEqual(before.tags.map(t => t.tag_id === tag ? { ...t, asset_id: a } : t))
    expect(after.folders).toEqual(before.folders.map(d => d.folder_id === folder ? { ...d, asset_id: a } : d))
    expect(after.trigrams).toEqual(before.trigrams)
    expect(fts.verifyFtsConsistency(db).mismatches).toEqual([])
    const hits = db.prepare('SELECT rowid FROM assets_fts WHERE assets_fts MATCH ? ORDER BY rowid').pluck()
    for (const term of ['author:painter', 'tags_text:елка', 'source_urls:transferurl']) {
      expect(hits.all(term)).toEqual([first.docid])
    }
    const both = [first.docid, second.docid].sort((x, y) => x - y)
    expect(hits.all('notes:blue')).toEqual(both)
    expect(hits.all('source_urls:shared')).toEqual(both)
    f.reject(preview.token)
  })

  it('supports the other direction and keeps manual fields unless explicitly selected', () => {
    const { service, session, a, b } = f
    const tag = core.addTagByNameToAssets([a], 'Reverse').id
    const preview = service.previewMerge(session, {
      ...f.choice(), primaryId: b, sourceIds: [], folderIds: [], tagIds: [tag], appendNotes: false, useRating: false,
    })
    const { primary, secondary } = service.confirmMerge(session, preview.token)
    expect(primary).toMatchObject({ id: b, notes: 'Blue', rating: 2 })
    expect(secondary).toMatchObject({ id: a, notes: 'Amber', rating: 5 })
    expect(f.db.prepare('SELECT asset_id FROM asset_tags WHERE tag_id=?').pluck().all(tag)).toEqual([b])
  })

  it('keeps the source ID and elects a primary when moving the last URL to an empty card', () => {
    const { service, session, a, b, transfer } = f
    core.removeAssetSource(f.original)
    for (const row of core.getAssetDetail(b)!.sources) if (row.id !== transfer) core.removeAssetSource(row.id)
    const { token } = service.previewMerge(session, {
      ...f.choice(), folderIds: [], tagIds: [], appendNotes: false, useRating: false,
    })
    const result = service.confirmMerge(session, token)
    expect(result.primary.sources).toEqual([expect.objectContaining({ assetId: a, id: transfer, isPrimary: true })])
    expect(result.secondary.sources).toEqual([])
    expect(fts.verifyFtsConsistency(f.db).mismatches).toEqual([])
  })

  it('protects committed fields from older Undo and Redo while retaining the other member of a grouped edit', () => {
    const { service, session, a, b } = f
    core.setAssetsRating([a, b], 4)
    expect(core.undo().applied).toBe(true)
    const { token } = service.previewMerge(session, f.choice())
    service.confirmMerge(session, token)
    expect(core.redo().affectedAssetIds).toEqual([b])
    expect(core.getAssetDetail(b)!.rating).toBe(4)
    for (let remaining = core.getUndoState().undoCount; remaining > 0; remaining--) core.undo()
    const card = core.getAssetDetail(a)!
    expect(card).toMatchObject({ notes: 'Amber\nBlue', rating: 2 })
    expect(card.tags.map(t => t.id)).toContain(f.tag)
    expect(card.folderIds).toContain(f.folder)
    expect(fts.verifyFtsConsistency(f.db).mismatches).toEqual([])
  })

  it('requires a fresh comparison for changed links and refuses note overflow before preview', () => {
    const choice = f.choice()
    core.renameFolder(f.commonFolder, 'Another group')
    const renamed = f.state()
    expect(() => f.service.previewMerge(f.session, choice)).toThrow()
    expect(f.state()).toEqual(renamed)
    core.updateAssetMeta(f.a, { notes: 'X'.repeat(50_000) })
    const full = f.state()
    const fresh = f.choice()
    expect(() => f.service.previewMerge(f.session, fresh)).toThrow()
    expect(f.state()).toEqual(full)
  })

  it('refuses forged pairs, foreign IDs, repeated IDs, shared memberships and URL collisions', () => {
    const { service, session, pair } = f
    const before = f.state()
    expect(() => service.inspectSimilar(session, { ...pair, right: pair.left })).toThrow()
    expect(() => service.inspectSimilar(session, { ...pair, distance: 1 })).toThrow()
    for (const invalid of [
      { comparisonId: randomUUID() }, { primaryId: randomUUID() },
      { sourceIds: [f.original] }, { sourceIds: [f.transfer, f.transfer] }, { sourceIds: [f.duplicate] },
      { tagIds: [f.commonTag] }, { tagIds: [f.folder] }, { folderIds: [f.commonFolder] }, { folderIds: [f.tag] },
    ]) {
      const choice = { ...f.choice(), ...invalid }
      expect(() => service.previewMerge(session, choice)).toThrow()
    }
    expect(f.state()).toEqual(before)
  })

  it('binds the comparison and token to a session, cancels without writes and refuses replay', () => {
    const { service, session, pair } = f
    const before = f.state()
    const other = randomUUID()
    expect(() => service.inspectSimilar(other, pair)).toThrow()
    const choice = f.choice()
    expect(() => service.previewMerge(other, choice)).toThrow()
    const { token } = service.previewMerge(session, f.choice())
    service.cancelMerge(session, token)
    f.reject(token)
    const next = service.previewMerge(session, f.choice())
    expect(() => service.confirmMerge(other, next.token)).toThrow()
    expect(f.state()).toEqual(before)
  })

  it('keeps snapshot comparison readable without accepting a live transfer', () => {
    const { service, session, pair } = f
    const snap = core.createSnapshot()
    const choice = f.choice()
    const { token } = service.previewMerge(session, choice)
    const before = f.state()
    const ro = openVault(core.root, { readOnlySnapshot: snap.fileName })
    try {
      expect(ro.inspectSimilar(ro.sessionId, pair)).toMatchObject({
        comparisonId: null, left: { id: f.b }, right: { id: f.a },
      })
      expect(() => ro.previewMerge(ro.sessionId, choice)).toThrow()
      expect(() => ro.confirmMerge(ro.sessionId, token)).toThrow()
      expect(f.state()).toEqual(before)
    } finally { ro.close() }
  })

  it.each([
    'session', 'revision', 'trash', 'deleted card', 'missing file', 'hidden rewrite', 'metadata', 'source',
    'tag confidence', 'folder membership', 'path conflict', 'asset conflict', 'active operation', 'replaced comparison',
  ])('refuses confirmation after %s changes and keeps the intervening state', change => {
    const { db, service, session, a, b, paths } = f
    const fixed = new Date('2026-01-01T00:00:00Z')
    if (change === 'hidden rewrite') {
      utimesSync(paths[1], fixed, fixed)
      db.prepare('UPDATE assets SET file_mtime_ms=? WHERE id=?').run(fixed.getTime(), b)
    }
    const { token } = service.previewMerge(session, f.choice())
    switch (change) {
      case 'session': core.sessionId = randomUUID(); break
      case 'replaced comparison': service.inspectSimilar(session, { ...f.pair, left: f.pair.right, right: f.pair.left }); break
      case 'revision': db.prepare('UPDATE assets SET content_rev=content_rev+1 WHERE id=?').run(a); break
      case 'trash': core.trashAssets([b]); break
      case 'deleted card': db.prepare('DELETE FROM assets WHERE id=?').run(a); break
      case 'missing file': renameSync(paths[0], join(dir, 'held')); break
      case 'hidden rewrite':
        writeFileSync(paths[1], readFileSync(paths[1], 'utf8').replace(/tan|red/, c => c === 'red' ? 'tan' : 'red'))
        utimesSync(paths[1], fixed, fixed)
        expect(digest(paths[1])).not.toBe(core.getAssetDetail(b)!.sha256)
        expect(statSync(paths[1])).toMatchObject({ size: core.getAssetDetail(b)!.fileSize, mtimeMs: fixed.getTime() })
        break
      case 'metadata': core.updateAssetMeta(a, { notes: 'Later edit' }); break
      case 'source': core.updateAssetSource(f.transfer, { author: 'Later author' }); break
      case 'tag confidence': db.prepare('UPDATE asset_tags SET confidence=0.25 WHERE tag_id=?').run(f.tag); break
      case 'folder membership': core.setAssetsFolder([b], f.folder, false); break
      case 'path conflict':
      case 'asset conflict': {
        const path = db.prepare('SELECT rel_path_ci FROM assets WHERE id=?').pluck().get(a)
        const candidates = change === 'path conflict' ? { paths: [path] } : { assetIds: [b] }
        db.prepare("INSERT INTO fs_conflicts VALUES (?, 'AMBIGUOUS_MOVE', ?, ?, NULL)")
          .run(randomUUID(), JSON.stringify(candidates), Date.now())
        break
      }
      case 'active operation':
        db.prepare(`INSERT INTO file_ops(op_id,kind,asset_id,state,result_asset_id,payload_json,created_at,updated_at)
          VALUES (?,'import',?,'attention',?,'{}',1,1)`).run(randomUUID(), randomUUID(), a)
        break
    }
    f.reject(token)
  })

  it.each([
    ['aborted source update', "SELECT RAISE(ABORT,'interrupted');"],
    ['silent source rewrite', "UPDATE asset_sources SET author='unexpected' WHERE id=NEW.id;"],
    ['deferred constraint at COMMIT', 'INSERT INTO child VALUES(1);'],
  ])('rolls back both cards, links and indexes on %s and consumes the token', (_name, injection) => {
    const { db, service, session } = f
    const { token } = service.previewMerge(session, f.choice())
    let fired = false
    db.function('observed', () => { fired = true; return 1 })
    db.exec(`
      CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child(id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER disrupt AFTER UPDATE OF asset_id ON asset_sources BEGIN
        SELECT observed();
        ${injection}
      END;
    `)
    f.reject(token)
    expect(fired).toBe(true)
    db.exec('DROP TRIGGER disrupt')
    f.reject(token)
  })

  it.each(['assets_fts', 'assets_trigram_fts'])('detects silent corruption of %s before COMMIT', table => {
    const { db, service, session } = f
    const { token } = service.previewMerge(session, f.choice())
    const sync = fts.syncAssetFts
    let changed = 0
    const spy = vi.spyOn(fts, 'syncAssetFts').mockImplementation((connection, ids) => {
      sync(connection, ids)
      changed += connection.prepare(`UPDATE ${table} SET title='unexpected' WHERE rowid=(SELECT docid FROM assets WHERE id=?)`)
        .run(f.b).changes
    })
    f.reject(token)
    expect(changed).toBeGreaterThan(0)
    spy.mockRestore()
    f.reject(token)
  })
})
