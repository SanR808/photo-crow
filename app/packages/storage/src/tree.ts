import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import type { ImportBatchResult, ImportDestination } from '@photo-crow/shared-types'
import { type TreeStamp, fileIdentity, isExternalTreeEntry, uuid7 } from './files'
import { isCandidateImageExt } from './media-probe'
import { pathKey } from './path'

type TreeSource = { opId: string; sourcePath: string; sourceName: string; treePath: string[]; treeStamp: TreeStamp }
const serviceNames = new Set([
  '.photocrow', '.git', '.svn', '.hg', '$recycle.bin', 'system volume information',
  '.trashes', '.spotlight-v100', '.fseventsd', '__macosx',
])

export function isServiceDirName(name: string): boolean {
  return serviceNames.has(pathKey(name))
}

export function resolveFolderPath(db: Database.Database, folderId: string): string[] | null {
  const query = db.prepare<[string], { name: string; parent_id: string | null }>(
    'SELECT name, parent_id FROM folders WHERE id = ?',
  )
  const parts: string[] = []
  const visited = new Set<string>()
  let current: string | null = folderId
  while (current !== null) {
    if (visited.has(current)) return null
    visited.add(current)
    const row = query.get(current)
    if (!row) return null
    parts.push(row.name)
    current = row.parent_id
  }
  return parts.reverse()
}

export function importDestination(
  db: Database.Database, targetId: string | undefined, branch: string[] = [],
): ImportDestination {
  const prefix = targetId === undefined ? [] : resolveFolderPath(db, targetId)
  if (prefix === null) return { missingTarget: { sourceBranch: branch } }
  const treePath = [...prefix, ...branch]
  return treePath.length ? { treePath } : {}
}

// Names are metadata only. Never reconstruct an external path from the journal.
export function isTreePath(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(name =>
    typeof name === 'string' && !!name && name === name.trim().normalize('NFC') &&
    name !== '.' && name !== '..' && !/[\p{Cc}\p{Cs}/\\:]/u.test(name) && [...name].length <= 120,
  ) && value.join('/').length <= 32760
}

// A recorded path may only have files in deeper subfolders. In this case
// we know the virtual name but have no direct proof of its old spelling.
export type LegacyBranches = Map<string, ((dir: string) => boolean) | null>
const aliasSuffix = /-[0-9a-f]{12}$/

function folderName(raw: string, dir: string, parent: string[], legacy: LegacyBranches): string {
  const clean = raw.normalize('NFC').replace(/[\p{Cc}\p{Cs}/\\:]/gu, '_').trim()
  const base = clean && clean !== '.' && clean !== '..' ? clean : '_'
  const chars = [...base]
  // Lossy transformations must not depend on which other directories exist.
  // Escape literal aliases too: a real folder named like the generated result
  // must never take over that virtual branch on a subsequent scan.
  const needsAlias = base !== raw || chars.length > 120 || aliasSuffix.test(base)
  const oldBinding = legacy.get([...parent, base].join('/'))
  if (oldBinding?.(dir)) return base
  if (!oldBinding && !needsAlias && !legacy.size) return base
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12)
  const alias = chars.slice(0, 107).join('') + '-' + hash
  return oldBinding || needsAlias || legacy.has([...parent, alias].join('/')) ? alias : base
}

