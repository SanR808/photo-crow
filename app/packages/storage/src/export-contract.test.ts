import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import example from '../../../fixtures/metadata-export.example.json'
import { migrations } from './catalog'
import { exportMetadataJson } from './export'
import { readMetadataExport, validateMetadataExport } from './export-contract'
import { openCoreVault } from './vault'

const smart = example.extensions.smartFolders.items[0]
const extension = (items: unknown[], version = 1) => ({ ...example.extensions, smartFolders: { version, items } })

it('A3.1 reads the complete original v1 with no extensions and preserves all fields', () => {
  const { extensions, ...legacy } = example
  expect(readMetadataExport(JSON.stringify(legacy))).toEqual(legacy)
  expect(readMetadataExport(JSON.stringify(example))).toEqual(example)
  expect(extensions.folderMemberships.items).toHaveLength(1)
  expect(extensions.smartFolders.items).toHaveLength(1)
})

it('A3.1/J2.2 preserves unresolved folder and tag IDs, without replacing the saved query', () => {
  const absent = '019b3b00-0000-7000-8000-000000000007'
  const query = {
    ...smart.query, folderId: absent,
    conditions: [{ field: 'tag', op: 'all', value: [example.tags[0].id, absent] }],
  }
  const saved = { ...example, extensions: extension([{ ...smart, query }]) }
  expect(readMetadataExport(JSON.stringify(saved))).toEqual(saved)
})

it('J3 · DB-03 preserves V2 and rejects a damaged branch even under OR', () => {
  const advanced = { match: 'any', children: [{ field: 'rating', op: 'absent' }, { field: 'width', op: 'range', min: 0 }] }
  const query = { ...smart.query, version: 2, advanced }
  const saved = { ...example, extensions: extension([{ ...smart, query }]) }
  expect(readMetadataExport(JSON.stringify(saved))).toEqual(saved)
  advanced.children[1] = { field: 'width', op: 'range', min: -1 }
  expect(() => readMetadataExport(JSON.stringify(saved))).toThrow(/Invalid metadata export/)
})

it.each([
  ['unsupported section version', extension([smart], 2)],
  ['duplicate ID', extension([smart, smart])],
  ['invalid ID', extension([{ ...smart, id: 'invalid' }])],
  ['empty name', extension([{ ...smart, name: ' ' }])],
  ['raw query', extension([{ ...smart, query: JSON.stringify(smart.query) }])],
  ['future query', extension([{ ...smart, query: { ...smart.query, version: 3 } }])],
  ['missing folder ID', extension([{ ...smart, query: { ...smart.query, folderId: null } }])],
  ['unknown filter', extension([{ ...smart, query: { ...smart.query, conditions: [{ field: 'sql', op: 'eq', value: 'x' }] } }])],
  ['repeated filter', extension([{ ...smart, query: { ...smart.query, conditions: Array(2).fill(smart.query.conditions[0]) } }])],
  ['history', { ...example.extensions, searchHistory: [] }],
  ['colors', { ...example.extensions, assetColors: [] }],
  ['perceptual hashes', { ...example.extensions, assetPhashes: [] }],
] as const)('A3.1/J2.2 rejects %s in extensions', (_, extensions) => {
  expect(() => readMetadataExport(JSON.stringify({ ...example, extensions }))).toThrow(/Invalid metadata export/)
})

it.runIf(process.platform === 'win32')('A3.1/J2.1 exports v1 without reading or creating smart_folders', () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-legacy-export-'))
  try {
    const v = openCoreVault(join(dir, 'source'), { initialSchema: 1 })
    try {
      const path = join(dir, 'metadata-export.json')
      v.exportMetadataJson(path)
      expect(readMetadataExport(readFileSync(path, 'utf8')).extensions).toEqual({ folderMemberships: { version: 1, items: [] } })
      expect(v.db.pragma('user_version', { simple: true })).toBe(1)
      expect(v.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='smart_folders'").get()).toBeUndefined()
    } finally { v.close() }
  } finally { rmSync(dir, { recursive: true, maxRetries: 5 }) }
})

it.each([
  ['future format', { formatVersion: 2 }],
  ['unknown section', { extensions: { file_ops: [] } }],
  ['future extension', { extensions: { folderMemberships: { version: 2, items: [] } } }],
  ['missing membership', { extensions: { folderMemberships: { version: 1, items: [] } } }],
  ['bad UTC date', { exportedAt: '2026-02-30T00:00:00.000Z' }],
  ['dangling group', { tagGroups: [] }],
  ['inconsistent sources', { sources: [{ ...example.sources[0], author: 'Другой автор' }] }],
  ['orphan source', { assets: [] }],
  ['duplicate ID', { tags: [...example.tags, ...example.tags] }],
  ['folder cycle', { folders: [{ ...example.folders[0], parentId: example.folders[0].id }] }],
  ['journal', { file_ops: [] }],
] as const)('A3.1 rejects %s', (_, change) => {
  expect(() => readMetadataExport(JSON.stringify({ ...example, ...change }))).toThrow(/Invalid metadata export/)
})

