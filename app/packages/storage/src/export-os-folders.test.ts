import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import type { OsFolderExportProgress } from '@photo-crow/shared-types'
import { hashFileSha256, safeOsFolderSegment } from './export'
import { openVault } from './index'

const cleanupDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
  }
})

async function writeSamplePng(filePath: string, r: number, g: number, b: number): Promise<void> {
  const buf = await sharp({
    create: { width: 20, height: 20, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer()
  writeFileSync(filePath, buf)
}

describe('Zero Lock-in export to real OS folders', () => {
  it('sanitizes Windows/POSIX forbidden names and reserved devices', () => {
    expect(safeOsFolderSegment('Art:2026*Ref?<>|')).toBe('Art_2026_Ref____')
    expect(safeOsFolderSegment('CON')).toBe('_CON')
    expect(safeOsFolderSegment('NUL.txt')).toBe('_NUL.txt')
    expect(safeOsFolderSegment('folder... ')).toBe('folder')
    expect(safeOsFolderSegment('...', 2)).toBe('_-2')
  })

  it('exports folder tree, resolves name collisions, supports first/all modes, keeps originals read-only, and works in read-only snapshot', async () => {
    const work = makeTempDir('crow-os-export-')
    const vaultDir = join(work, 'vault')
    const srcDir = join(work, 'src')
    mkdirSync(srcDir, { recursive: true })

    // Create 4 distinct images, two sharing the same file name in different subdirs.
    const dirA = join(srcDir, 'a')
    const dirB = join(srcDir, 'b')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    const img1 = join(dirA, 'study.png')
    const img2 = join(dirB, 'study.png')
    const imgUnfoldered = join(srcDir, 'loose.png')
    const imgTrashed = join(srcDir, 'trashed.png')
    await writeSamplePng(img1, 10, 20, 30)
    await writeSamplePng(img2, 40, 50, 60)
    await writeSamplePng(imgUnfoldered, 70, 80, 90)
    await writeSamplePng(imgTrashed, 100, 110, 120)

    const sha1 = hashFileSha256(img1)
    const sha2 = hashFileSha256(img2)
    const shaUnf = hashFileSha256(imgUnfoldered)

    const vault = openVault(vaultDir, { allowCreate: true })
    let snapshotFileName = ''
    let origRel1 = ''
    let origMtimeBefore = 0n

    try {
      const imp1 = await vault.importFiles([img1, img2, imgUnfoldered, imgTrashed])
      expect(imp1.imported).toBe(4)

      const id1 = imp1.items[0].assetId!
      const id2 = imp1.items[1].assetId!
      const idTrashed = imp1.items[3].assetId!
      origRel1 = imp1.items[0].relPath!
      origMtimeBefore = lstatSync(join(vaultDir, origRel1), { bigint: true }).mtimeNs

      // Virtual folders with forbidden chars, reserved name, and nested child.
      const fChars = vault.createFolder({ name: 'Portraits:2026?' })
      const fChild = vault.createFolder({ name: 'CON', parentId: fChars.id })
      const fSecond = vault.createFolder({ name: 'Lighting' })

      // id1 belongs to TWO folders (fChild and fSecond); id2 also in fChild with colliding filename study.png.
      vault.setAssetsFolder([id1, id2], fChild.id, true)
      vault.setAssetsFolder([id1], fSecond.id, true)
      vault.trashAssets([idTrashed])

      // 1. Export in 'first' mode (no duplicates).
      const outFirst = join(work, 'out-first')
      const progressEvents: OsFolderExportProgress[] = []
      const resFirst = await vault.exportLibraryToOsFolders({
        destDir: outFirst,
        multiFolderMode: 'first',
        unfolderedFolderName: '_Без папки',
      })
      expect(progressEvents.length).toBe(0) // emitted via vault onEvent
      expect(resFirst.cancelled).toBe(false)
      expect(resFirst.totalAssets).toBe(3) // trashed excluded
      expect(resFirst.exportedFiles).toBe(3)
      expect(resFirst.unfolderedFiles).toBe(1)
      expect(resFirst.missingCount).toBe(0)
      expect(resFirst.errorCount).toBe(0)

      const childDir = join(outFirst, 'Portraits_2026_', '_CON')
      expect(existsSync(join(childDir, 'study.png'))).toBe(true)
      expect(existsSync(join(childDir, 'study-2.png'))).toBe(true)
      expect(hashFileSha256(join(childDir, 'study.png'))).toBe(sha1)
      expect(hashFileSha256(join(childDir, 'study-2.png'))).toBe(sha2)
      expect(existsSync(join(outFirst, 'Lighting'))).toBe(false) // id1 went only to first folder
      expect(hashFileSha256(join(outFirst, '_Без папки', 'loose.png'))).toBe(shaUnf)

      // 2. Export in 'all' mode (copy into every virtual folder).
      const outAll = join(work, 'out-all')
      const resAll = await vault.exportLibraryToOsFolders({
        destDir: outAll,
        multiFolderMode: 'all',
        unfolderedFolderName: '_Unfoldered',
      })
      expect(resAll.exportedFiles).toBe(4) // id1 copied into both _CON and Lighting
      expect(hashFileSha256(join(outAll, 'Lighting', 'study.png'))).toBe(sha1)
      expect(hashFileSha256(join(outAll, '_Unfoldered', 'loose.png'))).toBe(shaUnf)

      // 3. Originals in Vault untouched (SHA-256 and mtimeNs identical).
      expect(hashFileSha256(join(vaultDir, origRel1))).toBe(sha1)
      expect(lstatSync(join(vaultDir, origRel1), { bigint: true }).mtimeNs).toBe(origMtimeBefore)

      // 4. Negative: export inside Vault is forbidden; non-empty folder is rejected.
      await expect(
        vault.exportLibraryToOsFolders({ destDir: join(vaultDir, 'nested-export'), multiFolderMode: 'first' }),
      ).rejects.toThrow(/outside the Vault/i)
      await expect(
        vault.exportLibraryToOsFolders({ destDir: outFirst, multiFolderMode: 'first' }),
      ).rejects.toThrow(/must be empty/i)

      snapshotFileName = vault.createSnapshot('manual').fileName
    } finally {
      vault.close()
    }

    // 5. Works even when Vault is opened as a read-only snapshot!
    const roVault = openVault(vaultDir, { readOnlySnapshot: snapshotFileName })
    try {
      const outRo = join(work, 'out-ro')
      const resRo = await roVault.exportLibraryToOsFolders({
        destDir: outRo,
        multiFolderMode: 'first',
        unfolderedFolderName: '_Unfoldered',
      })
      expect(resRo.exportedFiles).toBe(3)
      expect(resRo.errorCount).toBe(0)
      expect(hashFileSha256(join(outRo, '_Unfoldered', 'loose.png'))).toBe(shaUnf)
    } finally {
      roVault.close()
    }
  })
})
