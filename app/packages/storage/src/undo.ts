import type Database from 'better-sqlite3'
import { MAX_UNDO_DEPTH, type UndoResult, type UndoState, type MergeChoice } from '@photo-crow/shared-types'
import { syncAssetFts } from './fts'

export type TrashFields = {
  isTrashed: number
  trashedAt: number | null
  trashSha256: string | null
  trashSnapshotJson: string | null
}

export type MetaFields = {
  title: string
  author: string
  notes: string
  rating: number
}

export type UndoEntry =
  | { kind: 'meta'; label: string; groupId?: string; changes: Array<{ assetId: string; before: MetaFields; after: MetaFields }> }
  | { kind: 'rating'; label: string; groupId?: string; changes: Array<{ assetId: string; before: number; after: number }> }
  | { kind: 'reviewed'; label: string; groupId?: string; changes: Array<{ assetId: string; before: number | null; after: number | null }> }
  | { kind: 'folder'; label: string; groupId?: string; folderId: string; changes: Array<{ assetId: string; before: boolean; after: boolean }> }
  | { kind: 'tag'; label: string; groupId?: string; tagId: string; changes: Array<{ assetId: string; before: boolean; after: boolean }> }
  | { kind: 'trash'; label: string; groupId?: string; changes: Array<{ assetId: string; before: TrashFields; after: TrashFields }> }

export interface UndoManager {
  getState(): UndoState
  push(entry: UndoEntry): void
  isReplaying(): boolean
  pruneAssets(assetIds: string[]): void
  afterMerge(choice: MergeChoice, secondaryId: string): void
  undo(): UndoResult
  redo(): UndoResult
  clear(): void
}

