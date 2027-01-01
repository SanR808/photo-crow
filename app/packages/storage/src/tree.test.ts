import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import sharp from 'sharp'
import { openCoreVault } from './vault'
import { createImportEngine } from './import'
import { uuid7 } from './files'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTreeAssignment, isServiceDirName, isTreePath, resolveFolderPath, walkExternalFolder } from './tree'

// Inject EACCES without changing ACLs on the test machine.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    readdir: async (path: string) => {
      if (path.endsWith('Без доступа')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return fs.readdir(path)
    },
  }
})

describe('external tree scan', () => {
  const scratch = resolve(import.meta.dirname, '../../../.scratch')
  let dir: string
  let vault: string
  let source: string

  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    dir = mkdtempSync(join(realpathSync.native(scratch), 'tree-'))
    vault = join(dir, 'vault')
    source = join(dir, 'Примеры')
    mkdirSync(vault)
    mkdirSync(source)
  })

  afterEach(() => {
    expect(dirname(realpathSync.native(dir))).toBe(realpathSync.native(scratch))
    expect(basename(dir)).toMatch(/^tree-/)
    expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  it('continues after inaccessible directories, skips service data and reports relative names', async () => {
    for (const name of ['Без доступа', 'Чужая библиотека', '.git', '__MACOSX', '$RECYCLE.BIN', 'Работы']) {
      const sub = join(source, 'Проект', name)
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(sub, 'изображение.png'), name)
    }
    const nested = join(source, 'Проект', 'Чужая библиотека')
    mkdirSync(join(nested, '.PhotoCrow'))
    writeFileSync(join(source, 'notes.txt'), 'text')
    const { sources, scan } = await walkExternalFolder(vault, source)
    expect(scan).toEqual({
      unreadable: ['Проект/Без доступа'], nestedVaults: ['Проект/Чужая библиотека'],
      skippedLinks: 0, unsupported: 1,
    })
    expect(sources).toMatchObject([{ treePath: ['Примеры', 'Проект', 'Работы'], sourceName: 'изображение.png' }])
    expect((await walkExternalFolder(vault, nested)).scan.nestedVaults).toEqual(['.'])
    expect((await walkExternalFolder(vault, join(nested, '.PhotoCrow'))).sources).toEqual([])
    const thumbnails = join(nested, '.PhotoCrow', 'thumbs')
    mkdirSync(thumbnails)
    writeFileSync(join(thumbnails, 'preview.png'), '')
    expect((await walkExternalFolder(vault, thumbnails)).sources).toEqual([])
    expect((await walkExternalFolder(vault, join(source, 'missing'))).scan.unreadable).toEqual(['.'])
    expect((await walkExternalFolder(vault, '')).scan.unreadable).toEqual(['.'])
    expect((await walkExternalFolder(vault, join(source, 'notes.txt'))).scan.unreadable).toEqual(['.'])
    expect((await walkExternalFolder(vault, join(source, 'Проект', '.git'))).scan.unreadable).toEqual(['.'])
    expect((await walkExternalFolder(vault, vault)).scan.nestedVaults).toEqual(['.'])
    const other = join(dir, 'other')
    const month = join(other, '2026', '12')
    mkdirSync(month, { recursive: true })
    mkdirSync(join(other, '.photocrow'))
    writeFileSync(join(month, 'art.png'), '')
    expect(await walkExternalFolder(vault, month)).toMatchObject({ sources: [], scan: { nestedVaults: ['.'] } })
  })

  it('keeps distinct long sibling names within the virtual folder limit', async () => {
    for (const suffix of ['1', '2']) {
      const sub = join(source, 'a'.repeat(125) + suffix)
      mkdirSync(sub)
      writeFileSync(join(sub, 'a.png'), '')
    }
    const { sources } = await walkExternalFolder(vault, source)
    expect(sources).toHaveLength(2)
    expect(sources.every(item => isTreePath(item.treePath))).toBe(true)
    expect(sources[0].treePath).not.toEqual(sources[1].treePath)
  })

  it.each([
    ['x', ' x'], [' x', 'x'], ['é', 'e\u0301'], ['e\u0301', 'é'],
  ])('ERR-067: %j keeps its branch with and without %j', async (keep, other) => {
    const add = (raw: string, item: string) => {
      mkdirSync(join(source, raw))
      writeFileSync(join(source, raw, item), '')
    }
    const scan = async () => (await walkExternalFolder(vault, source)).sources
    add(keep, 'a.png')
    const initial = (await scan())[0].treePath
    add(other, 'b.png')
    const both = await scan()
    expect(both).toHaveLength(2)
    expect(both.find(x => x.sourceName === 'a.png')!.treePath).toEqual(initial)
    expect(both.find(x => x.sourceName === 'b.png')!.treePath).not.toEqual(initial)
    renameSync(join(source, other), join(dir, 'removed'))
    expect((await scan())[0].treePath).toEqual(initial)
  })

  it('ERR-067: a literal alias cannot inherit a branch created by normalization', async () => {
    mkdirSync(join(source, ' x'))
    writeFileSync(join(source, ' x', 'a.png'), '')
    const before = (await walkExternalFolder(vault, source)).sources[0].treePath
    renameSync(join(source, ' x'), join(source, before[1]))
    const after = (await walkExternalFolder(vault, source)).sources[0].treePath
    expect(after).not.toEqual(before)
    expect(isTreePath(after)).toBe(true)
  })

  it('ERR-067: respects a previous collision suffix only under its original parent', async () => {
    const alias = 'x-' + createHash('sha256').update('x').digest('hex').slice(0, 12)
    for (const branch of ['A', 'B']) {
      const sub = join(source, branch, 'x')
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(sub, 'a.png'), '')
    }
    const legacy = new Map([['Примеры/A/' + alias, null]])
    const { sources } = await walkExternalFolder(vault, source, undefined, legacy)
    expect(sources.map(s => s.treePath)).toEqual([['Примеры', 'A', alias], ['Примеры', 'B', 'x']])
  })

  it('ERR-067: a legacy plain virtual name stays with the original spelling after adding a sibling', async () => {
    const root = join(dir, 'library')
    const v = openCoreVault(root)
    try {
      const png = async (sub: string, name: string, width: number) => {
        mkdirSync(join(source, sub), { recursive: true })
        await sharp({ create: { width, height: 15, channels: 3, background: '#77aa22' } })
          .png().toFile(join(source, sub, name))
      }
      await png(' x', 'first.png', 11)
      const [entry] = (await walkExternalFolder(root, source)).sources
      // Simulate the old normalizer and the journal from before stableTreeNames.
      entry.treePath[1] = 'x'
      const r = await createImportEngine(root, v.db).runBatch(uuid7(), [entry])
      expect(r.imported).toBe(1)
      v.db.exec("UPDATE file_ops SET payload_json=json_remove(payload_json,'$.stableTreeNames')")
      renameSync(entry.sourcePath, join(dir, 'old.png'))
      await png(' x', 'second.png', 12)
      await png('x', 'neighbor.png', 13)
      const result = await v.importFolder(source)
      expect(result.imported).toBe(2)
      const rows = v.getImportBatchItems(result.batchId)
      expect(rows.find(i => i.fileName === 'second.png')?.treePath).toEqual(['Примеры', 'x'])
      const alias = 'x-' + createHash('sha256').update('x').digest('hex').slice(0, 12)
      expect(rows.find(i => i.fileName === 'neighbor.png')?.treePath).toEqual(['Примеры', alias])
    } finally { v.close() }
  })

  it('checks for cancellation during a single large directory', async () => {
    for (let i = 0; i < 100; i++) writeFileSync(join(source, i + '.png'), '')
    let calls = 0
    const { sources } = await walkExternalFolder(vault, source, () => ++calls > 70)
    expect(sources.length).toBeGreaterThan(0)
    expect(sources.length).toBeLessThan(100)
  })

  it('rejects non-name journal components', () => {
    for (const value of [null, [], [123], [''], ['.'], ['..'], ['C:'], ['/a'], ['a\\b'], ['x'.repeat(121)]]) {
      expect(isTreePath(value)).toBe(false)
    }
  })

  it('C2: exports isServiceDirName and resolveFolderPath, and supports rootParentId in createTreeAssignment', async () => {
    expect(isServiceDirName('.photocrow')).toBe(true)
    expect(isServiceDirName('.GIT')).toBe(true)
    expect(isServiceDirName('__MACOSX')).toBe(true)
    expect(isServiceDirName('Photos')).toBe(false)

    const root = join(dir, 'library-tree')
    const v = openCoreVault(root)
    try {
      const parent = v.createFolder({ name: 'Refs' })
      const child = v.createFolder({ name: 'Chars', parentId: parent.id })
      expect(resolveFolderPath(v.db, child.id)).toEqual(['Refs', 'Chars'])
      expect(resolveFolderPath(v.db, uuid7())).toBeNull()

      const img = join(source, 'one.png')
      await sharp({ create: { width: 12, height: 12, channels: 3, background: '#112233' } }).png().toFile(img)
      const res = await v.importFiles([img])
      const assetId = res.items[0].assetId!
      const assignTree = createTreeAssignment(v.db)
      assignTree(assetId, ['Imported', 'Sub'], Date.now(), child.id)
      // Idempotent repeat does not throw
      assignTree(assetId, ['Imported', 'Sub'], Date.now(), child.id)
      const detail = v.getAssetDetail(assetId)!
      const assignedFolderId = detail.folderIds[0]
      expect(resolveFolderPath(v.db, assignedFolderId)).toEqual(['Refs', 'Chars', 'Imported', 'Sub'])
    } finally {
      v.close()
    }
  })

  it.each([false, true])('ERR-079: count both NTFS spellings once per drop (directories: %s)', async directories => {
    const paths = [join(source, 'ё'), join(source, 'е\u0308')].map(p => directories ? p : p + '.png')
    const files = paths.map(p => directories ? join(p, 'photo.png') : p)
    for (const [i, file] of files.entries()) {
      mkdirSync(dirname(file), { recursive: true })
      await sharp({ create: { width: 20 + i, height: 16, channels: 3, background: 'blue' } }).png().toFile(file)
    }
    const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
    const hashes = files.map(digest)
    expect(new Set(hashes).size).toBe(2)
    for (const reverse of [false, true]) {
      const v = openCoreVault(join(dir, reverse ? 'reverse' : 'forward'))
      try {
        const target = v.createFolder({ name: 'Destination' })
        const [a, b] = reverse ? [...paths].reverse() : paths
        const inputs = [a, a, b, a, b]
        if (process.platform === 'win32') inputs.push(join(source, basename(a).toUpperCase()))
        const result = await v.importDrop(inputs, { sessionId: v.sessionId, targetFolderId: target.id })
        expect(result).toMatchObject({ total: 2, imported: 2, attention: 0, failed: 0 })
        const cards = result.items.map(item => v.getAssetDetail(item.assetId!)!)
        expect(cards.map(card => card.sha256)).toEqual(reverse ? [...hashes].reverse() : hashes)
        expect(new Set(cards.map(card => card.relPath)).size).toBe(2)
        const items = v.getImportBatchItems(result.batchId)
        expect(items).toHaveLength(2)
        expect(items.every(item => item.treePath?.[0] === target.name)).toBe(true)
        expect(new Set(items.map(item => item.treePath?.join('/'))).size).toBe(directories ? 2 : 1)
        expect(files.map(digest)).toEqual(hashes)
      } finally {
        v.close()
      }
    }
  })

  it('C2 / ADR-21: importDrop handles flat/dir/mixed drops, duplicates, ERR-055, junctions, nested Vaults, inside-Vault and stale session', async () => {
    const root = join(dir, 'drop-vault')
    const v = openCoreVault(root)
    try {
      const makePng = async (path: string, width: number, color: string) => {
        mkdirSync(dirname(path), { recursive: true })
        const buf = await sharp({ create: { width, height: 16, channels: 3, background: color } }).png().toBuffer()
        writeFileSync(path, buf)
        return { path, bytes: buf, sha: createHash('sha256').update(buf).digest('hex') }
      }

      const f1 = await makePng(join(source, 'flat1.png'), 21, '#aa1122')
      const f2 = await makePng(join(source, 'flat2.png'), 22, '#11aa22')
      const dirRoot = join(source, 'Album')
      const d1 = await makePng(join(dirRoot, 'Sub', 'nested.png'), 23, '#2211aa')

      // Stale session rejected
      await expect(v.importDrop([f1.path], { sessionId: uuid7() })).rejects.toMatchObject({ code: 'OP_CONFLICT' })

      // Deleted targetFolderId rejected before scan
      const goneFolder = v.createFolder({ name: 'Gone' })
      v.deleteFolder(goneFolder.id)
      await expect(v.importDrop([f1.path], { sessionId: v.sessionId, targetFolderId: goneFolder.id }))
        .rejects.toMatchObject({ code: 'NOT_FOUND' })

      // Flat drop to Inbox (deduplicating identical path)
      const r1 = await v.importDrop([f1.path, f1.path], { sessionId: v.sessionId })
      expect(r1.total).toBe(1)
      expect(r1.imported).toBe(1)
      expect(r1.scan).toBeUndefined()
      expect(v.getAssetDetail(r1.items[0].assetId!)!.folderIds).toEqual([])
      expect(createHash('sha256').update(readFileSync(f1.path)).digest('hex')).toBe(f1.sha)

      // Mixed drop (file + directory) under targetFolderId
      const parent = v.createFolder({ name: 'Projects' })
      const target = v.createFolder({ name: 'Hero', parentId: parent.id })
      const r2 = await v.importDrop([f2.path, dirRoot], { sessionId: v.sessionId, targetFolderId: target.id })
      expect(r2.imported).toBe(2)
      const flatDetail = v.getAssetDetail(r2.items.find(i => i.fileName === 'flat2.png')!.assetId!)!
      const nestedDetail = v.getAssetDetail(r2.items.find(i => i.fileName === 'nested.png')!.assetId!)!
      expect(flatDetail.folderIds).toEqual([target.id])
      expect(resolveFolderPath(v.db, nestedDetail.folderIds[0])).toEqual(['Projects', 'Hero', 'Album', 'Sub'])
      expect(v.getImportBatchItems(r2.batchId).find(i => i.fileName === 'nested.png')?.treePath)
        .toEqual(['Projects', 'Hero', 'Album', 'Sub'])
      expect(createHash('sha256').update(readFileSync(f2.path)).digest('hex')).toBe(f2.sha)
      expect(createHash('sha256').update(readFileSync(d1.path)).digest('hex')).toBe(d1.sha)

      // Duplicate SHA-256 dropped onto targetFolderId -> listDuplicates shows virtual path without external path
      const dupTarget = v.createFolder({ name: 'DupDest', parentId: parent.id })
      const rDup = await v.importDrop([f1.path], { sessionId: v.sessionId, targetFolderId: dupTarget.id })
      expect(rDup.attention).toBe(1)
      expect(rDup.items[0].errorCode).toBe('DUPLICATE_SHA256')
      const dupItem = v.listDuplicates().find(d => d.opId === rDup.items[0].opId)!
      expect(dupItem.treePath).toEqual(['Projects', 'DupDest'])
      expect(JSON.stringify(dupItem)).not.toContain(source)

      // ERR-055: delete targetFolderId before choosing 'copy' -> falls back cleanly to Inbox without recreating folder
      v.deleteFolder(dupTarget.id)
      const copied = v.resolveDuplicate({ opId: dupItem.opId, action: 'copy' })
      expect(copied.outcome).toBe('imported')
      expect(v.getAssetDetail(copied.assetId!)!.folderIds).toEqual([])
      expect(resolveFolderPath(v.db, dupTarget.id)).toBeNull()

      // Inside-Vault file -> SOURCE_INSIDE_VAULT
      const insideFile = join(root, v.getAssetDetail(r1.items[0].assetId!)!.relPath)
      const rInside = await v.importDrop([insideFile], { sessionId: v.sessionId })
      expect(rInside.failed).toBe(1)
      expect(rInside.items[0].errorCode).toBe('SOURCE_INSIDE_VAULT')

      // Missing path -> ENOENT
      const missingFile = join(source, 'does-not-exist.png')
      const rMissing = await v.importDrop([missingFile], { sessionId: v.sessionId })
      expect(rMissing.failed).toBe(1)
      expect(rMissing.items[0].errorCode).toBe('ENOENT')

      // Nested Vault file skipped
      const nestedVault = join(source, 'OtherVault')
      mkdirSync(join(nestedVault, '.photocrow'), { recursive: true })
      const nestedVaultFile = await makePng(join(nestedVault, '2026', '01', 'secret.png'), 24, '#334455')
      const rNested = await v.importDrop([nestedVaultFile.path], { sessionId: v.sessionId })
      expect(rNested.imported).toBe(0)
      expect(rNested.scan?.nestedVaults).toEqual(['secret.png'])

      // Directory junction AND file behind junction ancestor skipped
      const realTargetDir = join(dir, 'real-linked')
      const linkedFile = await makePng(join(realTargetDir, 'behind.png'), 25, '#556677')
      const junctionPath = join(source, 'junc-dir')
      symlinkSync(realTargetDir, junctionPath, 'junction')
      const rJunc = await v.importDrop([junctionPath, join(junctionPath, 'behind.png')], { sessionId: v.sessionId })
      expect(rJunc.imported).toBe(0)
      expect(rJunc.scan?.skippedLinks).toBe(2)
      expect(createHash('sha256').update(readFileSync(linkedFile.path)).digest('hex')).toBe(linkedFile.sha)

      // Service directory file skipped as unreadable
      const serviceFile = await makePng(join(source, '.git', 'icon.png'), 26, '#778899')
      const rSvc = await v.importDrop([serviceFile.path], { sessionId: v.sessionId })
      expect(rSvc.imported).toBe(0)
      expect(rSvc.scan?.unreadable).toEqual(['icon.png'])
    } finally {
      v.close()
    }
  })
})
