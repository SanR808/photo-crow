import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { normalizeTagName, openVault, type VaultHandle } from './index'

describe.runIf(process.platform === 'win32')('metadata, folders, tags, sources, Inbox, reveal and Drag-Out', () => {
  const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
  let temp: string
  let root: string
  let vault: VaultHandle

  beforeEach(() => {
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-meta-'))
    root = join(temp, 'Vault')
    vault = openVault(root)
  }, 15_000)

  afterEach(() => {
    vault.close()
    rmSync(temp, { recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  async function importOne(name = 'sample.png') {
    const src = join(temp, name)
    copyFileSync(plate, src)
    const res = await vault.importFiles([src], { keepCopies: true })
    expect(res.imported).toBe(1)
    return {
      assetId: res.items[0].assetId!,
      relPath: res.items[0].relPath!,
      sha256: readFileSync(src),
    }
  }

  it('UX-01 · append notes in one group, roll back a failed chunk, undo and redo both search projections', async () => {
    const a = (await importOne('left.png')).assetId
    const b = (await importOne('right.png')).assetId
    const group = crypto.randomUUID()
    vault.updateAssetMeta(a, { title:'Первая', author:'Автор', notes:'Сохранить', rating:4 })
    vault.updateAssetMeta(b, { notes:'ю'.repeat(50_000) })
    const prior = vault.getUndoState()
    expect(() => vault.appendAssetNotes([a,b], 'Лес', group)).toThrow('Invalid notes')
    expect(vault.getUndoState()).toEqual(prior)
    expect(vault.getAssetDetail(a)?.notes).toBe('Сохранить')
    vault.updateAssetMeta(b, { notes:'' })
    vault.appendAssetNotes([a,a], 'Ёлочка', group)
    vault.appendAssetNotes([b], 'Ёлочка', group)
    expect(vault.getAssetDetail(a)).toMatchObject({ title:'Первая',author:'Автор',rating:4,notes:'Сохранить\nЁлочка' })
    const hits = (search:string) => vault.queryAssets({ scope:'all',search }).total
    // Infix matching is limited to titles and filenames (PRODUCT 6.2).
    expect([hits('елочка'),hits('ерв')]).toEqual([2,1])
    expect(vault.undo()).toMatchObject({ appliedGroupId:group, affectedAssetIds:[a,b] })
    expect([hits('елочка'),hits('ерв')]).toEqual([0,1])
    expect(vault.getAssetDetail(a)?.notes).toBe('Сохранить')
    expect(vault.getAssetDetail(b)?.notes).toBe('')
    expect(vault.redo()).toMatchObject({ appliedGroupId:group })
    expect(hits('елочка')).toBe(2)
    vault.undo()
    vault.setAssetsRating([a,b], 2)
    expect(vault.getUndoState().canRedo).toBe(false)
  })

  it('manages 3-level folder tree, blocks self and nested cycles, previews and deletes without losing assets', async () => {
    const a1 = await importOne('f1.png')
    const a2 = await importOne('f2.png')
    vault.setAssetsReviewed([a1.assetId], true)

    const rootA = vault.createFolder({ name: 'A' })
    const childB = vault.createFolder({ name: 'B', parentId: rootA.id })
    const grandC = vault.createFolder({ name: 'C', parentId: childB.id })
    const siblingD = vault.createFolder({ name: 'D' })

    // Direct self cycle and nested cycle are blocked.
    expect(() => vault.moveFolder(rootA.id, rootA.id)).toThrow('FOLDER_CYCLE')
    expect(() => vault.moveFolder(rootA.id, childB.id)).toThrow('FOLDER_CYCLE')
    expect(() => vault.moveFolder(rootA.id, grandC.id)).toThrow('FOLDER_CYCLE')

    // Valid move succeeds.
    const moved = vault.moveFolder(grandC.id, siblingD.id)
    expect(moved.parentId).toBe(siblingD.id)
    vault.moveFolder(grandC.id, childB.id)

    vault.setAssetsFolder([a1.assetId], rootA.id, true)
    vault.setAssetsFolder([a1.assetId, a2.assetId], grandC.id, true)

    const preview = vault.previewDeleteFolder(rootA.id)
    expect(preview).toEqual({
      folderId: rootA.id,
      folderName: 'A',
      descendantFolderCount: 2,
      membershipCount: 3,
      affectedAssetCount: 2,
    })

    const origPath = join(root, ...a1.relPath.split('/'))
    vault.deleteFolder(rootA.id)

    // Branch A (A, B, C) gone while sibling D remains; assets, reviewed_at, and originals remain intact.
    expect(vault.getTaxonomy().folders.map(f => f.name)).toEqual(['D'])
    const d1 = vault.getAssetDetail(a1.assetId)!
    const d2 = vault.getAssetDetail(a2.assetId)!
    expect(d1.folderIds).toEqual([])
    expect(d1.reviewedAt).not.toBeNull()
    expect(d2.reviewedAt).toBeNull()
    expect(existsSync(origPath)).toBe(true)
    expect(readFileSync(origPath).equals(a1.sha256)).toBe(true)
  })

  it('normalizes tags (Кот==кот, ёж!=еж), rejects empty, allows case rename, rejects conflict', async () => {
    expect(normalizeTagName('  Кот  ')).toEqual({ name: 'Кот', nameNorm: 'кот' })
    expect(normalizeTagName('ёж').nameNorm).not.toBe(normalizeTagName('еж').nameNorm)
    expect(() => normalizeTagName('   ')).toThrow('INVALID_TAG_NAME')

    const a1 = await importOne('t1.png')
    const t1 = vault.addTagByNameToAssets([a1.assetId], 'Кот')
    const t1Dup = vault.addTagByNameToAssets([a1.assetId], 'кот')
    expect(t1Dup.id).toBe(t1.id)

    // Case-only rename on the same tag is allowed.
    const renamedCase = vault.renameTag(t1.id, 'КОТ')
    expect(renamedCase.name).toBe('КОТ')
    expect(renamedCase.nameNorm).toBe('кот')

    const tYo = vault.createTag('ёж')
    const tE = vault.createTag('еж')
    expect(tYo.id).not.toBe(tE.id)
    expect(() => vault.renameTag(tE.id, 'ёж')).toThrow('TAG_ALREADY_EXISTS')
    expect(() => vault.renameTag(tE.id, 'кот')).toThrow('TAG_ALREADY_EXISTS')
  })

  it('handles sources: first is primary, preserves query params, detects duplicate, promotes on delete, rejects bad schemes', async () => {
    const a1 = await importOne('s1.png')
    expect(() => vault.addAssetSource(a1.assetId, { url: 'javascript:alert(1)' })).toThrow('INVALID_URL')
    expect(() => vault.addAssetSource(a1.assetId, { url: 'file:///C:/Windows/win.ini' })).toThrow('INVALID_URL')

    const url1 = 'https://example.com/art?id=42&size=orig'
    const url2 = 'https://pixiv.net/artworks/999?lang=ja'
    const r1 = vault.addAssetSource(a1.assetId, { url: url1, author: 'Alice' })
    expect(r1.status).toBe('added')
    if (r1.status !== 'added') return
    expect(r1.source.isPrimary).toBe(true)
    expect(r1.source.url).toBe(url1)
    expect(r1.source.domain).toBe('example.com')

    // Adding a second source without isPrimary keeps the first as primary.
    const r2 = vault.addAssetSource(a1.assetId, { url: url2, author: 'Bob' })
    expect(r2.status).toBe('added')
    if (r2.status !== 'added') return
    expect(r2.source.isPrimary).toBe(false)

    // Duplicate URL returns duplicate payload without overwriting.
    const dup = vault.addAssetSource(a1.assetId, { url: url1, author: 'NewAuthor' })
    expect(dup.status).toBe('duplicate')
    if (dup.status === 'duplicate') {
      expect(dup.existing.id).toBe(r1.source.id)
      expect(dup.existing.author).toBe('Alice')
    }

    // Deleting primary promotes remaining source in the same transaction.
    const afterDelete = vault.removeAssetSource(r1.source.id)
    expect(afterDelete.sources).toHaveLength(1)
    expect(afterDelete.sources[0].id).toBe(r2.source.id)
    expect(afterDelete.sources[0].isPrimary).toBe(true)

    // Adding back url1 with isPrimary=true switches primary cleanly.
    const r3 = vault.addAssetSource(a1.assetId, { url: url1, isPrimary: true })
    expect(r3.status).toBe('added')
    if (r3.status !== 'added') return
    expect(r3.detail.sources.filter(s => s.isPrimary)).toHaveLength(1)
    expect(r3.detail.sources.find(s => s.isPrimary)?.id).toBe(r3.source.id)
  })

  it('keeps imported assets in Inbox even after assigning folder or tag until explicitly reviewed', async () => {
    const a1 = await importOne('inbox.png')
    const folder = vault.createFolder({ name: 'Sketches' })
    vault.setAssetsFolder([a1.assetId], folder.id, true)
    vault.addTagByNameToAssets([a1.assetId], 'sketch')

    expect(vault.getAssetDetail(a1.assetId)!.reviewedAt).toBeNull()
    expect(vault.getTaxonomy().counts.inbox).toBe(1)

    vault.setAssetsReviewed([a1.assetId], true)
    expect(vault.getAssetDetail(a1.assetId)!.reviewedAt).not.toBeNull()
    expect(vault.getTaxonomy().counts.inbox).toBe(0)

    vault.setAssetsReviewed([a1.assetId], false)
    expect(vault.getAssetDetail(a1.assetId)!.reviewedAt).toBeNull()
    expect(vault.getTaxonomy().counts.inbox).toBe(1)
  })

  it('authorizes a whole Drag-Out selection only for current revisions in the active session', async () => {
    const first = await importOne('drag.png')
    const second = await importOne('вторая.png')
    const items = [first, second].map(item => ({ id: item.assetId, contentRev: 1 }))
    const grants = vault.authorizeDrag(vault.sessionId, items)
    expect(grants.map(g => g.file)).toEqual([join(root, first.relPath), join(root, second.relPath)])
    expect(grants[1]).toMatchObject({ ...items[1], kind: 'drag', session: vault.sessionId })
    expect(() => vault.authorizeDrag('previous', items)).toThrow()
    expect(() => vault.authorizeDrag(vault.sessionId, [items[0], { ...items[1], contentRev: 2 }])).toThrow()
    vault.close()
    const db = new Database(join(root, '.photocrow', 'library.db'), { fileMustExist: true })
    try {
      db.prepare('UPDATE assets SET content_rev = 2 WHERE id = ?').run(second.assetId)
    } finally {
      db.close()
    }
    vault = openVault(root)
    expect(() => vault.authorizeDrag(vault.sessionId, items)).toThrow()
    expect(vault.authorizeDrag(vault.sessionId, [items[0]])).toHaveLength(1)
  })

  it('authorizes reveal only for valid non-conflicting files in the active session', async () => {
    const a1 = await importOne('reveal.png')
    const grant = vault.authorizeReveal(vault.sessionId, a1.assetId)
    expect(grant.rel).toBe(a1.relPath)
    expect(() => vault.authorizeReveal('wrong-session', a1.assetId)).toThrow()

    // Tamper rel_path in closed DB -> authorizeReveal rejects.
    vault.close()
    const db = new Database(join(root, '.photocrow', 'library.db'), { fileMustExist: true })
    try {
      db.prepare("UPDATE assets SET rel_path = '../x.png', rel_path_raw = '../x.png', rel_path_ci = '../x.png' WHERE id = ?").run(a1.assetId)
    } finally {
      db.close()
    }
    vault = openVault(root)
    expect(() => vault.authorizeReveal(vault.sessionId, a1.assetId)).toThrow()
    expect(() => vault.authorizeDrag(vault.sessionId, [{ id: a1.assetId, contentRev: 1 }])).toThrow()
  })
})
