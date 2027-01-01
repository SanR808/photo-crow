import { isQueryUuid } from '@photo-crow/shared-types'

export const UNGROUPED = 'ungrouped'

export function toggleTagSection(collapsed: ReadonlySet<string>, id: string) {
  const next = new Set(collapsed)
  if (!next.delete(id)) next.add(id)
  return next
}

// Keep only identifiers in this window's session. No names or search text.
const storageKey = (vaultId: string) => 'tag-sections:' + vaultId

export function readCollapsedTags(vaultId?: string) {
  if (vaultId) {
    try {
      const ids: unknown = JSON.parse(sessionStorage.getItem(storageKey(vaultId)) ?? '[]')
      if (Array.isArray(ids) && ids.every(id => id === UNGROUPED || isQueryUuid(id))) return new Set<string>(ids)
    } catch { /* Storage may be unavailable or contain malformed JSON. */ }
  }
  return new Set<string>()
}

export function rememberCollapsedTags(vaultId: string | undefined, ids: ReadonlySet<string>) {
  if (!vaultId) return
  try {
    if (ids.size) sessionStorage.setItem(storageKey(vaultId), JSON.stringify([...ids]))
    else sessionStorage.removeItem(storageKey(vaultId))
  } catch { /* React state still lasts for the open library. */ }
}
