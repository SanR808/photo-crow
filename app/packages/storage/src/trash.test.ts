import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { MAX_UNDO_DEPTH } from '@photo-crow/shared-types'
import { fileIdentity, inspect, uuid7 } from './files'
import { syncAssetFts, verifyFtsConsistency } from './fts'
import { pathKey } from './path'
import { createMetadataRepo } from './metadata'
import { createReconcileEngine } from './reconcile'
import { createTrashEngine } from './trash'
import { createUndoManager } from './undo'
import { openCoreVault } from './vault'

const scratchRoot = resolve(import.meta.dirname, '../../../.scratch')

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeFixture() {
  mkdirSync(scratchRoot, { recursive: true })
  const dir = mkdtempSync(join(realpathSync.native(scratchRoot), 'trash-'))
  const root = join(dir, 'vault')
  const vault = openCoreVault(root)
  const db = vault.db
  const undoEvents: number[] = []
  const undo = createUndoManager(db, state => {
    undoEvents.push(state.undoCount)
  })
  const restoredAssets: Array<{ id: string; rev: number }> = []
  const trash = createTrashEngine(root, db, {
    undo,
    onRestoredAsset: (id, rev) => restoredAssets.push({ id, rev }),
  })

  function seedAsset(opts?: {
    relPath?: string
    bytes?: Buffer
    title?: string
    author?: string
    notes?: string
    rating?: number
    reviewedAt?: number | null
    status?: 'ok' | 'missing'
  }) {
    const id = uuid7()
    const relPath = opts?.relPath ?? `2026/12/img-${id}.png`
    const bytes = opts?.bytes ?? Buffer.from(`png-bytes-${id}`)
    const abs = join(root, relPath)
    mkdirSync(dirname(abs), { recursive: true })
    if (opts?.status !== 'missing') {
      writeFileSync(abs, bytes, { flag: 'wx' })
    }
    const st = opts?.status !== 'missing' ? statSync(abs, { bigint: true }) : null
    const now = Date.now()
    const fileName = relPath.split('/').pop()!
    const hash = sha256(bytes)
    const info = db
      .prepare(`
        INSERT INTO assets(
          id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
          file_size, file_mtime_ms, file_identity, width, height, duration_ms,
          sha256, content_rev, status, title, author, notes, rating, reviewed_at,
          is_trashed, trashed_at, trash_sha256, trash_snapshot_json,
          added_at, created_at, modified_at, extra_json
        ) VALUES (?, ?, ?, ?, ?, 'png', 'image', 'image/png', ?, ?, ?, 100, 100, NULL, ?, 1, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?, '{}')
      `)
      .run(
        id,
        relPath.normalize('NFC'),
        relPath,
        pathKey(relPath),
        fileName,
        bytes.byteLength,
        st ? Math.trunc(Number(st.mtimeMs)) : now,
        st ? fileIdentity(st) : null,
        hash,
        opts?.status ?? 'ok',
        opts?.title ?? '',
        opts?.author ?? '',
        opts?.notes ?? '',
        opts?.rating ?? 0,
        opts?.reviewedAt ?? null,
        now,
        now,
        now,
      )
    syncAssetFts(db, [Number(info.lastInsertRowid)])
    return { id, docid: Number(info.lastInsertRowid), relPath, abs, bytes, hash }
  }

  function getAsset(id: string) {
    return db.prepare<[string], Record<string, unknown>>('SELECT * FROM assets WHERE id = ?').get(id)
  }

  function getOp(opId: string) {
    return db.prepare<[string], Record<string, unknown>>('SELECT * FROM file_ops WHERE op_id = ?').get(opId)
  }

  function cleanup() {
    vault.close()
    if (existsSync(dir)) rmSync(dir, { recursive: true, maxRetries: 5 })
  }

  return { dir, root, vault, db, undo, trash, undoEvents, restoredAssets, seedAsset, getAsset, getOp, cleanup }
}

const cleanups: Array<() => void> = []

