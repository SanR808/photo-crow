import { createHash } from 'node:crypto'
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readEagle } from './eagle-reader'

describe('Eagle read-only preview', () => {
  const scratch = resolve(import.meta.dirname, '../../../.scratch')
  let dir: string
  let vault: string
  let library: string
  let images: string
  const read = (abort = () => false) => readEagle(vault, library, abort)
  const metadata = (folder: string, value: unknown) =>
    writeFileSync(join(folder, 'metadata.json'), JSON.stringify(value))
  function add(id: string, fields: Record<string, unknown> = {}) {
    const folder = join(images, id + '.info')
    mkdirSync(folder)
    metadata(folder, { id, name: 'Дача', ext: 'jpg', ...fields })
    writeFileSync(join(folder, 'Дача.jpg'), 'original')
    writeFileSync(join(folder, 'Дача_thumbnail.png'), 'thumbnail')
    return folder
  }
  function snapshot() {
    return readdirSync(library, { recursive: true, encoding: 'utf8' }).sort().map(name => {
      const path = join(library, name)
      const st = lstatSync(path, { bigint: true })
      const hash = st.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
      return { name, hash, mtimeNs: st.mtimeNs }
    })
  }
  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    dir = mkdtempSync(join(realpathSync.native(scratch), 'eagle-reader-'))
    vault = join(dir, 'vault')
    library = join(dir, 'sample.library')
    images = join(library, 'images')
    mkdirSync(vault)
    mkdirSync(images, { recursive: true })
    metadata(library, { folders: [] })
  })
  afterEach(() => {
    expect(dirname(realpathSync.native(dir))).toBe(realpathSync.native(scratch))
    expect(basename(dir)).toMatch(/^eagle-reader-/)
    expect(lstatSync(dir).isSymbolicLink()).toBe(false)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  it('flattens folders parent first, folds tags and preserves originals and all timestamps', async () => {
    metadata(library, { folders: [{ id: 'a', name: 'A', description: 'one',
      children: [{ id: 'b', name: 'B' }] }], smartFolders: [{ id: 'smart' }] })
    const folder = add('1', { folders: ['b', 'a', 'b', 'unknown'], tags: ['Test', 'TEST', ' 東京 '],
      star: 5, annotation: 'notes', url: 'https://example.org/x', btime: 1, modificationTime: 2 })
    add('2', { star: 6, url: 'file:///etc/passwd' })
    add('3', { isDeleted: true })
    add('4', { ext: 'psd' })
    writeFileSync(join(add('5'), 'metadata.json'), '{')
    const before = snapshot()
    const plan = await read()
    expect(snapshot()).toEqual(before)
    expect(plan.preview).toEqual({
      total: 5, ready: 2, deleted: 1, unsupported: 1, broken: 1, tags: 2, folders: 2, smartFolders: 1,
    })
    expect(plan.folders).toEqual([
      { id: 'a', name: 'A', parentId: null, description: 'one' },
      { id: 'b', name: 'B', parentId: 'a', description: '' },
    ])
    expect(plan.items[0]).toMatchObject({
      sourcePath: join(folder, 'Дача.jpg'), title: 'Дача', tags: ['Test', '東京'],
      folders: ['b', 'a'], rating: 5, notes: 'notes', sourceUrl: 'https://example.org/x',
    })
    expect(plan.items[0].treeStamp.directories).toHaveLength(3)
    expect(plan.items[1]).toMatchObject({ sourceUrl: null, rating: 0 })
  })

  it('rejects traversal, device paths, mismatched IDs, thumbnails and oversized metadata per item', async () => {
    for (const name of ['../outside', '..\\outside', 'NUL', 'CON...', '.', '..', 'file:stream', 'Дача_thumbnail']) {
      add(String(readdirSync(images).length), { name, ext: 'png' })
    }
    add('wrong', { id: 'different' })
    add('oversized', { extra: ' '.repeat(1024 * 1024) })
    add('ok')
    expect((await read()).preview).toMatchObject({ ready: 1, broken: 10 })
  })

  it('allows filenames whose stem ends with dots before the extension', async () => {
    const folder = join(images, 'dots.info')
    mkdirSync(folder)
    metadata(folder, { id: 'dots', name: 'Зачем...', ext: 'png' })
    writeFileSync(join(folder, 'Зачем....png'), 'original')
    const plan = await read()
    expect(plan.preview).toMatchObject({ total: 1, ready: 1, broken: 0 })
    expect(plan.items[0]).toMatchObject({
      title: 'Зачем...',
      sourcePath: join(folder, 'Зачем....png'),
    })
  })

  it('does not follow junctions to an external item or to a linked root', async () => {
    const external = join(dir, 'outside')
    mkdirSync(external)
    metadata(external, { id: 'linked', name: 'image', ext: 'jpg' })
    writeFileSync(join(external, 'image.jpg'), 'private')
    symlinkSync(external, join(images, 'linked.info'), 'junction')
    expect((await read()).preview).toMatchObject({ ready: 0, broken: 1 })
    const alias = join(dir, 'alias.library')
    symlinkSync(library, alias, 'junction')
    await expect(readEagle(vault, alias, () => false)).rejects.toMatchObject({ code: 'INVALID_EAGLE' })
  })

  it('rejects escaped NUL and unpaired surrogates without losing other items', async () => {
    add('nul', { tags: ['a\0b'] })
    add('invalid', { annotation: '\ud800' })
    const privateUrl = new URL('https://example.org/')
    privateUrl.username = 'user'
    privateUrl.password = 'pass'
    add('valid', { annotation: '🪶', url: privateUrl.href })
    const plan = await read()
    expect(plan.preview).toMatchObject({ ready: 1, broken: 2 })
    expect(plan.items[0]).toMatchObject({ notes: '🪶', sourceUrl: null })
  })

  it('rejects overlapping roots and excessive folder depth', async () => {
    await expect(readEagle(images, library, () => false)).rejects.toMatchObject({ code: 'INVALID_EAGLE' })
    await expect(readEagle(dir, library, () => false)).rejects.toMatchObject({ code: 'INVALID_EAGLE' })
    let folders: unknown[] = []
    for (let i = 0; i < 33; i++) folders = [{ id: String(i), name: 'X', children: folders }]
    metadata(library, { folders })
    await expect(read()).rejects.toMatchObject({ code: 'INVALID_EAGLE' })
  })

  it('interrupts scanning between entries without returning a partial authorization', async () => {
    add('first')
    add('second')
    const before = snapshot()
    let polls = 0
    await expect(read(() => ++polls > 2)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(snapshot()).toEqual(before)
  })
})
