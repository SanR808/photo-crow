import { mkdtempSync, rmSync, writeFileSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { openVault } from './index'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const tempDirs: string[] = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'crow-clip-img-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('copyAssetImage (COPY-IMG-01)', () => {
  it('encodes PNG, WebP, EXIF-rotated JPEG, and GIF into upright PNG buffers and works in READ_ONLY snapshots', async () => {
    const base = makeTempDir()
    const vaultRoot = join(base, 'vault')
    const srcDir = join(base, 'src')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(srcDir, { recursive: true })

    const pngPath = join(srcDir, 'sample.png')
    const webpPath = join(srcDir, 'sample.webp')
    const exifJpgPath = join(srcDir, 'rotated.jpg')
    const gifPath = join(srcDir, 'sample.gif')

    await sharp({ create: { width: 12, height: 8, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } } })
      .png()
      .toFile(pngPath)
    await sharp({ create: { width: 16, height: 10, channels: 3, background: { r: 220, g: 80, b: 40 } } })
      .webp()
      .toFile(webpPath)
    // EXIF Orientation 6 (90° CW): stored 10x6, upright should be 6x10.
    await sharp({ create: { width: 10, height: 6, channels: 3, background: { r: 10, g: 200, b: 90 } } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toFile(exifJpgPath)
    await sharp({ create: { width: 9, height: 7, channels: 4, background: { r: 180, g: 40, b: 180, alpha: 1 } } })
      .gif()
      .toFile(gifPath)

    const vault = openVault(vaultRoot, { allowCreate: true })
    let pngId = ''
    let webpId = ''
    let jpgId = ''
    let gifId = ''
    let snapName = ''
    try {
      const imported = await vault.importFiles([pngPath, webpPath, exifJpgPath, gifPath])
      expect(imported.imported).toBe(4)
      const list = vault.listAssets(null, 20).items
      pngId = list.find(a => a.ext === 'png')!.id
      webpId = list.find(a => a.ext === 'webp')!.id
      jpgId = list.find(a => a.ext === 'jpg')!.id
      gifId = list.find(a => a.ext === 'gif')!.id

      // PNG
      const resPng = await vault.copyAssetImage(vault.sessionId, pngId)
      expect(resPng.ok).toBe(true)
      if (resPng.ok) {
        expect(Buffer.from(resPng.png.subarray(0, 8)).equals(PNG_MAGIC)).toBe(true)
        const meta = await sharp(resPng.png).metadata()
        expect(meta.format).toBe('png')
        expect(meta.width).toBe(12)
        expect(meta.height).toBe(8)
      }

      // WebP -> PNG
      const resWebp = await vault.copyAssetImage(vault.sessionId, webpId)
      expect(resWebp.ok).toBe(true)
      if (resWebp.ok) {
        expect(Buffer.from(resWebp.png.subarray(0, 8)).equals(PNG_MAGIC)).toBe(true)
        const meta = await sharp(resWebp.png).metadata()
        expect(meta.format).toBe('png')
        expect(meta.width).toBe(16)
        expect(meta.height).toBe(10)
      }

      // EXIF Orientation 6 -> upright 6x10 PNG
      const resJpg = await vault.copyAssetImage(vault.sessionId, jpgId)
      expect(resJpg.ok).toBe(true)
      if (resJpg.ok) {
        const meta = await sharp(resJpg.png).metadata()
        expect(meta.format).toBe('png')
        expect(meta.width).toBe(6)
        expect(meta.height).toBe(10)
      }

      // GIF -> first frame PNG
      const resGif = await vault.copyAssetImage(vault.sessionId, gifId)
      expect(resGif.ok).toBe(true)
      if (resGif.ok) {
        const meta = await sharp(resGif.png).metadata()
        expect(meta.format).toBe('png')
        expect(meta.width).toBe(9)
        expect(meta.height).toBe(7)
      }

      // Wrong sessionId & unknown assetId
      expect(await vault.copyAssetImage('00000000-0000-4000-8000-000000000000', pngId)).toEqual({
        ok: false,
        reason: 'FILE_UNAVAILABLE',
      })
      expect(await vault.copyAssetImage(vault.sessionId, '00000000-0000-4000-8000-000000000001')).toEqual({
        ok: false,
        reason: 'FILE_UNAVAILABLE',
      })

      // Create snapshot for READ_ONLY check
      const snap = vault.createSnapshot('manual')
      snapName = snap.fileName
    } finally {
      vault.close()
    }

    // READ_ONLY snapshot MUST still allow copying image bytes.
    const ro = openVault(vaultRoot, { readOnlySnapshot: snapName })
    try {
      expect(ro.readOnly).toBe(true)
      const res = await ro.copyAssetImage(ro.sessionId, webpId)
      expect(res.ok).toBe(true)
      if (res.ok) {
        const meta = await sharp(res.png).metadata()
        expect(meta.format).toBe('png')
        expect(meta.width).toBe(16)
        expect(meta.height).toBe(10)
      }
    } finally {
      ro.close()
    }
  })

  it('rejects trashed, hardlinked, and unsupported (video) records cleanly', async () => {
    const base = makeTempDir()
    const vaultRoot = join(base, 'vault')
    const srcDir = join(base, 'src')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(srcDir, { recursive: true })

    const pngPath = join(srcDir, 'a.png')
    const hardlinkSrc = join(srcDir, 'b.png')
    await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
      .png()
      .toFile(pngPath)
    await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } })
      .png()
      .toFile(hardlinkSrc)

    const vault = openVault(vaultRoot, { allowCreate: true })
    try {
      const imported = await vault.importFiles([pngPath, hardlinkSrc])
      expect(imported.imported).toBe(2)
      const items = vault.listAssets(null, 10).items
      const a = items.find(i => i.fileName === 'a.png')!
      const b = items.find(i => i.fileName === 'b.png')!

      // Trash item a -> FILE_UNAVAILABLE
      vault.trashAssets([a.id])
      expect(await vault.copyAssetImage(vault.sessionId, a.id)).toEqual({
        ok: false,
        reason: 'FILE_UNAVAILABLE',
      })

      // Hardlink item b -> FILE_UNAVAILABLE
      const alias = join(base, 'hardlink-alias.png')
      linkSync(join(vaultRoot, b.relPath), alias)
      expect(await vault.copyAssetImage(vault.sessionId, b.id)).toEqual({
        ok: false,
        reason: 'FILE_UNAVAILABLE',
      })

      // Direct video row check via renderClipboardImage
      const Database = (await import('better-sqlite3')).default
      const { renderClipboardImage } = await import('./clipboard-image')
      const mem = new Database(':memory:')
      mem.exec(`
        CREATE TABLE assets (
          id TEXT PRIMARY KEY, status TEXT, is_trashed INTEGER, media_kind TEXT,
          mime_type TEXT, ext TEXT, rel_path TEXT, rel_path_raw TEXT, rel_path_ci TEXT, file_size INTEGER
        );
      `)
      const vidId = '11111111-1111-4111-8111-111111111111'
      mem.prepare(
        `INSERT INTO assets VALUES (?, 'ok', 0, 'video', 'video/mp4', 'mp4', '2026/12/clip.mp4', '2026/12/clip.mp4', '2026/12/clip.mp4', 100)`,
      ).run(vidId)
      expect(await renderClipboardImage(vaultRoot, mem, 's1', 's1', vidId)).toEqual({
        ok: false,
        reason: 'UNSUPPORTED_MEDIA',
      })
      mem.close()

      // Ensure writeFileSync isn't unused if we also test decode failure on corrupt bytes
      const badId = '22222222-2222-4222-8222-222222222222'
      const badRel = 'corrupt.png'
      const badAbs = join(base, badRel)
      writeFileSync(badAbs, Buffer.from('not-a-valid-image'))
      const mem2 = new Database(':memory:')
      mem2.exec(`
        CREATE TABLE assets (
          id TEXT PRIMARY KEY, status TEXT, is_trashed INTEGER, media_kind TEXT,
          mime_type TEXT, ext TEXT, rel_path TEXT, rel_path_raw TEXT, rel_path_ci TEXT, file_size INTEGER
        );
      `)
      mem2.prepare(
        `INSERT INTO assets VALUES (?, 'ok', 0, 'image', 'image/png', 'png', ?, ?, ?, ?)`,
      ).run(badId, badRel, badRel, badRel, Buffer.byteLength('not-a-valid-image'))
      expect(await renderClipboardImage(base, mem2, 's1', 's1', badId)).toEqual({
        ok: false,
        reason: 'DECODE_FAILED',
      })
      mem2.close()
    } finally {
      vault.close()
    }
  })
})