afterAll(() => {
  for (const fn of cleanups) {
    try {
      fn()
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('v0.0.4 Trash, Purge (FS-05), Recycle Bin Return & Undo/Redo', () => {
  it('ERR-030: a renamed trash item needs confirmation, then only the confirmed path may be staged', async () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const a = f.seedAsset({ notes: 'keep me' })
    const rec = createReconcileEngine(f.root, f.db)
    f.trash.trashAssets([a.id])
    const moved = join(f.root, 'renamed.png')
    renameSync(a.abs, moved)
    expect(await rec.reconcile({ mode: 'quick' })).toMatchObject({ rebound: 0, newConflicts: 1, adopted: 0 })
    const conflict = rec.listOpenConflicts()[0]
    expect(conflict.reason).toBe('TRASHED_FILE_MOVED')
    expect(f.getAsset(a.id)?.rel_path).toBe(a.relPath)
    expect(f.trash.previewPurge().blockedCount).toBe(1)
    expect(f.trash.stagePurge([a.id])).toHaveLength(0)
    writeFileSync(a.abs, 'new file at old path')
    await rec.resolveConflict(conflict.id, { action: 'rebind', assetId: a.id, relPath: 'renamed.png' })
    expect(f.getAsset(a.id)).toMatchObject({ is_trashed: 1, rel_path: 'renamed.png', notes: 'keep me' })
    expect(f.trash.previewPurge().okIds).toEqual([a.id])
    expect(f.trash.stagePurge([a.id])).toHaveLength(1)
    expect(await rec.reconcile({ mode: 'quick' })).toMatchObject({ markedMissing: 0 })
    expect(f.getAsset(a.id)?.status).toBe('ok')
    expect(readFileSync(a.abs, 'utf8')).toBe('new file at old path')
  })

  it('ERR-032: failed SQLite writes leave Undo, Redo and the edit order intact', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const { id } = f.seedAsset({ rating: 1 })
    const meta = createMetadataRepo(f.db, f.undo)
    meta.setAssetsRating([id], 5)
    for (const action of ['undo', 'redo'] as const) {
      const before = f.undo.getState()
      f.db.pragma('query_only=ON')
      try {
        expect(() => f.undo[action]()).toThrow(/readonly/)
      } finally {
        f.db.pragma('query_only=OFF')
      }
      expect(f.undo.getState()).toEqual(before)
      expect(f.getAsset(id)?.rating).toBe(action === 'undo' ? 5 : 1)
      expect(f.undo[action]().applied).toBe(true)
      expect(f.getAsset(id)?.rating).toBe(action === 'undo' ? 1 : 5)
    }
  })

  it('ERR-032: failed outer COMMIT for a new edit preserves pending Redo', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const { id } = f.seedAsset({ rating: 1 })
    const meta = createMetadataRepo(f.db, f.undo)
    meta.setAssetsRating([id], 4)
    f.undo.undo()
    const before = f.undo.getState()
    f.db.exec(`
      CREATE TABLE injected_failure (id TEXT REFERENCES assets(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER reject_edit AFTER UPDATE OF rating ON assets
      BEGIN INSERT INTO injected_failure VALUES ('missing'); END;
    `)
    expect(() => meta.setAssetsRating([id], 3)).toThrow(/FOREIGN KEY/)
    expect(f.undo.getState()).toEqual(before)
    expect(f.getAsset(id)?.rating).toBe(1)
    f.db.exec('DROP TRIGGER reject_edit; DROP TABLE injected_failure')
    expect(f.undo.redo().applied).toBe(true)
    expect(f.getAsset(id)?.rating).toBe(4)
  })

  it('soft trash keeps original on disk and path occupied; restore clears trash fields; blocks restore on active op', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const asset = f.seedAsset({ relPath: '2026/12/hero.png', bytes: Buffer.from('original-hero-data') })

    f.trash.trashAssets([asset.id])
    const trashed = f.getAsset(asset.id)!
    expect(trashed.is_trashed).toBe(1)
    expect(trashed.trashed_at).toBeTypeOf('number')
    expect(trashed.trash_sha256).toBe(asset.hash)
    expect(typeof trashed.trash_snapshot_json).toBe('string')
    const snapshot = JSON.parse(String(trashed.trash_snapshot_json))
    expect(snapshot.relPath).toBe(asset.relPath)
    expect(snapshot.contentRev).toBe(1)
    expect(existsSync(asset.abs)).toBe(true)
    expect(readFileSync(asset.abs)).toEqual(asset.bytes)

    // Restore clears all 4 trash fields
    f.trash.restoreAssets([asset.id])
    const restored = f.getAsset(asset.id)!
    expect(restored.is_trashed).toBe(0)
    expect(restored.trashed_at).toBeNull()
    expect(restored.trash_sha256).toBeNull()
    expect(restored.trash_snapshot_json).toBeNull()
    expect(existsSync(asset.abs)).toBe(true)

    // Trash again and add active file_op -> restoreAssets must reject with HAS_ACTIVE_OP
    f.trash.trashAssets([asset.id])
    const opId = uuid7()
    const now = Date.now()
    f.db
      .prepare(`
        INSERT INTO file_ops(
          op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
          pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
        ) VALUES (?, NULL, 'purge', ?, 'planned', NULL, NULL, NULL, ?, '{}', NULL, ?, ?)
      `)
      .run(opId, asset.id, pathKey(asset.relPath), now, now)

    expect(() => f.trash.restoreAssets([asset.id])).toThrowError(/HAS_ACTIVE_OP/)
    expect(f.getAsset(asset.id)!.is_trashed).toBe(1)
  })

  it('previewPurge categorizes ok, missing, blocked (active op & conflict) and totalBytes', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const ok1 = f.seedAsset({ bytes: Buffer.alloc(100, 1) })
    const missing1 = f.seedAsset({ status: 'missing', bytes: Buffer.alloc(200, 2) })
    const conflict1 = f.seedAsset({ bytes: Buffer.alloc(300, 3) })
    const active1 = f.seedAsset({ bytes: Buffer.alloc(400, 4) })
    const untrashed = f.seedAsset({ bytes: Buffer.alloc(500, 5) })

    f.trash.trashAssets([ok1.id, missing1.id, conflict1.id, active1.id])

    const now = Date.now()
    f.db
      .prepare('INSERT INTO fs_conflicts(id, reason, candidates_json, detected_at, resolved_at) VALUES (?,?,?,?,NULL)')
      .run(uuid7(), 'external_dup', JSON.stringify({ paths: [pathKey(conflict1.relPath)] }), now)

    f.db
      .prepare(`
        INSERT INTO file_ops(
          op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
          pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
        ) VALUES (?, NULL, 'purge', ?, 'staged', NULL, NULL, NULL, ?, '{}', NULL, ?, ?)
      `)
      .run(uuid7(), active1.id, pathKey(active1.relPath), now, now)

    const preview = f.trash.previewPurge()
    expect(preview.okIds).toEqual([ok1.id])
    expect(preview.missingIds).toEqual([missing1.id])
    expect(preview.missingItems).toEqual([
      { id: missing1.id, fileName: missing1.relPath.split('/').pop()!, relPath: missing1.relPath },
    ])
    expect(preview.blockedCount).toBe(2)
    expect(preview.totalBytes).toBe(100)
    expect(preview.totalCount).toBe(4)

    // Untrashed asset ignored even if explicitly passed
    const subset = f.trash.previewPurge([ok1.id, untrashed.id])
    expect(subset.okIds).toEqual([ok1.id])
    expect(subset.totalCount).toBe(1)
  })

  it('undo/redo covers meta, rating, reviewed, folder, tag, trash, 50-cap, redo clear, pruneAssets and clear', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const a1 = f.seedAsset({ title: 'Initial Title', author: 'Alice', notes: 'Note 1', rating: 1, reviewedAt: null })
    const a2 = f.seedAsset({ title: 'Second Title', author: 'Bob', notes: 'Note 2', rating: 2, reviewedAt: null })
    const now = Date.now()
    const folderId = uuid7()
    const tagId = uuid7()
    f.db
      .prepare("INSERT INTO folders(id, parent_id, name, description, color, icon, sort_order, created_at) VALUES (?, NULL, 'Refs', '', NULL, NULL, 0, ?)")
      .run(folderId, now)
    f.db
      .prepare("INSERT INTO tags(id, name, name_norm, group_id, color, created_at) VALUES (?, 'portrait', 'portrait', NULL, NULL, ?)")
      .run(tagId, now)

    // 1. Meta
    f.db
      .prepare("UPDATE assets SET title = 'Edited', author = 'Carol', notes = 'New Note', rating = 4 WHERE id = ?")
      .run(a1.id)
    syncAssetFts(f.db, [a1.docid])
    f.undo.push({
      kind: 'meta',
      label: 'Edit meta',
      changes: [
        {
          assetId: a1.id,
          before: { title: 'Initial Title', author: 'Alice', notes: 'Note 1', rating: 1 },
          after: { title: 'Edited', author: 'Carol', notes: 'New Note', rating: 4 },
        },
      ],
    })

    // 2. Rating
    f.db.prepare('UPDATE assets SET rating = 5 WHERE id = ?').run(a1.id)
    f.undo.push({ kind: 'rating', label: 'Rate 5', changes: [{ assetId: a1.id, before: 4, after: 5 }] })

    // 3. Reviewed
    f.db.prepare('UPDATE assets SET reviewed_at = ? WHERE id = ?').run(now, a1.id)
    f.undo.push({ kind: 'reviewed', label: 'Mark reviewed', changes: [{ assetId: a1.id, before: null, after: now }] })

    // 4. Folder
    f.db.prepare('INSERT INTO asset_folders(asset_id, folder_id, added_at) VALUES (?, ?, ?)').run(a1.id, folderId, now)
    f.undo.push({ kind: 'folder', label: 'Add to Refs', folderId, changes: [{ assetId: a1.id, before: false, after: true }] })

    // 5. Tag
    f.db.prepare("INSERT INTO asset_tags(asset_id, tag_id, source, confidence) VALUES (?, ?, 'user', NULL)").run(a1.id, tagId)
    syncAssetFts(f.db, [a1.docid])
    f.undo.push({ kind: 'tag', label: 'Add portrait', tagId, changes: [{ assetId: a1.id, before: false, after: true }] })

    // 6. Trash (bulk a1 & a2)
    f.trash.trashAssets([a1.id, a2.id])
    expect(f.getAsset(a1.id)!.is_trashed).toBe(1)
    expect(f.getAsset(a2.id)!.is_trashed).toBe(1)

    // Undo trash
    expect(f.undo.undo().applied).toBe(true)
    expect(f.getAsset(a1.id)!.is_trashed).toBe(0)
    expect(f.getAsset(a2.id)!.is_trashed).toBe(0)

    // Undo tag -> FTS updated
    expect(f.undo.undo().applied).toBe(true)
    expect(f.db.prepare('SELECT 1 FROM asset_tags WHERE asset_id = ? AND tag_id = ?').get(a1.id, tagId)).toBeUndefined()
    expect(verifyFtsConsistency(f.db).ok).toBe(true)

    // Undo folder
    expect(f.undo.undo().applied).toBe(true)
    expect(f.db.prepare('SELECT 1 FROM asset_folders WHERE asset_id = ? AND folder_id = ?').get(a1.id, folderId)).toBeUndefined()

    // Undo reviewed
    expect(f.undo.undo().applied).toBe(true)
    expect(f.getAsset(a1.id)!.reviewed_at).toBeNull()

    // Undo rating
    expect(f.undo.undo().applied).toBe(true)
    expect(f.getAsset(a1.id)!.rating).toBe(4)

    // Undo meta -> FTS updated
    expect(f.undo.undo().applied).toBe(true)
    expect(f.getAsset(a1.id)!.title).toBe('Initial Title')
    expect(verifyFtsConsistency(f.db).ok).toBe(true)

    // Redo meta
    expect(f.undo.redo().applied).toBe(true)
    expect(f.getAsset(a1.id)!.title).toBe('Edited')
    expect(f.undo.getState().canRedo).toBe(true)

    // New edit clears Redo stack
    f.undo.push({ kind: 'rating', label: 'New edit', changes: [{ assetId: a1.id, before: 4, after: 3 }] })
    expect(f.undo.getState().canRedo).toBe(false)
    expect(f.undo.getState().redoCount).toBe(0)

    // Prune removes purged asset from BOTH Undo and Redo stacks
    f.undo.push({
      kind: 'rating',
      label: 'Bulk rate',
      changes: [
        { assetId: a1.id, before: 3, after: 5 },
        { assetId: a2.id, before: 2, after: 5 },
      ],
    })
    f.undo.push({ kind: 'rating', label: 'Only a1', changes: [{ assetId: a1.id, before: 5, after: 4 }] })
    f.undo.undo() // 'Only a1' moves to redoStack!
    expect(f.undo.getState().canRedo).toBe(true)

    f.undo.pruneAssets([a1.id])
    // 'Only a1' dropped from redoStack; 'Bulk rate' retains a2; 'New edit' and 'Edit meta' dropped from undoStack!
    expect(f.undo.getState().canRedo).toBe(false)
    expect(f.undo.getState().undoLabel).toBe('Bulk rate')
    expect(f.undo.getState().undoCount).toBe(1)

    // 50-command cap
    f.undo.clear()
    expect(f.undo.getState().undoCount).toBe(0)
    expect(f.undo.getState().redoCount).toBe(0)
    for (let i = 0; i < MAX_UNDO_DEPTH + 10; i++) {
      f.undo.push({ kind: 'rating', label: `Rate ${i}`, changes: [{ assetId: a2.id, before: 0, after: i % 6 }] })
    }
    expect(f.undo.getState().undoCount).toBe(MAX_UNDO_DEPTH)
    expect(f.undo.getState().undoLabel).toBe(`Rate ${MAX_UNDO_DEPTH + 9}`)

    f.undo.clear()
    expect(f.undo.getState().canUndo).toBe(false)
    expect(f.undo.getState().canRedo).toBe(false)
  })

  it('FS-05.1: external replacement BEFORE purge is blocked (TRASH_FILE_REPLACED) and new file stays untouched', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const asset = f.seedAsset({ bytes: Buffer.from('original-bytes-v1') })
    f.trash.trashAssets([asset.id])

    const replacement = Buffer.from('new-user-artwork-do-not-touch')
    writeFileSync(asset.abs, replacement)

    const grants = f.trash.stagePurge([asset.id])
    expect(grants).toEqual([])
    expect(existsSync(asset.abs)).toBe(true)
    expect(readFileSync(asset.abs)).toEqual(replacement)

    const ops = f.trash.listPurgeAttentionOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].errorCode).toBe('TRASH_FILE_REPLACED')
    expect(ops[0].hasPendingTrashFile).toBe(false)
    expect(f.getAsset(asset.id)).toBeTruthy()

    f.trash.resolvePurgeAttention(ops[0].opId, 'cancel_replaced')
    expect(f.trash.listPurgeAttentionOps()).toHaveLength(0)
    expect(readFileSync(asset.abs)).toEqual(replacement)
  })

  it('FS-05.2: external replacement BETWEEN check and move is blocked (TRASH_FILE_REPLACED)', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const asset = f.seedAsset({ bytes: Buffer.from('original-bytes-race') })
    f.trash.trashAssets([asset.id])

    const replacement = Buffer.from('swapped-during-race-window')
    const grants = f.trash.stagePurge([asset.id], point => {
      if (point === 'before-pending-move') {
        unlinkSync(asset.abs)
        writeFileSync(asset.abs, replacement)
      }
    })

    expect(grants).toEqual([])
    expect(readFileSync(asset.abs)).toEqual(replacement)

    const ops = f.trash.listPurgeAttentionOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].errorCode).toBe('TRASH_FILE_REPLACED')
    expect(f.getAsset(asset.id)).toBeTruthy()
  })

  it('FS-05.3: crash after move (staged) -> recoverPurgeOps marks PURGE_INTERRUPTED_STAGED; return_file preserves occupied path', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const asset = f.seedAsset({ relPath: '2026/12/staged-crash.png', bytes: Buffer.from('staged-crash-bytes') })
    f.trash.trashAssets([asset.id])

    let capturedOpId = ''
    expect(() => {
      f.trash.stagePurge([asset.id], (point, opId) => {
        if (point === 'after-pending-move') {
          capturedOpId = opId!
          throw new Error('simulated crash after move')
        }
      })
    }).toThrow('simulated crash after move')

    expect(f.getOp(capturedOpId)!.state).toBe('staged')
    expect(existsSync(asset.abs)).toBe(false)

    // Place a brand-new user file at the old path before recovery
    const newFileBytes = Buffer.from('new-file-at-old-path')
    writeFileSync(asset.abs, newFileBytes)

    const recovered = f.trash.recoverPurgeOps()
    expect(recovered.attention).toBe(1)

    const ops = f.trash.listPurgeAttentionOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].errorCode).toBe('PURGE_INTERRUPTED_STAGED')
    expect(ops[0].hasPendingTrashFile).toBe(true)
    expect(ops[0].restoredFromState).toBe('staged')

    // Return file MUST NOT overwrite new file at old path!
    f.trash.resolvePurgeAttention(capturedOpId, 'return_file')
    expect(readFileSync(asset.abs)).toEqual(newFileBytes)
    const updated = f.getAsset(asset.id)!
    expect(updated.rel_path).toBe('2026/12/staged-crash-2.png')
    expect(readFileSync(join(f.root, String(updated.rel_path)))).toEqual(asset.bytes)
    expect(verifyFtsConsistency(f.db).ok).toBe(true)
  })

  it('FS-05.4: crash during dispatching (file gone) -> PURGE_DISPATCH_UNKNOWN; delete_card and keep_missing leave new file untouched', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const a1 = f.seedAsset({ relPath: '2026/12/disp-del.png', bytes: Buffer.from('disp-del-bytes') })
    const a2 = f.seedAsset({ relPath: '2026/12/disp-keep.png', bytes: Buffer.from('disp-keep-bytes') })
    f.trash.trashAssets([a1.id, a2.id])

    const grants = f.trash.stagePurge([a1.id, a2.id])
    expect(grants).toHaveLength(2)

    // Simulate OS Recycle Bin took both files, then app crashed before completePurgeDispatch
    for (const g of grants) {
      unlinkSync(join(f.root, g.pendingRel))
    }

    // Place new user files at both old paths
    const new1 = Buffer.from('replacement-1')
    const new2 = Buffer.from('replacement-2')
    writeFileSync(a1.abs, new1)
    writeFileSync(a2.abs, new2)

    const rec = f.trash.recoverPurgeOps()
    expect(rec.attention).toBe(2)

    // Cards MUST still exist!
    expect(f.getAsset(a1.id)).toBeTruthy()
    expect(f.getAsset(a2.id)).toBeTruthy()

    const ops = f.trash.listPurgeAttentionOps()
    const op1 = ops.find(o => o.assetId === a1.id)!
    const op2 = ops.find(o => o.assetId === a2.id)!
    expect(op1.errorCode).toBe('PURGE_DISPATCH_UNKNOWN')
    expect(op1.isPurgeDispatchUnknown).toBe(true)
    expect(op2.errorCode).toBe('PURGE_DISPATCH_UNKNOWN')

    // Resolve op1 with delete_card
    const delRes = f.trash.resolvePurgeAttention(op1.opId, 'delete_card')
    expect(delRes.result.purged).toBe(1)
    expect(f.getAsset(a1.id)).toBeUndefined()
    expect(f.getOp(op1.opId)!.state).toBe('done')
    expect(f.getOp(op1.opId)!.outcome).toBe('purged')
    expect(f.getOp(op1.opId)!.target_path_ci).toBeNull()
    expect(readFileSync(a1.abs)).toEqual(new1)

    // Resolve op2 with keep_missing
    f.trash.resolvePurgeAttention(op2.opId, 'keep_missing')
    expect(f.getAsset(a2.id)!.status).toBe('missing')
    expect(f.getOp(op2.opId)!.state).toBe('cancelled')
    expect(f.getOp(op2.opId)!.outcome).toBe('cancelled')
    expect(f.getOp(op2.opId)!.target_path_ci).toBeNull()
    expect(readFileSync(a2.abs)).toEqual(new2)
    expect(verifyFtsConsistency(f.db).ok).toBe(true)
  })

  it('FS-05.5: shell.trashItem failure keeps file in pending-trash; retry_dispatch succeeds after file disappears', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const asset = f.seedAsset({ bytes: Buffer.from('trash-dispatch-fail') })
    f.trash.trashAssets([asset.id])

    const [grant] = f.trash.stagePurge([asset.id])
    expect(grant).toBeTruthy()
    const pendingAbs = join(f.root, grant.pendingRel)
    expect(existsSync(pendingAbs)).toBe(true)

    // Failure -> TRASH_DISPATCH_FAILED, file stays in pending-trash
    const failRes = f.trash.completePurgeDispatch(grant.opId, false)
    expect(failRes.attention).toBe(1)
    expect(failRes.purged).toBe(0)
    expect(failRes.errors[0].errorCode).toBe('TRASH_DISPATCH_FAILED')
    expect(existsSync(pendingAbs)).toBe(true)
    expect(f.getAsset(asset.id)).toBeTruthy()

    // Retry dispatch -> returns verified grant
    const retry = f.trash.resolvePurgeAttention(grant.opId, 'retry_dispatch')
    expect(retry.dispatchGrant).toBeTruthy()
    expect(retry.dispatchGrant!.opId).toBe(grant.opId)

    // Claiming ok=true while file STILL exists -> TRASH_STILL_PRESENT
    const stillRes = f.trash.completePurgeDispatch(grant.opId, true)
    expect(stillRes.attention).toBe(1)
    expect(stillRes.errors[0].errorCode).toBe('TRASH_STILL_PRESENT')
    expect(f.getAsset(asset.id)).toBeTruthy()

    // Retry again, actually remove pending file, complete ok=true
    const retry2 = f.trash.resolvePurgeAttention(grant.opId, 'retry_dispatch')
    expect(retry2.dispatchGrant).toBeTruthy()
    unlinkSync(pendingAbs)
    const okRes = f.trash.completePurgeDispatch(grant.opId, true)
    expect(okRes.purged).toBe(1)
    expect(f.getAsset(asset.id)).toBeUndefined()
    expect(f.getOp(grant.opId)!.state).toBe('done')
    expect(f.getOp(grant.opId)!.outcome).toBe('purged')
    expect(verifyFtsConsistency(f.db).ok).toBe(true)
  })

  it('FS-05.6: purgeMissingAssets deletes card and FTS only without touching new file at old path', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const missing = f.seedAsset({ relPath: '2026/12/was-missing.png', status: 'missing', bytes: Buffer.from('old-gone') })
    const okAsset = f.seedAsset({ relPath: '2026/12/still-ok.png', status: 'ok', bytes: Buffer.from('keep-me') })
    f.trash.trashAssets([missing.id, okAsset.id])

    // Someone places a brand-new file at missing's old path
    const innocentBytes = Buffer.from('innocent-new-file')
    writeFileSync(missing.abs, innocentBytes)

    const res = f.trash.purgeMissingAssets([missing.id, okAsset.id])
    expect(res.purgedIds).toEqual([missing.id])
    expect(res.skipped).toBe(1)
    expect(f.getAsset(missing.id)).toBeUndefined()
    expect(f.getAsset(okAsset.id)).toBeTruthy()
    expect(readFileSync(missing.abs)).toEqual(innocentBytes)
    expect(verifyFtsConsistency(f.db).ok).toBe(true)
    expect(f.undo.getState().undoLabel).toContain('Move')
    // Undo entry pruned for missing.id, still has okAsset.id
    f.undo.undo()
    expect(f.getAsset(okAsset.id)!.is_trashed).toBe(0)
  })

  it('FS-05.7: file returned from Recycle Bin after done/purged is detected and restored to free or suffixed path', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const a1 = f.seedAsset({ relPath: '2026/12/returned-free.png', bytes: Buffer.from('returned-free-bytes') })
    const a2 = f.seedAsset({ relPath: '2026/12/returned-busy.png', bytes: Buffer.from('returned-busy-bytes') })
    // Catalog format can differ from the extension after a rename.
    f.db.prepare("UPDATE assets SET media_kind='animation', mime_type='image/webp', ext='webp' WHERE id=?").run(a2.id)
    f.trash.trashAssets([a1.id, a2.id])

    const [g1, g2] = f.trash.stagePurge([a1.id, a2.id])
    const trashBin = join(f.dir, 'recycle-bin')
    mkdirSync(trashBin)
    const binFile1 = join(trashBin, 'file1.png')
    const binFile2 = join(trashBin, 'file2.png')
    renameSync(join(f.root, g1.pendingRel), binFile1)
    renameSync(join(f.root, g2.pendingRel), binFile2)

    expect(f.trash.completePurgeDispatch(g1.opId, true).purged).toBe(1)
    expect(f.trash.completePurgeDispatch(g2.opId, true).purged).toBe(1)
    expect(f.getAsset(a1.id)).toBeUndefined()
    expect(f.getAsset(a2.id)).toBeUndefined()

    // Simulate user clicking "Restore" in OS Recycle Bin -> files return to .photocrow/pending-trash/<op_id>/
    renameSync(binFile1, join(f.root, g1.pendingRel))
    renameSync(binFile2, join(f.root, g2.pendingRel))

    // Occupy a2's original path with another file
    const occupyingBytes = Buffer.from('occupying-new-file')
    writeFileSync(a2.abs, occupyingBytes)

    const found = f.trash.scanReturnedPendingTrash()
    expect(found).toHaveLength(2)
    expect(found.find(x => x.opId === g1.opId)?.assetExists).toBe(false)
    expect(found.find(x => x.opId === g2.opId)?.opState).toBe('done')

    // Restore a1 to free original path -> adopted as new card in Inbox, old op stays done/purged
    const r1 = f.trash.restoreReturnedTrash(g1.opId)
    expect(r1.restoredPath).toBe('2026/12/returned-free.png')
    expect(r1.usedFallbackName).toBe(false)
    expect(r1.rebound).toBe(false)
    expect(r1.assetId).not.toBe(a1.id)
    expect(readFileSync(join(f.root, r1.restoredPath))).toEqual(a1.bytes)
    expect(f.getAsset(r1.assetId)!.reviewed_at).toBeNull()
    expect(f.getOp(g1.opId)!.outcome).toBe('purged')

    const adoptOp1 = f.db
      .prepare<[string], { kind: string; state: string; outcome: string }>(
        "SELECT kind, state, outcome FROM file_ops WHERE asset_id = ? AND kind = 'adopt'",
      )
      .get(r1.assetId)
    expect(adoptOp1).toEqual({ kind: 'adopt', state: 'done', outcome: 'adopted' })

    // Restore a2 when original path is occupied -> suffixed -2, BOTH files preserved!
    const r2 = f.trash.restoreReturnedTrash(g2.opId)
    expect(r2.restoredPath).toBe('2026/12/returned-busy-2.png')
    expect(r2.usedFallbackName).toBe(true)
    expect(r2.rebound).toBe(false)
    expect(readFileSync(a2.abs)).toEqual(occupyingBytes)
    expect(readFileSync(join(f.root, r2.restoredPath))).toEqual(a2.bytes)
    expect(f.db.prepare('SELECT media_kind, mime_type, ext FROM assets WHERE id=?').get(r2.assetId))
      .toEqual({ media_kind: 'animation', mime_type: 'image/webp', ext: 'webp' })
    expect(f.trash.scanReturnedPendingTrash()).toHaveLength(0)
    expect(verifyFtsConsistency(f.db).ok).toBe(true)
  })

  it('FS-05.3b: recoverPurgeOps upgrades planned op with verified file in pending-trash to PURGE_INTERRUPTED_STAGED', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const asset = f.seedAsset({ relPath: '2026/12/planned-moved.png', bytes: Buffer.from('moved-before-db-update') })
    f.trash.trashAssets([asset.id])

    const opId = uuid7()
    const now = Date.now()
    const pendingDir = join(f.root, '.photocrow', 'pending-trash', opId)
    mkdirSync(pendingDir, { recursive: true })
    renameSync(asset.abs, join(pendingDir, 'planned-moved.png'))
    const replacement = Buffer.from('replacement-after-move')
    writeFileSync(asset.abs, replacement)

    f.db
      .prepare(`
        INSERT INTO file_ops(
          op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
          pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
        ) VALUES (?, NULL, 'purge', ?, 'planned', NULL, NULL, NULL, ?, ?, NULL, ?, ?)
      `)
      .run(
        opId,
        asset.id,
        pathKey(asset.relPath),
        JSON.stringify({
          version: 1,
          originalRelPath: asset.relPath,
          fileName: 'planned-moved.png',
          expectedSha256: asset.hash,
          expectedSize: asset.bytes.byteLength,
          pendingRel: null,
        }),
        now,
        now,
      )

    const rec = f.trash.recoverPurgeOps()
    expect(rec.attention).toBe(1)
    const [op] = f.trash.listPurgeAttentionOps()
    expect(op.errorCode).toBe('PURGE_INTERRUPTED_STAGED')
    expect(op.hasPendingTrashFile).toBe(true)
    expect(op.restoredFromState).toBe('planned')
    // Legacy payload without a pre-move identity supports return only.
    expect(op.canRetry).toBe(false)
    expect(() => f.trash.resolvePurgeAttention(opId, 'retry_dispatch')).toThrow()
    expect(readFileSync(asset.abs)).toEqual(replacement)
  })

  it('security audit regressions: HIGH-1 active purge blocks restoreReturnedTrash, MEDIUM-4 manualReview blocks retry_dispatch, MEDIUM-8 purgeMissingAssets honors open conflict', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)

    // HIGH-1: dispatching purge op cannot be passed to restoreReturnedTrash.
    const a1 = f.seedAsset({ relPath: '2026/12/active-purge.png', bytes: Buffer.from('active-purge-bytes') })
    f.trash.trashAssets([a1.id])
    const [g1] = f.trash.stagePurge([a1.id])
    expect(() => f.trash.restoreReturnedTrash(g1.opId)).toThrow()
    expect(f.getOp(g1.opId)!.state).toBe('dispatching')

    // MEDIUM-4: restored-frozen purge op with manualReview=true blocks retry_dispatch & sets canRetry=false.
    f.db
      .prepare("UPDATE file_ops SET state = 'attention', error_code = 'RESTORED_REQUIRES_REVIEW', payload_json = ? WHERE op_id = ?")
      .run(
        JSON.stringify({
          version: 1,
          originalRelPath: a1.relPath,
          fileName: 'active-purge.png',
          expectedSha256: a1.hash,
          expectedSize: a1.bytes.byteLength,
          pendingRel: g1.pendingRel,
          restoredFromState: 'dispatching',
          manualReview: true,
        }),
        g1.opId,
      )
    const [attn] = f.trash.listPurgeAttentionOps()
    expect(attn.canRetry).toBe(false)
    expect(() => f.trash.resolvePurgeAttention(g1.opId, 'retry_dispatch')).toThrow()

    // MEDIUM-8: purgeMissingAssets skips trashed missing asset referenced by open fs_conflict.
    const a2 = f.seedAsset({ relPath: '2026/12/conflict-miss.png', status: 'missing', bytes: Buffer.from('miss-conflict') })
    f.trash.trashAssets([a2.id])
    f.db
      .prepare('INSERT INTO fs_conflicts(id, reason, candidates_json, detected_at, resolved_at) VALUES (?, ?, ?, ?, NULL)')
      .run(uuid7(), 'AMBIGUOUS_MOVE', JSON.stringify({ paths: [pathKey(a2.relPath)] }), Date.now())
    const res = f.trash.purgeMissingAssets([a2.id])
    expect(res.purged).toBe(0)
    expect(res.skipped).toBe(1)
    expect(f.getAsset(a2.id)).toBeDefined()
  })

  it('ERR-036: retry_dispatch rejects sibling duplicate copy and altered pending file identity', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const bytes = Buffer.from('same-bytes-for-retry-guard')
    const asset = f.seedAsset({ relPath: '2026/12/z.png', bytes })
    f.trash.trashAssets([asset.id])
    const [grant] = f.trash.stagePurge([asset.id])
    const failRes = f.trash.completePurgeDispatch(grant.opId, false)
    expect(failRes.attention).toBe(1)

    // Add a byte-identical sibling copy named a.png next to z.png inside pending-trash/<opId>/.
    const pendingDir = dirname(join(f.root, grant.pendingRel))
    const siblingPath = join(pendingDir, 'a.png')
    writeFileSync(siblingPath, bytes)

    const [attn] = f.trash.listPurgeAttentionOps()
    expect(attn.canRetry).toBe(false)
    expect(() => f.trash.resolvePurgeAttention(grant.opId, 'retry_dispatch')).toThrow()
    expect(existsSync(siblingPath)).toBe(true)
    expect(existsSync(join(f.root, grant.pendingRel))).toBe(true)
  })

  it.each(['original', 'replacement', 'renamed'])(
    'ERR-036: crash between rename and staged commit, pending file = %s',
    variant => {
      const f = makeFixture()
      cleanups.push(f.cleanup)
      const asset = f.seedAsset({ relPath: '2026/12/z.png', notes: 'retain' })
      const approved = fileIdentity(statSync(asset.abs, { bigint: true }))
      f.trash.trashAssets([asset.id])
      f.db.exec(`
        CREATE TEMP TRIGGER fail_stage BEFORE UPDATE OF state ON file_ops
        WHEN NEW.state = 'staged' BEGIN SELECT RAISE(ABORT, 'staging interrupted'); END
      `)
      expect(() => f.trash.stagePurge([asset.id])).toThrow('staging interrupted')
      f.db.exec('DROP TRIGGER fail_stage')
      const opId = f.db.prepare("SELECT op_id FROM file_ops WHERE kind = 'purge' AND state = 'planned'").pluck().get() as string
      const payload = JSON.parse(String(f.getOp(opId)!.payload_json))
      expect(payload).toMatchObject({ expectedIdentity: approved, pendingRel: null })
      const pendingRel = `.photocrow/pending-trash/${opId}/z.png`
      const pending = join(f.root, pendingRel)
      expect(fileIdentity(statSync(pending, { bigint: true }))).toBe(approved)
      const original = variant === 'renamed' ? join(dirname(pending), 'other.png') : join(f.dir, 'kept')
      if (variant !== 'original') renameSync(pending, original)
      if (variant === 'replacement') {
        writeFileSync(pending, asset.bytes, { flag: 'wx' })
        expect(fileIdentity(statSync(pending, { bigint: true }))).not.toBe(approved)
      }

      expect(f.trash.recoverPurgeOps().attention).toBe(1)
      expect(f.trash.listPurgeAttentionOps()[0].canRetry).toBe(variant === 'original')
      if (variant === 'original') {
        const grant = f.trash.resolvePurgeAttention(opId, 'retry_dispatch').dispatchGrant!
        expect(grant.pendingRel).toBe(pendingRel)
        expect(`${grant.dev}:${grant.ino}`).toBe(approved)
        return
      }
      expect(() => f.trash.resolvePurgeAttention(opId, 'retry_dispatch')).toThrow()
      const recovered = JSON.parse(String(f.getOp(opId)!.payload_json))
      expect(recovered.pendingProof).toBeNull()
      if (variant === 'replacement') {
        // Simulate the stale authority already saved by 019 before an upgrade.
        for (const restoredFromState of ['planned', 'dispatching']) {
          const stale = { ...recovered, restoredFromState, pendingRel, pendingProof: inspect(f.root, pendingRel) }
          f.db.prepare('UPDATE file_ops SET payload_json = ? WHERE op_id = ?').run(JSON.stringify(stale), opId)
          expect(f.trash.listPurgeAttentionOps()[0].canRetry).toBe(false)
          expect(() => f.trash.resolvePurgeAttention(opId, 'retry_dispatch')).toThrow()
        }
        expect(readFileSync(pending)).toEqual(asset.bytes)
      }
      expect(readFileSync(original)).toEqual(asset.bytes)
      expect(f.getAsset(asset.id)).toMatchObject({ notes: 'retain', is_trashed: 1 })
      expect(f.getOp(opId)!.state).toBe('attention')
    },
  )

  it('ERR-037: restoreReturnedTrash adopts v1 bytes as separate card when asset moved to v2', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const v1Bytes = Buffer.from('version-1-bytes')
    const v2Bytes = Buffer.from('version-2-bytes-updated')
    const asset = f.seedAsset({ relPath: '2026/12/edited.png', bytes: v1Bytes })
    f.trash.trashAssets([asset.id])
    const [grant] = f.trash.stagePurge([asset.id])
    const pendingAbs = join(f.root, grant.pendingRel)
    const savedV1 = readFileSync(pendingAbs)
    unlinkSync(pendingAbs)
    f.trash.completePurgeDispatch(grant.opId, true)

    // Recreate asset as v2 on disk and in DB (simulating keep_missing + external edit to v2).
    const v2Hash = sha256(v2Bytes)
    writeFileSync(asset.abs, v2Bytes)
    f.db
      .prepare("INSERT INTO assets(id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type, file_size, file_mtime_ms, file_identity, width, height, duration_ms, sha256, content_rev, status, title, author, notes, rating, reviewed_at, is_trashed, trashed_at, trash_sha256, trash_snapshot_json, added_at, created_at, modified_at, extra_json) VALUES (?, ?, ?, ?, 'edited.png', 'png', 'image', 'image/png', ?, 1, '99:99', NULL, NULL, NULL, ?, 2, 'ok', 'v2-title', '', 'v2-note', 0, NULL, 0, NULL, NULL, NULL, 1, 1, 1, '{}')")
      .run(asset.id, asset.relPath, asset.relPath, pathKey(asset.relPath), v2Bytes.byteLength, v2Hash)
    f.db
      .prepare("UPDATE file_ops SET state = 'cancelled', outcome = 'cancelled', target_path_ci = NULL WHERE op_id = ?")
      .run(grant.opId)

    // Return v1 bytes into pending-trash/<opId>/.
    mkdirSync(dirname(pendingAbs), { recursive: true })
    writeFileSync(pendingAbs, savedV1)

    const result = f.trash.restoreReturnedTrash(grant.opId)
    expect(result.rebound).toBe(false)
    expect(result.assetId).not.toBe(asset.id)
    expect(result.usedFallbackName).toBe(true)

    const v2Card = f.getAsset(asset.id)!
    expect(v2Card.sha256).toBe(v2Hash)
    expect(v2Card.content_rev).toBe(2)
    expect(readFileSync(asset.abs)).toEqual(v2Bytes)
    expect(readFileSync(join(f.root, result.restoredPath))).toEqual(v1Bytes)
  })

  it('ERR-042: partial Undo only puts actually reverted items onto Redo stack', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const a = f.seedAsset({ relPath: '2026/12/u-a.png', bytes: Buffer.from('undo-a') })
    const b = f.seedAsset({ relPath: '2026/12/u-b.png', bytes: Buffer.from('undo-b') })
    f.trash.trashAssets([a.id, b.id])
    const [grantB] = f.trash.stagePurge([b.id])
    f.trash.completePurgeDispatch(grantB.opId, false)

    // Undo skips B because B has an active attention op; only A is restored.
    const undoRes = f.undo.undo()
    expect(undoRes.affectedAssetIds).toEqual([a.id])
    expect(f.getAsset(a.id)!.is_trashed).toBe(0)
    expect(f.getAsset(b.id)!.is_trashed).toBe(1)

    // Manually return B and restore B from trash.
    f.trash.resolvePurgeAttention(grantB.opId, 'return_file')
    f.trash.restoreAssets([b.id])
    expect(f.getAsset(b.id)!.is_trashed).toBe(0)

    // Undo restore of B so we have redo? Wait: redo stack was cleared by restoreAssets; test Redo directly BEFORE restoreAssets!
    const f2 = makeFixture()
    cleanups.push(f2.cleanup)
    const a2 = f2.seedAsset({ relPath: '2026/12/u2-a.png', bytes: Buffer.from('undo2-a') })
    const b2 = f2.seedAsset({ relPath: '2026/12/u2-b.png', bytes: Buffer.from('undo2-b') })
    f2.trash.trashAssets([a2.id, b2.id])
    const [grantB2] = f2.trash.stagePurge([b2.id])
    f2.trash.completePurgeDispatch(grantB2.opId, false)
    const u2 = f2.undo.undo()
    expect(u2.affectedAssetIds).toEqual([a2.id])
    // Return B2 & clear its is_trashed without pushing to undo stack (simulating manual state fix).
    f2.trash.resolvePurgeAttention(grantB2.opId, 'return_file')
    f2.db.prepare('UPDATE assets SET is_trashed = 0, trashed_at = NULL, trash_sha256 = NULL, trash_snapshot_json = NULL WHERE id = ?').run(b2.id)

    const redoRes = f2.undo.redo()
    expect(redoRes.affectedAssetIds).toEqual([a2.id])
    expect(f2.getAsset(a2.id)!.is_trashed).toBe(1)
    expect(f2.getAsset(b2.id)!.is_trashed).toBe(0)
  })

  it.each(['before', 'after'])('ERR-042: manual return %s grouped Undo stays out of Redo', when => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    const a = f.seedAsset()
    const b = f.seedAsset()
    const c = f.seedAsset()
    const group = uuid7()
    f.trash.trashAssets([a.id, b.id], group)
    f.trash.trashAssets([c.id], group)
    const [op] = f.trash.stagePurge([b.id])
    f.trash.completePurgeDispatch(op.opId, false)
    if (when === 'before') expect(f.trash.restoreReturnedTrash(op.opId).rebound).toBe(true)
    expect(f.undo.undo().affectedAssetIds).toEqual([a.id, c.id])
    if (when === 'after') expect(f.trash.restoreReturnedTrash(op.opId).rebound).toBe(true)
    expect(f.getAsset(b.id)!.is_trashed).toBe(0)
    expect(f.undo.redo().affectedAssetIds).toEqual([a.id, c.id])
    expect(f.getAsset(b.id)!.is_trashed).toBe(0)
    expect(f.trash.previewPurge().okCount).toBe(2)
  })

  it('ERR-044: consecutive grouped trashAssets chunks merge into a single Undo command', () => {
    const f = makeFixture()
    cleanups.push(f.cleanup)
    // Batch only fixture setup. The two edits and Undo commit independently.
    const ids = f.db.transaction(() =>
      Array.from({ length: 501 }, (_, i) =>
        f.seedAsset({ relPath: `2026/12/bulk-${i}.png`, bytes: Buffer.from(`bulk-${i}`) }).id,
      ),
    )()
    const groupId = uuid7()
    f.trash.trashAssets(ids.slice(0, 500), groupId)
    expect(f.undo.getState().undoTrashGroup).toEqual({ id: groupId, count: 500 })
    f.trash.trashAssets(ids.slice(500), groupId)

    expect(f.undo.getState().undoCount).toBe(1)
    expect(f.undo.getState().undoTrashGroup).toEqual({ id: groupId, count: 501 })
    expect(f.undo.getState().undoLabel).toBe('Move 501 items to trash')
    const undoRes = f.undo.undo()
    expect(f.undo.getState()).not.toHaveProperty('undoTrashGroup')
    expect(undoRes.affectedAssetIds).toHaveLength(501)
    const stillTrashed = Number(f.db.prepare('SELECT count(*) FROM assets WHERE is_trashed = 1').pluck().get())
    expect(stillTrashed).toBe(0)
  })
})
