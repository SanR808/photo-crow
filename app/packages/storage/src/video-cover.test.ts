import { createHash } from 'node:crypto'
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openVault, thumbShard, type VaultHandle } from './index'

const scratch = resolve('.scratch')
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

describe.runIf(process.platform === 'win32')('I2 · selected video cover', () => {
  let dir: string, root: string, original: string, cover: string
  let vault: VaultHandle
  let key: { assetId: string; contentRev: number }
  const save = (level: number) => ({
    ...key, action: 'cover' as const, width: 16, height: 8, pixels: new Uint8Array(16 * 8 * 4).fill(level),
  })
  beforeEach(async () => {
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'cover-'))
    root = join(dir, 'library')
    vault = openVault(root, { method: 'copy' })
    const source = join(dir, 'input.mp4')
    copyFileSync('fixtures/flight.mp4', source)
    const [item] = (await vault.importFiles([source])).items
    expect(item.outcome).toBe('imported')
    key = { assetId: item.assetId!, contentRev: 1 }
    original = join(root, item.relPath!)
    cover = join(root, '.photocrow', 'covers', thumbShard(key.assetId), key.assetId + '-1.jpg')
  })
  afterEach(() => {
    vault?.close()
    if (!dir) return
    expect(dirname(realpathSync.native(dir))).toBe(scratch)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  it('persists the replacement across restart and rejects all frame commands in a snapshot', async () => {
    const session = vault.sessionId
    const read = { ...key, action: 'read' as const }
    const before = sha(original)
    expect(await vault.videoFrame(session, { ...key, action: 'copy' })).toBeNull()
    expect(await vault.videoFrame(session, read)).toBeNull()
    await vault.videoFrame(session, save(255))
    const first = sha(cover)
    const jpeg = await vault.videoFrame(session, save(0))
    expect(sha(cover)).not.toBe(first)
    expect(readFileSync(cover)).toEqual(jpeg)
    expect(await sharp(cover).metadata()).toMatchObject({ format: 'jpeg', width: 16, height: 8 })
    expect((await sharp(cover).raw().toBuffer())[0]).toBe(0)
    vault.close()
    vault = openVault(root)
    await expect(vault.videoFrame(session, save(255))).rejects.toThrow()
    expect(await vault.videoFrame(vault.sessionId, read)).toEqual(jpeg)
    const { fileName } = vault.createSnapshot()
    vault.close()
    const snapshot = join(root, '.photocrow', 'backups', fileName)
    const digest = sha(snapshot)
    vault = openVault(root, { readOnlySnapshot: fileName })
    for (const action of ['cover', 'copy', 'read'] as const) {
      await expect(vault.videoFrame(vault.sessionId, { ...save(255), action })).rejects.toMatchObject({ code: 'READ_ONLY' })
    }
    expect(sha(snapshot)).toBe(digest)
    expect(readFileSync(cover)).toEqual(jpeg)
    expect(sha(original)).toBe(before)
  }, 15_000)

  it('allows a GIF cover across restart without granting clipboard access or snapshot writes', async () => {
    const path = join(dir, 'animated.gif')
    await sharp(Buffer.concat([Buffer.alloc(384), Buffer.alloc(384, 255)]),
      { raw: { width: 16, height: 16, channels: 3, pageHeight: 8 } }).gif({ delay: [150, 250] }).toFile(path)
    const [item] = (await vault.importFiles([path])).items
    expect(item.outcome).toBe('imported')
    key = { assetId: item.assetId!, contentRev: 1 }
    const read = { ...key, action: 'read' as const }
    const hash = sha(path)
    const jpeg = await vault.videoFrame(vault.sessionId, save(255))
    expect(jpeg?.byteLength).toBeGreaterThan(0)
    await expect(vault.videoFrame(vault.sessionId, { ...key, action: 'copy' })).rejects.toThrow()
    vault.close()
    vault = openVault(root)
    expect(await vault.videoFrame(vault.sessionId, read)).toEqual(jpeg)
    const { fileName } = vault.createSnapshot()
    vault.close()
    vault = openVault(root, { readOnlySnapshot: fileName })
    await expect(vault.videoFrame(vault.sessionId, save(0))).rejects.toMatchObject({ code: 'READ_ONLY' })
    expect(sha(join(root, item.relPath!))).toBe(hash)
  }, 15_000)

  it('refuses stale frames, invalid geometry, and a video trashed during encoding', async () => {
    const session = vault.sessionId
    const jpeg = await vault.videoFrame(session, save(255))
    for (const change of [{ contentRev: 2 }, { width: 1025 }, { height: 0 }, { pixels: new Uint8Array(3) }]) {
      await expect(vault.videoFrame(session, { ...save(0), ...change })).rejects.toThrow()
    }
    const pending = vault.videoFrame(session, save(0))
    vault.trashAssets([key.assetId])
    await expect(pending).rejects.toThrow()
    await expect(vault.videoFrame(session, { ...key, action: 'read' })).rejects.toThrow()
    expect(readFileSync(cover)).toEqual(jpeg)
  })

  it('refuses a hard-linked cache entry and an original whose size changed', async () => {
    const session = vault.sessionId
    mkdirSync(dirname(cover), { recursive: true })
    const other = join(dir, 'other.jpg')
    writeFileSync(other, 'protected')
    linkSync(other, cover)
    await expect(vault.videoFrame(session, { ...key, action: 'read' })).rejects.toThrow()
    await expect(vault.videoFrame(session, save(0))).rejects.toThrow()
    expect(readFileSync(other, 'utf8')).toBe('protected')
    unlinkSync(cover)
    writeFileSync(original, 'changed isolated input')
    await expect(vault.videoFrame(session, save(255))).rejects.toThrow()
    await expect(vault.videoFrame(session, { ...key, action: 'copy' })).rejects.toThrow()
  })
})
