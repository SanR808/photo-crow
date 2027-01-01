import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import type { MoveTrashCandidate } from '@photo-crow/shared-types'
import { inspect } from './files'
import { pathKey } from './path'

function isInsideOrEqual(basePath: string, candidatePath: string): boolean {
  const rel = relative(basePath, candidatePath)
  if (rel === '') return true
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return true
  if (process.platform === 'win32') {
    const folded = relative(pathKey(basePath), pathKey(candidatePath))
    return folded === '' || (!isAbsolute(folded) && folded !== '..' && !folded.startsWith('..' + sep))
  }
  return false
}

function hasSystemDirSegment(targetPath: string): boolean {
  return targetPath
    .split(/[\\/]+/)
    .some(seg => seg.length > 0 && pathKey(seg.replace(/[. ]+$/, '')) === '.photocrow')
}

function isInsideProtectedVault(sourceReal: string, protectedRoots: readonly string[]): boolean {
  if (hasSystemDirSegment(sourceReal)) return true
  for (const rootPath of protectedRoots) {
    try {
      const rootReal = realpathSync.native(rootPath)
      if (isInsideOrEqual(rootReal, sourceReal)) return true
    } catch {
      if (isInsideOrEqual(rootPath, sourceReal)) return true
    }
  }
  return false
}

export type MoveTrashSummary = {
  movedToTrash: number
  moveTrashFailed: number
}

/**
 * Moves verified external import sources to the OS Recycle Bin ONLY after:
 * 1. The published copy in YYYY/MM/ still matches the committed SHA-256 and size.
 * 2. The source path is outside the active Vault and all registered Vaults.
 * 3. The source file is still a regular non-symlink file with the exact dev/ino/size/mtimeNs/ctimeNs
 *    captured during staging, and is not the same physical object as the published copy.
 */
export async function trashVerifiedImportSources(
  vaultRoot: string,
  protectedRoots: readonly string[],
  candidates: readonly MoveTrashCandidate[],
  trashItem: (absPath: string) => Promise<void>,
): Promise<MoveTrashSummary> {
  let movedToTrash = 0
  let moveTrashFailed = 0
  const seenSources = new Set<string>()
  const roots = protectedRoots.includes(vaultRoot) ? protectedRoots : [vaultRoot, ...protectedRoots]

  for (const candidate of candidates) {
    const abs = candidate.sourcePath
    const dedupeKey = process.platform === 'win32' ? pathKey(abs) : abs
    if (seenSources.has(dedupeKey)) continue
    seenSources.add(dedupeKey)

    try {
      if (!isAbsolute(abs) || hasSystemDirSegment(abs)) {
        moveTrashFailed++
        continue
      }
      const st = lstatSync(abs, { bigint: true, throwIfNoEntry: false })
      if (!st || !st.isFile() || st.isSymbolicLink()) {
        moveTrashFailed++
        continue
      }
      const sourceReal = realpathSync.native(abs)
      if (isInsideProtectedVault(sourceReal, roots)) {
        moveTrashFailed++
        continue
      }
      if (
        String(st.dev) !== candidate.sourceDev ||
        String(st.ino) !== candidate.sourceIno ||
        Number(st.size) !== candidate.sourceSize ||
        String(st.mtimeNs) !== candidate.sourceMtimeNs ||
        String(st.ctimeNs) !== candidate.sourceCtimeNs
      ) {
        moveTrashFailed++
        continue
      }
      const pubProof = inspect(vaultRoot, candidate.publishedRel)
      if (
        !pubProof ||
        pubProof.sha256 !== candidate.sha256 ||
        pubProof.size !== candidate.sourceSize ||
        (pubProof.dev === candidate.sourceDev && pubProof.ino === candidate.sourceIno)
      ) {
        moveTrashFailed++
        continue
      }
      // Final re-check immediately before handing to OS Recycle Bin.
      const recheck = lstatSync(abs, { bigint: true, throwIfNoEntry: false })
      if (
        !recheck ||
        !recheck.isFile() ||
        recheck.isSymbolicLink() ||
        String(recheck.dev) !== candidate.sourceDev ||
        String(recheck.ino) !== candidate.sourceIno ||
        recheck.size !== st.size ||
        recheck.mtimeNs !== st.mtimeNs ||
        recheck.ctimeNs !== st.ctimeNs
      ) {
        moveTrashFailed++
        continue
      }
      await trashItem(abs)
      movedToTrash++
    } catch {
      moveTrashFailed++
    }
  }

  return { movedToTrash, moveTrashFailed }
}
