import type Database from 'better-sqlite3'
import { importDestination, isTreePath } from './tree'
import type { AttentionOpItem, ImportBatchItemDetail, ImportBatchSummary } from '@photo-crow/shared-types'

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

type OpRow = {
  op_id: string
  batch_id: string | null
  kind: 'import' | 'adopt'
  asset_id: string
  result_asset_id: string | null
  state: string
  outcome: string | null
  target_path_ci: string | null
  payload_json: string
  error_code: string | null
  created_at: number
  updated_at: number
  surviving_asset_id: string | null
}

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed payload.
  }
  return {}
}

function extractFileName(row: OpRow, payload: Record<string, unknown>): string {
  if (typeof payload.sourceName === 'string' && payload.sourceName) return payload.sourceName
  if (typeof payload.fileName === 'string' && payload.fileName) return payload.fileName
  return row.op_id
}

function extractRelPath(row: OpRow, payload: Record<string, unknown>): string | null {
  if (typeof payload.target === 'string' && payload.target) return payload.target
  if (typeof payload.relPath === 'string' && payload.relPath) return payload.relPath
  return row.target_path_ci
}

function computeActions(row: OpRow, payload: Record<string, unknown>): { canRetry: boolean; canCancel: boolean } {
  if (row.state !== 'attention') {
    return { canRetry: false, canCancel: false }
  }
  const manualReview = payload.manualReview === true || row.error_code === 'RESTORED_REQUIRES_REVIEW'
  return {
    canRetry: row.kind === 'import' && payload.last !== 'planned' && !manualReview && row.error_code !== 'DUPLICATE_SHA256',
    canCancel: true,
  }
}

export function listImportBatches(db: Database.Database, limit = 50): ImportBatchSummary[] {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 50))
  const rows = db
    .prepare<[], OpRow>(`
      SELECT fo.op_id, fo.batch_id, fo.kind, fo.asset_id, fo.result_asset_id,
             fo.state, fo.outcome, fo.target_path_ci, fo.payload_json, fo.error_code,
             fo.created_at, fo.updated_at, a.id AS surviving_asset_id
      FROM file_ops fo
      LEFT JOIN assets a ON a.id = COALESCE(fo.result_asset_id, fo.asset_id)
      WHERE fo.kind IN ('import', 'adopt')
      ORDER BY fo.created_at DESC, fo.op_id DESC
    `)
    .all()

  const groups = new Map<
    string,
    {
      batchId: string
      hasImport: boolean
      hasClipboard: boolean
      hasClip: boolean
      sourceAdded: number
      merged: number
      createdAt: number
      total: number
      imported: number
      adopted: number
      skipped: number
      failed: number
      attention: number
      retryableCount: number
      survivingIds: Set<string>
    }
  >()

  for (const row of rows) {
    const batchId = row.batch_id ?? row.op_id
    const payload = parsePayload(row.payload_json)
    let group = groups.get(batchId)
    if (!group) {
      group = {
        batchId,
        hasImport: false,
        hasClipboard: false,
        hasClip: false,
        sourceAdded: 0,
        merged: 0,
        createdAt: row.created_at,
        total: 0,
        imported: 0,
        adopted: 0,
        skipped: 0,
        failed: 0,
        attention: 0,
        retryableCount: 0,
        survivingIds: new Set<string>(),
      }
      groups.set(batchId, group)
    }

    if (row.kind === 'import') group.hasImport = true
    if (payload.sourceKind === 'clipboard') group.hasClipboard = true
    if (payload.sourceKind === 'clip') group.hasClip = true
    if (row.created_at < group.createdAt) group.createdAt = row.created_at
    group.total++

    if (payload.exactMerged === true && (row.outcome === 'source_added' || row.outcome === 'opened')) {
      group.merged++
      if (row.surviving_asset_id) group.survivingIds.add(row.surviving_asset_id)
    } else if (row.state === 'done') {
      if (row.outcome === 'imported') group.imported++
      else if (row.outcome === 'adopted') group.adopted++
      else if (row.outcome === 'source_added') group.sourceAdded++
      if (row.surviving_asset_id) group.survivingIds.add(row.surviving_asset_id)
    } else if (row.state === 'cancelled') {
      if (row.outcome === 'skipped' || row.outcome === 'opened' || row.error_code === 'DUPLICATE_SHA256') group.skipped++
      else group.failed++
    } else if (row.state === 'attention') {
      group.attention++
      if (computeActions(row, payload).canRetry) {
        group.retryableCount++
      }
    }
  }

  return Array.from(groups.values())
    .sort((a, b) => b.createdAt - a.createdAt || b.batchId.localeCompare(a.batchId))
    .slice(0, safeLimit)
    .map(g => {
      const kind: 'import' | 'adopt' = g.hasImport ? 'import' : 'adopt'
      const sourceKind: ImportBatchSummary['sourceKind'] =
        kind === 'adopt' ? 'adopt' : g.hasClip ? 'clip' : g.hasClipboard ? 'clipboard' : 'files'
      return {
        batchId: g.batchId,
        kind,
        sourceKind,
        createdAt: g.createdAt,
        total: g.total,
        imported: g.imported,
        adopted: g.adopted,
        ...(g.hasClip ? { sourceAdded: g.sourceAdded } : {}),
        ...(g.merged ? { merged: g.merged } : {}),
        skipped: g.skipped,
        failed: g.failed,
        attention: g.attention,
        retryableCount: g.retryableCount,
        survivingAssetCount: g.survivingIds.size,
      }
    })
}

