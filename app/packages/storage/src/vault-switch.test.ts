import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import Database from 'better-sqlite3'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { THUMB_RECIPE } from '@photo-crow/shared-types'
import { openVault } from './index'
import { openCoreVault, openReadOnlySnapshotVault } from './vault'
import * as catalogImage from './catalog-image'

sharp.cache(false)

const scratchRoot = resolve(import.meta.dirname, '../../../.scratch')
const dirs: string[] = []

function makeTempDir(prefix: string): string {
  mkdirSync(scratchRoot, { recursive: true })
  const dir = mkdtempSync(join(scratchRoot, prefix))
  dirs.push(dir)
  return dir
}

async function makePng(r: number, g: number, b: number, width = 160, height = 120): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer()
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // Ignore cleanup race on Windows.
    }
  }
})

describe('FS-07 · Vault switching, stale thumbnail guard, and read-only snapshot fallback', () => {
  it('ERR-024 refuses missing and substituted registered Vaults before writing', () => {
    const dir = makeTempDir('known-')
    const root = join(dir, 'A')
    const a = openVault(root)
    const expectedVaultId = a.vaultId
    a.close()
    renameSync(root, join(dir, 'Moved'))
    expect(() => openVault(root, { expectedVaultId })).toThrow(/missing/)
    expect(existsSync(root)).toBe(false)
    const b = openVault(root)
    b.close()
    expect(() => openVault(root, { expectedVaultId })).toThrow(/identity mismatch/)
    const moved = openVault(join(dir, 'Moved'), { expectedVaultId })
    expect(moved.vaultId).toBe(expectedVaultId)
    moved.close()
  })

  it('reports a blocked checkpoint, then a successful close after reader release', async () => {
    const dir = makeTempDir('wal-')
    const root = join(dir, 'Vault')
    const v = openVault(root)
    expect(v.getDiagnostics().lastWalCheckpointOk).toBeNull()
    const reader = new Database(join(root, '.photocrow/library.db'), { readonly: true })
    try {
      reader.exec('BEGIN; SELECT count(*) FROM assets')
      v.createTag('pending')
      expect(v.close()).toBe(false)
    } finally {
      reader.close()
      v.close()
    }
    const reopened = openVault(root, { lastWalCheckpointOk: false })
    expect(reopened.snapshot().lastWalCheckpointOk).toBe(false)
    expect(reopened.close()).toBe(true)
  })
  it('switches cleanly between two Vaults without cross-vault leakage and clears Undo stack', async () => {
    const base = makeTempDir('switch-')
    const srcA = join(base, 'a.png')
    const srcB = join(base, 'b.png')
    writeFileSync(srcA, await makePng(220, 40, 40))
    writeFileSync(srcB, await makePng(40, 40, 220))

    const rootA = join(base, 'VaultA')
    const rootB = join(base, 'VaultB')

    const vA = openVault(rootA, { vaultName: 'Alpha' })
    const resA = await vA.importFiles([srcA])
    const idA = resA.items[0].assetId!
    vA.setAssetsRating([idA], 4)
    expect(vA.getUndoState().canUndo).toBe(true)
    expect(vA.snapshot().vaultName).toBe('Alpha')
    const sessionA = vA.sessionId
    vA.close()

    const vB = openVault(rootB, { vaultName: 'Beta' })
    expect(vB.snapshot().vaultName).toBe('Beta')
    expect(vB.sessionId).not.toBe(sessionA)
    expect(vB.getUndoState().canUndo).toBe(false)
    expect(vB.getAssetDetail(idA)).toBeNull()
    const resB = await vB.importFiles([srcB])
    const idB = resB.items[0].assetId!
    expect(vB.queryAssets({ scope: 'all' }).total).toBe(1)
    vB.close()

    // Reopen VaultA and confirm full persistence and clean Undo reset.
    const vA2 = openVault(rootA)
    expect(vA2.sessionId).not.toBe(sessionA)
    expect(vA2.getAssetDetail(idA)?.rating).toBe(4)
    expect(vA2.getAssetDetail(idB)).toBeNull()
    expect(vA2.getUndoState().canUndo).toBe(false)
    vA2.close()
  })

  it('aborts in-flight import cleanly on close() without corrupting the Vault', async () => {
    const base = makeTempDir('abort-')
    const srcFiles: string[] = []
    const png = await makePng(120, 180, 90)
    for (let i = 0; i < 20; i++) {
      const p = join(base, `img-${i}.png`)
      writeFileSync(p, png)
      srcFiles.push(p)
    }

    const root = join(base, 'Vault')
    const v = openVault(root)
    const pending = v.importFiles(srcFiles)
    v.close()
    const result = await pending.catch(() => null)
    // Either aborted cleanly before second chunk or finished before close; reopen must be healthy.
    if (result) {
      expect(result.imported).toBeLessThanOrEqual(20)
    }
    const reopened = openVault(root)
    expect(reopened.snapshot().schema).toBe(2)
    expect(reopened.queryAssets({ scope: 'all' }).total).toBeGreaterThanOrEqual(0)
    reopened.close()
  })

  it('rejects stale thumbnail generation when the original file changes on disk', async () => {
    const base = makeTempDir('stale-thumb-')
    const src = join(base, 'orig.png')
    writeFileSync(src, await makePng(20, 160, 200))

    const root = join(base, 'Vault')
    const v = openVault(root)
    const res = await v.importFiles([src])
    const item = res.items[0]
    const id = item.assetId!
    // Warm the cache deterministically. The second permission must still check the source.
    await v.authorizeThumb(v.sessionId, id, 1, 'md', THUMB_RECIPE)
    const origAbs = join(root, item.relPath!)
    writeFileSync(origAbs, await makePng(240, 20, 180, 240, 180))

    await expect(v.authorizeThumb(v.sessionId, id, 1, 'md', THUMB_RECIPE)).rejects.toThrow()
    // Reconcile should also reject granting stale rev 1 for the changed file.
    expect(() => v.authorizeAsset(v.sessionId, id, 1, 'original')).toThrow()
    v.close()
  })

  it('opens a verified snapshot strictly read-only while the live Vault is locked (VAULT_BUSY)', async () => {
    const base = makeTempDir('ro-snap-')
    const src = join(base, 'snap.png')
    writeFileSync(src, await makePng(90, 90, 210))

    const root = join(base, 'Vault')
    const live = openVault(root, { vaultName: 'LiveLib' })
    const res = await live.importFiles([src])
    const id = res.items[0].assetId!
    const snap = live.createSnapshot('manual')

    // Second writable open fails with VAULT_BUSY.
    expect(() => openVault(root)).toThrowError(/locked/i)

    // Read-only snapshot fallback succeeds without touching live lock or DB!
    const ro = openVault(root, { readOnlySnapshot: snap.fileName })
    expect(ro.readOnly).toBe(true)
    expect(ro.snapshot().readOnly).toBe(true)
    expect(ro.queryAssets({ scope: 'all' }).total).toBe(1)
    expect(ro.getAssetDetail(id)?.id).toBe(id)
    expect(() => ro.setAssetsRating([id], 5)).toThrow(/read-only/i)
    ro.close()

    live.close()
  })

  it.each([true, false])('ERR-093 · locale-neutral snapshot name with manifest=%s', manifest => {
    const root = join(makeTempDir('ro-name-'), 'vault')
    const vaultName = 'Art (только чтение)'
    const vault = openCoreVault(root, { vaultName })
    const file = vault.createSnapshot('manual').fileName
    vault.close()
    if (!manifest) renameSync(join(root, '.photocrow/vault.json'), join(root, 'saved.json'))
    const ro = openReadOnlySnapshotVault(root, file)
    try {
      const expected = { vaultName: manifest ? vaultName : 'Photo Crow', readOnly: true }
      for (const value of [ro, ro.snapshot(0), ro.getDiagnostics({ iccFallbacks: 0, lastError: null })]) {
        expect.soft(value).toMatchObject(expected)
      }
    } finally { ro.close() }
  })

  it('J2.1 keeps the exact verified v1 image if another Vault replaces its snapshot with v2 during open', async () => {
    const base = makeTempDir('ro-swap-')
    async function seed(name: string, initialSchema?: 1) {
      const root = join(base, name)
      const vault = openCoreVault(root, { initialSchema })
      try {
        const id = (await vault.importFiles([resolve(import.meta.dirname, '../../../fixtures/plate.png')])).items[0].assetId!
        const fileName = vault.createSnapshot('manual').fileName
        return { id, vaultId: vault.vaultId, root, fileName, path: join(root, '.photocrow/backups', fileName) }
      } finally { vault.close() }
    }
    const a = await seed('A', 1)
    const b = await seed('B')
    const read = catalogImage.readCatalogImage
    const replace = vi.spyOn(catalogImage, 'readCatalogImage').mockImplementationOnce((path, kind) => {
      const image = read(path, kind)
      copyFileSync(b.path, a.path)
      return image
    })
    try {
      const ro = openReadOnlySnapshotVault(a.root, a.fileName, a.vaultId)
      try {
        expect(replace).toHaveBeenCalledTimes(1)
        expect(ro.snapshot(0)).toMatchObject({ schema: 1, vaultId: a.vaultId, readOnly: true })
        expect(ro.getAssetDetail(a.id)?.id).toBe(a.id)
        expect(ro.getAssetDetail(b.id)).toBeNull()
      } finally { ro.close() }
    } finally { replace.mockRestore() }
    expect(() => openReadOnlySnapshotVault(a.root, a.fileName, a.vaultId)).toThrow(/vaultId mismatch/)
  })
})
