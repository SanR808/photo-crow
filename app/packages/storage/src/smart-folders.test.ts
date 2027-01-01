import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compileSavedQuery, toSavedQuery } from '@photo-crow/shared-types'
import { openCoreVault } from './vault'
import { openVault, type VaultHandle } from './index'

const scratch = resolve(import.meta.dirname, '../../../.scratch')
const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
describe.runIf(process.platform === 'win32')('J2 · saved queries by ID', () => {
  let work: string
  let root: string
  let vault: VaultHandle
  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    work = mkdtempSync(join(scratch, 'smart-'))
    root = join(work, 'Vault')
    vault = openVault(root)
  })
  afterEach(() => {
    vault.close()
    expect(dirname(realpathSync.native(work))).toBe(scratch)
    rmSync(work, { recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  it('keeps the five filters and missing IDs through rename, restart and a read-only snapshot', async () => {
    const result = await vault.importFiles([plate, plate], { keepCopies: true })
    const [first, second] = result.items.map(i => i.assetId!)
    expect(first).not.toBe(second)
    const tag = vault.addTagByNameToAssets([first, second], 'Тест')
    vault.setAssetsRating([first, second], 4)
    vault.addAssetSource(first, { url: 'https://example.org/page' })
    vault.addAssetSource(second, { url: 'https://sub.example.org' })
    const folder = vault.createFolder({ name: 'Тест' })
    vault.setAssetsFolder([first], folder.id, true)
    const { width, height } = vault.getAssetDetail(first)!
    const q = toSavedQuery({ scope: 'folder', folderId: folder.id, sort: 'added_desc',
      tagIds: [tag.id], ratingFilter: '4+', domain: 'EXAMPLE.ORG', format: '.PNG',
      orientation: width === height ? 'square' : width! > height! ? 'landscape' : 'portrait' })
    const saved = vault.createSmartFolder(' Один ', q)
    const other = vault.createSmartFolder('Два', toSavedQuery({ scope: 'all' }))
    const renamed = vault.renameSmartFolder(saved.id, 'Кадр')
    expect(renamed).toEqual({ ...saved, name: 'Кадр' })
    const snap = vault.createSnapshot()
    vault.close()
    vault = openVault(root, { readOnlySnapshot: snap.fileName })
    expect(vault.listSmartFolders()).toEqual([renamed, other])
    expect(() => vault.deleteSmartFolder(saved.id)).toThrow()
    vault.close()
    vault = openVault(root)
    expect(vault.getSmartFolder(saved.id)).toEqual(renamed)
    const compiled = compileSavedQuery(renamed.query)
    if (!compiled.ok) throw Error(compiled.error.message)
    const query = compiled.assetQuery
    expect(vault.queryAssets(query).items.map(item => item.id)).toEqual([first])
    expect(vault.queryAssets({ scope: 'all', domain: 'example.org' }).total).toBe(1)
    expect(vault.queryAssets({ ...query, format: 'jpg' }).total).toBe(0)
    expect(vault.queryAssets({ ...query, ratingFilter: '5' }).total).toBe(0)
    expect(vault.queryAssets({ ...query, orientation: query.orientation === 'square' ? 'portrait' : 'square' }).total).toBe(0)
    vault.deleteFolder(folder.id)
    expect(vault.queryAssets(query).total).toBe(0)
    vault.deleteTag(tag.id)
    expect(vault.queryAssets({ scope: 'all', tagIds: [tag.id] }).total).toBe(0)
    const stale = compileSavedQuery(vault.getSmartFolder(saved.id).query, vault.getTaxonomy())
    expect(stale.ok && stale.missingReferences).toHaveLength(2)
    vault.deleteSmartFolder(saved.id)
    expect(vault.listSmartFolders()).toEqual([other])
    expect(vault.queryAssets({ scope: 'all' }).total).toBe(2)
  })

  it('J3 · mixed versions survive a snapshot and a removed exclusion cannot widen the result', async () => {
    const { items } = await vault.importFiles([plate], { keepCopies: true })
    const tag = vault.addTagByNameToAssets([items[0].assetId!], 'ёж')
    const legacy = vault.createSmartFolder('Прежняя', toSavedQuery({ scope: 'all' }))
    const saved = vault.createSmartFolder('Условия', toSavedQuery({
      scope: 'all', advanced: { match: 'any', children: [
        { field: 'fileSize', op: 'range', min: 0 }, { field: 'tag', op: 'none', ids: [tag.id] },
      ] },
    }))
    const snap = vault.createSnapshot()
    vault.close()
    vault = openVault(root, { readOnlySnapshot: snap.fileName })
    expect(vault.getSmartFolder(legacy.id)).toEqual(legacy)
    expect(vault.getSmartFolder(saved.id)).toEqual(saved)
    const compiled = compileSavedQuery(saved.query)
    if (!compiled.ok) throw Error(compiled.error.message)
    expect(vault.queryAssets(compiled.assetQuery).total).toBe(1)
    expect(() => vault.createSmartFolder('Запрещено', saved.query)).toThrow()
    vault.close()
    vault = openVault(root)
    vault.deleteTag(tag.id)
    expect(vault.queryAssets(compiled.assetQuery).total).toBe(0)
    expect(compileSavedQuery(vault.getSmartFolder(saved.id).query, vault.getTaxonomy()))
      .toMatchObject({ ok: true, missingReferences: [{ kind: 'tag', id: tag.id }] })
  })

  it('refuses invalid requests and orphan writes without creating placeholder queries', () => {
    const q = toSavedQuery({ scope: 'all' })
    expect(() => vault.createSmartFolder(' ', q)).toThrow()
    expect(() => vault.createSmartFolder('x', { ...q, match: 'any' } as never)).toThrow()
    expect(() => vault.createSmartFolder('x', toSavedQuery({ scope: 'all', domain: 'x/%' }))).toThrow()
    expect(() => vault.renameSmartFolder(randomUUID(), 'два')).toThrow()
    expect(() => vault.deleteSmartFolder(randomUUID())).toThrow()
    expect(vault.listSmartFolders()).toEqual([])
    vault.close()
    root = join(work, 'Legacy')
    openCoreVault(root, { initialSchema: 1 }).close()
    vault = openVault(root)
    expect(vault.listSmartFolders()).toEqual([])
    expect(() => vault.createSmartFolder('не менять v1', q)).toThrow('MIGRATION_REQUIRED')
    expect(vault.snapshot().schema).toBe(1)
  })
})
