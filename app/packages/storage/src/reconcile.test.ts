import { createHash } from 'node:crypto'
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsMockState = vi.hoisted(() => ({
  blockedDirs: new Set<string>(),
  lostVolume: '',
}))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      const target = String(args[0])
      if (target === fsMockState.lostVolume) throw Object.assign(new Error('Drive unavailable'), { code: 'EIO' })
      if (fsMockState.blockedDirs.has(target)) {
        const err = Object.assign(new Error(`EACCES: permission denied, scandir '${target}'`), {
          code: 'EACCES',
        })
        throw err
      }
      return actual.readdirSync(...args)
    }) as typeof actual.readdirSync,
  }
})

import { openCatalog } from './catalog'
import { fileIdentity, uuid7 } from './files'
import { searchFold, syncAssetFts, verifyFtsConsistency } from './fts'
import { probeImage } from './media-probe'
import * as mediaProbe from './media-probe'
import { acquire } from './ownership'
import { pathKey } from './path'
import { type ReconcileEngine, createReconcileEngine } from './reconcile'

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeTextChunk(keyword: string, text: string): Buffer {
  const type = Buffer.from('tEXt', 'ascii')
  const data = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([type, data])), 0)
  return Buffer.concat([len, type, data, crcBuf])
}

function insertTextBeforeIend(png: Buffer, keyword: string, text: string): Buffer {
  const iendOffset = png.length - 12
  const chunk = makeTextChunk(keyword, text)
  return Buffer.concat([png.subarray(0, iendOffset), chunk, png.subarray(iendOffset)])
}

async function makeDistinctSameSizePngs(
  colors: Array<{ r: number; g: number; b: number }>,
  width = 12,
  height = 12,
): Promise<Buffer[]> {
  const raw = await Promise.all(
    colors.map(c =>
      sharp({ create: { width, height, channels: 4, background: { ...c, alpha: 1 } } })
        .png()
        .toBuffer(),
    ),
  )
  const maxLen = Math.max(...raw.map(b => b.length))
  // Add enough room so every PNG can receive a valid tEXt chunk of exact length.
  const targetLen = maxLen + 32
  return raw.map((buf, idx) => {
    const needed = targetLen - buf.length
    if (needed === 0) return buf
    // tEXt chunk overhead = 4 (len) + 4 (type) + 1 (keyword 'k') + 1 (null) + 4 (crc) = 14 bytes
    const textLen = needed - 14
    if (textLen < 0) throw new Error('Target PNG padding too small')
    const out = insertTextBeforeIend(buf, 'k', String(idx).padStart(textLen, 'x').slice(0, textLen))
    if (out.length !== targetLen) throw new Error(`Expected ${targetLen}, got ${out.length}`)
    return out
  })
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function writeFileExact(root: string, rel: string, data: Buffer, mtimeMs?: number): string {
  const abs = join(root, ...rel.split('/'))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, data)
  if (mtimeMs !== undefined) {
    const d = new Date(mtimeMs)
    utimesSync(abs, d, d)
  }
  return abs
}

function overwriteInPlaceSameStat(absPath: string, data: Buffer, mtimeMs: number): void {
  const fd = openSync(absPath, 'r+')
  try {
    let written = 0
    while (written < data.length) {
      written += writeSync(fd, data, written, data.length - written, written)
    }
  } finally {
    closeSync(fd)
  }
  const d = new Date(mtimeMs)
  utimesSync(absPath, d, d)
}

function expectCode(err: unknown, code: string): void {
  expect(err).toBeInstanceOf(Error)
  expect((err as { code?: string }).code).toBe(code)
}

