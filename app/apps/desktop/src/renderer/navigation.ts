import type { AssetQuery, FolderItem } from '@photo-crow/shared-types'
import type { GridPosition } from './masonry'
import { getT } from './preferences-store'

export const MAX_RECENT_FOLDERS = 8
export const MAX_NAVIGATION_HISTORY = 50

export type NavigationEntry = {
  query: AssetQuery
  fromSavedQuery?: boolean
  loadedCount: number
  selectedIds: string[]
  activeId: string | null
  selectionAnchorId: string | null
  position: GridPosition
}

export type FolderTarget = {
  folder: FolderItem
  path: string
  parentPath: string
}

export function foldFolderText(value: string): string {
  return value.normalize('NFC').toLowerCase().normalize('NFC').replaceAll('ё', 'е')
}

export function buildFolderMap(folders: readonly FolderItem[]): Map<string, FolderItem> {
  const byId = new Map<string, FolderItem>()
  for (const folder of folders) {
    byId.set(folder.id, folder)
  }
  return byId
}

function getAncestorChain(
  folderId: string,
  parentId: string | null,
  byId: ReadonlyMap<string, FolderItem>,
): FolderItem[] {
  const ancestors: FolderItem[] = []
  const visited = new Set<string>([folderId])
  let currentId = parentId
  while (currentId !== null && !visited.has(currentId)) {
    const parent = byId.get(currentId)
    if (!parent) break
    visited.add(currentId)
    ancestors.push(parent)
    currentId = parent.parentId
  }
  ancestors.reverse()
  return ancestors
}

export function getFolderPath(folder: FolderItem, byId: ReadonlyMap<string, FolderItem>): string {
  const ancestors = getAncestorChain(folder.id, folder.parentId, byId)
  if (ancestors.length === 0) return folder.name
  return [...ancestors.map(a => a.name), folder.name].join(' / ')
}

export function getFolderParentPath(folder: FolderItem, byId: ReadonlyMap<string, FolderItem>): string {
  const ancestors = getAncestorChain(folder.id, folder.parentId, byId)
  return ancestors.length === 0 ? '' : ancestors.map(a => a.name).join(' / ')
}

export function getFolderAncestorIds(folderId: string, byId: ReadonlyMap<string, FolderItem>): string[] {
  const folder = byId.get(folderId)
  if (!folder) return []
  return getAncestorChain(folder.id, folder.parentId, byId).map(a => a.id)
}

export function filterFolderTargets(folders: readonly FolderItem[], query: string): FolderTarget[] {
  const byId = buildFolderMap(folders)
  const targets: FolderTarget[] = folders.map(folder => ({
    folder,
    path: getFolderPath(folder, byId),
    parentPath: getFolderParentPath(folder, byId),
  }))

  const trimmed = query.trim()
  if (!trimmed) return targets

  const foldedQuery = foldFolderText(trimmed)
  const tokens = foldedQuery.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return targets

  const ranked: Array<{ target: FolderTarget; tier: number; index: number }> = []
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]
    const foldedPath = foldFolderText(target.path)
    if (!tokens.every(token => foldedPath.includes(token))) continue

    const foldedLeaf = foldFolderText(target.folder.name)
    let tier = 3
    if (foldedLeaf === foldedQuery) tier = 0
    else if (foldedLeaf.startsWith(foldedQuery)) tier = 1
    else if (foldedLeaf.includes(foldedQuery)) tier = 2

    ranked.push({ target, tier, index })
  }

  ranked.sort((a, b) => a.tier - b.tier || a.index - b.index)
  return ranked.map(item => item.target)
}

export function cloneAssetQuery(query: AssetQuery): AssetQuery {
  return {
    ...query,
    ...(query.advanced && { advanced: structuredClone(query.advanced) }),
    ...(query.color && { color: { ...query.color } }),
    tagIds: [...(query.tagIds ?? [])],
  }
}

export function isSameNavigationLocation(a: AssetQuery, b: AssetQuery): boolean {
  return (
    a.scope === b.scope &&
    (a.folderId ?? null) === (b.folderId ?? null) &&
    (a.batchId ?? null) === (b.batchId ?? null)
  )
}

export function recordRecentFolder(
  recentIds: readonly string[],
  folderId: string,
  limit = MAX_RECENT_FOLDERS,
): string[] {
  if (limit <= 0) return []
  return [folderId, ...recentIds.filter(id => id !== folderId)].slice(0, limit)
}

export function pruneRecentFolders(
  recentIds: readonly string[],
  validFolderIds: ReadonlySet<string>,
): string[] {
  return recentIds.filter(id => validFolderIds.has(id))
}

export function isNavigationEntryValid(
  entry: NavigationEntry,
  validFolderIds: ReadonlySet<string> | null,
): boolean {
  if (entry.query.scope !== 'folder') return true
  const folderId = entry.query.folderId ?? null
  if (!folderId) return false
  return validFolderIds === null || validFolderIds.has(folderId)
}

export function pruneNavigationStack(
  stack: readonly NavigationEntry[],
  validFolderIds: ReadonlySet<string>,
  removedTagId?: string,
): NavigationEntry[] {
  const result: NavigationEntry[] = []
  for (const entry of stack) {
    if (!isNavigationEntryValid(entry, validFolderIds)) continue
    if (!entry.fromSavedQuery && removedTagId !== undefined && entry.query.tagIds?.includes(removedTagId)) {
      result.push({
        ...entry,
        query: {
          ...entry.query,
          tagIds: entry.query.tagIds.filter(id => id !== removedTagId),
        },
      })
    } else {
      result.push(entry)
    }
  }
  return result
}

export function pushNavigationEntry(
  stack: readonly NavigationEntry[],
  entry: NavigationEntry,
  limit = MAX_NAVIGATION_HISTORY,
): NavigationEntry[] {
  if (limit <= 0) return []
  const next = [...stack, entry]
  return next.length > limit ? next.slice(next.length - limit) : next
}

export function popValidNavigationEntry(
  stack: readonly NavigationEntry[],
  validFolderIds: ReadonlySet<string> | null,
): { entry: NavigationEntry | null; rest: NavigationEntry[] } {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (isNavigationEntryValid(stack[i], validFolderIds)) {
      return { entry: stack[i], rest: stack.slice(0, i) }
    }
  }
  return { entry: null, rest: [] }
}

export function formatNavigationEntryLabel(
  entry: NavigationEntry,
  byId: ReadonlyMap<string, FolderItem>,
): string {
  const t = getT()
  if (entry.query.scope === 'folder') {
    const folder = entry.query.folderId ? byId.get(entry.query.folderId) : undefined
    return folder ? getFolderPath(folder, byId) : t('filter.scope.folder')
  }
  return entry.query.scope === 'all' || entry.query.scope === 'batch'
    ? t(`filter.scope.${entry.query.scope}`)
    : t(`sidebar.scope.${entry.query.scope}`)
}
