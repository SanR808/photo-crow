import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import type { MoveTrashCandidate } from '@photo-crow/shared-types'
import { hashFileSha256 } from './export'
import { openVault, trashVerifiedImportSources } from './index'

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
    create: { width: 24, height: 24, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer()
  writeFileSync(filePath, buf)
}

describe('safe Move-to-library import', () => {
  it('trashes external source ONLY after SHA-256 verification and SQLite COMMIT', async () => {
    const work = makeTempDir('crow-move-ok-')
    const vaultDir = join(work, 'vault')
    const srcDir = join(work, 'external')
    mkdirSync(srcDir, { recursive: true })

    const srcFile = join(srcDir, 'sketch.png')
    await writeSamplePng(srcFile, 90, 140, 220)
    const expectedSha = hashFileSha256(srcFile)

    const vault = openVault(vaultDir, { allowCreate: true })
    try {
      const candidates: MoveTrashCandidate[] = []
      const res = await vault.importFiles([srcFile], {
        onCommittedMoveSource: c => candidates.push(c),
      })
      expect(res.imported).toBe(1)
      expect(candidates).toHaveLength(1)
      expect(candidates[0].sha256).toBe(expectedSha)
      // Source still exists before Main executes shell.trashItem().
      expect(existsSync(srcFile)).toBe(true)

      const trashedPaths: string[] = []
      const moved = await trashVerifiedImportSources(vaultDir, [vaultDir], candidates, async abs => {
        trashedPaths.push(abs)
        unlinkSync(abs)
      })
      expect(moved).toEqual({ movedToTrash: 1, moveTrashFailed: 0 })
      expect(trashedPaths).toEqual([srcFile])
      expect(existsSync(srcFile)).toBe(false)

      // Published copy inside Vault is intact with matching SHA-256.
      const rel = res.items[0].relPath!
      expect(hashFileSha256(join(vaultDir, rel))).toBe(expectedSha)
    } finally {
      vault.close()
    }
  })

  it('never touches source on DUPLICATE_SHA256, corrupt file, or read-only snapshot', async () => {
    const work = makeTempDir('crow-move-neg-')
    const vaultDir = join(work, 'vault')
    const srcDir = join(work, 'external')
    mkdirSync(srcDir, { recursive: true })

    const origFile = join(srcDir, 'orig.png')
    const dupFile = join(srcDir, 'dup.png')
    const corruptFile = join(srcDir, 'corrupt.png')
    await writeSamplePng(origFile, 12, 34, 56)
    writeFileSync(dupFile, await sharp(origFile).toBuffer())
    // Make dupFile byte-identical to origFile
    const rawOrig = await import('node:fs').then(fs => fs.readFileSync(origFile))
    writeFileSync(dupFile, rawOrig)
    writeFileSync(corruptFile, Buffer.from('not-a-valid-image-payload'))

    const vault = openVault(vaultDir, { allowCreate: true })
    let snapshotName = ''
    try {
      const firstRes = await vault.importFiles([origFile])
      expect(firstRes.imported).toBe(1)

      const candidates: MoveTrashCandidate[] = []
      const secondRes = await vault.importFiles([dupFile, corruptFile], {
        onCommittedMoveSource: c => candidates.push(c),
      })
      expect(secondRes.imported).toBe(0)
      expect(secondRes.attention).toBe(1)
      expect(secondRes.failed).toBe(1)
      expect(candidates).toHaveLength(0)
      expect(existsSync(dupFile)).toBe(true)
      expect(existsSync(corruptFile)).toBe(true)

      snapshotName = vault.createSnapshot('manual').fileName
    } finally {
      vault.close()
    }

    const roVault = openVault(vaultDir, { readOnlySnapshot: snapshotName })
    try {
      await expect(roVault.importFiles([dupFile])).rejects.toThrow(/read-only/i)
      expect(existsSync(dupFile)).toBe(true)
    } finally {
      roVault.close()
    }
  })

  it('refuses trashing sources inside Vault, modified sources, or when trashItem fails', async () => {
    const work = makeTempDir('crow-move-guard-')
    const vaultDir = join(work, 'vault')
    const srcDir = join(work, 'external')
    mkdirSync(srcDir, { recursive: true })

    const extFile = join(srcDir, 'mutated.png')
    const failFile = join(srcDir, 'trash-fail.png')
    await writeSamplePng(extFile, 200, 10, 10)
    await writeSamplePng(failFile, 10, 200, 10)

    const vault = openVault(vaultDir, { allowCreate: true })
    try {
      const insideVaultFile = join(vaultDir, 'inside.png')
      await writeSamplePng(insideVaultFile, 50, 50, 50)

      // Importing a file inside Vault refuses staging and produces 0 move candidates.
      const insideCandidates: MoveTrashCandidate[] = []
      const insideRes = await vault.importFiles([insideVaultFile], {
        onCommittedMoveSource: c => insideCandidates.push(c),
      })
      expect(insideRes.failed).toBe(1)
      expect(insideRes.items[0].errorCode).toBe('SOURCE_INSIDE_VAULT')
      expect(insideCandidates).toHaveLength(0)
      expect(existsSync(insideVaultFile)).toBe(true)

      // Mutating external source after COMMIT causes trashVerifiedImportSources to refuse trashing it.
      const candidates: MoveTrashCandidate[] = []
      const res = await vault.importFiles([extFile, failFile], {
        onCommittedMoveSource: c => candidates.push(c),
      })
      expect(res.imported).toBe(2)
      expect(candidates).toHaveLength(2)

      // Modify extFile after import -> must NOT be trashed!
      writeFileSync(extFile, Buffer.concat([Buffer.from('changed'), Buffer.alloc(16)]))

      // Forged candidate pointing inside Vault -> must NOT be trashed!
      const forgedInside: MoveTrashCandidate = {
        ...candidates[0],
        sourcePath: join(vaultDir, res.items[0].relPath!),
      }

      let trashCalls = 0
      const summary = await trashVerifiedImportSources(
        vaultDir,
        [vaultDir],
        [candidates[0], forgedInside, candidates[1]],
        async () => {
          trashCalls++
          throw new Error('OS Recycle Bin unavailable')
        },
      )
      // candidates[0] rejected (modified), forgedInside rejected (inside vault), candidates[1] threw in trashItem
      expect(trashCalls).toBe(1)
      expect(summary).toEqual({ movedToTrash: 0, moveTrashFailed: 3 })
      expect(existsSync(extFile)).toBe(true)
      expect(existsSync(failFile)).toBe(true)
      expect(existsSync(join(vaultDir, res.items[0].relPath!))).toBe(true)
    } finally {
      vault.close()
    }
  })
})