describe.runIf(process.platform === 'win32')('reconcile engine (v0.0.4)', () => {
  let temp: string
  let root: string
  let vaultId: string
  let db: Database.Database
  let releaseLock: () => void
  let modifiedEvents: Array<{ id: string; rev: number }>
  let engine: ReconcileEngine

  beforeEach(() => {
    fsMockState.blockedDirs.clear()
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-rec-'))
    root = join(temp, 'Vault')
    mkdirSync(join(root, '.photocrow'), { recursive: true })
    vaultId = uuid7()
    writeFileSync(
      join(root, '.photocrow', 'vault.json'),
      JSON.stringify({ vaultId, name: 'Test', createdAt: Date.now(), formatVersion: 1 }),
    )
    releaseLock = acquire(root, true)
    db = openCatalog(root, vaultId, () => {})
    modifiedEvents = []
    engine = createReconcileEngine(root, db, {
      onModifiedAsset: (id, rev) => modifiedEvents.push({ id, rev }),
    })
  })

  afterEach(() => {
    fsMockState.blockedDirs.clear()
    db.close()
    releaseLock()
    rmSync(temp, { recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  async function seedAsset(
    rel: string,
    data: Buffer,
    opts?: {
      mtimeMs?: number
      status?: 'ok' | 'missing'
      title?: string
      notes?: string
      tag?: string
      folder?: string
      sourceUrl?: string
      isTrashed?: boolean
      fileIdentityOverride?: string | null
    },
  ): Promise<{ id: string; docid: number; abs: string; sha256: string }> {
    const abs = join(root, ...rel.split('/'))
    mkdirSync(dirname(abs), { recursive: true })
    const mtimeMs = opts?.mtimeMs ?? Date.UTC(2026, 0, 15, 12, 0, 0)
    writeFileSync(abs, data)
    const d = new Date(mtimeMs)
    utimesSync(abs, d, d)
    const st = statSync(abs, { bigint: true })
    const probe = await probeImage(abs)
    const sha = sha256Hex(data)
    const id = uuid7()
    const now = Date.now()
    const relNormalized = rel.normalize('NFC')
    const fileName = relNormalized.split('/').pop()!
    const isTrashed = opts?.isTrashed ? 1 : 0
    const trashSnapshot = isTrashed
      ? JSON.stringify({ relPath: relNormalized, contentRev: 1, fileIdentity: fileIdentity(st) })
      : null
    const identity = opts?.fileIdentityOverride === undefined ? fileIdentity(st) : opts.fileIdentityOverride

    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO assets (
          id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
          file_size, file_mtime_ms, file_identity, width, height, sha256,
          content_rev, status, title, author, notes, rating, reviewed_at,
          is_trashed, trashed_at, trash_sha256, trash_snapshot_json,
          added_at, created_at, modified_at, extra_json
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          1, ?, ?, '', ?, 3, ?,
          ?, ?, ?, ?,
          ?, ?, ?, '{}'
        )`,
      )
      .run(
        id,
        relNormalized,
        rel,
        pathKey(rel),
        fileName,
        probe.ext,
        probe.mediaKind,
        probe.mimeType,
        data.length,
        Number(st.mtimeMs),
        identity,
        probe.width,
        probe.height,
        sha,
        opts?.status ?? 'ok',
        opts?.title ?? '',
        opts?.notes ?? '',
        now,
        isTrashed,
        isTrashed ? now : null,
        isTrashed ? sha : null,
        trashSnapshot,
        now,
        now,
        now,
      )
    const docid = Number(lastInsertRowid)

    if (opts?.tag) {
      const tagId = uuid7()
      db.prepare('INSERT INTO tags (id, name, name_norm, created_at) VALUES (?, ?, ?, ?)').run(
        tagId,
        opts.tag,
        pathKey(opts.tag),
        now,
      )
      db.prepare('INSERT INTO asset_tags (asset_id, tag_id, source) VALUES (?, ?, ?)').run(id, tagId, 'user')
    }
    if (opts?.folder) {
      const folderId = uuid7()
      db.prepare('INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)').run(folderId, opts.folder, now)
      db.prepare('INSERT INTO asset_folders (asset_id, folder_id, added_at) VALUES (?, ?, ?)').run(id, folderId, now)
    }
    if (opts?.sourceUrl) {
      db.prepare(
        'INSERT INTO asset_sources (id, asset_id, url, domain, is_primary, added_at) VALUES (?, ?, ?, ?, 1, ?)',
      ).run(uuid7(), id, opts.sourceUrl, 'example.com', now)
    }

    syncAssetFts(db, [docid])
    return { id, docid, abs, sha256: sha }
  }

  function getAssetRow(id: string) {
    return db
      .prepare<
        [string],
        {
          id: string
          docid: number
          rel_path: string
          rel_path_raw: string
          rel_path_ci: string
          file_name: string
          sha256: string
          content_rev: number
          status: string
          title: string
          notes: string
          reviewed_at: number | null
          is_trashed: number
          file_size: number
          file_mtime_ms: number
          file_identity: string | null
        }
      >('SELECT id, docid, rel_path, rel_path_raw, rel_path_ci, file_name, sha256, content_rev, status, title, notes, reviewed_at, is_trashed, file_size, file_mtime_ms, file_identity FROM assets WHERE id = ?')
      .get(id)!
  }

  function countFtsMatch(query: string): number {
    return Number(
      db.prepare<[string], number>('SELECT count(*) FROM assets_fts WHERE assets_fts MATCH ?').pluck().get(query),
    )
  }

  it('FS-03: rebinds moved/renamed file and already-missing file preserving id, rev, metadata and FTS', async () => {
    const [img1, img2] = await makeDistinctSameSizePngs([
      { r: 220, g: 30, b: 30 },
      { r: 30, g: 30, b: 220 },
    ])
    const a1 = await seedAsset('2026/01/original.png', img1, {
      title: 'Crimson',
      notes: 'kept note',
      tag: 'портрет',
      folder: 'Refs',
      sourceUrl: 'https://example.com/1',
    })
    const a2 = await seedAsset('2026/01/gone.png', img2, { status: 'missing', title: 'Azure' })

    // Move a1 to new folder/name, move a2 (which was already missing) to recovered name.
    const movedAbs = join(root, '2026', '02', 'renamed_hero.png')
    mkdirSync(dirname(movedAbs), { recursive: true })
    renameSync(a1.abs, movedAbs)
    const recoveredAbs = join(root, '2026', '02', 'recovered.png')
    renameSync(a2.abs, recoveredAbs)

    const report = await engine.reconcile({ mode: 'quick' })
    expect(report.rebound).toBe(2)
    expect(report.adopted).toBe(0)
    expect(report.markedMissing).toBe(0)
    expect(report.newConflicts).toBe(0)
    expect(engine.getLastReport()).toEqual(report)

    const row1 = getAssetRow(a1.id)
    expect(row1.status).toBe('ok')
    expect(row1.rel_path).toBe('2026/02/renamed_hero.png')
    expect(row1.content_rev).toBe(1)
    expect(row1.title).toBe('Crimson')
    expect(row1.notes).toBe('kept note')
    expect(db.prepare<[string], number>('SELECT count(*) FROM asset_tags WHERE asset_id = ?').pluck().get(a1.id)).toBe(1)
    expect(db.prepare<[string], number>('SELECT count(*) FROM asset_folders WHERE asset_id = ?').pluck().get(a1.id)).toBe(1)
    expect(db.prepare<[string], number>('SELECT count(*) FROM asset_sources WHERE asset_id = ?').pluck().get(a1.id)).toBe(1)

    const row2 = getAssetRow(a2.id)
    expect(row2.status).toBe('ok')
    expect(row2.rel_path).toBe('2026/02/recovered.png')
    expect(row2.content_rev).toBe(1)

    expect(countFtsMatch('renamed_hero')).toBe(1)
    expect(countFtsMatch('original')).toBe(0)
    expect(countFtsMatch('recovered')).toBe(1)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it.each([false, true])('FS-03: resolves same size/mtime swap in one transaction (ignoreFileIdentity=%s)', async ignoreFileIdentity => {
    const [imgA, imgB] = await makeDistinctSameSizePngs([
      { r: 250, g: 10, b: 10 },
      { r: 10, g: 250, b: 10 },
    ])
    expect(imgA.length).toBe(imgB.length)
    const mtime = Date.UTC(2026, 1, 1, 10, 0, 0)
    const a = await seedAsset('2026/01/a.png', imgA, { mtimeMs: mtime, title: 'Alpha' })
    const b = await seedAsset('2026/01/b.png', imgB, { mtimeMs: mtime, title: 'Beta' })

    // Swap bytes in-place preserving dev:ino, size, and mtime.
    overwriteInPlaceSameStat(a.abs, imgB, mtime)
    overwriteInPlaceSameStat(b.abs, imgA, mtime)

    // Quick mode skips identical (path, size, mtime, identity).
    const quick = await engine.reconcile({ mode: 'quick' })
    expect(quick.swapped).toBe(0)
    expect(quick.updatedContent).toBe(0)

    // Full mode detects the swap and updates paths/FTS without bumping content_rev.
    const full = await engine.reconcile({ mode: 'full', ignoreFileIdentity })
    expect(full.swapped).toBe(2)
    expect(full.updatedContent).toBe(0)
    expect(full.adopted).toBe(0)
    expect(full.newConflicts).toBe(0)
    expect(modifiedEvents).toEqual([])

    const rowA = getAssetRow(a.id)
    const rowB = getAssetRow(b.id)
    expect(rowA.rel_path).toBe('2026/01/b.png')
    expect(rowA.sha256).toBe(a.sha256)
    expect(rowA.content_rev).toBe(1)
    expect(rowA.status).toBe('ok')
    expect(rowB.rel_path).toBe('2026/01/a.png')
    expect(rowB.sha256).toBe(b.sha256)
    expect(rowB.content_rev).toBe(1)
    expect(rowB.status).toBe('ok')
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('FS-03: resolves 3-file cycle A -> B -> C -> A preserving IDs and content_rev', async () => {
    const [imgA, imgB, imgC] = await makeDistinctSameSizePngs([
      { r: 240, g: 0, b: 0 },
      { r: 0, g: 240, b: 0 },
      { r: 0, g: 0, b: 240 },
    ])
    const mtime = Date.UTC(2026, 2, 1, 8, 0, 0)
    const a = await seedAsset('2026/01/c1.png', imgA, { mtimeMs: mtime, title: 'One' })
    const b = await seedAsset('2026/01/c2.png', imgB, { mtimeMs: mtime, title: 'Two' })
    const c = await seedAsset('2026/01/c3.png', imgC, { mtimeMs: mtime, title: 'Three' })

    // Rotate bytes: c1 gets C, c2 gets A, c3 gets B
    const tmp = join(root, '2026', '01', 'tmp_rot.png')
    renameSync(c.abs, tmp)
    renameSync(b.abs, c.abs)
    renameSync(a.abs, b.abs)
    renameSync(tmp, a.abs)

    const report = await engine.reconcile({ mode: 'full' })
    expect(report.swapped).toBe(3)
    expect(report.updatedContent).toBe(0)
    expect(report.newConflicts).toBe(0)

    expect(getAssetRow(a.id).rel_path).toBe('2026/01/c2.png')
    expect(getAssetRow(b.id).rel_path).toBe('2026/01/c3.png')
    expect(getAssetRow(c.id).rel_path).toBe('2026/01/c1.png')
    expect(getAssetRow(a.id).content_rev).toBe(1)
    expect(getAssetRow(b.id).content_rev).toBe(1)
    expect(getAssetRow(c.id).content_rev).toBe(1)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('FS-03: handles case-only rename preserving id and content_rev', async () => {
    const [img] = await makeDistinctSameSizePngs([{ r: 120, g: 120, b: 120 }])
    const a = await seedAsset('2026/01/cat.png', img, { title: 'Kitty' })
    const renamed = join(root, '2026', '01', 'Cat.PNG')
    // Windows NTFS requires intermediate name for case-only rename.
    const tmp = join(root, '2026', '01', '__case_tmp__.png')
    renameSync(a.abs, tmp)
    renameSync(tmp, renamed)

    const report = await engine.reconcile({ mode: 'quick' })
    expect(report.updatedMetadata).toBe(1)
    expect(report.rebound).toBe(0)
    expect(report.markedMissing).toBe(0)
    expect(report.adopted).toBe(0)

    const row = getAssetRow(a.id)
    expect(row.rel_path).toBe('2026/01/Cat.PNG')
    expect(row.rel_path_raw).toBe('2026/01/Cat.PNG')
    expect(row.file_name).toBe('Cat.PNG')
    expect(row.content_rev).toBe(1)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('FS-03: ambiguous 2-missing vs 1-found opens AMBIGUOUS_MOVE conflict without guessing and deduplicates', async () => {
    const [img] = await makeDistinctSameSizePngs([{ r: 80, g: 160, b: 200 }])
    const a1 = await seedAsset('2026/01/dup1.png', img, { status: 'missing', title: 'First' })
    const a2 = await seedAsset('2026/01/dup2.png', img, { status: 'missing', title: 'Second', notes: 'pick this' })
    // Remove seeded disk files so only the new candidate exists.
    rmSync(a1.abs)
    rmSync(a2.abs)
    writeFileExact(root, '2026/02/ambig.png', img)

    const r1 = await engine.reconcile({ mode: 'quick' })
    expect(r1.rebound).toBe(0)
    expect(r1.adopted).toBe(0)
    expect(r1.newConflicts).toBe(1)

    // Repeat reconcile: must not duplicate open conflict or adopt the file.
    const r2 = await engine.reconcile({ mode: 'quick' })
    expect(r2.newConflicts).toBe(0)
    expect(r2.adopted).toBe(0)

    expect(getAssetRow(a1.id).status).toBe('missing')
    expect(getAssetRow(a2.id).status).toBe('missing')
    const conflicts = engine.listOpenConflicts()
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].reason).toBe('AMBIGUOUS_MOVE')
    expect(conflicts[0].paths).toEqual(['2026/02/ambig.png'])
    expect(conflicts[0].details.candidateAssets).toContainEqual(expect.objectContaining({
      id: a2.id, relPath: '2026/01/dup2.png', title: 'Second', notes: 'pick this',
    }))
    await engine.resolveConflict(conflicts[0].id, {
      action: 'rebind', assetId: a2.id, relPath: '2026/02/ambig.png',
    })
    expect(getAssetRow(a1.id).status).toBe('missing')
    expect(getAssetRow(a2.id)).toMatchObject({ status: 'ok', notes: 'pick this' })
  })

  it('FS-04: new different file at old missing asset path keeps old missing and creates new card in Inbox', async () => {
    const [oldImg, newImg] = await makeDistinctSameSizePngs([
      { r: 200, g: 50, b: 50 },
      { r: 50, g: 200, b: 50 },
    ])
    const oldAsset = await seedAsset('2026/01/slot.png', oldImg, { status: 'missing', title: 'OldWork' })
    // Replace disk file at the same path with different bytes.
    writeFileSync(oldAsset.abs, newImg)

    const report = await engine.reconcile({ mode: 'full' })
    expect(report.adopted).toBe(1)
    expect(report.rebound).toBe(0)

    expect(getAssetRow(oldAsset.id).status).toBe('missing')
    const all = db
      .prepare<[], { id: string; status: string; sha256: string; reviewed_at: number | null }>(
        'SELECT id, status, sha256, reviewed_at FROM assets',
      )
      .all()
    expect(all).toHaveLength(2)
    const adopted = all.find(r => r.id !== oldAsset.id)!
    expect(adopted.status).toBe('ok')
    expect(adopted.sha256).toBe(sha256Hex(newImg))
    expect(adopted.reviewed_at).toBeNull()

    const adoptOp = db
      .prepare<[string], { kind: string; state: string; outcome: string; result_asset_id: string }>(
        'SELECT kind, state, outcome, result_asset_id FROM file_ops WHERE asset_id = ?',
      )
      .get(adopted.id)
    expect(adoptOp).toEqual({
      kind: 'adopt',
      state: 'done',
      outcome: 'adopted',
      result_asset_id: adopted.id,
    })
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('FS-06: EIO at the Vault root preserves all bindings and the writer lock', async () => {
    const [img] = await makeDistinctSameSizePngs([{ r: 10, g: 55, b: 210 }])
    const a = await seedAsset('a.png', img)
    const b = await seedAsset('b.png', img)
    expect(() => acquire(root, false)).toThrow()
    fsMockState.lostVolume = root
    try {
      const result = await engine.reconcile({ mode: 'full' })
      expect(result).toMatchObject({ partialScan: true, markedMissing: 0, adopted: 0, rebound: 0 })
      expect(result.unreadablePaths).toContain('.')
      expect([a, b].map(x => getAssetRow(x.id).status)).toEqual(['ok', 'ok'])
      expect(() => acquire(root, false)).toThrow()
    } finally {
      fsMockState.lostVolume = ''
    }
  })

  it('FS-06: partial scan on EACCES marks 0 assets missing, skips nested vaults, and lock rejects second owner', async () => {
    const [img] = await makeDistinctSameSizePngs([{ r: 100, g: 200, b: 100 }])
    const a = await seedAsset('2026/01/safe.png', img, { notes: 'keep me' })
    const subDir = join(root, '2026', '01')
    renameSync(a.abs, join(root, 'moved.png'))

    // Create a nested Vault that must be ignored.
    const nested = join(root, 'NestedVault')
    mkdirSync(join(nested, '.photocrow'), { recursive: true })
    writeFileExact(root, 'NestedVault/hidden.png', img)

    // Simulate EACCES reading 2026/01.
    fsMockState.blockedDirs.add(subDir)
    try {
      const report = await engine.reconcile({ mode: 'quick' })
      expect(report.partialScan).toBe(true)
      expect(report.unreadablePaths).toContain('2026/01')
      expect(report.markedMissing).toBe(0)
      expect(report.nestedVaults).toBe(1)
      expect(report.adopted).toBe(0)
      expect(getAssetRow(a.id).status).toBe('ok')
    } finally {
      fsMockState.blockedDirs.delete(subDir)
    }

    // ERR-028: the next complete scan must still recognize the move.
    expect(await engine.reconcile({ mode: 'full' })).toMatchObject({ rebound: 1, adopted: 0 })
    expect(getAssetRow(a.id)).toMatchObject({ status: 'ok', notes: 'keep me', rel_path: 'moved.png' })
    expect(db.prepare('SELECT count(*) FROM assets').pluck().get()).toBe(1)

    // Ownership lock rejects a second writer while Vault is open.
    expect(() => acquire(root, false)).toThrow()
  })

  it('FS-08: adopts Cyrillic, skips symlinks, system files, hardlink aliases to .photocrow, reserves and conflict paths', async () => {
    const [img] = await makeDistinctSameSizePngs([{ r: 40, g: 90, b: 200 }])
    writeFileExact(root, '2026/01/Этюд_№1.png', img)
    writeFileExact(root, '2026/01/Thumbs.db', img)
    writeFileExact(root, '2026/01/desktop.ini', img)
    writeFileExact(root, '2026/01/.DS_Store', img)

    // Hardlink aliases to protected .photocrow files must never be adopted.
    linkSync(join(root, '.photocrow', 'vault.json'), join(root, '2026', '01', 'vault_alias.png'))
    linkSync(join(root, '.photocrow', 'library.db'), join(root, '2026', '01', 'db_alias.png'))

    // Reserved file_ops path must not be adopted.
    writeFileExact(root, '2026/01/reserved.png', img)
    const now = Date.now()
    db.prepare(
      `INSERT INTO file_ops (op_id, kind, asset_id, state, target_path_ci, payload_json, created_at, updated_at)
       VALUES (?, 'import', ?, 'staged', ?, '{}', ?, ?)`,
    ).run(uuid7(), uuid7(), pathKey('2026/01/reserved.png'), now, now)

    // Open conflict path must not be adopted.
    writeFileExact(root, '2026/01/conflicted.png', img)
    db.prepare(
      `INSERT INTO fs_conflicts (id, reason, candidates_json, detected_at, resolved_at)
       VALUES (?, 'PATH_COLLISION', ?, ?, NULL)`,
    ).run(uuid7(), JSON.stringify({ paths: ['2026/01/conflicted.png'] }), now)

    // Symlink (junction) pointing to an external directory must be skipped.
    const extDir = join(temp, 'External')
    mkdirSync(extDir, { recursive: true })
    writeFileSync(join(extDir, 'ext.png'), img)
    symlinkSync(extDir, join(root, '2026', 'ext_link'), 'junction')

    const report = await engine.reconcile({ mode: 'quick' })
    expect(report.adopted).toBe(1)
    expect(report.skippedSymlinks).toBeGreaterThanOrEqual(1)

    const adopted = db.prepare<[], { file_name: string }>('SELECT file_name FROM assets').all()
    expect(adopted.map(r => r.file_name)).toEqual(['Этюд_№1.png'])
    expect(countFtsMatch(searchFold('Этюд_№1'))).toBe(1)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('FS-09: quick skips same size/mtime/identity edit; full detects & bumps rev; changed identity & trashed open conflicts', async () => {
    const [img1, img2, img3] = await makeDistinctSameSizePngs([
      { r: 10, g: 10, b: 10 },
      { r: 240, g: 240, b: 10 },
      { r: 180, g: 20, b: 180 },
    ])
    const mtime = Date.UTC(2026, 3, 1, 9, 0, 0)
    const live = await seedAsset('2026/01/live.png', img1, { mtimeMs: mtime, tag: 'sketch' })
    const replaced = await seedAsset('2026/01/replaced.png', img1, { mtimeMs: mtime, fileIdentityOverride: '999:888' })
    const trashed = await seedAsset('2026/01/trashed.png', img1, { mtimeMs: mtime, isTrashed: true })

    // Overwrite live in-place (same size, mtime, and file_identity).
    overwriteInPlaceSameStat(live.abs, img2, mtime)
    // Modify replaced (different file_identity than DB).
    overwriteInPlaceSameStat(replaced.abs, img2, mtime)
    // Modify trashed in-place.
    overwriteInPlaceSameStat(trashed.abs, img3, mtime)

    // Quick skips live (same size/mtime/identity), but catches replaced (identity mismatch).
    const quick = await engine.reconcile({ mode: 'quick' })
    expect(quick.updatedContent).toBe(0)
    expect(getAssetRow(live.id).content_rev).toBe(1)
    expect(quick.newConflicts).toBe(1)

    // Full detects live in-place edit -> bumps content_rev, fires callback, preserves tag.
    // Also detects trashed file change -> TRASHED_FILE_CHANGED conflict.
    const full = await engine.reconcile({ mode: 'full' })
    expect(full.updatedContent).toBe(1)
    expect(getAssetRow(live.id).content_rev).toBe(2)
    expect(getAssetRow(live.id).sha256).toBe(sha256Hex(img2))
    expect(modifiedEvents).toEqual([{ id: live.id, rev: 2 }])
    expect(db.prepare<[string], number>('SELECT count(*) FROM asset_tags WHERE asset_id = ?').pluck().get(live.id)).toBe(1)

    const conflicts = engine.listOpenConflicts()
    expect(conflicts.map(c => c.reason).sort()).toEqual(['EXTERNAL_REPLACE', 'TRASHED_FILE_CHANGED'])
    expect(getAssetRow(replaced.id).sha256).toBe(sha256Hex(img1))
    expect(getAssetRow(trashed.id).sha256).toBe(sha256Hex(img1))
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('resolveConflict handles rebind, adopt_separate, new_version, separate_asset, detach_and_adopt, dismiss and rejects stale', async () => {
    const [img1, img2] = await makeDistinctSameSizePngs([
      { r: 210, g: 70, b: 20 },
      { r: 20, g: 170, b: 210 },
    ])

    // 1. AMBIGUOUS_MOVE -> rebind
    const m1 = await seedAsset('2026/01/m1.png', img1, { status: 'missing' })
    const m2 = await seedAsset('2026/01/m2.png', img1, { status: 'missing' })
    rmSync(m1.abs)
    rmSync(m2.abs)
    writeFileExact(root, '2026/02/choice.png', img1)
    await engine.reconcile({ mode: 'quick' })
    const ambig = engine.listOpenConflicts().find(c => c.reason === 'AMBIGUOUS_MOVE')!
    await engine.resolveConflict(ambig.id, { action: 'rebind', assetId: m2.id, relPath: '2026/02/choice.png' })
    expect(getAssetRow(m2.id).status).toBe('ok')
    expect(getAssetRow(m1.id).status).toBe('missing')
    // Re-resolving must throw CONFLICT_STALE.
    await expect(engine.resolveConflict(ambig.id, { action: 'dismiss' })).rejects.toSatisfy(err => {
      expectCode(err, 'CONFLICT_STALE')
      return true
    })

    // 2. EXTERNAL_REPLACE -> new_version
    const rAsset = await seedAsset('2026/01/ext_ver.png', img1, { fileIdentityOverride: '1:2', notes: 'v1' })
    overwriteInPlaceSameStat(rAsset.abs, img2, Date.UTC(2026, 4, 1))
    await engine.reconcile({ mode: 'full' })
    const extConflict = engine.listOpenConflicts().find(c => c.reason === 'EXTERNAL_REPLACE')!
    await expect(engine.resolveConflict(extConflict.id, {
      action: 'adopt_file', relPath: '2026/01/ext_ver.png',
    })).rejects.toMatchObject({ code: 'CONFLICT_STALE' })
    await engine.resolveConflict(extConflict.id, {
      action: 'new_version',
      assetId: rAsset.id,
      relPath: '2026/01/ext_ver.png',
    })
    expect(getAssetRow(rAsset.id).content_rev).toBe(2)
    expect(getAssetRow(rAsset.id).notes).toBe('v1')
    expect(getAssetRow(rAsset.id).sha256).toBe(sha256Hex(img2))
    expect(modifiedEvents.some(e => e.id === rAsset.id && e.rev === 2)).toBe(true)

    // 3. EXTERNAL_REPLACE -> separate_asset
    const sAsset = await seedAsset('2026/01/ext_sep.png', img1, { fileIdentityOverride: '3:4', notes: 'old' })
    overwriteInPlaceSameStat(sAsset.abs, img2, Date.UTC(2026, 4, 2))
    await engine.reconcile({ mode: 'full' })
    const sepConflict = engine.listOpenConflicts().find(c => c.reason === 'EXTERNAL_REPLACE')!
    await engine.resolveConflict(sepConflict.id, {
      action: 'separate_asset',
      assetId: sAsset.id,
      relPath: '2026/01/ext_sep.png',
    })
    expect(getAssetRow(sAsset.id).status).toBe('missing')
    expect(getAssetRow(sAsset.id).notes).toBe('old')
    const sepNew = db
      .prepare<[], { id: string }>("SELECT id FROM assets WHERE rel_path_ci = '2026/01/ext_sep.png' AND status = 'ok'")
      .get()
    expect(sepNew).toBeTruthy()
    expect(sepNew!.id).not.toBe(sAsset.id)
    expect(modifiedEvents).toContainEqual({ id: sepNew!.id, rev: 1 })

    // 4. TRASHED_FILE_CHANGED -> detach_and_adopt
    const tAsset = await seedAsset('2026/01/trash_det.png', img1, { isTrashed: true })
    overwriteInPlaceSameStat(tAsset.abs, img2, Date.UTC(2026, 4, 3))
    await engine.reconcile({ mode: 'full' })
    const trConflict = engine.listOpenConflicts().find(c => c.reason === 'TRASHED_FILE_CHANGED')!
    await engine.resolveConflict(trConflict.id, {
      action: 'detach_and_adopt',
      relPath: '2026/01/trash_det.png',
    })
    expect(getAssetRow(tAsset.id).status).toBe('missing')
    const adoptedTr = db
      .prepare<[], { id: string }>("SELECT id FROM assets WHERE rel_path_ci = '2026/01/trash_det.png' AND status = 'ok'")
      .get()
    expect(adoptedTr).toBeTruthy()
    expect(adoptedTr!.id).not.toBe(tAsset.id)
    expect(modifiedEvents).toContainEqual({ id: adoptedTr!.id, rev: 1 })

    // 5. Stale check when file changes after conflict detection
    const stAsset = await seedAsset('2026/01/stale.png', img1, { fileIdentityOverride: '5:6' })
    overwriteInPlaceSameStat(stAsset.abs, img2, Date.UTC(2026, 4, 4))
    await engine.reconcile({ mode: 'full' })
    const staleConflict = engine.listOpenConflicts().find(c => c.reason === 'EXTERNAL_REPLACE')!
    // Change file back to img1 so actualSha256 no longer matches.
    overwriteInPlaceSameStat(stAsset.abs, img1, Date.UTC(2026, 4, 5))
    await expect(
      engine.resolveConflict(staleConflict.id, {
        action: 'new_version',
        assetId: stAsset.id,
        relPath: '2026/01/stale.png',
      }),
    ).rejects.toSatisfy(err => {
      expectCode(err, 'CONFLICT_STALE')
      return true
    })

    // Dismiss resolves cleanly.
    await engine.resolveConflict(staleConflict.id, { action: 'dismiss' })
    expect(engine.listOpenConflicts()).toHaveLength(0)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('relinkMissingAsset relinks inside vault (same SHA keeps rev, new SHA bumps rev) and rejects invalid paths', async () => {
    const [img1, img2] = await makeDistinctSameSizePngs([
      { r: 50, g: 100, b: 150 },
      { r: 150, g: 100, b: 50 },
    ])
    const a1 = await seedAsset('2026/01/lost1.png', img1, { status: 'missing', title: 'LostOne' })
    const a2 = await seedAsset('2026/01/lost2.png', img1, { status: 'missing', title: 'LostTwo' })
    rmSync(a1.abs)
    rmSync(a2.abs)

    // External file outside Vault must be rejected.
    const externalFile = join(temp, 'outside.png')
    writeFileSync(externalFile, img1)
    await expect(engine.relinkMissingAsset(a1.id, externalFile)).rejects.toSatisfy(err => {
      expectCode(err, 'FILE_UNAVAILABLE')
      return true
    })

    // File inside .photocrow must be rejected.
    const internalFile = join(root, '.photocrow', 'secret.png')
    writeFileSync(internalFile, img1)
    await expect(engine.relinkMissingAsset(a1.id, internalFile)).rejects.toSatisfy(err => {
      expectCode(err, 'FILE_UNAVAILABLE')
      return true
    })

    // Same SHA relink keeps content_rev = 1.
    const found1 = writeFileExact(root, '2026/03/found1.png', img1)
    const detail1 = await engine.relinkMissingAsset(a1.id, found1)
    expect(detail1.status).toBe('ok')
    expect(detail1.relPath).toBe('2026/03/found1.png')
    expect(detail1.contentRev).toBe(1)

    // Occupied path must be rejected.
    await expect(engine.relinkMissingAsset(a2.id, found1)).rejects.toSatisfy(err => {
      expectCode(err, 'CONFLICT_STALE')
      return true
    })

    // Different SHA relink bumps content_rev to 2 and fires callback.
    const found2 = writeFileExact(root, '2026/03/found2.png', img2)
    const detail2 = await engine.relinkMissingAsset(a2.id, found2)
    expect(detail2.status).toBe('ok')
    expect(detail2.relPath).toBe('2026/03/found2.png')
    expect(detail2.contentRev).toBe(2)
    expect(modifiedEvents).toEqual([{ id: a2.id, rev: 2 }])
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('ERR-038: two identical-byte originals in A->D, B->A, C->B chain open AMBIGUOUS_MOVE without swapping notes', async () => {
    const [red, blue] = await makeDistinctSameSizePngs([
      { r: 220, g: 30, b: 30 },
      { r: 30, g: 30, b: 220 },
    ])
    const a = await seedAsset('2026/01/a.png', red, { notes: 'note-a' })
    const b = await seedAsset('2026/01/b.png', blue, { notes: 'note-b' })
    const c = await seedAsset('2026/01/c.png', red, { notes: 'note-c' })

    renameSync(a.abs, join(root, '2026/01/d.png'))
    renameSync(b.abs, a.abs)
    renameSync(c.abs, b.abs)

    await engine.reconcile({ mode: 'full' })
    await engine.reconcile({ mode: 'full' })

    const conflicts = engine.listOpenConflicts()
    expect(conflicts.some(x => x.reason === 'AMBIGUOUS_MOVE')).toBe(true)
    const rowA = getAssetRow(a.id)
    const rowB = getAssetRow(b.id)
    const rowC = getAssetRow(c.id)
    expect(rowB.status).toBe('ok')
    expect(rowB.rel_path).toBe('2026/01/a.png')
    expect(rowB.notes).toBe('note-b')
    expect(rowA.status).toBe('missing')
    expect(rowA.notes).toBe('note-a')
    expect(rowC.status).toBe('missing')
    expect(rowC.notes).toBe('note-c')
    const conflict = conflicts.find(x => x.reason === 'AMBIGUOUS_MOVE')!
    await engine.resolveConflict(conflict.id, { action: 'rebind', assetId: c.id, relPath: '2026/01/b.png' })
    await engine.reconcile({ mode: 'full' })
    await engine.reconcile({ mode: 'quick' })
    expect(getAssetRow(a.id)).toMatchObject({ status: 'ok', rel_path: '2026/01/d.png', notes: 'note-a' })
    expect(getAssetRow(c.id)).toMatchObject({ status: 'ok', rel_path: '2026/01/b.png', notes: 'note-c' })
    expect(engine.listOpenConflicts()).toHaveLength(0)
  })

  async function stableAmbiguity() {
    await engine.reconcile({ mode: 'quick' })
    await engine.reconcile({ mode: 'full' })
    await engine.reconcile({ mode: 'full' })
    const conflicts = engine.listOpenConflicts()
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].reason).toBe('AMBIGUOUS_MOVE')
    return conflicts[0]
  }

  it('ERR-038: identical A → D, B → A requires a choice before refreshing the file ID at A', async () => {
    const [red] = await makeDistinctSameSizePngs([{ r: 200, g: 10, b: 10 }])
    const a = await seedAsset('a.png', red, { notes: 'note-a' })
    const b = await seedAsset('b.png', red, { notes: 'note-b' })
    const idA = getAssetRow(a.id).file_identity
    const idB = getAssetRow(b.id).file_identity
    expect(idA).not.toEqual(idB)
    renameSync(a.abs, join(root, 'd.png'))
    renameSync(b.abs, a.abs)
    const conflict = await stableAmbiguity()
    expect(conflict.paths).toEqual(['a.png', 'd.png'])
    expect(getAssetRow(a.id)).toMatchObject({ status: 'missing', file_identity: idA })
    expect(getAssetRow(b.id)).toMatchObject({ status: 'missing', file_identity: idB })
    await engine.resolveConflict(conflict.id, { action: 'rebind', assetId: a.id, relPath: 'd.png' })
    await engine.reconcile({ mode: 'full' })
    expect(getAssetRow(a.id)).toMatchObject({ status: 'ok', rel_path: 'd.png', file_identity: idA, notes: 'note-a' })
    expect(getAssetRow(b.id)).toMatchObject({ status: 'ok', rel_path: 'a.png', file_identity: idB, notes: 'note-b' })
    expect(engine.listOpenConflicts()).toHaveLength(0)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('ERR-038: a unique same-byte replacement still refreshes metadata without changing revision', async () => {
    const [red] = await makeDistinctSameSizePngs([{ r: 200, g: 10, b: 10 }])
    const a = await seedAsset('a.png', red, { fileIdentityOverride: '1:2' })
    const report = await engine.reconcile({ mode: 'quick' })
    expect(report).toMatchObject({ updatedMetadata: 1, markedMissing: 0, newConflicts: 0, updatedContent: 0 })
    expect(getAssetRow(a.id)).toMatchObject({
      status: 'ok', content_rev: 1, file_identity: fileIdentity(statSync(a.abs, { bigint: true })),
    })
  })

  it('ERR-048: rebind to D when duplicate E and unrelated replacement at A exist', async () => {
    const [red, blue] = await makeDistinctSameSizePngs([{ r: 200, g: 10, b: 10 }, { r: 0, g: 10, b: 200 }])
    const a = await seedAsset('a.png', red, { notes: 'note-a' })
    renameSync(a.abs, join(root, 'd.png'))
    writeFileExact(root, 'e.png', red)
    writeFileExact(root, 'a.png', blue)
    const conflict = await stableAmbiguity()
    expect(getAssetRow(a.id).status).toBe('missing')
    await engine.resolveConflict(conflict.id, { action: 'rebind', assetId: a.id, relPath: 'd.png' })
    await engine.reconcile({ mode: 'full' })
    expect(getAssetRow(a.id)).toMatchObject({ status: 'ok', rel_path: 'd.png', notes: 'note-a' })
    expect(db.prepare("SELECT rel_path, notes, sha256 FROM assets WHERE status='ok' ORDER BY rel_path").all()).toEqual([
      { rel_path: 'a.png', notes: '', sha256: sha256Hex(blue) },
      { rel_path: 'd.png', notes: 'note-a', sha256: a.sha256 },
      { rel_path: 'e.png', notes: '', sha256: a.sha256 },
    ])
    expect(engine.listOpenConflicts()).toHaveLength(0)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('ERR-048: rebind A to displaced C path keeps C and identical B as missing cards', async () => {
    const [red, blue] = await makeDistinctSameSizePngs([{ r: 200, g: 10, b: 10 }, { r: 0, g: 10, b: 200 }])
    const a = await seedAsset('a.png', red, { notes: 'note-a' })
    const b = await seedAsset('b.png', red, { notes: 'note-b' })
    const c = await seedAsset('c.png', blue, { notes: 'note-c' })
    renameSync(c.abs, join(temp, 'c.png'))
    renameSync(b.abs, join(temp, 'b.png'))
    renameSync(a.abs, c.abs)
    const conflict = await stableAmbiguity()
    await engine.resolveConflict(conflict.id, { action: 'rebind', assetId: a.id, relPath: 'c.png' })
    await engine.reconcile({ mode: 'full' })
    expect(getAssetRow(a.id)).toMatchObject({ status: 'ok', rel_path: 'c.png', notes: 'note-a', sha256: a.sha256 })
    expect(getAssetRow(b.id)).toMatchObject({ status: 'missing', notes: 'note-b', sha256: b.sha256 })
    expect(getAssetRow(c.id)).toMatchObject({ status: 'missing', notes: 'note-c', sha256: c.sha256 })
    expect(engine.listOpenConflicts()).toHaveLength(0)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it.each(['source', 'destination'])('ERR-048: repair 019 conflict with stale %s only after a complete scan', async side => {
    const [red, blue] = await makeDistinctSameSizePngs([{ r: 200, g: 10, b: 10 }, { r: 0, g: 10, b: 200 }])
    const a = await seedAsset('a.png', red, { notes: 'note-a' })
    const d = side === 'destination' ? await seedAsset('d.png', blue, { notes: 'note-d' }) : null
    if (d) renameSync(d.abs, join(temp, 'd.png'))
    renameSync(a.abs, join(root, 'd.png'))
    const assetIds = [a.id]
    const paths = ['d.png']
    if (d) {
      const b = await seedAsset('b.png', red)
      renameSync(b.abs, join(temp, 'b.png'))
      assetIds.push(b.id)
      db.exec("UPDATE assets SET status='missing' WHERE rel_path IN ('a.png','b.png')")
    } else {
      writeFileSync(a.abs, blue)
      writeFileExact(root, 'e.png', red)
      paths.push('e.png')
    }
    const id = uuid7()
    db.prepare("INSERT INTO fs_conflicts (id, reason, candidates_json, detected_at) VALUES (?, 'AMBIGUOUS_MOVE', ?, ?)")
      .run(id, JSON.stringify({ paths, assetIds, details: { sha256: a.sha256, candidatePaths: paths } }), Date.now())
    const sibling = join(root, 'blocked')
    mkdirSync(sibling)
    fsMockState.blockedDirs.add(sibling)
    expect(await engine.reconcile({ mode: 'quick' })).toMatchObject({ partialScan: true, markedMissing: 0 })
    expect(getAssetRow(d?.id ?? a.id).status).toBe('ok')
    fsMockState.blockedDirs.delete(sibling)
    expect(await engine.reconcile({ mode: 'quick' })).toMatchObject({ partialScan: false, markedMissing: 1 })
    await engine.resolveConflict(id, { action: 'rebind', assetId: a.id, relPath: 'd.png' })
    await engine.reconcile({ mode: 'full' })
    expect(getAssetRow(a.id)).toMatchObject({ status: 'ok', rel_path: 'd.png', notes: 'note-a' })
    if (d) expect(getAssetRow(d.id)).toMatchObject({ status: 'missing', notes: 'note-d' })
    expect(engine.listOpenConflicts()).toHaveLength(0)
    expect(verifyFtsConsistency(db).ok).toBe(true)
  })

  it('ERR-054: late EACCES in Phase C defers the following revision until a complete scan', async () => {
    const [red, blue, green] = await makeDistinctSameSizePngs([
      { r: 200, g: 10, b: 10 }, { r: 0, g: 10, b: 200 }, { r: 5, g: 220, b: 5 },
    ])
    const a = await seedAsset('a.png', red)
    const b = await seedAsset('b.png', blue)
    writeFileSync(a.abs, green)
    writeFileSync(b.abs, green)
    const probe = mediaProbe.probeImage
    const spy = vi.spyOn(mediaProbe, 'probeImage').mockImplementationOnce(async path => {
      await probe(path)
      throw Object.assign(new Error('read interrupted after probe'), { code: 'EACCES' })
    })
    try {
      const partial = await engine.reconcile({ mode: 'full' })
      expect(partial).toMatchObject({ partialScan: true, updatedContent: 0, unreadablePaths: ['a.png'] })
      expect(modifiedEvents).toEqual([])
      expect([a, b].map(x => getAssetRow(x.id).content_rev)).toEqual([1, 1])
    } finally {
      spy.mockRestore()
    }
    const complete = await engine.reconcile({ mode: 'full' })
    expect(complete).toMatchObject({ partialScan: false, updatedContent: 2 })
    expect([a, b].map(x => getAssetRow(x.id).content_rev)).toEqual([2, 2])
  })

  it('ERR-039/040: unreadable sibling defers a 3-file chain and adoption of the vacated slot', async () => {
    const [red, blue, green, black] = await makeDistinctSameSizePngs([
      { r: 200, g: 10, b: 10 }, { r: 0, g: 10, b: 200 }, { r: 5, g: 220, b: 5 }, { r: 0, g: 0, b: 0 },
    ])
    const a = await seedAsset('a.png', red)
    const b = await seedAsset('b.png', blue)
    const c = await seedAsset('c.png', green)
    const rows = () => [a, b, c].map(x => getAssetRow(x.id))
    const before = rows()
    renameSync(a.abs, join(root, 'd.png'))
    renameSync(b.abs, a.abs)
    renameSync(c.abs, b.abs)
    writeFileSync(c.abs, black)
    const sibling = join(root, 'sibling')
    mkdirSync(sibling)
    fsMockState.blockedDirs.add(sibling)
    for (const mode of ['quick', 'full'] as const) {
      expect(await engine.reconcile({ mode })).toMatchObject({ partialScan: true, adopted: 0, rebound: 0 })
      expect(rows()).toEqual(before)
    }
    fsMockState.blockedDirs.delete(sibling)
    expect(await engine.reconcile({ mode: 'full' })).toMatchObject({ partialScan: false, adopted: 1, rebound: 3 })
    expect(await engine.reconcile({ mode: 'quick' })).toMatchObject({ adopted: 0, rebound: 0 })
    expect(rows().map(x => [x.rel_path, x.content_rev])).toEqual([['d.png', 1], ['a.png', 1], ['b.png', 1]])
    expect(engine.listOpenConflicts()).toHaveLength(0)
  })

  it('ERR-039: partial scan defers Phase C in-place edits so subsequent full scan detects 2-file swap', async () => {
    const [red, blue] = await makeDistinctSameSizePngs([
      { r: 230, g: 40, b: 40 },
      { r: 40, g: 40, b: 230 },
    ])
    const a = await seedAsset('2026/01/pa.png', red, { notes: 'note-pa' })
    const b = await seedAsset('2026/01/pb.png', blue, { notes: 'note-pb' })

    const mtime = Date.UTC(2026, 5, 1, 12, 0, 0)
    overwriteInPlaceSameStat(a.abs, blue, mtime)
    overwriteInPlaceSameStat(b.abs, red, mtime)

    const sibling = join(root, 'unreadable-sibling')
    mkdirSync(sibling, { recursive: true })
    fsMockState.blockedDirs.add(sibling)
    let partial
    try {
      partial = await engine.reconcile({ mode: 'full' })
    } finally {
      fsMockState.blockedDirs.delete(sibling)
    }
    expect(partial.partialScan).toBe(true)
    expect(partial.updatedContent).toBe(0)
    expect(getAssetRow(a.id).content_rev).toBe(1)
    expect(getAssetRow(b.id).content_rev).toBe(1)

    const complete = await engine.reconcile({ mode: 'full' })
    expect(complete.partialScan).toBe(false)
    expect(complete.swapped).toBe(2)
    expect(getAssetRow(a.id).rel_path).toBe('2026/01/pb.png')
    expect(getAssetRow(a.id).content_rev).toBe(1)
    expect(getAssetRow(b.id).rel_path).toBe('2026/01/pa.png')
    expect(getAssetRow(b.id).content_rev).toBe(1)
  })

  it('ERR-040: moving A and placing new file at A old path keeps A with its note and adopts new file as 2nd card', async () => {
    const [red, blue] = await makeDistinctSameSizePngs([
      { r: 210, g: 20, b: 20 },
      { r: 20, g: 20, b: 210 },
    ])
    const a = await seedAsset('2026/01/orig.png', red, { notes: 'note-orig' })
    renameSync(a.abs, join(root, '2026/01/moved.png'))
    writeFileExact(root, '2026/01/orig.png', blue)

    await engine.reconcile({ mode: 'full' })

    const all = db.prepare<[], { id: string; rel_path: string; status: string; notes: string }>(
      'SELECT id, rel_path, status, notes FROM assets ORDER BY docid',
    ).all()
    expect(all).toHaveLength(2)
    const movedCard = all.find(r => r.rel_path === '2026/01/moved.png')!
    const newCard = all.find(r => r.rel_path === '2026/01/orig.png')!
    expect(movedCard.status).toBe('ok')
    expect(movedCard.notes).toBe('note-orig')
    expect(movedCard.id).toBe(a.id)
    expect(newCard.status).toBe('ok')
    expect(newCard.id).not.toBe(a.id)
    expect(engine.listOpenConflicts()).toHaveLength(0)
  })
})
