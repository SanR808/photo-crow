import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import type { AssetQuery, AssetQueryCursor, AssetSort } from '@photo-crow/shared-types'
import { openVault, rebuildAllFts, searchFold, verifyFtsConsistency, type VaultHandle } from './index'

describe.runIf(process.platform === 'win32')('v0.0.2 · FTS5, trigram, filters, DB-02', () => {
  const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
  let temp: string
  let root: string
  let vault: VaultHandle

  beforeEach(() => {
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-fts-'))
    root = join(temp, 'Vault')
    vault = openVault(root)
  }, 15_000)

  afterEach(() => {
    vault.close()
    rmSync(temp, { recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  function stageSource(name: string): string {
    const target = join(temp, name)
    copyFileSync(plate, target)
    return target
  }

  async function importNamed(names: string[]) {
    const paths = names.map(name => stageSource(name))
    const result = await vault.importFiles(paths, { keepCopies: true })
    expect(result.imported).toBe(names.length)
    return result.items.map(item => item.assetId!)
  }

  function collectAllPages(query: AssetQuery, limit: number): string[] {
    const ids: string[] = []
    let cursor: AssetQueryCursor | null = null
    for (let guard = 0; guard < 100; guard++) {
      const page = vault.queryAssets(query, cursor, limit)
      ids.push(...page.items.map(i => i.id))
      if (!page.nextCursor) {
        expect(ids).toHaveLength(page.total)
        return ids
      }
      cursor = page.nextCursor
    }
    throw new Error('Pagination did not terminate')
  }

  function inspectClosedDb<T>(fn: (db: Database.Database) => T): T {
    vault.close()
    const db = new Database(join(root, '.photocrow', 'library.db'), { fileMustExist: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
      return fn(db)
    } finally {
      db.close()
      vault = openVault(root)
    }
  }

  it('folds ё to е and keeps й distinct from и', () => {
    expect(searchFold('ЁЖ Кот Йод')).toBe('еж кот йод')
    expect(searchFold('ЕЖ кот иод')).toBe('еж кот иод')
    expect(searchFold('йод')).not.toBe(searchFold('иод'))
  })

  it('handles Кот, ёж/еж, йод/иод, 3D, C#, trigram cloak/oak_v2, quotes and FTS operators safely', async () => {
    const [aHedgehog, aMini, aCloak, aIodine, aIon] = await importNamed([
      'hedgehog.png',
      'mini.png',
      'red_cloak_v2.png',
      'iodine.png',
      'ion.png',
    ])

    const tagYo = vault.addTagByNameToAssets([aHedgehog], 'ёж')
    const tagE = vault.addTagByNameToAssets([aMini], 'еж')
    expect(tagYo.id).not.toBe(tagE.id)

    vault.addTagByNameToAssets([aCloak], '3D')
    vault.addTagByNameToAssets([aCloak], 'C#')
    vault.updateAssetMeta(aHedgehog, { title: 'Колючий ёж', notes: 'лесной зверь' })
    vault.updateAssetMeta(aMini, { title: 'Маленький ежик', notes: 'утренний эскиз' })
    vault.updateAssetMeta(aCloak, { title: 'Кот "рыжий"', notes: 'плащ героя' })
    vault.updateAssetMeta(aIodine, { title: 'йод', author: 'Аптекарь' })
    vault.updateAssetMeta(aIon, { title: 'иод', author: 'Физик' })

    // ёж and еж both find both assets via free-text search; exact tag match ranks tier 0 first.
    const resYo = vault.queryAssets({ scope: 'all', search: 'ёж' })
    expect(new Set(resYo.items.map(i => i.id))).toEqual(new Set([aHedgehog, aMini]))
    const resE = vault.queryAssets({ scope: 'all', search: 'еж' })
    expect(new Set(resE.items.map(i => i.id))).toEqual(new Set([aHedgehog, aMini]))

    // Exact tag filter preserves ё vs е distinction!
    expect(vault.queryAssets({ scope: 'all', tagIds: [tagYo.id] }).items.map(i => i.id)).toEqual([aHedgehog])
    expect(vault.queryAssets({ scope: 'all', tagIds: [tagE.id] }).items.map(i => i.id)).toEqual([aMini])

    // й and и stay distinct.
    expect(vault.queryAssets({ scope: 'all', search: 'йод' }).items.map(i => i.id)).toEqual([aIodine])
    expect(vault.queryAssets({ scope: 'all', search: 'иод' }).items.map(i => i.id)).toEqual([aIon])

    // 2-char tag and special-character tag.
    expect(vault.queryAssets({ scope: 'all', search: '3D' }).items.map(i => i.id)).toEqual([aCloak])
    expect(vault.queryAssets({ scope: 'all', search: 'C#' }).items.map(i => i.id)).toEqual([aCloak])

    // 1-2 char query does NOT trigger trigram substring search ('lo' inside 'cloak').
    expect(vault.queryAssets({ scope: 'all', search: 'lo' }).items).toEqual([])
    expect(vault.queryAssets({ scope: 'all', search: 'Кот' }).items.map(i => i.id)).toEqual([aCloak])

    // >=3 char trigram substring inside file_name.
    expect(vault.queryAssets({ scope: 'all', search: 'cloak' }).items.map(i => i.id)).toEqual([aCloak])
    expect(vault.queryAssets({ scope: 'all', search: 'oak_v2' }).items.map(i => i.id)).toEqual([aCloak])

    // Quotes and FTS5 operators execute literally without syntax errors.
    expect(vault.queryAssets({ scope: 'all', search: '"рыжий"' }).items.map(i => i.id)).toEqual([aCloak])
    for (const evil of ['"""', 'NOT OR AND NEAR * ^ : ( )', '---', 'a"b', 'кот:1']) {
      const page = vault.queryAssets({ scope: 'all', search: evil })
      expect(page.items).toEqual([])
      expect(page.total).toBe(0)
    }

    // Source URL and source author are searchable via FTS.
    vault.addAssetSource(aIon, { url: 'https://artstation.com/artwork/sample-42?ref=1', author: 'Художник' })
    expect(vault.queryAssets({ scope: 'all', search: 'artstation' }).items.map(i => i.id)).toEqual([aIon])
    expect(vault.queryAssets({ scope: 'all', search: 'Художник' }).items.map(i => i.id)).toEqual([aIon])
  })

  it('keeps words beyond the sixteenth in both FTS and trigram queries', async () => {
    const [partial, complete] = await importNamed(['partial.png', 'complete.png'])
    const firstWords = Array.from({ length: 16 }, (_, i) => `word${i}`).join(' ')
    vault.updateAssetMeta(partial, { title: firstWords })
    vault.updateAssetMeta(complete, { title: `${firstWords} redcloak` })
    for (const lastWord of ['redcloak', 'cloak']) {
      const page = vault.queryAssets({ scope: 'all', search: `${firstWords} ${lastWord}` })
      expect(page.items.map(item => item.id)).toEqual([complete])
    }
  })

  it('prioritizes exact match over prefix and trigram match', async () => {
    const [aExactTag, aExactWord, aPrefix, aTrigram] = await importNamed([
      'exact_tag.png',
      'exact_word.png',
      'prefix.png',
      'mycatling.png',
    ])
    vault.addTagByNameToAssets([aExactTag], 'cat')
    vault.updateAssetMeta(aExactWord, { title: 'big cat' })
    vault.updateAssetMeta(aPrefix, { title: 'catalog' })

    const page = vault.queryAssets({ scope: 'all', search: 'cat' })
    expect(page.effectiveSort).toBe('relevance')
    const ids = page.items.map(i => i.id)
    expect(ids).toEqual([aExactTag, aExactWord, aPrefix, aTrigram])
  })

  it('DB-02: renames tag across 20 linked assets, removes source and folder, VACUUMs and rebuilds FTS consistently', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `cat-${i}.png`)
    const ids = await importNamed(names)
    const extraId = (await importNamed(['other.png']))[0]

    const tagCat = vault.addTagByNameToAssets(ids, 'Кот')
    const folder = vault.createFolder({ name: 'Персонажи' })
    vault.setAssetsFolder(ids.slice(0, 5), folder.id, true)
    const srcRes = vault.addAssetSource(ids[0], {
      url: 'https://example.org/work/1',
      author: 'Временный Автор',
    })
    expect(srcRes.status).toBe('added')
    if (srcRes.status !== 'added') return

    expect(vault.queryAssets({ scope: 'all', search: 'Кот' }).total).toBe(20)
    expect(vault.queryAssets({ scope: 'all', search: 'Временный' }).total).toBe(1)

    // Rename tag across all 20 works.
    vault.renameTag(tagCat.id, 'Рысь')
    expect(vault.queryAssets({ scope: 'all', search: 'Кот' }).total).toBe(0)
    expect(vault.queryAssets({ scope: 'all', search: 'Рысь' }).total).toBe(20)

    // Remove source and folder; verify FTS and assets remain consistent.
    vault.removeAssetSource(srcRes.source.id)
    expect(vault.queryAssets({ scope: 'all', search: 'Временный' }).total).toBe(0)
    vault.deleteFolder(folder.id)
    expect(vault.queryAssets({ scope: 'all', search: 'Рысь' }).total).toBe(20)

    // Delete tag updates FTS on all linked assets.
    const tempTag = vault.addTagByNameToAssets([extraId], 'ВременныйТег')
    expect(vault.queryAssets({ scope: 'all', search: 'ВременныйТег' }).total).toBe(1)
    vault.deleteTag(tempTag.id)
    expect(vault.queryAssets({ scope: 'all', search: 'ВременныйТег' }).total).toBe(0)

    // VACUUM + rebuildAllFts + verifyFtsConsistency on closed DB.
    const check = inspectClosedDb(db => {
      expect(verifyFtsConsistency(db)).toEqual({ ok: true, mismatches: [] })
      const identities = () => db.prepare('SELECT id, docid FROM assets ORDER BY docid').all()
      const before = identities()
      db.exec('VACUUM')
      expect(identities()).toEqual(before)
      expect(verifyFtsConsistency(db)).toEqual({ ok: true, mismatches: [] })
      const rebuilt = rebuildAllFts(db)
      expect(rebuilt).toBe(21)
      expect(identities()).toEqual(before)
      expect(verifyFtsConsistency(db)).toEqual({ ok: true, mismatches: [] })
      expect(db.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok')
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      return true
    })
    expect(check).toBe(true)
    expect(vault.snapshot().migrated).toBe(false)
    expect(vault.queryAssets({ scope: 'all', search: 'Рысь' }).total).toBe(20)
  })

  it('DB-02: rolls back both indexes when a rebuilt row has the wrong key', async () => {
    await importNamed(['rollback.png'])
    inspectClosedDb(db => {
      // Shadow the second index on this connection to simulate a silent write error.
      // Start with a missing row in the first index so its rollback is observable too.
      db.exec(`
        DELETE FROM assets_fts;
        CREATE TEMP TABLE assets_trigram_fts(rowid INTEGER PRIMARY KEY, file_name TEXT, title TEXT);
        INSERT INTO temp.assets_trigram_fts SELECT rowid, file_name, title FROM main.assets_trigram_fts;
        CREATE TEMP TRIGGER wrong_key AFTER INSERT ON temp.assets_trigram_fts BEGIN
          UPDATE assets_trigram_fts SET rowid = -NEW.rowid WHERE rowid = NEW.rowid;
        END;
      `)
      const before = verifyFtsConsistency(db)
      expect(before.mismatches).toEqual([expect.stringMatching(/^assets_fts missing docid /)])
      expect(() => rebuildAllFts(db)).toThrow('FTS rebuild verification failed')
      expect(db.inTransaction).toBe(false)
      expect(verifyFtsConsistency(db)).toEqual(before)
      db.exec('DROP TABLE temp.assets_trigram_fts')
      expect(rebuildAllFts(db)).toBe(1)
      expect(verifyFtsConsistency(db).ok).toBe(true)
    })
  })

  it('filters scopes, folders (with/without subfolders), ratings and paginates with cursor consistently', async () => {
    const ids = await importNamed(['d.png', 'b.png', 'c.png', 'a.png', 'e.png', 'f.png', 'g.png'])
    const rootFolder = vault.createFolder({ name: 'Root' })
    const childFolder = vault.createFolder({ name: 'Child', parentId: rootFolder.id })
    const tag = vault.createTag('art')

    vault.setAssetsFolder([ids[0]], rootFolder.id, true)
    vault.setAssetsFolder([ids[1]], childFolder.id, true)
    vault.setAssetsTag([ids[0], ids[2]], tag.id, true)
    vault.setAssetsReviewed([ids[0], ids[1]], true)
    vault.setAssetsRating([ids[0]], 5)
    vault.setAssetsRating([ids[1]], 3)
    vault.setAssetsRating([ids[2]], 1)

    expect(vault.queryAssets({ scope: 'all' }).total).toBe(7)
    expect(vault.queryAssets({ scope: 'inbox' }).total).toBe(5)
    expect(vault.queryAssets({ scope: 'untagged' }).total).toBe(5)
    expect(vault.queryAssets({ scope: 'unfoldered' }).total).toBe(5)
    expect(vault.queryAssets({ scope: 'missing' }).total).toBe(0)
    expect(vault.queryAssets({ scope: 'folder', folderId: rootFolder.id, includeSubfolders: true }).total).toBe(2)
    expect(vault.queryAssets({ scope: 'folder', folderId: rootFolder.id, includeSubfolders: false }).total).toBe(1)
    expect(vault.queryAssets({ scope: 'all', ratingFilter: 'unrated' }).total).toBe(4)
    expect(vault.queryAssets({ scope: 'all', ratingFilter: '3+' }).total).toBe(2)
    expect(vault.queryAssets({ scope: 'all', ratingFilter: '5' }).total).toBe(1)
    expect(vault.queryAssets({ scope: 'all', mediaKind: 'image' }).total).toBe(7)
    expect(vault.queryAssets({ scope: 'all', mediaKind: 'video' }).total).toBe(0)

    const sorts: AssetSort[] = ['added_desc', 'added_asc', 'rating_desc', 'name_asc']
    for (const sort of sorts) {
      const full = collectAllPages({ scope: 'all', sort }, 100)
      expect(new Set(full).size).toBe(7)
      for (const pageSize of [1, 3, 7]) {
        expect(collectAllPages({ scope: 'all', sort }, pageSize)).toEqual(full)
      }
    }

    // Relevance cursor pagination with page size 1 and 3.
    const relFull = collectAllPages({ scope: 'all', search: 'png', sort: 'relevance' }, 100)
    expect(relFull).toHaveLength(7)
    expect(collectAllPages({ scope: 'all', search: 'png', sort: 'relevance' }, 1)).toEqual(relFull)
    expect(collectAllPages({ scope: 'all', search: 'png', sort: 'relevance' }, 3)).toEqual(relFull)
  })
})
