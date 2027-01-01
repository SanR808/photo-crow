import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compileSavedQuery, toSavedQuery } from '@photo-crow/shared-types'
import { validateMetadataExport } from './export-contract'
import { openVault, verifyFtsConsistency } from './index'
import { upgradeVaultCopy } from './migration'
import { openCoreVault } from './vault'

const scratch = resolve(import.meta.dirname, '../../../.scratch')
const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')

describe.runIf(process.platform === 'win32')('K1 · tag groups and stable tag IDs', () => {
  let dir: string, root: string
  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    dir = mkdtempSync(join(realpathSync.native(scratch), 'tag-groups-'))
    root = join(dir, 'Vault')
  })
  afterEach(() => {
    expect(dirname(realpathSync.native(dir))).toBe(realpathSync.native(scratch))
    expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  it('K1.1/K1.2 reads existing v1 groups, preserves colors and order on 0002, and detaches without deleting tags', () => {
    const v1 = openCoreVault(root, { initialSchema: 1 })
    const group = { id: randomUUID(), name: 'Птицы', nameNorm: 'птицы', color: '#998877', sortOrder: 9 }
    const tag = v1.createTag('Сова')
    try {
      v1.db.prepare('INSERT INTO tag_groups VALUES (@id, @name, @nameNorm, @color, @sortOrder)').run(group)
      v1.db.prepare('UPDATE tags SET group_id=? WHERE id=?').run(group.id, tag.id)
      expect(v1.getTaxonomy().tagGroups).toEqual([group])
    } finally { v1.close() }
    const destDir = join(dir, 'Copy')
    upgradeVaultCopy({ root, destDir, vaultId: v1.vaultId })
    const copy = openVault(destDir)
    try {
      expect(copy.getTaxonomy().tagGroups).toEqual([group])
      const renamed = copy.renameTagGroup(group.id, 'Совы')
      expect(renamed).toEqual({ ...group, name: 'Совы', nameNorm: 'совы' })
      const after = copy.createTagGroup('Пейзажи')
      expect(after.sortOrder).toBe(10)
      expect(copy.getTaxonomy().tagGroups).toEqual([renamed, after])
      expect(copy.createTag('  СОВА ')).toEqual({ ...tag, groupId: group.id })
      copy.deleteTagGroup(group.id)
      expect(copy.getTaxonomy().tagGroups).toEqual([after])
      expect(copy.getTaxonomy().tags).toEqual([{ ...tag, groupId: null }])
    } finally { copy.close() }
  }, 15_000)

  it('K1.2 rejects duplicate or invalid names and stale IDs without partial edits or hidden groups', () => {
    const v = openVault(root)
    try {
      const a = v.createTagGroup('  Е\u0308ж ')
      const b = v.createTagGroup('Еж')
      expect(a.name).toBe('Ёж')
      expect(a.nameNorm).toBe('ёж')
      expect(v.renameTagGroup(b.id, 'ЕЖ')).toEqual({ ...b, name: 'ЕЖ' })
      expect(v.createTagGroup('я'.repeat(100)).name).toHaveLength(100)
      const tag = v.createTag('Ёж')
      v.setTagGroup(tag.id, a.id)
      const original = v.getTaxonomy()
      expect(() => v.createTagGroup('ёж')).toThrow('TAG_GROUP_ALREADY_EXISTS')
      expect(() => v.renameTagGroup(a.id, ' еж ')).toThrow('TAG_GROUP_ALREADY_EXISTS')
      for (const name of [' ', 'я'.repeat(101), '🏷'.repeat(51), 'A\0B', 'a\ud800']) {
        expect(() => v.createTagGroup(name)).toThrow('INVALID_TAG_GROUP_NAME')
        expect(() => v.renameTagGroup(b.id, name)).toThrow('INVALID_TAG_GROUP_NAME')
      }
      expect(() => v.renameTagGroup('', 'a')).toThrow('INVALID_TAG_GROUP_ID')
      expect(() => v.deleteTagGroup('x')).toThrow('INVALID_TAG_GROUP_ID')
      expect(() => v.setTagGroup(tag.id, 'x')).toThrow('INVALID_TAG_GROUP_ID')
      expect(() => v.setTagGroup('x', b.id)).toThrow('INVALID_TAG_ID')
      expect(() => v.renameTagGroup(randomUUID(), 'a')).toThrow('NOT_FOUND')
      expect(() => v.deleteTagGroup(randomUUID())).toThrow('NOT_FOUND')
      expect(() => v.setTagGroup(tag.id, randomUUID())).toThrow('NOT_FOUND')
      expect(() => v.setTagGroup(randomUUID(), b.id)).toThrow('NOT_FOUND')
      expect(v.getTaxonomy()).toEqual(original)
    } finally { v.close() }
  })

  it('K1.2 rolls back the entire group deletion on interrupted SET NULL', () => {
    const v = openCoreVault(root)
    try {
      const group = v.createTagGroup('Виды')
      for (const name of ['Сойка', 'Сорока']) v.setTagGroup(v.createTag(name).id, group.id)
      const before = v.getTaxonomy()
      v.db.exec("CREATE TEMP TRIGGER interrupted AFTER UPDATE OF group_id ON tags WHEN NEW.group_id IS NULL " +
        "BEGIN SELECT RAISE(ABORT, 'interrupt'); END")
      expect(() => v.deleteTagGroup(group.id)).toThrow('interrupt')
      expect(v.db.inTransaction).toBe(false)
      expect(v.getTaxonomy()).toEqual(before)
      expect(v.db.pragma('foreign_key_check')).toEqual([])
    } finally { v.close() }
  })

  it('K1.3 preserves links, search, filters, smart queries and DB-03 through moves, rename, restart and deletion', async () => {
    let v = openVault(root)
    try {
      const [first, second] = (await v.importFiles([plate, plate], { keepCopies: true })).items.map(item => item.assetId!)
      const folder = v.createFolder({ name: 'Полет' })
      v.setAssetsFolder([first], folder.id, true)
      v.updateAssetMeta(first, { title: 'Magpie', notes: 'Крыло', rating: 4 })
      v.addAssetSource(first, { url: 'https://example.invalid/bird', author: 'А. Тест' })
      const one = v.addTagByNameToAssets([first], 'Сорока')
      const both = v.addTagByNameToAssets([first, second], 'Перо')
      const before = [first, second].map(id => v.getAssetDetail(id))
      const saved = v.createSmartFolder('В полёте', toSavedQuery({
        scope: 'folder', folderId: folder.id, tagIds: [one.id, both.id], ratingFilter: '4+', domain: 'example.invalid',
      }))
      const verify = () => {
        const taxonomy = v.getTaxonomy()
        expect(taxonomy.tags.map(t => [t.id, t.nameNorm])).toEqual([[both.id, 'перо'], [one.id, 'сорока']])
        expect([first, second].map(id => v.getAssetDetail(id))).toEqual(before)
        expect(v.queryAssets({ scope: 'all', search: 'сорока' }).items.map(i => i.id)).toEqual([first])
        expect(v.queryAssets({ scope: 'all', search: 'agp' }).items.map(i => i.id)).toEqual([first])
        expect(v.queryAssets({ scope: 'all', tagIds: [one.id] }).items.map(i => i.id)).toEqual([first])
        expect(v.queryAssets({ scope: 'all', tagIds: [both.id] }).total).toBe(2)
        expect(v.getSmartFolder(saved.id)).toEqual(saved)
        const q = compileSavedQuery(saved.query, taxonomy)
        if (!q.ok) throw Error(q.error.message)
        expect(q.missingReferences).toEqual([])
        expect(v.queryAssets(q.assetQuery).items.map(i => i.id)).toEqual([first])
      }
      const a = v.createTagGroup('Виды')
      const b = v.createTagGroup('Признаки')
      v.setTagGroup(one.id, a.id)
      v.setTagGroup(both.id, a.id)
      verify()
      v.setTagGroup(both.id, b.id)
      v.setTagGroup(both.id, b.id)
      expect(v.createTag('ПЕРО')).toEqual({ ...both, groupId: b.id })
      verify()
      v.setTagGroup(both.id, null)
      expect(v.getTaxonomy().tags.map(t => t.groupId)).toEqual([null, a.id])
      v.setTagGroup(both.id, b.id)
      const renamed = v.renameTagGroup(a.id, 'Птицы')
      verify()
      const snap = v.createSnapshot()
      const ro = openVault(root, { readOnlySnapshot: snap.fileName, expectedVaultId: v.vaultId })
      try {
        expect(ro.getTaxonomy()).toEqual(v.getTaxonomy())
        expect(() => ro.createTagGroup('x')).toThrow(/read-only/i)
        expect(() => ro.renameTagGroup(a.id, 'x')).toThrow(/read-only/i)
        expect(() => ro.deleteTagGroup(a.id)).toThrow(/read-only/i)
        expect(() => ro.setTagGroup(one.id, null)).toThrow(/read-only/i)
      } finally { ro.close() }
      v.close()
      v = openVault(root)
      expect(v.getTaxonomy().tagGroups).toEqual([renamed, b])
      verify()
      for (const phase of ['grouped', 'deleted']) {
        if (phase === 'deleted') {
          v.deleteTagGroup(a.id)
          expect(v.getTaxonomy().tagGroups).toEqual([b])
          expect(() => v.setTagGroup(one.id, a.id)).toThrow('NOT_FOUND')
          verify()
        }
        const file = join(dir, phase + '.json')
        v.exportMetadataJson(file)
        const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
        validateMetadataExport(data)
        expect(data.tagGroups).toEqual(v.getTaxonomy().tagGroups)
        expect(data.tags.map(t => [t.id, t.nameNorm, t.groupId])).toEqual([
          [both.id, 'перо', b.id], [one.id, 'сорока', phase === 'deleted' ? null : a.id],
        ])
        expect(data.extensions?.smartFolders?.items).toEqual([saved])
        expect(data.sources).toEqual(before[0]!.sources)
        expect(data.assets.find(row => row.id === first)?.tags.map(t => t.id).sort()).toEqual([one.id, both.id].sort())
      }
    } finally { v.close() }
    const copy = openCoreVault(root)
    try {
      expect(verifyFtsConsistency(copy.db)).toEqual({ ok: true, mismatches: [] })
      expect(copy.db.pragma('foreign_key_check')).toEqual([])
    } finally { copy.close() }
  }, 15_000)
})