it.each([
  { rating: 6 }, { sha256: '0'.repeat(63) }, { folderIds: ['absent'] }, { isTrashed: true },
  { tags: [{ ...example.assets[0].tags[0], name: 'Другое имя' }] },
  { sources: [] }, { docid: 1 }, { preview: 'cache' }, { extra_json: '{}' },
  { relPath: '../private.png' }, { relPath: '2026/../private' }, { relPath: 'C:/collection/plate.png' },
  { relPath: 'art/.PHOTOcrow/secret' }, { relPath: '/home/plate.png' }, { fileName: 'dir/file.png' },
])('A3.1/A3.2 rejects invalid or internal asset field %j', patch => {
  expect(() => validateMetadataExport({ ...example, assets: [{ ...example.assets[0], ...patch }] })).toThrow()
})

it('A3.1/A3.2 real export matches the example, ignores temp shadows, fails before publishing broken data', () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-contract-'))
  const db = new Database(':memory:')
  const output = join(temp, 'metadata-export.json')
  const root = join(temp, 'source')
  try {
    mkdirSync(root)
    db.exec(migrations[0].sql)
    db.exec(migrations[1].sql)
    db.pragma('user_version=2')
    const asset = example.assets[0], t = asset.addedAt
    const [folder, tag, group] = [example.folders[0], example.tags[0], example.tagGroups[0]]
    db.prepare(`INSERT INTO assets(id,rel_path,rel_path_raw,rel_path_ci,file_name,ext,media_kind,mime_type,file_size,
      file_mtime_ms,width,height,sha256,title,author,notes,rating,added_at,created_at,modified_at,extra_json)
      VALUES(?,?,?,?,'plate.png','png','image','image/png',83555,0,960,540,?,'Эскиз','Алиса','Проверить свет',4,?,?,?,
        '{"preview":"private"}')`).run(asset.id, asset.relPath, asset.relPath, asset.relPath, asset.sha256, t, t, t)
    db.prepare("INSERT INTO folders(id,name,created_at) VALUES(?,'Эскизы',?)").run(folder.id, t)
    db.prepare("INSERT INTO tag_groups(id,name,name_norm) VALUES(?,'Детали','детали')").run(group.id)
    db.prepare("INSERT INTO tags(id,name,name_norm,group_id,created_at) VALUES(?,'Свет','свет',?,?)").run(tag.id, group.id, t)
    db.prepare('INSERT INTO asset_folders VALUES(?,?,?)').run(asset.id, folder.id, t)
    db.prepare('INSERT INTO asset_tags(asset_id,tag_id) VALUES(?,?)').run(asset.id, tag.id)
    db.prepare(`INSERT INTO asset_sources(id,asset_id,url,domain,author,is_primary,added_at)
      VALUES(?,?,'https://example.invalid/plate','example.invalid','Алиса',1,?)`).run(example.sources[0].id, asset.id, t)
    db.prepare(`INSERT INTO smart_folders(id,name,color,icon,sort_order,query_json,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(smart.id, smart.name, smart.color, smart.icon, smart.sortOrder, JSON.stringify(smart.query), t)
    db.exec("CREATE TEMP TABLE assets AS SELECT 'cache' AS secret; CREATE TEMP TABLE asset_tags(id); CREATE TEMP TABLE smart_folders(id)")
    const save = () => exportMetadataJson(root, db, example.vaultId, example.vaultName, output)
    save()
    const actual = readMetadataExport(readFileSync(output, 'utf8'))
    expect({ ...actual, exportedAt: example.exportedAt }).toEqual(example)
    db.exec("UPDATE main.smart_folders SET query_json='{}'")
    expect(save).toThrow(/Invalid metadata export/)
    db.exec("DELETE FROM main.smart_folders")
    db.exec("UPDATE main.assets SET rel_path='C:/local/file.png'")
    expect(save).toThrow(/Invalid metadata export/)
    expect(existsSync(join(temp, 'metadata-export-2.json'))).toBe(false)
  } finally {
    db.close()
    rmSync(temp, { recursive: true, maxRetries: 5 })
  }
})
