import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { build } from 'vite'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { uuid7 } from './files'
import { verifyFtsConsistency } from './fts'
import { BATCH_GROUP_SIZE, type ImportMethod, type ImportRequest, createImportEngine, decodeImportPayload } from './import'
import { pathKey } from './path'
import { walkExternalFolder } from './tree'
import { openCoreVault } from './vault'

// A provider can report a new ID on both the open handle and the path.
const cloud = vi.hoisted(() => ({ source: undefined as { dev: bigint; ino: bigint } | undefined }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  function hydrated(st: import('node:fs').BigIntStats | undefined) {
    if (cloud.source && st && st.dev === cloud.source.dev && st.ino === cloud.source.ino) st.ino += 1n << 60n
    return st
  }
  return {
    ...fs,
    lstatSync: (path: string, options: { bigint: true }) => hydrated(fs.lstatSync(path, options)),
    fstatSync: (fd: number, options: { bigint: true }) => hydrated(fs.fstatSync(fd, options)),
  }
})

sharp.cache(false)

const scratchRoot = resolve(import.meta.dirname, '../../../.scratch')

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function fileObjId(p: string): [bigint, bigint] {
  const st = statSync(p, { bigint: true })
  return [st.dev, st.ino]
}

// Create a valid PNG > 128 KiB so streaming stage/copy fires mid-stage / mid-copy after the first 64 KiB chunk.
async function makeLargePng(seed = 0): Promise<Buffer> {
  const width = 320
  const height = 240
  const raw = Buffer.allocUnsafe(width * height * 3)
  for (let i = 0; i < raw.length; i += 3) {
    const x = (i / 3) | 0
    raw[i] = (x * 37 + seed * 17) & 0xff
    raw[i + 1] = ((x >> 4) * 53 + seed * 31) & 0xff
    raw[i + 2] = ((x >> 8) * 97 + (x & 0xff) * 13 + seed * 7) & 0xff
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(png.length).toBeGreaterThan(128 * 1024)
  return png
}

describe.runIf(process.platform === 'win32')('v0.0.1 Import & Integrity on real 0001_core.sql', () => {
  let workerDir: string
  let workerBundle: string
  let largePng: Buffer
  let smallPng: Buffer
  let smallJpeg: Buffer
  let rotatedJpeg: Buffer
  let staticWebp: Buffer
  let animatedWebp: Buffer
  const tempDirs: string[] = []

  beforeAll(async () => {
    mkdirSync(scratchRoot, { recursive: true })
    workerDir = mkdtempSync(join(realpathSync.native(scratchRoot), 'worker-'))
    const entry = resolve(import.meta.dirname, 'import-crash-worker.ts')
    await build({
      logLevel: 'silent',
      configFile: false,
      build: {
        emptyOutDir: true,
        outDir: workerDir,
        target: 'node22',
        ssr: entry,
        rollupOptions: {
          external: [/^node:/, 'better-sqlite3', 'sharp'],
          output: {
            format: 'cjs',
            entryFileNames: 'worker.cjs',
          },
        },
      },
    })
    workerBundle = join(workerDir, 'worker.cjs')
    expect(existsSync(workerBundle)).toBe(true)

    largePng = await makeLargePng(1)
    smallPng = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 140, b: 220 } } })
      .png()
      .toBuffer()
    smallJpeg = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 50, b: 40 } } })
      .jpeg()
      .toBuffer()
    rotatedJpeg = await sharp({ create: { width: 80, height: 40, channels: 3, background: { r: 10, g: 200, b: 80 } } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer()
    staticWebp = await sharp({ create: { width: 48, height: 32, channels: 3, background: { r: 180, g: 120, b: 30 } } })
      .webp()
      .toBuffer()

    // Build a 2-frame animated WebP by joining two vertically stacked frames with pageHeight.
    const frame1 = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
      .raw()
      .toBuffer()
    const frame2 = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } } })
      .raw()
      .toBuffer()
    animatedWebp = await sharp(Buffer.concat([frame1, frame2]), {
      raw: { width: 16, height: 32, channels: 4, pageHeight: 16 },
    })
      .webp({ loop: 0, delay: [100, 100] })
      .toBuffer()
    const animMeta = await sharp(animatedWebp).metadata()
    expect(animMeta.pages).toBe(2)
  }, 30_000)

  afterAll(() => {
    for (const dir of tempDirs) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, maxRetries: 5 })
    }
    if (workerDir && existsSync(workerDir)) {
      rmSync(workerDir, { recursive: true, maxRetries: 5 })
    }
  })

  function makeFixture(method: ImportMethod = 'link', sourceBytes: Buffer = largePng, sourceName = 'Ёж.png') {
    mkdirSync(scratchRoot, { recursive: true })
    const dir = mkdtempSync(join(realpathSync.native(scratchRoot), 'imp-'))
    tempDirs.push(dir)
    const root = join(dir, 'vault')
    const externalDir = join(dir, 'external')
    mkdirSync(externalDir)
    const sourcePath = join(externalDir, 'source.png')
    writeFileSync(sourcePath, sourceBytes, { flag: 'wx' })
    const opId = uuid7()
    const batchId = uuid7()
    const month = '2026/12'
    const request: ImportRequest = { opId, batchId, sourcePath, sourceName, month, method }
    const rel = `${month}/${sourceName}`
    const target = join(root, rel)
    const temp = join(root, '.photocrow', 'staging', opId, 'part')
    let vault: ReturnType<typeof openCoreVault> | undefined
    function close() {
      vault?.close()
      vault = undefined
    }
    function open(m: ImportMethod = method) {
      close()
      vault = openCoreVault(root, { method: m })
      return vault
    }
    function cleanup() {
      close()
      expect(dirname(realpathSync.native(dir))).toBe(realpathSync.native(scratchRoot))
      expect(basename(dir)).toMatch(/^imp-/)
      expect(lstatSync(dir).isSymbolicLink()).toBe(false)
      rmSync(dir, { recursive: true, maxRetries: 5 })
      const idx = tempDirs.indexOf(dir)
      if (idx >= 0) tempDirs.splice(idx, 1)
    }
    return { dir, root, externalDir, sourcePath, sourceBytes, opId, batchId, month, request, rel, target, temp, open, close, cleanup }
  }

  let activeCleanup: Array<() => void> = []
  afterEach(() => {
    cloud.source = undefined
    while (activeCleanup.length) activeCleanup.pop()!()
  })

  function track<T extends { cleanup(): void }>(f: T): T {
    activeCleanup.push(() => f.cleanup())
    return f
  }

  it('R1.1: staging must match the viewed bytes even with a matching file stamp', async () => {
    const f = track(makeFixture())
    const v = f.open()
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(f.sourcePath, { bigint: true })
    const viewed = { dev, ino, size, mtimeNs, ctimeNs, directories: [], viewedSha256: sha256(smallPng) }
    const failed = await v.importFiles([f.sourcePath], { viewed })
    expect(failed.failed).toBe(1)
    expect(v.assetCount()).toBe(0)
    expect(readFileSync(f.sourcePath).equals(f.sourceBytes)).toBe(true)
    viewed.viewedSha256 = sha256(f.sourceBytes)
    expect((await v.importFiles([f.sourcePath], { viewed })).imported).toBe(1)
  })

  it('WEB-02: one clip per operation, source metadata and four duplicate decisions survive a restart', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const folder = v.createFolder({ name: 'From web' })
    const tag = v.createTag('Blue')
    const pairingId = uuid7()
    const request = (name: string) => ({
      opId: uuid7(), pairingId, fingerprint: sha256(Buffer.from(name)),
      path: f.sourcePath, sessionId: v.sessionId, vaultId: v.vaultId,
      url: 'https://cdn.example.test/a.png', pageUrl: 'https://example.test/' + name,
      title: name, author: 'Author', tagIds: [tag.id], folderIds: [folder.id],
    })
    const first = request('first')
    const pending = v.importClip(first)
    expect(v.clipStatus(first.opId, pairingId).outcome).toBe('pending')
    expect((await v.importClip(first)).outcome).toBe('pending')
    const original = await pending
    expect(original.outcome).toBe('imported')
    const id = original.assetId!
    expect(await v.importClip(first)).toEqual(original)
    expect(v.clipStatus(first.opId, 'other')).toEqual({ opId: first.opId, outcome: 'unknown' })
    await expect(v.importClip({ ...first, pairingId: 'other' })).rejects.toMatchObject({ code: 'OP_CONFLICT' })
    expect(() => v.clipStatus(first.opId, pairingId, 'a'.repeat(64))).toThrow()
    await expect(v.importClip({ ...first, vaultId: uuid7() })).rejects.toMatchObject({ code: 'OP_CONFLICT' })
    const detail = v.getAssetDetail(id)!
    expect(detail).toMatchObject({ title: 'first', author: 'Author', folderIds: [folder.id], tags: [{ id: tag.id }] })
    expect(detail.sources.map(s => s.url).sort()).toEqual([first.pageUrl, first.url].sort())
    const journal = String(v.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(first.opId))
    expect(journal).not.toContain(JSON.stringify(first.path))
    expect(journal).not.toContain(first.sessionId)
    const copy = request('copy')
    expect(await v.importClip(copy)).toMatchObject({ outcome: 'attention', errorCode: 'DUPLICATE_SHA256' })
    const copied = v.resolveDuplicate({ opId: copy.opId, action: 'copy' })
    expect(copied.outcome).toBe('imported')
    expect(copied.assetId).not.toBe(id)
    const add = request('new-source')
    const skip = request('skip')
    const open = request('open')
    for (const req of [add, skip, open]) expect((await v.importClip(req)).outcome).toBe('attention')
    expect(v.listDuplicates()).toHaveLength(3)
    expect(v.listDuplicates()[0].matches).toHaveLength(2)
    const w = f.open()
    expect(w.assetCount()).toBe(2)
    expect(w.listDuplicates()).toHaveLength(3)
    await expect(w.importClip(first)).rejects.toMatchObject({ code: 'OP_CONFLICT' })
    const added = w.resolveDuplicate({ opId: add.opId, action: 'add_source', assetId: copied.assetId })
    expect(added).toEqual({ opId: add.opId, outcome: 'source_added', assetId: copied.assetId })
    expect(w.getAssetDetail(id)?.sources).toHaveLength(2)
    const updated = w.getAssetDetail(copied.assetId!)!
    expect(updated.title).toBe('copy')
    expect(updated.sources).toHaveLength(3)
    expect(updated.sources.find(s => s.isPrimary)?.url).toBe(copy.pageUrl)
    expect(updated.sources.some(s => s.url === add.pageUrl)).toBe(true)
    const opened = w.resolveDuplicate({ opId: open.opId, action: 'open', assetId: id })
    const skipped = w.resolveDuplicate({ opId: skip.opId, action: 'skip' })
    expect(opened).toEqual({ opId: open.opId, outcome: 'opened', assetId: id })
    expect(skipped).toEqual({ opId: skip.opId, outcome: 'skipped' })
    unlinkSync(f.sourcePath)
    const reopened = f.open()
    expect(reopened.assetCount()).toBe(2)
    expect(reopened.listDuplicates()).toEqual([])
    expect(reopened.listImportHistory().some(b => b.sourceKind === 'clip' && b.sourceAdded === 1)).toBe(true)
    expect(verifyFtsConsistency(reopened.db).ok).toBe(true)
    for (const [req, result] of [[first, original], [copy, copied], [add, added], [skip, skipped], [open, opened]] as const) {
      expect(reopened.clipStatus(req.opId, pairingId, req.fingerprint)).toEqual(result)
      expect(await reopened.importClip({ ...req, sessionId: reopened.sessionId })).toEqual(result)
      expect(existsSync(join(f.root, '.photocrow', 'staging', req.opId, 'part'))).toBe(false)
    }
  })

  it.each(['folder', 'tag', 'staged', 'retry', 'direct'])(
    'ERR-055 / WEB-02: commit surviving clip memberships after deletion (%s)',
    async branch => {
      const f = track(makeFixture('copy', smallPng))
      const v = f.open()
      const keptFolder = v.createFolder({ name: 'Keep' })
      const keptTag = v.createTag('Keep')
      const folder = v.createFolder({ name: 'Transient' })
      const tag = v.createTag('Transient')
      const req = {
        opId: uuid7(), pairingId: uuid7(), fingerprint: sha256(smallPng), path: f.sourcePath,
        vaultId: v.vaultId, sessionId: v.sessionId, url: 'https://cdn.example.test/image.png',
        pageUrl: 'https://example.test/art', title: 'Clip',
        folderIds: [folder.id, keptFolder.id], tagIds: [tag.id, keptTag.id],
      }
      if (branch !== 'direct') expect((await v.importFiles([f.sourcePath])).imported).toBe(1)
      const pending = v.importClip(req)
      if (branch !== 'direct') {
        expect(await pending).toMatchObject({ outcome: 'attention', errorCode: 'DUPLICATE_SHA256' })
      }
      // In the direct case the asynchronous probe is still in progress.
      if (branch !== 'tag') v.deleteFolder(folder.id)
      if (branch !== 'folder') v.deleteTag(tag.id)
      const opId = req.opId
      if (branch === 'direct') {
        expect((await pending).outcome).toBe('imported')
      } else if (branch === 'staged') {
        // Last durable step before the crash was the user's consent to publish.
        v.db.prepare("UPDATE file_ops SET state = 'staged', error_code = NULL WHERE op_id = ?").run(opId)
      } else if (branch === 'retry') {
        // Recreate the interrupted published state from an older installation.
        v.db.exec(`
          CREATE TEMP TRIGGER reject_membership BEFORE INSERT ON asset_folders
          BEGIN SELECT RAISE(ABORT, 'membership failed'); END
        `)
        expect(v.resolveDuplicate({ opId, action: 'copy' })).toMatchObject({
          outcome: 'attention', errorCode: 'COMMIT_CONSTRAINT_CONFLICT',
        })
        v.db.exec('DROP TRIGGER reject_membership')
        expect(v.retryAttention(opId).outcome).toBe('imported')
      } else {
        expect(v.resolveDuplicate({ opId, action: 'copy' }).outcome).toBe('imported')
      }

      const w = f.open()
      const result = w.clipStatus(opId, req.pairingId, req.fingerprint)
      expect(result.outcome).toBe('imported')
      expect(await w.importClip({ ...req, sessionId: w.sessionId })).toEqual(result)
      const detail = w.getAssetDetail(result.assetId!)!
      expect(detail.title).toBe(req.title)
      expect(detail.folderIds.sort()).toEqual((branch === 'tag' ? req.folderIds : [keptFolder.id]).sort())
      expect(detail.tags.map(t => t.id).sort()).toEqual((branch === 'folder' ? req.tagIds : [keptTag.id]).sort())
      expect(detail.sources.map(s => s.url).sort()).toEqual([req.url, req.pageUrl].sort())
      expect(readFileSync(join(f.root, detail.relPath))).toEqual(smallPng)
      const originals = readdirSync(f.root, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.png'))
      expect(w.assetCount()).toBe(branch === 'direct' ? 1 : 2)
      expect(originals).toHaveLength(w.assetCount())
      expect(w.listDuplicates()).toEqual([])
      expect(w.listConflicts()).toEqual([])
      expect(w.db.pragma('foreign_key_check')).toEqual([])
      expect(verifyFtsConsistency(w.db).ok).toBe(true)
    },
  )

  it('ERR-061/ERR-062 / DATA 4.6: importClip keeps valid links, rejects malformed IDs in the current session', async () => {
    const f = track(makeFixture('copy', smallPng))
    const v = f.open()
    const keptFolder = v.createFolder({ name: 'KeepFolder' })
    const delFolder = v.createFolder({ name: 'GoneFolder' })
    const keptTag = v.createTag('KeepTag')
    const delTag = v.createTag('GoneTag')
    v.deleteFolder(delFolder.id)
    v.deleteTag(delTag.id)
    const req = {
      opId: uuid7(), pairingId: uuid7(), fingerprint: sha256(Buffer.from('err061-partial')), path: f.sourcePath,
      vaultId: v.vaultId, sessionId: v.sessionId, url: 'https://cdn.example.test/err061.png',
      pageUrl: 'https://example.test/err061', title: 'SurvivingClip',
      folderIds: [delFolder.id, keptFolder.id], tagIds: [delTag.id, keptTag.id],
    }
    const result = await v.importClip(req)
    expect(result.outcome).toBe('imported')
    expect(!!result.assetId).toBe(true)

    const w = f.open()
    expect(w.clipStatus(req.opId, req.pairingId, req.fingerprint)).toEqual(result)
    expect(await w.importClip({ ...req, sessionId: w.sessionId })).toEqual(result)
    const detail = w.getAssetDetail(result.assetId!)!
    expect(detail.folderIds).toEqual([keptFolder.id])
    expect(detail.tags.map(t => t.id)).toEqual([keptTag.id])
    expect(detail.sources.map(s => s.url).sort()).toEqual([req.url, req.pageUrl].sort())
    const tax = w.getTaxonomy()
    expect(tax.folders.some(item => item.id === delFolder.id)).toBe(false)
    expect(tax.tags.some(item => item.id === delTag.id)).toBe(false)
    expect(w.queryAssets({ scope: 'all', search: 'KeepTag' }).total).toBe(1)
    expect(w.queryAssets({ scope: 'all', search: 'GoneTag' }).total).toBe(0)
    expect(w.assetCount()).toBe(1)
    const originals1 = readdirSync(f.root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.png'))
    expect(originals1).toHaveLength(1)
    expect(w.listDuplicates()).toEqual([])
    expect(w.listConflicts()).toEqual([])
    expect(w.db.pragma('foreign_key_check')).toEqual([])
    expect(verifyFtsConsistency(w.db).ok).toBe(true)

    // Duplicate SHA-256 with folder and tag deleted before importClip
    const dupKeptFolder = w.createFolder({ name: 'DupKeepFolder' })
    const dupDelFolder = w.createFolder({ name: 'DupGoneFolder' })
    const dupKeptTag = w.createTag('DupKeepTag')
    const dupDelTag = w.createTag('DupGoneTag')
    w.deleteFolder(dupDelFolder.id)
    w.deleteTag(dupDelTag.id)
    const dupReq = {
      opId: uuid7(), pairingId: uuid7(), fingerprint: sha256(Buffer.from('err061-dup')), path: f.sourcePath,
      vaultId: w.vaultId, sessionId: w.sessionId, url: 'https://cdn.example.test/err061-dup.png',
      pageUrl: 'https://example.test/err061-dup', title: 'DupSurvivingClip',
      folderIds: [dupDelFolder.id, dupKeptFolder.id], tagIds: [dupDelTag.id, dupKeptTag.id],
    }
    const dupStatus = await w.importClip(dupReq)
    expect(dupStatus).toMatchObject({ outcome: 'attention', errorCode: 'DUPLICATE_SHA256' })
    const dupResolved = w.resolveDuplicate({ opId: dupReq.opId, action: 'copy' })
    expect(dupResolved.outcome).toBe('imported')
    const dupDetail = w.getAssetDetail(dupResolved.assetId!)!
    expect(dupDetail.folderIds).toEqual([dupKeptFolder.id])
    expect(dupDetail.tags.map(t => t.id)).toEqual([dupKeptTag.id])
    const tax2 = w.getTaxonomy()
    expect(tax2.folders.some(item => item.id === dupDelFolder.id)).toBe(false)
    expect(tax2.tags.some(item => item.id === dupDelTag.id)).toBe(false)
    expect(w.assetCount()).toBe(2)
    const originals2 = readdirSync(f.root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.png'))
    expect(originals2).toHaveLength(2)
    expect(w.listDuplicates()).toEqual([])
    expect(w.listConflicts()).toEqual([])
    expect(w.db.pragma('foreign_key_check')).toEqual([])
    expect(verifyFtsConsistency(w.db).ok).toBe(true)

    // ERR-062: exercise UUID validation in the live session, before any journal write.
    for (const field of ['folderIds', 'tagIds'] as const) {
      const opId = uuid7()
      await expect(w.importClip({
        ...req, sessionId: w.sessionId, opId, [field]: ['not-a-uuid'],
      })).rejects.toThrow('Invalid import journal')
      expect(w.db.prepare('SELECT 1 FROM file_ops WHERE op_id = ?').get(opId)).toBeUndefined()
      expect(w.assetCount()).toBe(2)
    }

    // Single-selection case: all requested IDs deleted before importClip
    const f2 = track(makeFixture('copy', smallPng))
    const v2 = f2.open()
    const onlyFolder = v2.createFolder({ name: 'OnlyFolder' })
    const onlyTag = v2.createTag('OnlyTag')
    v2.deleteFolder(onlyFolder.id)
    v2.deleteTag(onlyTag.id)
    const req2 = {
      opId: uuid7(), pairingId: uuid7(), fingerprint: sha256(Buffer.from('err061-all-gone')), path: f2.sourcePath,
      vaultId: v2.vaultId, sessionId: v2.sessionId, url: 'https://cdn.example.test/err061-none.png',
      pageUrl: 'https://example.test/err061-none', title: 'NoTaxonomyClip',
      folderIds: [onlyFolder.id], tagIds: [onlyTag.id],
    }
    const res2 = await v2.importClip(req2)
    expect(res2.outcome).toBe('imported')
    expect(await v2.importClip({ ...req2, sessionId: v2.sessionId })).toEqual(res2)
    const d2 = v2.getAssetDetail(res2.assetId!)!
    expect(d2.folderIds).toEqual([])
    expect(d2.tags).toEqual([])
    const t2 = v2.getTaxonomy()
    expect(t2.folders.some(item => item.id === onlyFolder.id)).toBe(false)
    expect(t2.tags.some(item => item.id === onlyTag.id)).toBe(false)
    expect(v2.db.pragma('foreign_key_check')).toEqual([])
    expect(verifyFtsConsistency(v2.db).ok).toBe(true)

    console.log('PROBE_ERR061_STORAGE', JSON.stringify({ ok: true, assetCount: w.assetCount() }))
  })

  it.each(['copy', 'open', 'add_source'] as const)('ERR-071: %s refuses a directory without consuming the duplicate', async action => {
    const f = track(makeFixture('copy', smallPng))
    const v = f.open()
    const [a] = (await v.importFiles([f.sourcePath])).items
    const opId = f.opId
    await v.importClip({
      opId, pairingId: 'clipboard', fingerprint: sha256(smallPng), path: f.sourcePath,
      vaultId: v.vaultId, sessionId: v.sessionId, url: 'https://example.test/a.png',
    })
    const target = action === 'copy' ? f.temp : join(f.root, a.relPath!)
    const held = join(f.dir, 'held')
    renameSync(target, held)
    mkdirSync(target)
    writeFileSync(join(target, 'keep'), 'sentinel', { flag: 'wx' })
    const choice = action === 'copy' ? { opId, action } : { opId, action, assetId: a.assetId! }
    expect(() => v.resolveDuplicate(choice)).toThrow(expect.objectContaining({ code: 'FILE_UNAVAILABLE' }))
    expect(v.db.prepare('SELECT state, error_code FROM file_ops WHERE op_id=?').get(opId))
      .toEqual({ state: 'attention', error_code: 'DUPLICATE_SHA256' })
    const w = f.open()
    expect(w.assetCount()).toBe(1)
    expect(w.resolveDuplicate({ opId, action: 'skip' }).outcome).toBe('skipped')
    expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('sentinel')
    expect(readFileSync(held)).toEqual(smallPng)
  })

  it('WEB-02: source action rechecks bytes, conflicts and trash, then commits source, FTS and receipt atomically', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const [a] = (await v.importFiles([f.sourcePath])).items
    const id = a.assetId!
    const input = {
      opId: uuid7(), pairingId: 'clipboard', fingerprint: sha256(smallPng), path: f.sourcePath,
      vaultId: v.vaultId, sessionId: v.sessionId, url: 'https://example.test/a.png',
    }
    const status = await v.importClip(input)
    const opId = input.opId
    const add = () => v.resolveDuplicate({ opId, action: 'add_source', assetId: id })
    const temp = join(f.root, '.photocrow', 'staging', opId, 'part')
    const original = join(f.root, a.relPath!)
    writeFileSync(original, Buffer.alloc(smallPng.length))
    expect(add).toThrow()
    writeFileSync(original, smallPng)
    v.trashAssets([id])
    expect(v.listDuplicates()[0].matches[0]).toMatchObject({ available: false, isTrashed: true })
    expect(add).toThrow()
    v.restoreAssets([id])
    v.db.prepare("INSERT INTO fs_conflicts VALUES (?, 'AMBIGUOUS_MOVE', ?, ?, NULL)").run(uuid7(), JSON.stringify({ assetIds: [id] }), Date.now())
    expect(add).toThrow()
    v.db.exec('UPDATE fs_conflicts SET resolved_at = 1')
    v.db.exec(`
      CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF state ON file_ops
      WHEN NEW.outcome = 'source_added' BEGIN SELECT RAISE(ABORT, 'receipt failed'); END
    `)
    expect(add).toThrow('receipt failed')
    expect(v.getAssetDetail(id)?.sources).toEqual([])
    expect(v.clipStatus(opId, input.pairingId)).toEqual(status)
    expect(verifyFtsConsistency(v.db).ok).toBe(true)
    expect(readFileSync(temp)).toEqual(smallPng)
    v.db.exec('DROP TRIGGER fail_receipt')
    expect(add().outcome).toBe('source_added')
    expect(existsSync(temp)).toBe(false)
    expect(v.assetCount()).toBe(1)
  })

  it('DATA 4.6: matches in and across groups wait before publication, generic retry cannot bypass the choice', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const batch = await v.importFiles(Array(BATCH_GROUP_SIZE + 1).fill(f.sourcePath))
    expect(batch).toMatchObject({ imported: 1, attention: BATCH_GROUP_SIZE })
    expect(batch.items.slice(1).every(item => item.errorCode === 'DUPLICATE_SHA256')).toBe(true)
    const opId = batch.items[1].opId
    expect(() => v.retryAttention(opId)).toThrow()
    expect(() => v.resolveDuplicate({ opId, action: 'add_source', assetId: batch.items[0].assetId })).toThrow()
    expect(v.cancelAttention(opId).outcome).toBe('skipped')
    expect((await v.importPng(smallPng)).items[0].errorCode).toBe('DUPLICATE_SHA256')
    expect((await v.importFolder(f.externalDir)).items[0].errorCode).toBe('DUPLICATE_SHA256')
    expect((await v.importFolder(f.externalDir, { keepCopies: true })).imported).toBe(1)
    expect(v.assetCount()).toBe(2)
    expect(v.listConflicts()).toEqual([])
    expect(v.listImportHistory().every(b => b.retryableCount === 0)).toBe(true)
  })

  it('DATA 4.6: crash after staged commit keeps duplicate private and preserves a substituted part on cancellation', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const opId = uuid7()
    const sources = [f.opId, opId].map(id => ({ opId: id, sourcePath: f.sourcePath, sourceName: 'art.png' }))
    await expect(createImportEngine(f.root, v.db).runBatch(f.batchId, sources, {
      hook: point => { if (point === 'staged') throw new Error('interrupted') },
    })).rejects.toThrow('interrupted')
    const temp = join(f.root, '.photocrow', 'staging', opId, 'part')
    expect(readFileSync(temp)).toEqual(smallPng)
    expect(v.assetCount()).toBe(0)
    const w = f.open()
    expect(w.assetCount()).toBe(1)
    expect(w.listDuplicates()).toMatchObject([{ opId, matches: [{ available: true }] }])
    expect(w.listDuplicates()[0]).not.toHaveProperty('treePath')
    const history = w.getImportBatchItems(f.batchId)
    expect(history.find(item => item.opId === opId)).toMatchObject({ canRetry: false, errorCode: 'DUPLICATE_SHA256' })
    expect(JSON.stringify([history, w.listDuplicates()])).not.toContain(JSON.stringify(f.dir).slice(1, -1))
    renameSync(temp, join(f.dir, 'kept'))
    writeFileSync(temp, smallPng, { flag: 'wx' })
    expect(() => w.resolveDuplicate({ opId, action: 'copy' })).toThrow()
    expect(w.cancelAttention(opId).outcome).toBe('skipped')
    const reopened = f.open()
    expect(reopened.assetCount()).toBe(1)
    expect(reopened.listDuplicates()).toEqual([])
    expect(readFileSync(temp)).toEqual(smallPng)
  })

  it('requests a fresh paste after an interrupted plan without publishing an unverified part', async () => {
    const f = track(makeFixture())
    const engine = createImportEngine(f.root, f.open().db)
    await expect(engine.runBatch(f.batchId, [{ opId: f.opId, sourceName: 'Clipboard.png', png: smallPng }], {
      hook: point => { if (point === 'planned') throw new Error('interrupted') },
    })).rejects.toThrow('interrupted')
    mkdirSync(dirname(f.temp), { recursive: true })
    writeFileSync(f.temp, smallPng)
    const reopened = f.open()
    expect(reopened.snapshot(1)).toMatchObject({ interruptedPastes: 1, assetCount: 0 })
    expect(reopened.db.prepare('SELECT state, error_code FROM file_ops').get())
      .toEqual({ state: 'cancelled', error_code: 'PASTE_INTERRUPTED' })
    expect(readFileSync(f.temp)).toEqual(smallPng)
    expect(f.open().snapshot(1).interruptedPastes).toBe(0)
  })

  it.each(['link', 'copy'] as const)('pastes PNG bytes through the journal and reopens (%s)', async method => {
    const f = track(makeFixture(method))
    const v = f.open()
    const { items: [item], imported } = await v.importPng(largePng)
    expect(imported).toBe(1)
    expect(item.relPath).toMatch(/^\d{4}\/\d{2}\/Clipboard-.*\.png$/)
    expect(readFileSync(join(f.root, item.relPath!)).equals(largePng)).toBe(true)
    const op = v.db.prepare<[string], { payload_json: string }>(
      'SELECT state, outcome, payload_json FROM file_ops WHERE op_id = ?',
    ).get(item.opId)!
    expect(op).toMatchObject({ state: 'done', outcome: 'imported' })
    expect(op.payload_json.length).toBeLessThan(4096)
    expect(JSON.parse(op.payload_json)).toMatchObject({ stagingCleaned: true, final: { sha256: sha256(largePng) } })
    expect((await v.importPng(smallJpeg)).failed).toBe(1)
    expect((await v.importPng(largePng.subarray(0, 28))).failed).toBe(1)
    const reopened = f.open()
    const page = reopened.queryAssets({ scope: 'inbox', search: 'Clipboard' })
    expect(page.total).toBe(1)
    expect(page.items[0]).toMatchObject({ id: item.assetId, sha256: sha256(largePng), reviewedAt: null })
  })

  async function crashAt(root: string, request: ImportRequest, stop: string, whileOpen?: () => Promise<void>) {
    const child = fork(workerBundle, [], { execArgv: [], windowsHide: true })
    const exit = once(child, 'exit')
    async function step(message: unknown) {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(15_000) })
      child.send(message as any)
      const [value] = await Promise.race([
        reply,
        exit.then(([code, reason]) => {
          throw new Error(`Unexpected worker exit: ${code ?? reason}`)
        }),
      ])
      if (value && typeof value === 'object' && 'error' in value) {
        throw new Error(`Worker error: ${(value as { error: string }).error}`)
      }
      return value
    }
    try {
      expect(await step({ action: 'open', root, method: request.method })).toBe('open')
      if (whileOpen) await whileOpen()
      expect(await step({ action: 'run', request, stop })).toBe(stop)
      expect(child.kill('SIGKILL')).toBe(true)
      const [code, reason] = await exit
      expect(reason === 'SIGKILL' || code !== 0).toBe(true)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exit
    }
  }

  function assetCount(v: ReturnType<typeof openCoreVault>): number {
    return Number(v.db.prepare('SELECT count(*) FROM assets').pluck().get())
  }

  function opState(v: ReturnType<typeof openCoreVault>, opId: string): string {
    return String(v.db.prepare('SELECT state FROM file_ops WHERE op_id = ?').pluck().get(opId))
  }

  function verifyCard(v: ReturnType<typeof openCoreVault>, f: ReturnType<typeof makeFixture>, expectedRel = f.rel) {
    expect(assetCount(v)).toBe(1)
    expect(opState(v, f.opId)).toBe('done')
    const card = v.db
      .prepare<[], { id: string; docid: number; rel_path: string; file_name: string; sha256: string; file_identity: string }>(`
        SELECT id, docid, rel_path, file_name, sha256, file_identity FROM assets
      `)
      .get()!
    expect(card.rel_path).toBe(expectedRel)
    expect(card.sha256).toBe(sha256(f.sourceBytes))
    expect(card.file_identity).toMatch(/^\d+:\d+$/)

    const payload = JSON.parse(
      String(v.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(f.opId)),
    )
    expect(payload.stagingCleaned).toBe(true)
    expect('sourcePath' in payload).toBe(false)

    // Both FTS projections use assets.docid as rowid and fold ё -> е + lowercase.
    for (const table of ['assets_fts', 'assets_trigram_fts']) {
      const rows = v.db.prepare(`SELECT rowid, file_name FROM ${table}`).all() as Array<{ rowid: number; file_name: string }>
      expect(rows.map(r => r.rowid)).toEqual([card.docid])
      expect(rows[0].file_name).toBe(pathKey(card.file_name).replaceAll('ё', 'е'))
    }

    // Original file_name preserves case and ё.
    expect(card.file_name).toBe(expectedRel.split('/').pop())

    const diskPath = join(f.root, expectedRel)
    expect(readFileSync(diskPath).equals(f.sourceBytes)).toBe(true)
    expect(readFileSync(f.sourcePath).equals(f.sourceBytes)).toBe(true)
    expect(fileObjId(diskPath)).not.toEqual(fileObjId(f.sourcePath))
    return card.id
  }

  for (const point of ['planned', 'mid-stage'] as const) {
    it(`1. ${point} + SIGKILL -> no card, explicit retry succeeds`, async () => {
      const f = track(makeFixture())
      // Create vault first so worker opens cleanly.
      f.open()
      f.close()
      await crashAt(f.root, f.request, point)
      if (point === 'mid-stage') {
        const size = statSync(f.temp).size
        expect(size).toBeGreaterThan(0)
        expect(size).toBeLessThan(f.sourceBytes.length)
      }
      const v = f.open()
      expect(assetCount(v)).toBe(0)
      expect(opState(v, f.opId)).toBe('planned')
      expect(existsSync(f.target)).toBe(false)
      const engine = createImportEngine(f.root, v.db)
      const res = await engine.runSingle(f.request)
      expect(res.outcome).toBe('imported')
      verifyCard(v, f)
    }, 30_000)
  }

  it('2. ENOSPC injection at staging -> source intact, no card', async () => {
    const f = track(makeFixture())
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    await expect(
      engine.runSingle(f.request, point => {
        if (point === 'mid-stage') {
          throw Object.assign(new Error('Injected disk full'), { code: 'ENOSPC' })
        }
      }),
    ).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(assetCount(v)).toBe(0)
    expect(assetCount(f.open())).toBe(0)
    expect(readFileSync(f.sourcePath).equals(f.sourceBytes)).toBe(true)
    expect(existsSync(f.target)).toBe(false)
  })

  it('FS-02: a full disk drains concurrent probes before retrying the same batch', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    const batchId = uuid7()
    const sources = Array.from({ length: BATCH_GROUP_SIZE }, (_, i) => ({
      opId: uuid7(), sourcePath: f.sourcePath, sourceName: `item-${i}.png`,
    }))
    const attempted: string[] = []
    await expect(engine.runBatch(batchId, sources, {
      month: f.month,
      hook(point, id) {
        if (point !== 'mid-stage' || !id) return
        attempted.push(id)
        if (id === sources[1].opId) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      },
    })).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(attempted.length).toBeLessThan(sources.length)
    expect(assetCount(v)).toBe(0)
    for (const item of sources) expect(opState(v, item.opId)).toBe('planned')
    const result = await engine.runBatch(batchId, sources, { month: f.month })
    expect(result.imported).toBe(1)
    expect(result.attention).toBe(sources.length - 1)
    expect(result.items[0].outcome).toBe('imported')
    expect(readFileSync(f.sourcePath)).toEqual(smallPng)
    expect(assetCount(v)).toBe(1)
  })

  it('3. staged + SIGKILL + occupied target name -> preserves obstacle, reserves -2', async () => {
    const f = track(makeFixture())
    f.open()
    f.close()
    await crashAt(f.root, f.request, 'staged')
    expect(readFileSync(f.temp).equals(f.sourceBytes)).toBe(true)
    mkdirSync(dirname(f.target), { recursive: true })
    writeFileSync(f.target, 'unrelated', { flag: 'wx' })
    const v = f.open()
    verifyCard(v, f, '2026/12/Ёж-2.png')
    expect(readFileSync(f.target, 'utf8')).toBe('unrelated')
  }, 30_000)

  for (const method of ['link', 'copy'] as const) {
    it(`4. race collision between check and ${method} -> reserves next suffix`, async () => {
      const f = track(makeFixture(method))
      const v = f.open(method)
      const engine = createImportEngine(f.root, v.db)
      const reservations: string[] = []
      const res = await engine.runSingle(f.request, point => {
        if (point !== 'before-publish') return
        const ci = String(
          v.db.prepare('SELECT target_path_ci FROM file_ops WHERE op_id = ?').pluck().get(f.opId),
        )
        reservations.push(ci)
        if (reservations.length === 1) {
          mkdirSync(dirname(f.target), { recursive: true })
          writeFileSync(f.target, 'foreign', { flag: 'wx' })
        }
      })
      const next = '2026/12/Ёж-2.png'
      expect(reservations).toEqual([pathKey(f.rel), pathKey(next)])
      expect(res.relPath).toBe(next)
      verifyCard(v, f, next)
      expect(readFileSync(f.target, 'utf8')).toBe('foreign')
    })
  }

  it('5. after-publish link + SIGKILL -> two names of same object become 1 card, verified staging cleaned (DEBT-003 v0.0.4)', async () => {
    const f = track(makeFixture('link'))
    f.open('link')
    f.close()
    await crashAt(f.root, f.request, 'after-publish')
    expect(fileObjId(f.temp)).toEqual(fileObjId(f.target))
    expect(fileObjId(f.sourcePath)).not.toEqual(fileObjId(f.target))
    const v = f.open('link')
    const id = verifyCard(v, f)
    // v0.0.4 DEBT-003: verified staging hardlink is safely removed after done COMMIT.
    expect(existsSync(f.temp)).toBe(false)
    expect(lstatSync(f.target, { bigint: true }).nlink).toBe(1n)

    const grant = v.authorizeAsset(v.sessionId, id, 1, 'original')
    expect(grant.rel).toBe(f.rel)
    expect(grant.size).toBe(f.sourceBytes.length)

    const engine = createImportEngine(f.root, v.db)
    const replay = await engine.runSingle(f.request)
    expect(replay.assetId).toBe(id)
    expect(assetCount(v)).toBe(1)
  }, 30_000)

  it('6. deferred FK failure on outer COMMIT -> rollback, 0 cards, 0 FTS rows, recovery from published succeeds', async () => {
    const f = track(makeFixture())
    const v = f.open()
    v.db.exec(`
      CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child(id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER fail_commit AFTER INSERT ON assets BEGIN
        INSERT INTO child VALUES (1);
      END;
    `)
    const engine = createImportEngine(f.root, v.db)
    await expect(engine.runSingle(f.request)).rejects.toThrow(/FOREIGN KEY constraint failed/i)
    expect(v.db.inTransaction).toBe(false)
    expect(opState(v, f.opId)).toBe('published')
    expect(assetCount(v)).toBe(0)
    for (const table of ['assets_fts', 'assets_trigram_fts']) {
      expect(Number(v.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get())).toBe(0)
    }
    expect(readFileSync(f.temp).equals(f.sourceBytes)).toBe(true)
    const reopened = f.open()
    verifyCard(reopened, f)
  })

  it('7. forced copy branch: after-publish & mid-copy + SIGKILL -> attention, cancelAttention -> fs_conflicts excludes path', async () => {
    // 7a: after-publish copy cannot prove ownership by hash
    const f1 = track(makeFixture('copy'))
    f1.open('copy')
    f1.close()
    await crashAt(f1.root, f1.request, 'after-publish')
    expect(fileObjId(f1.temp)).not.toEqual(fileObjId(f1.target))
    const v1 = f1.open('copy')
    expect(opState(v1, f1.opId)).toBe('attention')
    expect(assetCount(v1)).toBe(0)
    expect(readFileSync(f1.temp).equals(f1.sourceBytes)).toBe(true)
    expect(readFileSync(f1.target).equals(f1.sourceBytes)).toBe(true)

    // 7b: mid-copy -> partial target, attention, cancelAttention -> fs_conflicts excludes path even after reopen and move-aside
    const f2 = track(makeFixture('copy'))
    f2.open('copy')
    f2.close()
    await crashAt(f2.root, f2.request, 'mid-copy')
    const partial = readFileSync(f2.target)
    expect(partial.length).toBeGreaterThan(0)
    expect(partial.length).toBeLessThan(f2.sourceBytes.length)
    expect(readFileSync(f2.temp).equals(f2.sourceBytes)).toBe(true)

    const v2 = f2.open('copy')
    expect(opState(v2, f2.opId)).toBe('attention')
    expect(v2.snapshot(1).pendingAttention).toBe(1)
    expect(assetCount(v2)).toBe(0)

    const engine = createImportEngine(f2.root, v2.db)
    expect(engine.occupied(f2.rel)).toBe(true)
    // Temporarily move target aside: reservation must still be enforced by SQLite!
    const aside = f2.target + '.aside'
    renameSync(f2.target, aside)
    const otherRes = await engine.runSingle({
      ...f2.request,
      opId: uuid7(),
      sourceName: f2.request.sourceName.toLowerCase(),
    })
    expect(otherRes.relPath).toBe('2026/12/ёж-2.png')
    renameSync(aside, f2.target)

    const cancelled = v2.cancelAttention(f2.opId)
    expect(cancelled.outcome).toBe('skipped')
    const reopened = f2.open('copy')
    expect(opState(reopened, f2.opId)).toBe('cancelled')
    expect(reopened.snapshot(1).pendingAttention).toBe(0)
    const eng2 = createImportEngine(f2.root, reopened.db)
    expect(eng2.occupied(f2.rel)).toBe(true)
    expect(await eng2.runSingle(f2.request)).toStrictEqual(cancelled)

    // Move target aside again after cancel & reopen: fs_conflicts MUST still exclude the path!
    renameSync(f2.target, aside)
    const thirdRes = await eng2.runSingle({
      ...f2.request,
      opId: uuid7(),
      sourceName: f2.request.sourceName.toLowerCase(),
    })
    expect(thirdRes.relPath).toBe('2026/12/ёж-3.png')
    renameSync(aside, f2.target)

    expect(readFileSync(f2.target).equals(partial)).toBe(true)
    expect(readFileSync(f2.temp).equals(f2.sourceBytes)).toBe(true)
  }, 45_000)

  it('8. lost response after COMMIT -> replay returns same assetId, changed request rejected', async () => {
    const f = track(makeFixture())
    f.open()
    f.close()
    await crashAt(f.root, f.request, 'done')
    const v = f.open()
    const id = verifyCard(v, f)
    const engine = createImportEngine(f.root, v.db)
    const replay = await engine.runSingle(f.request)
    expect(replay.assetId).toBe(id)
    expect(replay.outcome).toBe('imported')
    expect(replay.relPath).toBe(f.rel)
    await expect(engine.runSingle({ ...f.request, sourceName: 'other.png' })).rejects.toThrow()
    expect(verifyCard(v, f)).toBe(id)
  }, 30_000)

  it('replays terminal import failures and batch totals after reopening, even if sources become valid', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const missing = join(f.externalDir, 'missing.png')
    const corrupt = join(f.externalDir, 'corrupt.png')
    const internal = join(f.root, 'internal.png')
    writeFileSync(corrupt, 'invalid image', { flag: 'wx' })
    writeFileSync(internal, smallPng, { flag: 'wx' })
    const sources = [missing, corrupt, internal].map(sourcePath => ({
      opId: uuid7(), sourcePath, sourceName: basename(sourcePath),
    }))
    const opts = { month: f.month }
    const first = await createImportEngine(f.root, v.db).runBatch(f.batchId, sources, opts)
    expect(first).toMatchObject({ failed: 3, skipped: 0, imported: 0, attention: 0 })
    expect(first.items.map(item => item.errorCode)).toEqual(['ENOENT', 'CORRUPT_IMAGE', 'SOURCE_INSIDE_VAULT'])

    writeFileSync(missing, smallPng, { flag: 'wx' })
    writeFileSync(corrupt, smallPng)
    const reopened = f.open()
    const replay = await createImportEngine(f.root, reopened.db).runBatch(f.batchId, sources, opts)
    expect(replay).toStrictEqual(first)
    expect(assetCount(reopened)).toBe(0)
  })

  it.each(['EACCES', 'EPERM', 'EISDIR', 'SOURCE_CHANGED', 'STAGE_FAILED'])(
    'preserves staging failure %s on replay with the same op_id',
    async code => {
      const f = track(makeFixture('link', smallPng))
      const v = f.open()
      const engine = createImportEngine(f.root, v.db)
      const first = await engine.runSingle(f.request, point => {
        if (point !== 'mid-stage') return
        if (code === 'SOURCE_CHANGED') throw new Error('File changed during read')
        if (code === 'STAGE_FAILED') throw new Error('Copy verification failed')
        throw Object.assign(new Error('Injected staging failure'), { code })
      })
      expect(first).toMatchObject({ outcome: 'failed', errorCode: code })
      expect(await engine.runSingle(f.request)).toStrictEqual(first)
      expect(assetCount(v)).toBe(0)
    },
  )

  it('9. batch of 16 + SAVEPOINT single-item isolation (1 corrupt item fails cleanly while 15 succeed)', async () => {
    const f = track(makeFixture('link', smallPng))
    const batchDir = join(f.externalDir, 'batch16')
    mkdirSync(batchDir)
    const sources: Array<{ opId: string; sourcePath: string; sourceName: string }> = []
    for (let i = 0; i < BATCH_GROUP_SIZE; i++) {
      const p = join(batchDir, `img-${i}.png`)
      writeFileSync(p, i === 7 ? Buffer.from('not a valid image payload') : smallPng, { flag: 'wx' })
      sources.push({ opId: uuid7(), sourcePath: p, sourceName: `img-${i}.png` })
    }
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    const progress: number[] = []
    const res = await engine.runBatch(uuid7(), sources, {
      keepCopies: true,
      month: '2026/12',
      onProgress: p => progress.push(p.done),
    })
    expect(res.total).toBe(16)
    expect(res.imported).toBe(15)
    expect(res.failed).toBe(1)
    expect(res.attention).toBe(0)
    expect(res.items[7].outcome).toBe('failed')
    expect(res.items[7].errorCode).toBe('CORRUPT_IMAGE')
    expect(assetCount(v)).toBe(15)
    expect(progress[progress.length - 1]).toBe(16)
  })

  it('10. 100 files with identical name ref.png -> ref.png, ref-2.png..ref-100.png, SHA-256 match, sources untouched', async () => {
    const f = track(makeFixture('link', smallPng))
    const dirs: string[] = []
    const paths: string[] = []
    const expectedShas = new Map<string, string>()
    for (let i = 0; i < 100; i++) {
      const sub = join(f.externalDir, `s${i}`)
      mkdirSync(sub)
      dirs.push(sub)
      const p = join(sub, 'ref.png')
      // Make each file slightly distinct so we confirm exact byte-for-byte correspondence.
      const bytes = await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: i * 2, g: (i * 5) % 256, b: (i * 9) % 256 } },
      })
        .png()
        .toBuffer()
      writeFileSync(p, bytes, { flag: 'wx' })
      paths.push(p)
      expectedShas.set(p, sha256(bytes))
    }
    const v = f.open()
    const res = await v.importFiles(paths)
    expect(res.total).toBe(100)
    expect(res.imported).toBe(100)
    expect(res.failed).toBe(0)
    expect(res.attention).toBe(0)
    expect(assetCount(v)).toBe(100)

    const names = res.items.map(it => it.fileName)
    expect(names[0]).toBe('ref.png')
    for (let i = 1; i < 100; i++) {
      expect(names[i]).toBe(`ref-${i + 1}.png`)
    }
    for (let i = 0; i < 100; i++) {
      const item = res.items[i]
      const importedBytes = readFileSync(join(f.root, item.relPath!))
      expect(sha256(importedBytes)).toBe(expectedShas.get(paths[i]))
      expect(sha256(readFileSync(paths[i]))).toBe(expectedShas.get(paths[i]))
      expect(fileObjId(join(f.root, item.relPath!))).not.toEqual(fileObjId(paths[i]))
    }

    // Verify listAssets cursor pagination covers all 100 without duplicates or gaps.
    const seen = new Set<string>()
    let cursor = null
    do {
      const page = v.listAssets(cursor, 30)
      expect(page.total).toBe(100)
      for (const item of page.items) seen.add(item.id)
      cursor = page.nextCursor
    } while (cursor)
    expect(seen.size).toBe(100)
  }, 60_000)

  it('11. formats: JPEG, EXIF-rotated JPEG, PNG, static and animated WebP accepted, corrupt .jpg rejected', async () => {
    const f = track(makeFixture('link', smallPng))
    const fmtDir = join(f.externalDir, 'formats')
    mkdirSync(fmtDir)
    const files = {
      jpg: join(fmtDir, 'photo.jpg'),
      rot: join(fmtDir, 'rotated.jpeg'),
      png: join(fmtDir, 'art.png'),
      webp: join(fmtDir, 'static.webp'),
      anim: join(fmtDir, 'anim.webp'),
      bad: join(fmtDir, 'corrupt.jpg'),
    }
    writeFileSync(files.jpg, smallJpeg, { flag: 'wx' })
    writeFileSync(files.rot, rotatedJpeg, { flag: 'wx' })
    writeFileSync(files.png, smallPng, { flag: 'wx' })
    writeFileSync(files.webp, staticWebp, { flag: 'wx' })
    writeFileSync(files.anim, animatedWebp, { flag: 'wx' })
    writeFileSync(files.bad, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00]), { flag: 'wx' })

    const v = f.open()
    const res = await v.importFiles(Object.values(files))
    expect(res.total).toBe(6)
    expect(res.imported).toBe(5)
    expect(res.failed).toBe(1)

    const byName = new Map(res.items.map(i => [i.fileName, i]))
    expect(byName.get('photo.jpg')?.outcome).toBe('imported')
    expect(byName.get('rotated.jpeg')?.outcome).toBe('imported')
    expect(byName.get('art.png')?.outcome).toBe('imported')
    expect(byName.get('static.webp')?.outcome).toBe('imported')
    expect(byName.get('anim.webp')?.outcome).toBe('imported')
    expect(v.getAssetDetail(byName.get('anim.webp')!.assetId!)?.mediaKind).toBe('animation')
    expect(byName.get('corrupt.jpg')?.errorCode).toBe('CORRUPT_IMAGE')

    // Verify EXIF orientation 6 swapped 80x40 -> 40x80.
    const rotRow = v.db
      .prepare<[], { width: number; height: number; mime_type: string; ext: string }>(
        "SELECT width, height, mime_type, ext FROM assets WHERE file_name = 'rotated.jpeg'",
      )
      .get()!
    expect(rotRow).toEqual({ width: 40, height: 80, mime_type: 'image/jpeg', ext: 'jpg' })
  })

  it('12. second writer gets VAULT_BUSY + SIGKILL recovery completes pending link import', async () => {
    const f = track(makeFixture('link'))
    f.open('link')
    f.close()
    await crashAt(f.root, f.request, 'after-publish', async () => {
      expect(() => openCoreVault(f.root)).toThrow(expect.objectContaining({ code: 'VAULT_BUSY' }))
    })
    const v = f.open('link')
    expect(v.snapshot(1).recoveredOps).toBe(1)
    verifyCard(v, f)
  }, 30_000)

  it('13. FS-08 tampered payload_json target ../foreign.bin rejected on recover', async () => {
    const f = track(makeFixture())
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    await expect(
      engine.runSingle(f.request, point => {
        if (point === 'staged') throw new Error('stop after stage')
      }),
    ).rejects.toThrow('stop after stage')
    v.db.exec("UPDATE file_ops SET payload_json = json_set(payload_json, '$.target', '../foreign.bin')")
    expect(() => f.open()).toThrow()
    expect(existsSync(join(dirname(f.root), 'foreign.bin'))).toBe(false)
    expect(readFileSync(f.sourcePath).equals(f.sourceBytes)).toBe(true)
    expect(readFileSync(f.temp).equals(f.sourceBytes)).toBe(true)
  })

  it('14. DEBT-003 v0.0.4 controlled substitution: replacing staging leaves foreign file intact; deleting target preserves staging copy', async () => {
    // 14a: verified staging is cleaned on done; if a foreign file is placed at staging path
    // with stagingCleaned=false, reopen leaves the foreign file intact.
    const f1 = track(makeFixture('copy'))
    const v1 = f1.open('copy')
    const eng1 = createImportEngine(f1.root, v1.db)
    await eng1.runSingle(f1.request)
    expect(existsSync(f1.temp)).toBe(false)
    mkdirSync(dirname(f1.temp), { recursive: true })
    const foreignBytes = Buffer.from('FOREIGN FILE MUST SURVIVE')
    writeFileSync(f1.temp, foreignBytes, { flag: 'wx' })
    const p1 = JSON.parse(String(v1.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(f1.opId)))
    p1.stagingCleaned = false
    v1.db.prepare('UPDATE file_ops SET payload_json = ? WHERE op_id = ?').run(JSON.stringify(p1), f1.opId)
    const r1 = f1.open('copy')
    expect(existsSync(f1.temp)).toBe(true)
    expect(readFileSync(f1.temp).equals(foreignBytes)).toBe(true)
    expect(assetCount(r1)).toBe(1)

    // 14b: delete target after done (before staging cleanup) -> reopen preserves staging copy and card.
    const f2 = track(makeFixture('link'))
    f2.open('link')
    f2.close()
    await crashAt(f2.root, f2.request, 'after-publish')
    unlinkSync(f2.target)
    const r2 = f2.open('link')
    expect(opState(r2, f2.opId)).toBe('done')
    expect(assetCount(r2)).toBe(1)
    expect(readFileSync(f2.target).equals(f2.sourceBytes)).toBe(true)

    // 14c: if target disappears after done with stagingCleaned=false, last copy in staging is preserved.
    const f3 = track(makeFixture('copy'))
    const v3 = f3.open('copy')
    const eng3 = createImportEngine(f3.root, v3.db)
    await eng3.runSingle(f3.request)
    mkdirSync(dirname(f3.temp), { recursive: true })
    writeFileSync(f3.temp, f3.sourceBytes, { flag: 'wx' })
    const p3 = JSON.parse(String(v3.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(f3.opId)))
    p3.stagingCleaned = false
    v3.db.prepare('UPDATE file_ops SET payload_json = ? WHERE op_id = ?').run(JSON.stringify(p3), f3.opId)
    unlinkSync(f3.target)
    const r3 = f3.open('copy')
    expect(opState(r3, f3.opId)).toBe('done')
    expect(existsSync(f3.temp)).toBe(true)
    expect(readFileSync(f3.temp).equals(f3.sourceBytes)).toBe(true)
  })

  it('15. importFolder skips .photocrow, Vault root, junctions, and nested vaults', async () => {
    const f = track(makeFixture('link', smallPng))
    const tree = join(f.dir, 'tree')
    mkdirSync(tree)
    writeFileSync(join(tree, 'ok.png'), smallPng, { flag: 'wx' })
    writeFileSync(join(tree, 'ignore.txt'), 'not an image', { flag: 'wx' })
    const nested = join(tree, 'nested-vault')
    mkdirSync(nested)
    mkdirSync(join(nested, '.photocrow'))
    writeFileSync(join(nested, '.photocrow', 'hidden.png'), smallPng, { flag: 'wx' })
    writeFileSync(join(nested, 'inside-nested.png'), smallPng, { flag: 'wx' })
    const sub = join(tree, 'sub')
    mkdirSync(sub)
    writeFileSync(join(sub, 'ok2.webp'), staticWebp, { flag: 'wx' })
    const externalOther = join(f.dir, 'linked-out')
    mkdirSync(externalOther)
    writeFileSync(join(externalOther, 'linked.png'), smallPng, { flag: 'wx' })
    symlinkSync(externalOther, join(tree, 'junction-out'), 'junction')

    const v = f.open()
    const res = await v.importFolder(tree)
    expect(res.imported).toBe(2)
    expect(res.scan).toEqual({ nestedVaults: ['nested-vault'], unreadable: [], skippedLinks: 1, unsupported: 1 })
    expect(res.items.map(i => i.fileName).sort()).toEqual(['ok.png', 'ok2.webp'])

    // Passing the Vault itself or a nested Vault directory must import nothing.
    expect((await v.importFolder(f.root)).total).toBe(0)
    expect((await v.importFolder(nested)).total).toBe(0)

    // Passing a parent dir that contains the Vault itself must skip the Vault.
    writeFileSync(join(f.root, 'inside-vault-only.png'), smallPng, { flag: 'wx' })
    const parentRes = await v.importFolder(f.dir)
    const importedNames = parentRes.items.map(i => i.fileName)
    expect(importedNames).toContain('linked.png')
    expect(importedNames).not.toContain('inside-vault-only.png')
    expect(importedNames).not.toContain('hidden.png')
    expect(importedNames).not.toContain('inside-nested.png')
  })

  it('tree: reuses only matching parent/name pairs, keeps Inbox and physical month paths', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const root = v.createFolder({ name: 'external' })
    const left = v.createFolder({ name: 'Лево', parentId: root.id })
    const known = v.createFolder({ name: 'Перо', parentId: left.id })
    for (const side of ['Лево', 'Право', 'Брак']) {
      const path = join(f.externalDir, side, 'Перо')
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, side + '.png'), side === 'Брак' ? 'broken' : smallPng)
    }
    for (const round of [1, 2]) {
      const result = await v.importFolder(f.externalDir, { keepCopies: true })
      expect(result).toMatchObject({ imported: 3, failed: 1, attention: 0 })
      const { folders } = v.getTaxonomy()
      expect(folders).toHaveLength(5)
      const right = folders.find(folder => folder.name === 'Право' && folder.parentId === root.id)!
      const other = folders.find(folder => folder.name === 'Перо' && folder.parentId === right.id)!
      expect(other.id).not.toBe(known.id)
      for (const item of result.items.filter(i => i.outcome === 'imported')) {
        const detail = v.getAssetDetail(item.assetId!)!
        expect(detail.folderIds).toEqual([item.fileName.startsWith('Лево') ? known.id
          : item.fileName.startsWith('Право') ? other.id : root.id])
        expect(detail.reviewedAt).toBeNull()
        expect(detail.relPath).toMatch(/^\d{4}\/\d{2}\/[^/]+$/)
        expect(readFileSync(join(f.root, detail.relPath))).toEqual(smallPng)
      }
      expect(folders.filter(folder => folder.assetCount === round)).toHaveLength(3)
    }
    const w = f.open()
    expect(w.getTaxonomy().folders).toHaveLength(5)
    expect(w.assetCount()).toBe(6)
    expect(w.db.pragma('foreign_key_check')).toEqual([])
    expect(verifyFtsConsistency(w.db).ok).toBe(true)
  })

  it('ERR-069: same-named duplicates retain distinct virtual branches and only copy creates a branch', async () => {
    const f = track(makeFixture('copy', smallPng))
    const v = f.open()
    const original = (await v.importFiles([f.sourcePath])).items[0].assetId!
    mkdirSync(join(f.externalDir, 'Другие'))
    writeFileSync(join(f.externalDir, 'Другие', 'source.png'), smallPng)
    const result = await v.importFolder(f.externalDir)
    expect(result).toMatchObject({ imported: 0, attention: 2 })
    expect(v.getTaxonomy().folders).toEqual([])
    const w = f.open()
    const choices = w.listDuplicates()
    expect(choices.map(item => item.fileName)).toEqual(['source.png', 'source.png'])
    expect(choices.map(item => item.treePath)).toEqual(expect.arrayContaining([['external'], ['external', 'Другие']]))
    expect(JSON.stringify(choices)).not.toContain(JSON.stringify(f.dir).slice(1, -1))
    const skip = choices.find(item => item.treePath?.length === 1)!.opId
    const copy = choices.find(item => item.treePath?.length === 2)!.opId
    expect(w.resolveDuplicate({ opId: skip, action: 'skip' }).outcome).toBe('skipped')
    expect(w.getTaxonomy().folders).toEqual([])
    const saved = w.resolveDuplicate({ opId: copy, action: 'copy' })
    expect(saved.outcome).toBe('imported')
    const { folders } = w.getTaxonomy()
    expect(folders).toHaveLength(2)
    const leaf = folders.find(folder => folder.name === 'Другие')!
    expect(leaf.parentId).toBe(folders.find(folder => folder.name === 'external')!.id)
    expect(w.getAssetDetail(original)!.folderIds).toEqual([])
    expect(w.getAssetDetail(saved.assetId!)!.folderIds).toEqual([leaf.id])
    expect(w.assetCount()).toBe(2)
  })

  async function treeRequest(f: ReturnType<typeof makeFixture>) {
    const { sources } = await walkExternalFolder(f.root, f.externalDir)
    expect(sources).toHaveLength(1)
    return { ...sources[0], ...f.request }
  }

  it.each([
    ['file', 2, true], ['tree', 2, true], ['identity', 2, true], ['twice', 3, true],
    ['five', 6, true], ['continuous', 6, false], ['replacement', 1, false], ['hardlink', 1, false],
    ['bytes', 2, false], ['pause', 1, false],
  ] as const)(
    'ERR-106: hydration during staging (%s)', async (mode, expectedReads, success) => {
      const f = track(makeFixture('link', smallPng))
      const v = f.open()
      const slept: number[] = []
      const engine = createImportEngine(f.root, v.db, {
        sleep: async ms => { slept.push(ms) },
      })
      const req = mode === 'file' ? f.request : await treeRequest(f)
      let reads = 0
      const result = await engine.runBatch(f.batchId, [req], {
        month: f.month, hook(point) {
          if (point !== 'mid-stage') return
          reads++
          const shouldMutate =
            mode === 'continuous' ||
            reads === 1 ||
            (mode === 'twice' && reads === 2) ||
            (mode === 'five' && reads <= 5)
          if (shouldMutate) {
            if (mode === 'identity') cloud.source = statSync(f.sourcePath, { bigint: true })
            if (mode === 'pause') queueMicrotask(() => {
              renameSync(f.sourcePath, join(f.dir, 'old'))
              writeFileSync(f.sourcePath, smallPng)
            })
            if (mode === 'replacement') {
              renameSync(f.sourcePath, join(f.dir, 'old'))
              writeFileSync(f.sourcePath, smallPng)
            }
            if (mode === 'hardlink') linkSync(f.sourcePath, join(f.dir, 'alias'))
            if (mode === 'bytes') writeFileSync(f.sourcePath, Buffer.alloc(smallPng.length))
            utimesSync(f.sourcePath, 100, 100 + reads)
          }
        },
      })
      if (mode === 'five' || mode === 'continuous') {
        expect(slept).toEqual([200, 400, 800, 1500, 2500])
      }
      if (!success) {
        expect(result.items).toMatchObject([{ outcome: 'failed', errorCode: 'SOURCE_CHANGED' }])
        expect(existsSync(f.target)).toBe(false)
      } else {
        expect(result.imported).toBe(1)
        expect(readFileSync(join(f.root, result.items[0].relPath!))).toEqual(smallPng)
      }
      expect(reads).toBe(expectedReads)
      expect(v.assetCount()).toBe(success ? 1 : 0)
      expect(existsSync(dirname(f.temp))).toBe(false)
      expect(readFileSync(f.sourcePath)).toEqual(mode === 'bytes' ? Buffer.alloc(smallPng.length) : smallPng)
      expect((await engine.runBatch(f.batchId, [req], { month: f.month })).items).toEqual(result.items)
    },
  )

  it('tree: recognizes JFIF as a candidate and probes the actual bytes', async () => {
    const f = track(makeFixture('link', smallJpeg))
    const v = f.open()
    renameSync(f.sourcePath, join(f.externalDir, 'image.JFIF'))
    writeFileSync(join(f.externalDir, 'bad.jfif'), 'broken')
    const result = await v.importFolder(f.externalDir)
    expect(result).toMatchObject({ total: 2, imported: 1, failed: 1, scan: { unsupported: 0 } })
    const item = result.items.find(i => i.outcome === 'imported')!
    expect(v.getAssetDetail(item.assetId!)).toMatchObject({ fileName: 'image.JFIF', mimeType: 'image/jpeg', ext: 'jpg' })
    expect(readFileSync(join(f.root, item.relPath!))).toEqual(smallJpeg)
  })

  it('ERR-070: interrupted tree plan retains failure totals on replay and preserves an unknown part', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const request = await treeRequest(f)
    await expect(createImportEngine(f.root, v.db).runBatch(f.batchId, [request], {
      month: f.month, hook: state => { if (state === 'planned') throw new Error('interrupted') },
    })).rejects.toThrow('interrupted')
    const payload = v.db.prepare('SELECT payload_json FROM file_ops').pluck().get()
    expect(payload).not.toContain('treeStamp')
    expect(payload).not.toContain('sourcePath')
    mkdirSync(dirname(f.temp), { recursive: true })
    writeFileSync(f.temp, 'unknown bytes')
    unlinkSync(f.sourcePath)
    for (let round = 0; round < 2; round++) {
      const w = f.open()
      expect(w.getImportBatchItems(f.batchId)).toMatchObject([{
        state: 'cancelled', outcome: 'cancelled', errorCode: 'TREE_INTERRUPTED',
        canRetry: false, canCancel: false,
      }])
      const history = w.listImportHistory()[0]
      expect(history).toMatchObject({ batchId: f.batchId, total: 1, failed: 1, skipped: 0 })
      const replay = await createImportEngine(f.root, w.db).runBatch(f.batchId, [request], { month: f.month })
      expect(replay).toMatchObject({
        total: 1, failed: history.failed, skipped: history.skipped, attention: 0, imported: 0,
        items: [{ opId: f.opId, outcome: 'failed', errorCode: 'TREE_INTERRUPTED' }],
      })
      expect(w.assetCount()).toBe(0)
      expect(readFileSync(f.temp, 'utf8')).toBe('unknown bytes')
      expect(existsSync(f.target)).toBe(false)
    }
  })

  it.each(['staged', 'published'])('tree: restores the same branch from %s without the source', async point => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const request = { ...await treeRequest(f), treePath: ['Парк', 'Птицы'] }
    const opts = { month: f.month }
    await expect(createImportEngine(f.root, v.db).runBatch(f.batchId, [request], {
      ...opts, hook: state => { if (state === point) throw new Error('stop') },
    })).rejects.toThrow('stop')
    expect(v.getTaxonomy().folders).toEqual([])
    expect(v.db.prepare('SELECT payload_json FROM file_ops').pluck().get()).not.toContain(basename(f.dir))
    unlinkSync(f.sourcePath)
    const w = f.open()
    const engine = createImportEngine(f.root, w.db)
    const result = await engine.runBatch(f.batchId, [request], opts)
    expect(result.imported).toBe(1)
    expect(w.assetCount()).toBe(1)
    const { folders } = w.getTaxonomy()
    const leaf = folders.find(folder => folder.name === 'Птицы')!
    expect(leaf.parentId).toBe(folders.find(folder => folder.name === 'Парк')!.id)
    expect(w.getAssetDetail(result.items[0].assetId!)!.folderIds).toEqual([leaf.id])
    await expect(engine.runBatch(f.batchId, [{ ...request, treePath: ['Другая'] }], opts))
      .rejects.toThrow('Operation ID reused with different request')
    expect(w.db.pragma('foreign_key_check')).toEqual([])
    expect(verifyFtsConsistency(w.db).ok).toBe(true)
  })

  it('tree: rejects a tampered branch before publication on recovery', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    await expect(engine.runBatch(f.batchId, [await treeRequest(f)], {
      month: f.month, hook: state => { if (state === 'staged') throw new Error('interrupted') },
    })).rejects.toThrow('interrupted')
    v.db.prepare("UPDATE file_ops SET payload_json = json_set(payload_json, '$.treePath', json_array('..')) WHERE op_id = ?")
      .run(f.opId)
    expect(() => engine.recover()).toThrow('Invalid import payload fields')
    expect(v.assetCount()).toBe(0)
    expect(v.getTaxonomy().folders).toEqual([])
    expect(existsSync(f.target)).toBe(false)
    expect(readFileSync(f.temp)).toEqual(smallPng)
  })

  it.each(['junction', 'directory', 'file', 'modified', 'marker', 'ancestor marker', 'missing'])(
    'tree: refuses a change after enumeration and before staging (%s)', async change => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const replacement = join(f.dir, 'replacement')
    mkdirSync(replacement)
    writeFileSync(join(replacement, 'source.png'), smallJpeg)
    const original = join(f.dir, 'original')
    const result = await createImportEngine(f.root, v.db).runBatch(f.batchId, [await treeRequest(f)], {
      month: f.month, hook: state => {
        if (state !== 'planned') return
        if (change === 'junction' || change === 'directory') {
          renameSync(f.externalDir, original)
          if (change === 'junction') symlinkSync(replacement, f.externalDir, 'junction')
          else renameSync(replacement, f.externalDir)
        } else if (change === 'file' || change === 'missing') {
          renameSync(f.sourcePath, original)
          if (change === 'file') writeFileSync(f.sourcePath, smallPng)
        } else if (change === 'modified') {
          utimesSync(f.sourcePath, 100, 100)
        } else {
          mkdirSync(join(change === 'marker' ? f.externalDir : f.dir, '.photocrow'))
        }
      },
    })
    expect(result.items).toMatchObject([{ outcome: 'failed', errorCode: 'SOURCE_CHANGED' }])
    expect(v.assetCount()).toBe(0)
    expect(v.getTaxonomy().folders).toEqual([])
    expect(existsSync(f.target)).toBe(false)
    expect(existsSync(f.temp)).toBe(false)
    const kept = change === 'junction' || change === 'directory' ? join(original, 'source.png')
      : change === 'file' || change === 'missing' ? original : f.sourcePath
    expect(readFileSync(kept)).toEqual(smallPng)
  })

  it.each([
    { collision: false, abort: true },
    { collision: true, abort: true },
    { collision: true, abort: false },
  ])('FS-01: atomic retry from staged (collision=$collision, abort=$abort)', async ({ collision, abort }) => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    const held = join(f.dir, 'held')
    const result = await engine.runBatch(f.batchId, [await treeRequest(f)], {
      month: f.month, hook: state => { if (state === 'staged') renameSync(f.temp, held) },
    })
    expect(result.items).toMatchObject([{ outcome: 'attention', errorCode: 'STAGING_CHANGED' }])
    renameSync(held, f.temp)
    if (collision) writeFileSync(f.target, 'foreign', { flag: 'wx' })
    const rel = collision ? f.month + '/Ёж-2.png' : f.rel
    if (abort) {
      v.db.exec(`
        CREATE TEMP TRIGGER fail_publish BEFORE UPDATE OF payload_json ON file_ops
        WHEN NEW.state = 'published'
        BEGIN SELECT RAISE(ABORT, 'publication update failed'); END
      `)
      expect(() => v.retryAttention(f.opId)).toThrow('publication update failed')
      expect(v.assetCount()).toBe(0)
      expect(v.db.prepare(`
        SELECT state, error_code, json_extract(payload_json, '$.last') AS last,
               json_extract(payload_json, '$.target') AS target, target_path_ci FROM file_ops
      `).get()).toEqual({
        state: collision ? 'staged' : 'attention', last: 'staged', target: rel, target_path_ci: pathKey(rel),
        error_code: collision ? null : 'STAGING_CHANGED',
      })
      expect(readFileSync(f.temp)).toEqual(smallPng)
    } else {
      expect(v.retryAttention(f.opId)).toMatchObject({ outcome: 'imported', relPath: rel })
    }
    const w = f.open()
    if (abort && !collision) expect(w.retryAttention(f.opId).outcome).toBe('imported')
    expect(w.db.prepare('SELECT state, error_code FROM file_ops').get()).toEqual({ state: 'done', error_code: null })
    expect(w.assetCount()).toBe(1)
    expect(w.getTaxonomy().folders).toMatchObject([{ name: 'external', assetCount: 1 }])
    expect(readFileSync(join(f.root, rel))).toEqual(smallPng)
    expect(readFileSync(f.sourcePath)).toEqual(smallPng)
    if (collision) expect(readFileSync(f.target, 'utf8')).toBe('foreign')
    expect(existsSync(f.temp)).toBe(false)
    expect(w.db.pragma('foreign_key_check')).toEqual([])
    expect(verifyFtsConsistency(w.db).ok).toBe(true)
  })

  it.each(['link', 'copy'] as const)('ERR-066: retry after a branch rollback keeps a replaced destination in attention (%s)', async method => {
    const f = track(makeFixture(method, smallPng))
    const v = f.open()
    const known = (await v.importPng(largePng)).items[0].assetId!
    v.db.exec(`
      CREATE TEMP TRIGGER reject_member BEFORE INSERT ON asset_folders
      BEGIN SELECT RAISE(ABORT, 'membership failed'); END
    `)
    const { items } = await v.importFolder(f.externalDir)
    expect(items[0]).toMatchObject({ outcome: 'attention', errorCode: 'COMMIT_CONSTRAINT_CONFLICT' })
    expect(v.getTaxonomy().folders).toEqual([])
    expect(v.assetCount()).toBe(1)
    v.db.exec('DROP TRIGGER reject_member')
    const { opId, relPath } = items[0]
    const target = join(f.root, relPath!)
    const temp = join(f.root, '.photocrow', 'staging', opId, 'part')
    const held = join(f.dir, 'held')
    const journal = v.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(opId)
    expect(JSON.parse(String(journal)).last).toBe('published')
    renameSync(target, held)
    mkdirSync(target)
    writeFileSync(join(target, 'keep'), 'sentinel', { flag: 'wx' })
    v.db.exec(`
      CREATE TEMP TRIGGER reject_requeue BEFORE UPDATE ON file_ops WHEN NEW.state = 'published'
      BEGIN SELECT RAISE(ABORT, 'unverified requeue'); END;
      CREATE TEMP TRIGGER reject_attention BEFORE UPDATE ON file_ops WHEN NEW.state = 'attention'
      BEGIN SELECT RAISE(ABORT, 'attention write failed'); END;
    `)
    expect(() => v.retryAttention(opId)).toThrow('attention write failed')
    v.db.exec('DROP TRIGGER reject_attention')
    expect(v.retryAttention(opId)).toMatchObject({ outcome: 'attention', errorCode: 'DESTINATION_CHANGED' })
    for (let i = 0; i < 2; i++) {
      const w = f.open()
      expect(w.db.prepare('SELECT state, error_code, payload_json FROM file_ops WHERE op_id = ?').get(opId))
        .toEqual({ state: 'attention', error_code: 'DESTINATION_CHANGED', payload_json: journal })
      expect(w.getAssetDetail(known)?.id).toBe(known)
      expect(w.assetCount()).toBe(1)
      expect(w.getTaxonomy().folders).toEqual([])
      expect(w.retryAttention(opId).outcome).toBe('attention')
      expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('sentinel')
      for (const path of [held, temp, f.sourcePath]) expect(readFileSync(path)).toEqual(smallPng)
    }
    renameSync(target, join(f.dir, 'foreign'))
    renameSync(held, target)
    const recovered = f.open()
    expect(recovered.retryAttention(opId).outcome).toBe('imported')
    expect(recovered.getTaxonomy().folders).toMatchObject([{ name: 'external', assetCount: 1 }])
    expect(recovered.assetCount()).toBe(2)
    expect(recovered.listConflicts()).toEqual([])
    expect(verifyFtsConsistency(recovered.db).ok).toBe(true)
    expect(readFileSync(target)).toEqual(smallPng)
    expect(existsSync(temp)).toBe(false)
    expect(readFileSync(join(f.dir, 'foreign', 'keep'), 'utf8')).toBe('sentinel')
  })

  for (const method of ['link', 'copy'] as const) {
    it.each([
      { stage: 'staged', replaced: 'temp', errorCode: 'STAGING_CHANGED' },
      { stage: 'staged', replaced: 'target', errorCode: 'DESTINATION_CHANGED' },
      { stage: 'published', replaced: 'target', errorCode: 'DESTINATION_CHANGED' },
    ] as const)(`ERR-066: reopen with directory at $replaced during $stage (${method})`, async ({ stage, replaced, errorCode }) => {
      const f = track(makeFixture(method, smallPng))
      const v = f.open()
      await expect(createImportEngine(f.root, v.db).runSingle(f.request, point => {
        if (point === stage) throw new Error('interrupted')
      })).rejects.toThrow('interrupted')
      expect(opState(v, f.opId)).toBe(stage)
      const path = f[replaced]
      const held = join(f.dir, 'held')
      const hadFile = existsSync(path)
      if (hadFile) renameSync(path, held)
      mkdirSync(path)
      writeFileSync(join(path, 'keep'), 'sentinel', { flag: 'wx' })
      for (let i = 0; i < 2; i++) {
        const w = f.open()
        expect(w.assetCount()).toBe(0)
        expect(w.getImportBatchItems(f.batchId)).toMatchObject([{ state: 'attention', errorCode, canRetry: true }])
        expect(w.retryAttention(f.opId)).toMatchObject({ outcome: 'attention', errorCode })
        expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('sentinel')
        expect(readFileSync(replaced === 'temp' ? held : f.temp)).toEqual(smallPng)
      }
      renameSync(path, join(f.dir, 'foreign'))
      if (hadFile) renameSync(held, path)
      const w = f.open()
      expect(w.retryAttention(f.opId).outcome).toBe('imported')
      verifyCard(w, f)
      expect(readFileSync(join(f.dir, 'foreign', 'keep'), 'utf8')).toBe('sentinel')
    })

    it.each(['after-publish', 'published'])(`ERR-066: replacement at %s leaves the next item importable (${method})`, async point => {
      const f = track(makeFixture(method, smallPng))
      const v = f.open()
      const held = join(f.dir, 'held')
      const batch = await createImportEngine(f.root, v.db).runBatch(f.batchId, [
        f.request, { opId: uuid7(), sourceName: 'second.png', png: largePng },
      ], {
        month: f.month, method,
        hook(state, id) {
          if (state !== point || id !== f.opId) return
          renameSync(f.target, held)
          mkdirSync(f.target)
          writeFileSync(join(f.target, 'keep'), 'sentinel', { flag: 'wx' })
        },
      })
      expect(batch).toMatchObject({ imported: 1, attention: 1, items: [{ outcome: 'attention' }, { outcome: 'imported' }] })
      const w = f.open()
      expect(w.assetCount()).toBe(1)
      expect(opState(w, f.opId)).toBe('attention')
      expect(readFileSync(join(f.target, 'keep'), 'utf8')).toBe('sentinel')
      for (const path of [held, f.temp, f.sourcePath]) expect(readFileSync(path)).toEqual(smallPng)
    })
  }

  it('16. authorizeAsset rejects mismatched identity/size, trashed, active op, open conflict, wrong session', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    const res = await engine.runSingle(f.request)
    const id = res.assetId!

    expect(() => v.authorizeAsset('wrong-session', id, 1, 'asset')).toThrow()
    expect(() => v.authorizeAsset(v.sessionId, id, 2, 'asset')).toThrow()

    const grant = v.authorizeAsset(v.sessionId, id, 1, 'asset')
    expect(grant.kind).toBe('asset')
    expect(grant.mime).toBe('image/png')

    // Reject open fs_conflict referencing the path.
    const cid = uuid7()
    v.db
      .prepare('INSERT INTO fs_conflicts(id, reason, candidates_json, detected_at, resolved_at) VALUES (?,?,?,?,NULL)')
      .run(cid, 'test', JSON.stringify({ paths: [pathKey(f.rel)] }), Date.now())
    expect(() => v.authorizeAsset(v.sessionId, id, 1, 'original')).toThrow()
    v.db.prepare('UPDATE fs_conflicts SET resolved_at = ? WHERE id = ?').run(Date.now(), cid)
    expect(() => v.authorizeAsset(v.sessionId, id, 1, 'original')).not.toThrow()

    // Reject mismatched file_identity.
    const realId = v.db.prepare('SELECT file_identity FROM assets WHERE id = ?').pluck().get(id)
    v.db.prepare("UPDATE assets SET file_identity = '999:999' WHERE id = ?").run(id)
    expect(() => v.authorizeAsset(v.sessionId, id, 1, 'asset')).toThrow()
    v.db.prepare('UPDATE assets SET file_identity = ? WHERE id = ?').run(realId, id)

    // Reject trashed asset.
    v.db
      .prepare(
        "UPDATE assets SET is_trashed = 1, trashed_at = ?, trash_sha256 = sha256, trash_snapshot_json = '{}' WHERE id = ?",
      )
      .run(Date.now(), id)
    expect(() => v.authorizeAsset(v.sessionId, id, 1, 'asset')).toThrow()
  })

  it('17. ERR-019: authorizeAsset, authorizeDrag and authorizeReveal reject hardlink aliases to .photocrow metadata and duplicate drag IDs', async () => {
    const f = track(makeFixture('link', smallPng))
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)
    const res = await engine.runSingle(f.request)
    const id = res.assetId!

    // Duplicate drag selection ID rejected at storage layer.
    expect(() => v.authorizeDrag(v.sessionId, [{ id, contentRev: 1 }, { id, contentRev: 1 }])).toThrow()

    // Create a crafted hardlink alias in YYYY/MM pointing to .photocrow/vault.json.
    const aliasRel = '2026/01/alias.png'
    const aliasAbs = join(f.root, aliasRel)
    mkdirSync(dirname(aliasAbs), { recursive: true })
    linkSync(join(f.root, '.photocrow', 'vault.json'), aliasAbs)
    const aliasSt = lstatSync(aliasAbs, { bigint: true })
    const aliasId = uuid7()
    const now = Date.now()
    v.db.prepare(`
      INSERT INTO assets(
        id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
        file_size, file_mtime_ms, file_identity, width, height, sha256,
        added_at, created_at, modified_at, extra_json
      ) VALUES (?, ?, ?, ?, 'alias.png', 'png', 'image', 'image/png', ?, ?, ?, 1, 1, ?, ?, ?, ?, '{}')
    `).run(
      aliasId, aliasRel, aliasRel, pathKey(aliasRel),
      Number(aliasSt.size), Number(aliasSt.mtimeMs), `${aliasSt.dev}:${aliasSt.ino}`,
      sha256(readFileSync(aliasAbs)), now, now, now,
    )

    expect(() => v.authorizeAsset(v.sessionId, aliasId, 1, 'asset')).toThrow()
    expect(() => v.authorizeAsset(v.sessionId, aliasId, 1, 'original')).toThrow()
    expect(() => v.authorizeReveal(v.sessionId, aliasId)).toThrow()
    expect(() => v.authorizeDrag(v.sessionId, [{ id: aliasId, contentRev: 1 }])).toThrow()
  })

  it('ADR-20: enriched listDuplicates, renderDuplicatePreview (PNG, EXIF JPEG, SVG, video), tamper/stale/match metadata and copy safety', async () => {
    const box = (type: string, payload: Buffer): Buffer => {
      const header = Buffer.alloc(8)
      header.writeUInt32BE(8 + payload.length, 0)
      header.write(type, 4, 'ascii')
      return Buffer.concat([header, payload])
    }
    const ftypPayload = Buffer.alloc(12)
    ftypPayload.write('isom', 0, 'ascii')
    ftypPayload.writeUInt32BE(0x200, 4)
    ftypPayload.write('isom', 8, 'ascii')
    const hdlrPayload = Buffer.alloc(16)
    hdlrPayload.write('vide', 8, 'ascii')
    const minimalMp4 = Buffer.concat([
      box('ftyp', ftypPayload),
      box('mdat', Buffer.from('0123456789abcdef')),
      box('moov', box('hdlr', hdlrPayload)),
    ])
    const staticSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48" viewBox="0 0 64 48"><rect x="4" y="4" width="56" height="40" fill="#22aa88"/></svg>',
    )

    const f = track(makeFixture('copy', smallPng))
    const v = f.open('copy')
    const folder = v.createFolder({ name: 'ExistingFolder' })
    const tag = v.createTag('ExistingTag')

    const pngSrc = f.sourcePath
    const jpegSrc = join(f.externalDir, 'exif.jpg')
    const svgSrc = join(f.externalDir, 'shape.svg')
    const mp4Src = join(f.externalDir, 'clip.mp4')
    writeFileSync(jpegSrc, rotatedJpeg)
    writeFileSync(svgSrc, staticSvg)
    writeFileSync(mp4Src, minimalMp4)

    // Initial imports
    const first = await v.importFiles([pngSrc, jpegSrc, svgSrc, mp4Src])
    expect(first.imported).toBe(4)
    const [pngId, jpegId, svgId, mp4Id] = first.items.map(i => i.assetId!)
    v.setAssetsFolder([pngId], folder.id, true)
    v.setAssetsTag([pngId], tag.id, true)
    v.addAssetSource(pngId, { url: 'https://example.test/existing-png' })
    const existingDetailBefore = v.getAssetDetail(pngId)!
    const existingBytesBefore = readFileSync(join(f.root, existingDetailBefore.relPath))

    // Import duplicates (all four hit DUPLICATE_SHA256)
    const dupsBatch = await v.importFiles([pngSrc, jpegSrc, svgSrc, mp4Src])
    expect(dupsBatch.attention).toBe(4)
    const [dupPngOp, dupJpegOp, dupSvgOp, dupMp4Op] = dupsBatch.items.map(i => i.opId)

    const dupList = v.listDuplicates()
    expect(dupList).toHaveLength(4)

    // No external filesystem path leaks anywhere in listDuplicates()
    const serialized = JSON.stringify(dupList)
    expect(serialized).not.toContain(JSON.stringify(f.externalDir).slice(1, -1))
    expect(serialized).not.toContain(JSON.stringify(f.dir).slice(1, -1))

    const byOp = new Map(dupList.map(d => [d.opId, d]))
    const pngDup = byOp.get(dupPngOp)!
    expect(pngDup).toMatchObject({
      opId: dupPngOp,
      sha256: sha256(smallPng),
      fileSize: smallPng.length,
      mediaKind: 'image',
      mimeType: 'image/png',
      width: 32,
      height: 24,
      previewAvailable: true,
    })
    expect(pngDup).not.toHaveProperty('previewReason')
    expect(pngDup).not.toHaveProperty('treePath')
    expect(pngDup.matches).toMatchObject([{
      id: pngId,
      contentRev: 1,
      mediaKind: 'image',
      mimeType: 'image/png',
      width: 32,
      height: 24,
      fileSize: smallPng.length,
      status: 'ok',
      available: true,
      isTrashed: false,
    }])

    const jpegDup = byOp.get(dupJpegOp)!
    expect(jpegDup).toMatchObject({
      mediaKind: 'image',
      mimeType: 'image/jpeg',
      width: 40,
      height: 80, // orientation 6 swaps 80x40 -> 40x80
      previewAvailable: true,
    })

    const svgDup = byOp.get(dupSvgOp)!
    expect(svgDup).toMatchObject({
      mediaKind: 'image',
      mimeType: 'image/svg+xml',
      previewAvailable: true,
    })

    const mp4Dup = byOp.get(dupMp4Op)!
    expect(mp4Dup).toMatchObject({
      mediaKind: 'video',
      mimeType: 'video/mp4',
      previewAvailable: false,
      previewReason: 'VIDEO_NO_PREVIEW',
    })

    // Ensure .photocrow/thumbs has 0 files written by renderDuplicatePreview
    const countThumbFiles = () => {
      const thumbsDir = join(f.root, '.photocrow', 'thumbs')
      if (!existsSync(thumbsDir)) return 0
      return readdirSync(thumbsDir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).length
    }
    expect(countThumbFiles()).toBe(0)

    const isWebpMagic = (bytes: Uint8Array) =>
      bytes.byteLength >= 12 &&
      Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' &&
      Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP'

    // PNG preview
    const pngPreview = await v.renderDuplicatePreview(v.sessionId, dupPngOp)
    expect(pngPreview.ok).toBe(true)
    if (pngPreview.ok) {
      expect(pngPreview.mime).toBe('image/webp')
      expect(pngPreview.sha256).toBe(sha256(smallPng))
      expect(isWebpMagic(pngPreview.bytes)).toBe(true)
      const meta = await sharp(Buffer.from(pngPreview.bytes)).metadata()
      expect(meta.format).toBe('webp')
      expect(meta.width).toBe(32)
      expect(meta.height).toBe(24)
    }

    // EXIF JPEG preview preserves auto-orientation (40x80)
    const jpegPreview = await v.renderDuplicatePreview(v.sessionId, dupJpegOp)
    expect(jpegPreview.ok).toBe(true)
    if (jpegPreview.ok) {
      expect(isWebpMagic(jpegPreview.bytes)).toBe(true)
      const meta = await sharp(Buffer.from(jpegPreview.bytes)).metadata()
      expect(meta.format).toBe('webp')
      expect(meta.width).toBe(40)
      expect(meta.height).toBe(80)
    }

    // Valid static SVG preview renders as WebP
    const svgPreview = await v.renderDuplicatePreview(v.sessionId, dupSvgOp)
    expect(svgPreview.ok).toBe(true)
    if (svgPreview.ok) {
      expect(isWebpMagic(svgPreview.bytes)).toBe(true)
      const meta = await sharp(Buffer.from(svgPreview.bytes)).metadata()
      expect(meta.format).toBe('webp')
    }

    // Still 0 files written in .photocrow/thumbs/
    expect(countThumbFiles()).toBe(0)

    // Video returns VIDEO_NO_PREVIEW
    expect(await v.renderDuplicatePreview(v.sessionId, dupMp4Op)).toEqual({
      ok: false,
      kind: 'duplicate-preview',
      opId: dupMp4Op,
      reason: 'VIDEO_NO_PREVIEW',
    })

    // Wrong session -> STALE
    expect(await v.renderDuplicatePreview(randomUUID(), dupPngOp)).toEqual({
      ok: false,
      kind: 'duplicate-preview',
      opId: dupPngOp,
      reason: 'STALE',
    })

    // No external path leak in error/success payloads
    expect(JSON.stringify(pngPreview)).not.toContain(JSON.stringify(f.dir).slice(1, -1))

    // Trashed and missing match metadata
    v.trashAssets([jpegId])
    v.db.prepare("UPDATE assets SET status = 'missing' WHERE id = ?").run(svgId)
    const refreshed = new Map(v.listDuplicates().map(d => [d.opId, d]))
    expect(refreshed.get(dupJpegOp)!.matches[0]).toMatchObject({
      id: jpegId,
      isTrashed: true,
      available: false,
      status: 'ok',
    })
    expect(refreshed.get(dupSvgOp)!.matches[0]).toMatchObject({
      id: svgId,
      isTrashed: false,
      available: false,
      status: 'missing',
    })

    // Tampered staging file (same size, flipped byte) -> FILE_UNAVAILABLE
    const svgStage = join(f.root, '.photocrow', 'staging', dupSvgOp, 'part')
    const tampered = Buffer.from(staticSvg)
    tampered[0] ^= 0x01
    writeFileSync(svgStage, tampered)
    expect(await v.renderDuplicatePreview(v.sessionId, dupSvgOp)).toEqual({
      ok: false,
      kind: 'duplicate-preview',
      opId: dupSvgOp,
      reason: 'FILE_UNAVAILABLE',
    })

    // Deleted staging file -> FILE_UNAVAILABLE in both listDuplicates and renderDuplicatePreview
    const jpegStage = join(f.root, '.photocrow', 'staging', dupJpegOp, 'part')
    unlinkSync(jpegStage)
    const afterDelete = new Map(v.listDuplicates().map(d => [d.opId, d]))
    expect(afterDelete.get(dupJpegOp)).toMatchObject({
      previewAvailable: false,
      previewReason: 'FILE_UNAVAILABLE',
    })
    expect(await v.renderDuplicatePreview(v.sessionId, dupJpegOp)).toEqual({
      ok: false,
      kind: 'duplicate-preview',
      opId: dupJpegOp,
      reason: 'FILE_UNAVAILABLE',
    })

    // Copy action leaves existing card bytes & links intact, and resolved op becomes STALE
    const copied = v.resolveDuplicate({ opId: dupPngOp, action: 'copy' })
    expect(copied.outcome).toBe('imported')
    expect(copied.assetId).not.toBe(pngId)
    expect(await v.renderDuplicatePreview(v.sessionId, dupPngOp)).toEqual({
      ok: false,
      kind: 'duplicate-preview',
      opId: dupPngOp,
      reason: 'STALE',
    })
    const existingDetailAfter = v.getAssetDetail(pngId)!
    expect(existingDetailAfter.folderIds).toEqual([folder.id])
    expect(existingDetailAfter.tags.map(t => t.id)).toEqual([tag.id])
    expect(existingDetailAfter.sources.map(s => s.url)).toEqual(['https://example.test/existing-png'])
    expect(readFileSync(join(f.root, existingDetailAfter.relPath))).toEqual(existingBytesBefore)
    expect(v.getAssetDetail(mp4Id)?.mediaKind).toBe('video')
  })

  it('C2 / ADR-21 / ERR-080: preserve fingerprints and separate a missing target from the incoming branch', async () => {
    const f = track(makeFixture('copy', smallPng, 'drop-fp.png'))
    const v = f.open()
    const engine = createImportEngine(f.root, v.db)

    // Pre-052 fingerprint without targetFolderId stays bit-for-bit identical
    const legacyOpId = uuid7()
    const legacyBatch = uuid7()
    const legacyMonth = '2026/12'
    const legacyRes = await engine.runBatch(
      legacyBatch,
      [{ opId: legacyOpId, sourcePath: f.sourcePath, sourceName: 'drop-fp.png' }],
      { method: 'copy', month: legacyMonth },
    )
    expect(legacyRes.imported).toBe(1)
    const legacyRow = v.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(legacyOpId) as string
    const expectedLegacyFp = sha256(Buffer.from(JSON.stringify([legacyOpId, f.sourcePath, 'drop-fp.png', legacyMonth, 'copy'])))
    expect(JSON.parse(legacyRow).fingerprint).toBe(expectedLegacyFp)

    // targetFolderId validation in decodeImportPayload
    const badRow = v.db.prepare('SELECT * FROM file_ops WHERE op_id = ?').get(legacyOpId) as Record<string, unknown>
    expect(() => decodeImportPayload({
      ...(badRow as Parameters<typeof decodeImportPayload>[0]),
      payload_json: JSON.stringify({ ...JSON.parse(legacyRow), targetFolderId: 'not-a-uuid' }),
    })).toThrow('Invalid import payload fields')
    expect(() => decodeImportPayload({
      ...(badRow as Parameters<typeof decodeImportPayload>[0]),
      payload_json: JSON.stringify({ ...JSON.parse(legacyRow), sourceKind: 'clipboard', targetFolderId: uuid7() }),
    })).toThrow('Invalid import payload fields')

    // targetFolderId + treePath changes fingerprint, shows combined virtual path in listDuplicates & history,
    // and falls back cleanly to Inbox without recreating folder if deleted before copy (ERR-055).
    const rootFolder = v.createFolder({ name: 'Root' })
    const subFolder = v.createFolder({ name: 'Sub', parentId: rootFolder.id })
    const walkedDir = join(f.dir, 'walked-drop')
    const walkedSub = join(walkedDir, 'Inner')
    mkdirSync(walkedSub, { recursive: true })
    writeFileSync(join(walkedSub, 'drop-fp.png'), smallPng)
    const [walkedSrc] = (await walkExternalFolder(f.root, walkedDir)).sources
    const dupOpId = walkedSrc.opId
    const dupBatchId = uuid7()
    const dupTree = walkedSrc.treePath
    const dupRes = await engine.runBatch(
      dupBatchId,
      [{ ...walkedSrc, targetFolderId: subFolder.id }],
      { method: 'copy', month: legacyMonth },
    )
    expect(dupRes.attention).toBe(1)
    const dupRow = v.db.prepare('SELECT payload_json FROM file_ops WHERE op_id = ?').pluck().get(dupOpId) as string
    const expectedDropFp = sha256(
      Buffer.from(JSON.stringify([dupOpId, walkedSrc.sourcePath, walkedSrc.sourceName, legacyMonth, 'copy', dupTree, { targetFolderId: subFolder.id }])),
    )
    expect(JSON.parse(dupRow).fingerprint).toBe(expectedDropFp)
    expect(v.listDuplicates().find(d => d.opId === dupOpId)?.treePath).toEqual(['Root', 'Sub', 'walked-drop', 'Inner'])
    expect(v.getImportBatchItems(dupBatchId)[0].treePath).toEqual(['Root', 'Sub', 'walked-drop', 'Inner'])

    // Delete targetFolderId before resolving duplicate -> falls back cleanly to Inbox without creating orphan 'Dropped' root branch
    v.deleteFolder(subFolder.id)
    v.createFolder({ name: 'Sub', parentId: rootFolder.id })
    const missing = { sourceBranch: ['walked-drop', 'Inner'] }
    const pending = v.listDuplicates().find(d => d.opId === dupOpId)!
    expect(pending).not.toHaveProperty('treePath')
    expect(pending.missingTarget).toEqual(missing)
    expect(v.getImportBatchItems(dupBatchId)[0]).toMatchObject({ missingTarget: missing })
    expect(v.getImportBatchItems(dupBatchId)[0]).not.toHaveProperty('treePath')
    const foldersBefore = v.getTaxonomy().folders.map(fl => fl.name)
    const resolved = v.resolveDuplicate({ opId: dupOpId, action: 'copy' })
    expect(resolved.outcome).toBe('imported')
    expect(v.getAssetDetail(resolved.assetId!)!.folderIds).toEqual([])
    expect(v.getTaxonomy().folders.map(fl => fl.name)).toEqual(foldersBefore)
    const saved = v.getImportBatchItems(dupBatchId)[0]
    expect(saved).not.toHaveProperty('treePath')
    expect(saved).toMatchObject({ missingTarget: missing, inInbox: true, assetId: resolved.assetId })
    v.setAssetsReviewed([resolved.assetId!], true)
    expect(v.getImportBatchItems(dupBatchId)[0].inInbox).not.toBe(true)
  })
})
