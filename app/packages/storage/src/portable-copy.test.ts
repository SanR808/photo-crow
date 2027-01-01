import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { uuid7 } from './files'
import { openVault, restoreSnapshotToCopy, thumbRelPath, verifyFtsConsistency } from './index'
import { PHASH_VERSION } from './phash'
import { extractPhash } from './phash-sample'
import { createSmartFolderRepo } from './smart-folders'
import { openCoreVault } from './vault'

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const catalog = (root: string) => join(root, '.photocrow', 'library.db')

// Independent reader: only Node built-ins, no application code or schema validator.
// Read a duplicate of the closed database so the observer cannot create sidecars in a Vault.
function audit(database: string, json: string) {
  const observer = json + '.db'
  copyFileSync(database, observer)
  return spawnSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    const [file, path] = process.argv.slice(1)
    const db = new DatabaseSync(file, { readOnly: true })
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    const rows = sql => db.prepare(sql).all().map(row => Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key.replace(/_(.)/g, (_, c) => c.toUpperCase()), ['is_primary','is_trashed'].includes(key) ? !!value : value
      ])))
    const sources = rows('SELECT * FROM asset_sources ORDER BY asset_id, is_primary DESC, added_at, id')
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
    const smart = rows('SELECT * FROM smart_folders ORDER BY sort_order,created_at,id')
      .map(({queryJson, ...fields}) => ({...fields, query: JSON.parse(queryJson)}))
    const memberships = rows('SELECT * FROM asset_folders ORDER BY asset_id,folder_id')
    const tags = rows('SELECT * FROM tags ORDER BY name_norm,id')
    const links = rows('SELECT r.* FROM asset_tags r JOIN tags t ON t.id=r.tag_id ORDER BY r.asset_id,t.name_norm,r.tag_id')
    const assets = rows('SELECT id,rel_path,file_name,ext,media_kind,mime_type,file_size,width,height,duration_ms,' +
      'sha256,content_rev,status,is_trashed,trashed_at,reviewed_at,rating,title,author,notes,added_at,created_at,modified_at ' +
      'FROM assets ORDER BY added_at,id')
    for (const asset of assets) {
      const own = item => item.assetId === asset.id
      asset.sources = sources.filter(own).map(({assetId, ...src}) => src)
      asset.folderIds = memberships.filter(own).map(item => item.folderId)
      asset.tags = links.filter(own).map(({tagId:id,source,confidence}) => ({
        id, source, confidence, name: tags.find(t => t.id === id).name
      }))
    }
    assert.equal(new Date(doc.exportedAt).toISOString(), doc.exportedAt)
    assert.deepEqual(doc, {
      formatVersion: 1, vaultId: rows("SELECT value FROM kv_meta WHERE key='vaultId'")[0].value,
      vaultName: 'DB-03', exportedAt: doc.exportedAt, assets, sources, tags,
      folders: rows('SELECT * FROM folders ORDER BY parent_id IS NOT NULL,sort_order,created_at,id'),
      tagGroups: rows('SELECT * FROM tag_groups ORDER BY sort_order,id'),
      extensions: {folderMemberships: {version:1, items:memberships}, smartFolders: {version:1, items:smart}}
    })
    const hashes = rows('SELECT asset_id, content_rev, algorithm, lower(hex(hash_blob)) AS hash FROM asset_phashes')
    db.close()
    console.log(JSON.stringify({assets:assets.length, sources:sources.length, folders:memberships.length, tags:links.length, smart:smart.length, hashes}))
  `, observer, json], { windowsHide: true, encoding: 'utf8' })
}

// Seed the snapshot from the source bytes. Restore must recreate the same hash via F1.
async function seedDerivedRows(v: ReturnType<typeof openCoreVault>, id: string, path: string) {
  v.db.prepare(`INSERT INTO asset_colors(asset_id,content_rev,rank,hex,ok_l,ok_a,ok_b,weight)
    VALUES (?,1,0,'#ABCDEF',0.8,0.1,0.2,1)`).run(id)
  const hash = await extractPhash(readFileSync(path))
  v.db.prepare(`INSERT INTO asset_phashes(asset_id,content_rev,algorithm,hash_blob)
    VALUES (?,1,?,?)`).run(id, PHASH_VERSION, hash)
  return hash.toString('hex')
}

async function seed(root: string, dir: string, json: string) {
  const v = openCoreVault(root, { vaultName: 'DB-03' })
  try {
    const png = readFileSync(resolve(import.meta.dirname, '../../../fixtures/plate.png'))
    const paths = ['active', 'missing', 'trashed', 'pending'].map(name => {
      const path = join(dir, name + '.png')
      writeFileSync(path, Buffer.concat([png, Buffer.from(name)]))
      return path
    })
    const ids = (await v.importFiles(paths)).items.map(item => item.assetId!)
    const [active, missing, trashed, pending] = ids
    const parentId = v.createFolder({ name: 'Птицы' }).id
    const child = v.createFolder({ name: 'Перья', parentId }).id
    v.setAssetsFolder(ids, parentId, true)
    v.setAssetsFolder([active, pending], child, true)
    const tag = v.addTagByNameToAssets(ids, 'Сойка')
    v.addTagByNameToAssets([active, missing], 'Перо')
    v.updateAssetMeta(active, { title: 'Bluebird', notes: 'Вечер\nПерелёт', author: 'Художник', rating: 5 })
    v.setAssetsReviewed([active, trashed], true)
    v.addAssetSource(active, { url: 'https://example.invalid/ref?work=1', author: 'Один' })
    v.addAssetSource(active, { url: 'https://example.invalid/ref?work=2', author: 'Два', isPrimary: true })
    v.addAssetSource(trashed, { url: 'https://example.invalid/ref?work=3' })
    // Exercise v1 fields without a UI, including non-user provenance and group membership.
    const group = uuid7()
    v.db.prepare("INSERT INTO tag_groups VALUES (?, 'Виды', 'виды', '#808080', 4)").run(group)
    v.db.prepare("UPDATE tags SET group_id=?, color='#FFDDAA' WHERE id=?").run(group, tag.id)
    v.db.prepare("UPDATE asset_tags SET source='eagle', confidence=0.875 WHERE asset_id=?").run(trashed)
    v.db.prepare("UPDATE folders SET description='Заметка', color='#123456', icon='star' WHERE id=?").run(child)
    const repo = createSmartFolderRepo(v.db)
    const folder = repo.createSmartFolder('Горизонтальные работы', {
      version: 1, scope: 'folder', folderId: child, includeSubfolders: true, match: 'all', sort: 'rating_desc',
      conditions: [
        { field: 'orientation', op: 'eq', value: 'landscape' },
        { field: 'domain', op: 'eq', value: 'example.invalid' },
        { field: 'format', op: 'eq', value: 'png' },
        { field: 'tag', op: 'eq', value: tag.id },
        { field: 'rating', op: 'gte', value: 4 },
        { field: 'color', op: 'near', value: { hex: '#457CA4', tolerance: 0.05 } },
      ],
    })
    v.db.prepare("UPDATE smart_folders SET sort_order=7, color='#008080', icon='star' WHERE id=?").run(folder.id)
    const removed = v.createTag('Бывший тег').id
    const stale = repo.createSmartFolder('Нужна правка', {
      version: 1, scope: 'all', match: 'all', conditions: [{ field: 'tag', op: 'eq', value: removed }],
    })
    v.deleteTag(removed)
    const smart = [stale, repo.getSmartFolder(folder.id)]
    expect(repo.listSmartFolders()).toEqual(smart)
    const hash = await seedDerivedRows(v, active, paths[0])
    v.db.exec("CREATE TEMP TABLE session_cache AS SELECT 'CACHE_ONLY' AS value")
    renameSync(join(root, v.getAssetDetail(missing)!.relPath), join(dir, 'outside.png'))
    v.db.prepare("UPDATE assets SET status='missing' WHERE id=?").run(missing)
    v.trashAssets([trashed, pending])
    const grant = v.stagePurge([pending])[0]
    const snap = v.createSnapshot()
    v.exportMetadataJson(json)
    return {
      id: v.vaultId, active, grant, snap, original: v.getAssetDetail(active)!.relPath, activeSha: sha(paths[0]), smart, hash,
      docids: v.db.prepare('SELECT docid,id FROM assets ORDER BY docid').all(),
    }
  } finally { v.close() }
}

it.runIf(process.platform === 'win32')('H1/G1/J2/A3 DB-03 · v2 snapshot, smart folders and export agree after cache loss and rebuild', async () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-portable-'))
  try {
    const root = join(dir, 'source'), copy = join(dir, 'copy')
    const before = join(dir, 'before.json'), after = join(dir, 'after.json')
    const { id, active, grant, snap, original, activeSha, docids, smart, hash } = await seed(root, dir, before)
    const snapshot = join(root, '.photocrow/backups', snap.fileName)
    const protectedFiles = [catalog(root), snapshot, join(root, original), join(root, grant.pendingRel)]
    const initial = protectedFiles.map(sha)
    const check = (database: string, json: string) => {
      const result = audit(database, json)
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({
        assets: 4, sources: 3, folders: 6, tags: 6, smart: 2,
        hashes: [{ assetId: active, contentRev: 1, algorithm: PHASH_VERSION, hash }],
      })
    }
    check(snapshot, before)
    const report = restoreSnapshotToCopy({
      sourceVaultRoot: root, expectedVaultId: id, snapshotFileName: snap.fileName,
      expectedSnapshotSha256: sha(snapshot), destDir: copy,
    })
    expect(report).toMatchObject({
      assetsTotal: 4, verifiedOriginals: 2, missingOriginals: 2, hashMismatches: 0, frozenOpsCount: 1, ftsOk: true,
    })
    const thumbs = (['sm', 'md'] as const).map(size => join(copy, thumbRelPath(active, 1, size)))
    async function previews() {
      const v = openVault(copy, { expectedVaultId: id })
      try {
        expect(v.getDiagnostics().attentionOps).toMatchObject([{ kind: 'purge', canRetry: false }])
        expect(v.listSmartFolders()).toEqual(smart)
        expect(await v.regenerateThumbnails()).toMatchObject({ done: 2, failed: 0 })
        for (const file of thumbs) expect(readFileSync(file).toString('ascii', 8, 12)).toBe('WEBP')
        const palette = await v.getPalette(v.sessionId, active, 1)
        expect(palette.length).toBe(6)
        expect(palette.reduce((sum, color) => sum + color.weight, 0)).toBeCloseTo(1)
        await vi.waitFor(() => expect(v.similarPage(v.sessionId, 8, null)).toMatchObject({
          pending: 0, total: 1, skipped: 0, pairs: [],
        }), { timeout: 5000 })
        return { previews: thumbs.map(sha), palette }
      } finally { v.close() }
    }
    const first = await previews()
    for (const file of thumbs) { unlinkSync(file); expect(existsSync(file)).toBe(false) }
    const v = openCoreVault(copy, { expectedVaultId: id })
    try {
      expect(v.db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name='session_cache'").get()).toBeUndefined()
      v.db.exec('DELETE FROM assets_fts; DELETE FROM assets_trigram_fts')
      expect(v.db.prepare('DELETE FROM asset_colors').run().changes).toBe(first.palette.length)
      expect(v.db.prepare('DELETE FROM asset_phashes').run().changes).toBe(1)
      expect(verifyFtsConsistency(v.db).ok).toBe(false)
      const cacheless = join(dir, 'cacheless.json')
      v.exportMetadataJson(cacheless)
      check(snapshot, cacheless)
      expect(v.db.prepare('SELECT count(*) FROM asset_phashes').pluck().get()).toBe(0)
      expect(v.db.prepare('SELECT count(*) FROM asset_colors').pluck().get()).toBe(0)
      expect(v.runMaintenance({ rebuildFts: true }).fts).toMatchObject({
        ok: true, assetsCount: 4, ftsCount: 4, trigramCount: 4,
      })
      expect(v.db.prepare('SELECT docid,id FROM assets ORDER BY docid').all()).toEqual(docids)
      for (const sql of ["assets_fts MATCH 'bluebird'", "assets_trigram_fts MATCH 'ueb'"]) {
        const table = sql.split(' ')[0]
        expect(v.db.prepare('SELECT id FROM assets WHERE docid IN (SELECT rowid FROM ' + table + ' WHERE ' + sql + ')').pluck().all()).toEqual([active])
      }
    } finally { v.close() }
    expect(await previews()).toEqual(first)
    const rebuilt = openVault(copy, { expectedVaultId: id })
    try {
      expect(rebuilt.getDiagnostics().attentionOps).toMatchObject([{ kind: 'purge', canRetry: false }])
      expect(await rebuilt.getPalette(rebuilt.sessionId, active, 1)).toEqual(first.palette)
      rebuilt.exportMetadataJson(after)
      expect(readFileSync(after, 'utf8')).not.toMatch(/asset_colors|ok_l|paletteVersion|assetColors|asset_phashes|assetPhashes|hash_blob|hashBlob/)
    } finally { rebuilt.close() }
    check(snapshot, after)
    const repeated = join(dir, 'observed.json')
    copyFileSync(after, repeated)
    check(catalog(copy), repeated)
    expect(sha(join(copy, original))).toBe(activeSha)
    expect(protectedFiles.map(sha)).toEqual(initial)

    for (const section of ['folderMemberships', 'smartFolders']) {
      const changed = JSON.parse(readFileSync(after, 'utf8'))
      if (section === 'folderMemberships') changed.extensions.folderMemberships.items[0].addedAt++
      else changed.extensions.smartFolders.items[0].query.conditions[0].value = uuid7()
      const altered = join(dir, section + '-altered.json')
      writeFileSync(altered, JSON.stringify(changed))
      const negative = audit(snapshot, altered)
      expect(negative.status).toBe(1)
      expect(negative.stderr).toContain('AssertionError')
    }
    console.log('PROBE_DB03_COPY', JSON.stringify({ ok: true, assetCount: 4, count: 12, smartFolders: 2, status: 'tamper-rejected' }))
  } finally { rmSync(dir, { recursive: true, maxRetries: 5 }) }
}, 30_000)
