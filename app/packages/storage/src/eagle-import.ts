import { basename } from 'node:path'
import type Database from 'better-sqlite3'
import type { EaglePreview, ImportBatchProgress, ImportBatchResult } from '@photo-crow/shared-types'
import { readEagle, type EaglePlan } from './eagle-reader'
import { uuid7 } from './files'
import { safeDomainError } from './fts'
import type { createImportEngine, ImportMethod } from './import'

// Match the nth identically named sibling under the same parent. Both systems
// allow homonyms. Never combine two branches or overwrite an existing description.
function mapFolders(db: Database.Database, folders: EaglePlan['folders']) {
  const mapped = new Map<string, string>()
  const byParent = new Map<string | null, Map<string, string[]>>()
  const nextOrder = new Map<string | null, number>()
  const rows = db.prepare<[], {id: string; parent_id: string | null; name: string; sort_order: number}>(
    'SELECT id, parent_id, name, sort_order FROM folders ORDER BY parent_id, sort_order DESC, id DESC',
  )
  for (const row of rows.iterate()) {
    const parent = row.parent_id
    let siblings = byParent.get(parent)
    if (!siblings) {
      siblings = new Map()
      byParent.set(parent, siblings)
      nextOrder.set(parent, row.sort_order + 1)
    }
    const ids = siblings.get(row.name) ?? []
    ids.push(row.id)
    siblings.set(row.name, ids)
  }
  const insert = db.prepare(`
    INSERT INTO folders(id, parent_id, name, description, sort_order, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const now = Date.now()
  for (const folder of folders) {
    const parent = folder.parentId === null ? null : mapped.get(folder.parentId)
    if (parent === undefined || mapped.has(folder.id)) throw safeDomainError('INVALID_EAGLE')
    let id = byParent.get(parent)?.get(folder.name)?.pop()
    if (!id) {
      id = uuid7()
      const order = nextOrder.get(parent) ?? 0
      insert.run(id, parent, folder.name, folder.description, order, now)
      nextOrder.set(parent, order + 1)
    }
    mapped.set(folder.id, id)
  }
  return mapped
}

export function createEagleSession(
  root: string,
  db: Database.Database,
  runBatch: ReturnType<typeof createImportEngine>['runBatch'],
  method: ImportMethod,
  onProgress?: (p: ImportBatchProgress) => void,
  closing?: () => boolean,
) {
  let plan: EaglePlan | undefined
  let busy = false
  let cancelled = false
  const shouldAbort = () => cancelled || !db.open || !!closing?.()

  function begin() {
    if (busy || !db.open) throw safeDomainError('OP_CONFLICT')
    busy = true
    cancelled = false
    plan = undefined
  }

  return {
    cancelEagle() {
      cancelled = true
      plan = undefined
    },
    async previewEagle(library: string): Promise<EaglePreview> {
      begin()
      try {
        const scanned = await readEagle(root, library, shouldAbort)
        if (shouldAbort()) throw safeDomainError('CANCELLED')
        plan = scanned
        return { ...plan.preview }
      } finally {
        busy = false
      }
    },
    async importEagle(batchId: string): Promise<ImportBatchResult> {
      if (!plan) throw safeDomainError('OP_CONFLICT')
      const { items, folders } = plan
      begin()
      try {
        onProgress?.({ batchId, phase: 'importing', total: items.length, done: 0, failed: 0, attention: 0 })
        if (shouldAbort()) throw safeDomainError('CANCELLED')
        const ids = db.transaction(() => mapFolders(db, folders)).immediate()
        const sources = items.map(({ sourcePath, treeStamp, title, notes, rating, tags, sourceUrl, folders }) => ({
          opId: uuid7(), sourcePath, sourceName: basename(sourcePath), treeStamp,
          eagle: { title, notes, rating, tags, sourceUrl, folderIds: folders.map(id => ids.get(id)!) },
        }))
        const result = await runBatch(batchId, sources, { method, onProgress, shouldAbort })
        if (result.total < items.length) result.cancelled = true
        return result
      } finally {
        busy = false
      }
    },
  }
}
