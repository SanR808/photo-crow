import type Database from 'better-sqlite3'
import {
  isQueryUuid, normalizeSmartName, parseSavedQuery, serializeSavedQuery,
  type SavedQuery, type SmartFolder,
} from '@photo-crow/shared-types'
import { uuid7 } from './files'

type Row = Omit<SmartFolder, 'query'> & { json: string }

function decode(row: Row | undefined): SmartFolder {
  if (!row) throw new Error('SMART_FOLDER_NOT_FOUND')
  const { json, ...folder } = row
  const parsed = parseSavedQuery(json)
  if (!parsed.ok || !isQueryUuid(folder.id) || normalizeSmartName(folder.name) !== folder.name) {
    throw new Error('INVALID_SMART_FOLDER')
  }
  return { ...folder, query: parsed.query }
}

function checkedName(value: string): string {
  const name = normalizeSmartName(value)
  if (!name) throw new Error('INVALID_SMART_NAME')
  return name
}

// Existing v1 libraries remain readable until their owner opens an upgraded copy.
export function createSmartFolderRepo(db: Database.Database) {
  const available = db.pragma('user_version', { simple: true }) === 2
  const select = `SELECT id, name, color, icon, query_json AS json,
    sort_order AS sortOrder, created_at AS createdAt FROM smart_folders`
  function requireSchema() {
    if (!available) throw new Error('MIGRATION_REQUIRED')
  }

  function getSmartFolder(id: string) {
    requireSchema()
    if (!isQueryUuid(id)) throw new Error('INVALID_SMART_ID')
    return decode(db.prepare<[string], Row>(select + ' WHERE id = ?').get(id))
  }

  return {
    getSmartFolder,
    listSmartFolders(): SmartFolder[] {
      if (!available) return []
      return db.prepare<[], Row>(select + ' ORDER BY sort_order, created_at, id').all().map(decode)
    },
    createSmartFolder(name: string, query: SavedQuery) {
      requireSchema()
      const id = uuid7()
      const json = serializeSavedQuery(query)
      db.prepare('INSERT INTO smart_folders (id, name, query_json, created_at) VALUES (?, ?, ?, ?)')
        .run(id, checkedName(name), json, Date.now())
      return getSmartFolder(id)
    },
    renameSmartFolder(id: string, name: string) {
      getSmartFolder(id)
      db.prepare('UPDATE smart_folders SET name = ? WHERE id = ?').run(checkedName(name), id)
      return getSmartFolder(id)
    },
    deleteSmartFolder(id: string) {
      requireSchema()
      if (!isQueryUuid(id)) throw new Error('INVALID_SMART_ID')
      if (!db.prepare('DELETE FROM smart_folders WHERE id = ?').run(id).changes) {
        throw new Error('SMART_FOLDER_NOT_FOUND')
      }
    },
  }
}
