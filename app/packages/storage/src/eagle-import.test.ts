import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { uuid7 } from './files'
import { verifyFtsConsistency } from './fts'
import { openVault } from './index'
import { resolveFolderPath } from './tree'
import { openCoreVault } from './vault'

describe('Eagle import through the Vault writer', () => {
  const scratch = resolve(import.meta.dirname, '../../../.scratch')
  let work: string, root: string, library: string
  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    work = mkdtempSync(join(realpathSync.native(scratch), 'eagle-write-'))
    root = join(work, 'vault')
    library = join(work, 'test.library')
    mkdirSync(join(library, 'images'), { recursive: true })
    writeFileSync(join(library, 'metadata.json'), JSON.stringify({
      folders: [{ id: 'a', name: 'Art', children: [
        { id: 'b', name: 'Details', description: 'First' },
        { id: 'c', name: 'Details', description: 'Second' },
      ] }, { id: 'd', name: 'Empty' }],
    }))
  })
  afterEach(() => {
    expect(dirname(realpathSync.native(work))).toBe(realpathSync.native(scratch))
    expect(basename(work)).toMatch(/^eagle-write-/)
    expect(lstatSync(work).isSymbolicLink()).toBe(false)
    rmSync(work, { recursive: true, maxRetries: 5 })
  })

  async function add(id: string, width: number) {
    const dir = join(library, 'images', id + '.info')
    mkdirSync(dir)
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({
      id, name: id, ext: 'png', annotation: 'First sketch', star: 4, url: 'https://example.org/source',
      folders: ['b', 'c'], tags: ['Sky', 'sky', 'Field'],
    }))
    const file = join(dir, id + '.png')
    await sharp({ create: { width, height: 8, channels: 3, background: '#9fe' } }).png().toFile(file)
    return file
  }

  function proof() {
    return readdirSync(library, { recursive: true, encoding: 'utf8' }).sort().map(path => {
      const full = join(library, path)
      const st = lstatSync(full, { bigint: true })
      return [path, st.mtimeNs, st.isFile() ? createHash('sha256').update(readFileSync(full)).digest('hex') : null]
    })
  }

  it('commits folders, sources, ratings, tags and FTS, preserving every input file', async () => {
    const original = await add('Horizon', 8)
    const before = proof()
    const v = openCoreVault(root)
    try {
      const art = v.createFolder({ name: 'Art' })
      const sky = v.createTag('SKY')
      expect(await v.previewEagle(library)).toMatchObject({ ready: 1, tags: 2, folders: 4 })
      expect(v.getTaxonomy().folders).toHaveLength(1)
      const result = await v.importEagle(uuid7())
      expect(result.imported).toBe(1)
      const item = result.items[0]
      expect(item.relPath).toMatch(/^\d{4}\/\d{2}\/Horizon\.png$/)
      expect(readFileSync(join(root, item.relPath!))).toEqual(readFileSync(original))
      const detail = v.getAssetDetail(item.assetId!)!
      expect(detail).toMatchObject({ title: 'Horizon', notes: 'First sketch', rating: 4,
        sources: [{ url: 'https://example.org/source', isPrimary: true, domain: 'example.org' }] })
      expect(detail.tags).toHaveLength(2)
      expect(detail.tags).toContainEqual({ id: sky.id, name: 'SKY', source: 'eagle' })
      expect(new Set(detail.folderIds).size).toBe(2)
      for (const id of detail.folderIds) expect(resolveFolderPath(v.db, id)).toEqual(['Art', 'Details'])
      expect(v.db.prepare('SELECT description FROM folders WHERE parent_id = ? ORDER BY sort_order')
        .pluck().all(art.id)).toEqual(['First', 'Second'])
      expect(v.db.prepare('SELECT sha256 FROM assets').pluck().get())
        .toBe(createHash('sha256').update(readFileSync(original)).digest('hex'))
      expect(verifyFtsConsistency(v.db).ok).toBe(true)
      expect(v.db.prepare('SELECT payload_json FROM file_ops').pluck().get()).not.toContain('test.library')
      await expect(v.importEagle(uuid7())).rejects.toMatchObject({ code: 'OP_CONFLICT' })
    } finally { v.close() }
    expect(proof()).toEqual(before)
  })

  it('preserves existing edits and applies metadata to an explicit duplicate copy after reopen', async () => {
    await add('Rain', 8)
    const v = openCoreVault(root)
    try {
      await v.previewEagle(library)
      const first = await v.importEagle(uuid7())
      v.updateAssetMeta(first.items[0].assetId!, { title: 'Manual' })
      await v.previewEagle(library)
      const second = await v.importEagle(uuid7())
      expect(second.items[0]).toMatchObject({ errorCode: 'DUPLICATE_SHA256', outcome: 'attention' })
      expect(v.getTaxonomy().folders).toHaveLength(4)
      expect(v.getAssetDetail(first.items[0].assetId!)!.title).toBe('Manual')
    } finally { v.close() }
    const reopened = openCoreVault(root)
    try {
      const [{ opId }] = reopened.listDuplicates()
      const copy = reopened.resolveDuplicate({ opId, action: 'copy' })
      expect(reopened.getAssetDetail(copy.assetId!)!).toMatchObject({ title: 'Rain', notes: 'First sketch', rating: 4 })
      expect(verifyFtsConsistency(reopened.db).ok).toBe(true)
    } finally { reopened.close() }
  })

  it('rejects a changed original between confirmation and staging without losing other items', async () => {
    const file = await add('Broken', 8)
    await add('Valid', 9)
    const v = openCoreVault(root)
    try {
      await v.previewEagle(library)
      writeFileSync(file, 'changed')
      expect(await v.importEagle(uuid7())).toMatchObject({ failed: 1, imported: 1 })
      expect(readFileSync(file, 'utf8')).toBe('changed')
    } finally { v.close() }
  })

  it('stages a two-frame GIF and an MP4 with their original bytes', async () => {
    const gif = await sharp(Buffer.from([255, 0, 0, 0, 255, 0]),
      { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif({ delay: [100, 100] }).toBuffer()
    const mp4 = readFileSync(resolve(import.meta.dirname, '../../../fixtures/flight.mp4'))
    const media = { gif, mp4 }
    for (const [ext, bytes] of Object.entries(media)) {
      const dir = join(library, 'images', ext + '.info')
      mkdirSync(dir)
      writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ id: ext, name: 'Example', ext }))
      writeFileSync(join(dir, 'Example.' + ext), bytes)
    }
    const v = openCoreVault(root)
    try {
      expect(await v.previewEagle(library)).toMatchObject({ ready: 2 })
      const result = await v.importEagle(uuid7())
      expect(result.imported).toBe(2)
      for (const item of result.items) {
        const detail = v.getAssetDetail(item.assetId!)!
        const animation = item.fileName.endsWith('.gif')
        expect(detail.mediaKind).toBe(animation ? 'animation' : 'video')
        expect(readFileSync(join(root, item.relPath!)).equals(animation ? gif : mp4)).toBe(true)
      }
    } finally { v.close() }
  })

  it('revokes pending confirmation and cancels at a safe batch boundary', async () => {
    await add('Art1', 8)
    await add('Art2', 9)
    const before = proof()
    const v = openCoreVault(root, {
      onImportProgress(p) { if (p.phase === 'importing' && p.done > 0) v.cancelEagle() },
    })
    try {
      await v.previewEagle(library)
      v.cancelEagle()
      await expect(v.importEagle(uuid7())).rejects.toMatchObject({ code: 'OP_CONFLICT' })
      expect(v.getTaxonomy().folders).toHaveLength(0)
      await v.previewEagle(library)
      expect(await v.importEagle(uuid7())).toMatchObject({ imported: 1, cancelled: true })
      expect(v.assetCount()).toBe(1)
      expect(verifyFtsConsistency(v.db).ok).toBe(true)
    } finally { v.close() }
    expect(proof()).toEqual(before)
  })

  it('blocks all Eagle operations on a read-only snapshot before accessing the input', async () => {
    const writer = openCoreVault(root)
    const snapshot = writer.createSnapshot()
    writer.close()
    const ro = openVault(root, { readOnlySnapshot: snapshot.fileName })
    try {
      await expect(ro.previewEagle('missing.library')).rejects.toMatchObject({ code: 'READ_ONLY' })
      await expect(ro.importEagle(uuid7())).rejects.toMatchObject({ code: 'READ_ONLY' })
      expect(() => ro.cancelEagle()).toThrow(expect.objectContaining({ code: 'READ_ONLY' }))
    } finally { ro.close() }
  })
})
