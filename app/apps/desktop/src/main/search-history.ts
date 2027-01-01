import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isQueryUuid, MAX_QUERY_JSON_BYTES, parseSavedQuery, type SavedQuery } from '@photo-crow/shared-types'

const limit = 20

export function historyEntry(value: unknown): SavedQuery | null {
  if (!value || typeof value !== 'object') return null
  const result = parseSavedQuery(value)
  if (!result.ok || !result.query.conditions.some(c => c.field === 'text')) return null
  return result.query
}

// The UI's isolated Electron partition is intentionally ephemeral. Store only
// explicitly submitted searches alongside the per-profile Vault registry.
export function searchHistory(profile: string, vaultId: string) {
  if (!isQueryUuid(vaultId)) throw new Error('INVALID_VAULT')
  const path = join(profile, 'search-history-v1-' + vaultId + '.json')
  function list(): SavedQuery[] {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return []
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > (MAX_QUERY_JSON_BYTES + 1) * limit + 2) {
      throw new Error('INVALID_HISTORY')
    }
    const raw = readFileSync(path, 'utf8')
    let entries: unknown
    try { entries = JSON.parse(raw) } catch { return [] }
    if (!Array.isArray(entries)) return []
    return entries.slice(0, limit).map(historyEntry).filter((item): item is SavedQuery => !!item)
  }
  return {
    list,
    remember(value: SavedQuery) {
      const entry = historyEntry(value)
      if (!entry) throw new Error('INVALID_QUERY')
      const signature = JSON.stringify(entry)
      const previous = list().filter(item => JSON.stringify(item) !== signature)
      const temp = path + '.' + randomUUID()
      writeFileSync(temp, JSON.stringify([entry, ...previous].slice(0, limit)), { flag: 'wx', flush: true })
      try { renameSync(temp, path) } catch (e) { unlinkSync(temp); throw e }
    },
    clear() {
      try { unlinkSync(path) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    },
  }
}