function withTransaction<T>(db: Database.Database, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = body()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function cloneEntry(entry: UndoEntry): UndoEntry {
  switch (entry.kind) {
    case 'meta':
      return {
        ...entry,
        changes: entry.changes.map(c => ({
          assetId: c.assetId,
          before: { ...c.before },
          after: { ...c.after },
        })),
      }
    case 'rating':
      return {
        ...entry,
        changes: entry.changes.map(c => ({ ...c })),
      }
    case 'reviewed':
      return {
        ...entry,
        changes: entry.changes.map(c => ({ ...c })),
      }
    case 'folder':
      return {
        ...entry,
        changes: entry.changes.map(c => ({ ...c })),
      }
    case 'tag':
      return {
        ...entry,
        changes: entry.changes.map(c => ({ ...c })),
      }
    case 'trash':
      return {
        ...entry,
        changes: entry.changes.map(c => ({
          assetId: c.assetId,
          before: { ...c.before },
          after: { ...c.after },
        })),
      }
  }
}

function filterEntry(entry: UndoEntry, removeSet: Set<string>): { entry: UndoEntry | null; changed: boolean } {
  switch (entry.kind) {
    case 'meta': {
      const next = entry.changes.filter(c => !removeSet.has(c.assetId))
      return { entry: next.length > 0 ? { ...entry, changes: next } : null, changed: next.length !== entry.changes.length }
    }
    case 'rating': {
      const next = entry.changes.filter(c => !removeSet.has(c.assetId))
      return { entry: next.length > 0 ? { ...entry, changes: next } : null, changed: next.length !== entry.changes.length }
    }
    case 'reviewed': {
      const next = entry.changes.filter(c => !removeSet.has(c.assetId))
      return { entry: next.length > 0 ? { ...entry, changes: next } : null, changed: next.length !== entry.changes.length }
    }
    case 'folder': {
      const next = entry.changes.filter(c => !removeSet.has(c.assetId))
      return { entry: next.length > 0 ? { ...entry, changes: next } : null, changed: next.length !== entry.changes.length }
    }
    case 'tag': {
      const next = entry.changes.filter(c => !removeSet.has(c.assetId))
      return { entry: next.length > 0 ? { ...entry, changes: next } : null, changed: next.length !== entry.changes.length }
    }
    case 'trash': {
      const next = entry.changes.filter(c => !removeSet.has(c.assetId))
      return { entry: next.length > 0 ? { ...entry, changes: next } : null, changed: next.length !== entry.changes.length }
    }
  }
}

function trashLabel(count: number, toTrash: boolean): string {
  if (toTrash) return count === 1 ? 'Move to trash' : `Move ${count} items to trash`
  return count === 1 ? 'Restore from trash' : `Restore ${count} items from trash`
}

function keepAffectedChanges(entry: UndoEntry, affectedSet: Set<string>): UndoEntry | null {
  const skipped = new Set(entry.changes.map(c => c.assetId).filter(id => !affectedSet.has(id)))
  const kept = filterEntry(entry, skipped).entry
  if (kept?.kind === 'trash' && skipped.size) {
    kept.label = trashLabel(kept.changes.length, kept.changes[0].after.isTrashed === 1)
  }
  return kept
}

function mergeChanges<T extends { assetId: string; before: unknown; after: unknown }>(
  prev: T[],
  next: T[],
): T[] {
  const byId = new Map<string, T>()
  for (const c of prev) {
    byId.set(c.assetId, c)
  }
  for (const c of next) {
    const existing = byId.get(c.assetId)
    if (existing) {
      byId.set(c.assetId, { ...existing, after: c.after })
    } else {
      byId.set(c.assetId, c)
    }
  }
  return Array.from(byId.values())
}

function mergeGroupedEntries(prev: UndoEntry, next: UndoEntry): UndoEntry | null {
  if (!prev.groupId || !next.groupId || prev.groupId !== next.groupId || prev.kind !== next.kind) {
    return null
  }
  const cloned = cloneEntry(next)
  switch (prev.kind) {
    case 'meta':
      if (cloned.kind !== 'meta') return null
      return { ...prev, changes: mergeChanges(prev.changes, cloned.changes) }
    case 'rating':
      if (cloned.kind !== 'rating') return null
      return { ...prev, changes: mergeChanges(prev.changes, cloned.changes) }
    case 'reviewed':
      if (cloned.kind !== 'reviewed') return null
      return { ...prev, changes: mergeChanges(prev.changes, cloned.changes) }
    case 'folder':
      if (cloned.kind !== 'folder' || prev.folderId !== cloned.folderId) return null
      return { ...prev, changes: mergeChanges(prev.changes, cloned.changes) }
    case 'tag':
      if (cloned.kind !== 'tag' || prev.tagId !== cloned.tagId) return null
      return { ...prev, changes: mergeChanges(prev.changes, cloned.changes) }
    case 'trash': {
      if (cloned.kind !== 'trash') return null
      const changes = mergeChanges(prev.changes, cloned.changes)
      return { ...prev, label: trashLabel(changes.length, changes[0].after.isTrashed === 1), changes }
    }
  }
}

function isValidTrashFields(fields: TrashFields): boolean {
  if (fields.isTrashed === 0) return true
  return (
    fields.isTrashed === 1 &&
    typeof fields.trashedAt === 'number' &&
    Number.isFinite(fields.trashedAt) &&
    typeof fields.trashSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(fields.trashSha256) &&
    typeof fields.trashSnapshotJson === 'string'
  )
}

export function createUndoManager(
  db: Database.Database,
  onChange?: (state: UndoState) => void,
): UndoManager {
  const undoStack: UndoEntry[] = []
  const redoStack: UndoEntry[] = []
  let replaying = false

  function getState(): UndoState {
    const entry = undoStack.at(-1)
    return {
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      undoLabel: entry?.label ?? null,
      ...(entry?.kind === 'trash' && entry.groupId && entry.changes[0]?.after.isTrashed === 1
        ? { undoTrashGroup: { id: entry.groupId, count: entry.changes.length } }
        : {}),
      redoLabel: redoStack.length > 0 ? redoStack[redoStack.length - 1].label : null,
      undoCount: undoStack.length,
      redoCount: redoStack.length,
    }
  }

  function emitChange(): void {
    onChange?.(getState())
  }

  function push(entry: UndoEntry): void {
    if (replaying || entry.changes.length === 0) return
    redoStack.length = 0
    if (entry.groupId && undoStack.length > 0) {
      const merged = mergeGroupedEntries(undoStack[undoStack.length - 1], entry)
      if (merged) {
        undoStack[undoStack.length - 1] = merged
        emitChange()
        return
      }
    }
    undoStack.push(cloneEntry(entry))
    while (undoStack.length > MAX_UNDO_DEPTH) {
      undoStack.shift()
    }
    emitChange()
  }

  function pruneStack(stack: UndoEntry[], removeSet: Set<string>, applies = (_entry: UndoEntry) => true): boolean {
    let changed = false
    for (let i = stack.length - 1; i >= 0; i--) {
      if (!applies(stack[i])) continue
      const filtered = filterEntry(stack[i], removeSet)
      if (!filtered.changed) continue
      changed = true
      if (filtered.entry === null) {
        stack.splice(i, 1)
      } else {
        stack[i] = filtered.entry
      }
    }
    return changed
  }

  function pruneAssets(assetIds: string[]): void {
    if (assetIds.length === 0) return
    const removeSet = new Set(assetIds)
    const undoChanged = pruneStack(undoStack, removeSet)
    const redoChanged = pruneStack(redoStack, removeSet)
    if (undoChanged || redoChanged) {
      emitChange()
    }
  }

  // A previous whole-card edit must never overwrite confirmed notes or a
  // transferred association. Preserve unrelated cards, even within a group.
  function afterMerge(choice: MergeChoice, secondaryId: string) {
    const both = new Set([choice.primaryId, secondaryId])
    const primary = new Set([choice.primaryId])
    let changed = false
    for (const stack of [undoStack, redoStack]) {
      changed = pruneStack(stack, both, e =>
        (e.kind === 'tag' && choice.tagIds.includes(e.tagId)) ||
        (e.kind === 'folder' && choice.folderIds.includes(e.folderId))) || changed
      changed = pruneStack(stack, primary, e =>
        (e.kind === 'meta' && (choice.appendNotes || choice.useRating)) ||
        (e.kind === 'rating' && choice.useRating)) || changed
    }
    if (changed) {
      // An observer cannot invalidate an already committed transfer.
      try { emitChange() } catch { /* getState remains authoritative */ }
    }
  }

  function replay(direction: 'undo' | 'redo'): UndoResult {
    const source = direction === 'undo' ? undoStack : redoStack
    const target = direction === 'undo' ? redoStack : undoStack
    if (source.length === 0) {
      return { ...getState(), applied: false, affectedAssetIds: [] }
    }

    // Keep the command available if BEGIN, the edit or COMMIT fails.
    const entry = source[source.length - 1]
    const affectedAssetIds: string[] = []
    const ftsDocids: number[] = []
    const now = Date.now()

    replaying = true
    try {
      withTransaction(db, () => {
        const assetStmt = db.prepare<[string], { docid: number }>(
          'SELECT docid FROM assets WHERE id = ?',
        )
        const activeOpStmt = db.prepare<[string], { op_id: string }>(
          "SELECT op_id FROM file_ops WHERE asset_id = ? AND state NOT IN ('done', 'cancelled') LIMIT 1",
        )

        switch (entry.kind) {
          case 'meta': {
            const updateStmt = db.prepare(
              'UPDATE assets SET title = ?, author = ?, notes = ?, rating = ?, modified_at = ? WHERE id = ?',
            )
            for (const change of entry.changes) {
              const row = assetStmt.get(change.assetId)
              if (!row) continue
              const value = direction === 'undo' ? change.before : change.after
              updateStmt.run(value.title, value.author, value.notes, value.rating, now, change.assetId)
              affectedAssetIds.push(change.assetId)
              ftsDocids.push(row.docid)
            }
            break
          }
          case 'rating': {
            const updateStmt = db.prepare(
              'UPDATE assets SET rating = ?, modified_at = ? WHERE id = ?',
            )
            for (const change of entry.changes) {
              const row = assetStmt.get(change.assetId)
              if (!row) continue
              const value = direction === 'undo' ? change.before : change.after
              updateStmt.run(value, now, change.assetId)
              affectedAssetIds.push(change.assetId)
            }
            break
          }
          case 'reviewed': {
            const updateStmt = db.prepare(
              'UPDATE assets SET reviewed_at = ?, modified_at = ? WHERE id = ?',
            )
            for (const change of entry.changes) {
              const row = assetStmt.get(change.assetId)
              if (!row) continue
              const value = direction === 'undo' ? change.before : change.after
              updateStmt.run(value, now, change.assetId)
              affectedAssetIds.push(change.assetId)
            }
            break
          }
          case 'folder': {
            const folderExists = db
              .prepare<[string], { id: string }>('SELECT id FROM folders WHERE id = ?')
              .get(entry.folderId)
            if (!folderExists) break
            const insertStmt = db.prepare(
              'INSERT OR IGNORE INTO asset_folders (asset_id, folder_id, added_at) VALUES (?, ?, ?)',
            )
            const deleteStmt = db.prepare(
              'DELETE FROM asset_folders WHERE asset_id = ? AND folder_id = ?',
            )
            for (const change of entry.changes) {
              const row = assetStmt.get(change.assetId)
              if (!row) continue
              const assigned = direction === 'undo' ? change.before : change.after
              if (assigned) {
                insertStmt.run(change.assetId, entry.folderId, now)
              } else {
                deleteStmt.run(change.assetId, entry.folderId)
              }
              affectedAssetIds.push(change.assetId)
            }
            break
          }
          case 'tag': {
            const tagExists = db
              .prepare<[string], { id: string }>('SELECT id FROM tags WHERE id = ?')
              .get(entry.tagId)
            if (!tagExists) break
            const insertStmt = db.prepare(
              "INSERT OR IGNORE INTO asset_tags (asset_id, tag_id, source, confidence) VALUES (?, ?, 'user', NULL)",
            )
            const deleteStmt = db.prepare(
              'DELETE FROM asset_tags WHERE asset_id = ? AND tag_id = ?',
            )
            for (const change of entry.changes) {
              const row = assetStmt.get(change.assetId)
              if (!row) continue
              const assigned = direction === 'undo' ? change.before : change.after
              if (assigned) {
                insertStmt.run(change.assetId, entry.tagId)
              } else {
                deleteStmt.run(change.assetId, entry.tagId)
              }
              affectedAssetIds.push(change.assetId)
              ftsDocids.push(row.docid)
            }
            break
          }
          case 'trash': {
            const clearTrashStmt = db.prepare(`
              UPDATE assets
              SET is_trashed = 0, trashed_at = NULL, trash_sha256 = NULL, trash_snapshot_json = NULL, modified_at = ?
              WHERE id = ? AND is_trashed = 1
            `)
            const setTrashStmt = db.prepare(`
              UPDATE assets
              SET is_trashed = 1, trashed_at = ?, trash_sha256 = ?, trash_snapshot_json = ?, modified_at = ?
              WHERE id = ? AND is_trashed = 0
            `)
            for (const change of entry.changes) {
              const row = assetStmt.get(change.assetId)
              if (!row) continue
              const fields = direction === 'undo' ? change.before : change.after
              if (!isValidTrashFields(fields)) continue
              if (fields.isTrashed === 0 && activeOpStmt.get(change.assetId)) continue
              // A manual return may already have restored this item (ERR-042).
              const result = fields.isTrashed === 0
                ? clearTrashStmt.run(now, change.assetId)
                : setTrashStmt.run(
                  fields.trashedAt,
                  fields.trashSha256,
                  fields.trashSnapshotJson,
                  now,
                  change.assetId,
                )
              if (result.changes === 0) continue
              affectedAssetIds.push(change.assetId)
              ftsDocids.push(row.docid)
            }
            break
          }
        }

        if (ftsDocids.length > 0) {
          syncAssetFts(db, ftsDocids)
        }
      })
    } finally {
      replaying = false
    }

    source.pop()
    const applied = affectedAssetIds.length > 0
    if (applied) {
      // Only push items actually modified by this replay so Redo never touches skipped items (ERR-042).
      const affectedEntry = keepAffectedChanges(entry, new Set(affectedAssetIds))
      if (affectedEntry) target.push(affectedEntry)
    }
    emitChange()

    return {
      ...getState(),
      applied,
      ...(applied && entry.groupId ? { appliedGroupId: entry.groupId } : {}),
      affectedAssetIds,
    }
  }

  function clear(): void {
    const hadEntries = undoStack.length > 0 || redoStack.length > 0
    undoStack.length = 0
    redoStack.length = 0
    if (hadEntries) {
      emitChange()
    }
  }

  return {
    getState,
    push,
    isReplaying: () => replaying,
    pruneAssets,
    afterMerge,
    undo: () => replay('undo'),
    redo: () => replay('redo'),
    clear,
  }
}