export function getImportBatchItems(db: Database.Database, batchId: string): ImportBatchItemDetail[] {
  const rows = db
    .prepare<[string], OpRow & { in_inbox: number }>(`
      SELECT fo.op_id, fo.batch_id, fo.kind, fo.asset_id, fo.result_asset_id,
             fo.state, fo.outcome, fo.target_path_ci, fo.payload_json, fo.error_code,
             fo.created_at, fo.updated_at, a.id AS surviving_asset_id,
             (a.id IS NOT NULL AND a.reviewed_at IS NULL AND a.is_trashed = 0) AS in_inbox
      FROM file_ops fo
      LEFT JOIN assets a ON a.id = COALESCE(fo.result_asset_id, fo.asset_id)
      WHERE fo.kind IN ('import', 'adopt')
        AND COALESCE(fo.batch_id, fo.op_id) = ?
      ORDER BY fo.created_at ASC, fo.op_id ASC
    `)
    .all(batchId)

  return rows.map(row => {
    const payload = parsePayload(row.payload_json)
    const { canRetry, canCancel } = computeActions(row, payload)
    const targetId = payload.targetFolderId
    const destination = targetId === undefined || (typeof targetId === 'string' && UUID_RE.test(targetId))
      ? importDestination(db, targetId, isTreePath(payload.treePath) ? payload.treePath : undefined)
      : {}
    return {
      opId: row.op_id,
      ...destination,
      ...(destination.missingTarget && row.outcome === 'imported' && row.in_inbox ? { inInbox: true as const } : {}),
      fileName: extractFileName(row, payload),
      state: row.state,
      outcome: payload.exactMerged === true ? 'merged' : row.outcome,
      assetId: row.result_asset_id ?? row.surviving_asset_id ?? null,
      relPath: extractRelPath(row, payload),
      errorCode: row.error_code,
      canRetry,
      canCancel,
    }
  })
}

export function listImportAttentionOps(db: Database.Database): AttentionOpItem[] {
  const rows = db
    .prepare<[], OpRow>(`
      SELECT fo.op_id, fo.batch_id, fo.kind, fo.asset_id, fo.result_asset_id,
             fo.state, fo.outcome, fo.target_path_ci, fo.payload_json, fo.error_code,
             fo.created_at, fo.updated_at, NULL AS surviving_asset_id
      FROM file_ops fo
      WHERE fo.kind IN ('import', 'adopt')
        AND fo.state = 'attention'
      ORDER BY fo.updated_at DESC, fo.op_id ASC
    `)
    .all()

  return rows.map(row => {
    const payload = parsePayload(row.payload_json)
    const { canRetry, canCancel } = computeActions(row, payload)
    const restoredFromState =
      typeof payload.restoredFromState === 'string' ? payload.restoredFromState : null
    return {
      opId: row.op_id,
      batchId: row.batch_id,
      kind: row.kind,
      assetId: row.asset_id,
      state: row.state,
      errorCode: row.error_code,
      fileName: extractFileName(row, payload),
      relPath: extractRelPath(row, payload),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      canRetry,
      canCancel,
      restoredFromState,
    }
  })
}