function within(base: string, path: string): boolean {
  const rel = relative(base, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export async function walkExternalFolder(
  vaultRoot: string, folderPath: string, shouldAbort?: () => boolean,
  legacy: LegacyBranches = new Map(),
) {
  const scan: NonNullable<ImportBatchResult['scan']> = {
    nestedVaults: [], unreadable: [], skippedLinks: 0, unsupported: 0,
  }
  const sources: TreeSource[] = []
  if (typeof folderPath !== 'string' || !isAbsolute(folderPath) || folderPath.includes('\0')) {
    scan.unreadable.push('.')
    return { sources, scan }
  }
  const root = resolve(folderPath)
  const vault = realpathSync.native(vaultRoot)
  // Selecting a subdirectory must not bypass a library marker above it.
  // Inspect only the marker itself, never enumerate unselected ancestors.
  try {
    if (!isExternalTreeEntry(root)) {
      scan.nestedVaults.push('.')
      return { sources, scan }
    }
  } catch {
    scan.unreadable.push('.')
    return { sources, scan }
  }
  if (root.split(sep).some(part => serviceNames.has(pathKey(part)))) {
    scan.unreadable.push('.')
    return { sources, scan }
  }
  const vaultId = fileIdentity(lstatSync(vault, { bigint: true }))
  const visited = new Set<string>()
  const display = (path: string) => relative(root, path).split(sep).join('/') || '.'
  let entries = 0

  async function visit(dir: string, treePath: string[], ancestors: string[]) {
    if (shouldAbort?.() || serviceNames.has(pathKey(basename(dir)))) return
    if (within(vault, dir)) {
      scan.nestedVaults.push(display(dir))
      return
    }
    let names: string[]
    let directories: string[]
    try {
      const stat = lstatSync(dir, { bigint: true })
      if (stat.isSymbolicLink() || relative(dir, realpathSync.native(dir))) {
        scan.skippedLinks++
        return
      }
      if (!stat.isDirectory() || !isTreePath(treePath)) {
        scan.unreadable.push(display(dir))
        return
      }
      const id = fileIdentity(stat)
      if (id === vaultId) {
        scan.nestedVaults.push(display(dir))
        return
      }
      if (visited.has(id)) return
      visited.add(id)
      directories = [id, ...ancestors]
      names = await readdir(dir)
    } catch {
      scan.unreadable.push(display(dir))
      return
    }
    if (names.some(name => pathKey(name) === '.photocrow')) {
      scan.nestedVaults.push(display(dir))
      return
    }

    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      if (++entries % 64 === 0) await setImmediate()
      if (shouldAbort?.()) return
      const path = join(dir, name)
      let st
      try {
        st = lstatSync(path, { bigint: true })
      } catch {
        scan.unreadable.push(display(path))
        continue
      }
      if (st.isSymbolicLink()) scan.skippedLinks++
      else if (st.isDirectory()) await visit(path, [...treePath, folderName(name, path, treePath, legacy)], directories)
      else if (st.isFile() && isCandidateImageExt(name)) {
        const { dev, ino, size, mtimeNs, ctimeNs } = st
        sources.push({
          opId: uuid7(), sourcePath: path, sourceName: name, treePath,
          treeStamp: { dev, ino, size, mtimeNs, ctimeNs, directories },
        })
      } else scan.unsupported++
    }
  }

  await visit(root, [folderName(basename(root) || 'Диск ' + root[0], root, [], legacy)], [])
  return { sources, scan }
}

// Runs in the same savepoint as the asset, FTS and transition to done.
// Re-resolve by parent at commit: a folder may have moved since the scan.
export function createTreeAssignment(db: Database.Database) {
  const search = db.prepare<[string | null, string], string>(
    'SELECT id FROM folders WHERE parent_id IS ? AND name = ? ORDER BY sort_order, id LIMIT 1',
  ).pluck()
  const create = db.prepare(`
    INSERT INTO folders(id, parent_id, name, sort_order, created_at)
    SELECT ?, ?, ?, coalesce(max(sort_order), -1) + 1, ? FROM folders WHERE parent_id IS ?
  `)
  const assign = db.prepare('INSERT OR IGNORE INTO asset_folders(asset_id, folder_id, added_at) VALUES (?, ?, ?)')

  return (assetId: string, treePath: string[], now: number, rootParentId: string | null = null) => {
    let parent: string | null = rootParentId
    for (const name of treePath) {
      const existing: string | undefined = search.get(parent, name)
      if (existing !== undefined) parent = existing
      else {
        const id = uuid7()
        create.run(id, parent, name, now, parent)
        parent = id
      }
    }
    assign.run(assetId, parent, now)
  }
}
