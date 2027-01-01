import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type Database from 'better-sqlite3'
import sharp from 'sharp'
import type {
  ClipImport,
  AssetDetail,
  AssetItem,
  AssetPage,
  AssetPageCursor,
  AssetStatus,
  ConflictResolution,
  DiagnosticsSnapshot,
  DragGrant,
  DragItem,
  DuplicatePreviewResult,
  ImportBatchProgress,
  ImportBatchResult,
  ImportItemSummary,
  MediaGrant,
  MediaKind,
  MoveTrashCandidate,
  PurgeAttentionAction,
  ReconcileMode,
  RevealGrant,
  SnapshotKind,
  VaultSnapshot,
} from '@photo-crow/shared-types'
import { mediaFormat, MAX_DRAG_ITEMS, MAX_PASTE_BYTES, THUMB_RECIPE } from '@photo-crow/shared-types'
import { openCatalog } from './catalog'
import { createSnapshot, listSnapshots, openVerifiedSnapshot, shouldCreateDailySnapshot } from './backup'
import { renderClipboardImage } from './clipboard-image'
import { runMaintenance } from './diagnostics'
import { createEagleSession } from './eagle-import'
import { type ExportOsFoldersCallOptions, exportFolderCollection, exportLibraryToOsFolders, exportMetadataJson } from './export'
import { type TreeStamp, checkInput, fileIdentity, isExternalTreeEntry, readVideoHeader, uuid7 } from './files'
import { safeDomainError } from './fts'
import { getImportBatchItems, listImportAttentionOps, listImportBatches } from './history'
import { type ImportMethod, createImportEngine, legacyBranchProofs } from './import'
import { isCandidateImageExt, videoContainer } from './media-probe'
import { createMetadataRepo } from './metadata'
import { acquire, databasePath, diagnostics, privatePath, readVaultManifest, requireTestVolume } from './ownership'
import { pathKey, safePath } from './path'
import { createQueryEngine } from './query'
import { createReconcileEngine } from './reconcile'
import { createTrashEngine } from './trash'
import { isServiceDirName, walkExternalFolder } from './tree'
import { type UndoManager, createUndoManager } from './undo'

export type AssetForThumb = {
  id: string
  contentRev: number
  relPath: string
  mimeType: string
  status: string
  isTrashed: number
  fileSize: number
  fileMtimeMs: number
  sha256: string
  fileIdentity: string | null
}

type AssetRow = {
  id: string
  docid: number
  file_name: string
  ext: string
  media_kind: MediaKind
  mime_type: string
  width: number | null
  height: number | null
  file_size: number
  sha256: string
  content_rev: number
  added_at: number
  rel_path: string
  status: AssetStatus
  title: string
  author: string
  rating: number
  reviewed_at: number | null
}

type AuthorizeRow = {
  id: string
  content_rev: number
  rel_path: string
  rel_path_raw: string
  rel_path_ci: string
  ext: string
  media_kind: MediaKind
  mime_type: string
  file_size: number
  file_mtime_ms: number
  file_identity: string | null
  status: string
  is_trashed: number
}

type ThumbAssetRow = {
  id: string
  content_rev: number
  rel_path_raw: string
  rel_path_ci: string
  ext: string
  media_kind: MediaKind
  mime_type: string
  status: string
  is_trashed: number
  file_size: number
  file_mtime_ms: number
  sha256: string
  file_identity: string | null
}


function createLayout(root: string, name = 'Photo Crow'): string {
  const manifest = {
    vaultId: randomUUID(),
    name: name.trim() || 'Photo Crow',
    createdAt: Date.now(),
    formatVersion: 1,
  }
  writeFileSync(privatePath(root, 'vault.json'), JSON.stringify(manifest), { flag: 'wx', flush: true })
  for (const dir of ['backups', 'staging', 'pending-trash', 'thumbs/sm', 'thumbs/md', 'proxies']) {
    mkdirSync(safePath(root, '.photocrow/' + dir), { recursive: true })
  }
  writeFileSync(
    privatePath(root, 'README.txt'),
    'Библиотека Photo Crow. Закройте приложение перед копированием всей папки.\r\n' +
      'Сохраняйте оригиналы и .photocrow вместе. При ошибке открытия оставьте исходную копию без изменений.\r\n',
    { flag: 'wx', flush: true },
  )
  return manifest.vaultId
}

function readVaultId(root: string): string {
  return readVaultManifest(root).vaultId
}

function acquireVaultLock(root: string, fresh: boolean): () => void {
  try {
    return acquire(root, fresh)
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')
    ) {
      throw Object.assign(new Error('Vault already locked', { cause: error }), { code: 'VAULT_BUSY' })
    }
    throw error
  }
}

function mapAssetRow(row: AssetRow): AssetItem {
  return {
    id: row.id,
    docid: row.docid,
    fileName: row.file_name,
    ext: row.ext,
    mediaKind: row.media_kind,
    mimeType: row.mime_type,
    width: row.width,
    height: row.height,
    fileSize: row.file_size,
    sha256: row.sha256,
    contentRev: row.content_rev,
    addedAt: row.added_at,
    relPath: row.rel_path,
    status: row.status,
    title: row.title,
    author: row.author,
    rating: row.rating,
    reviewedAt: row.reviewed_at,
  }
}

function mapThumbRow(row: ThumbAssetRow): AssetForThumb {
  return {
    id: row.id,
    contentRev: row.content_rev,
    relPath: row.rel_path_raw,
    mimeType: row.mime_type,
    status: row.status,
    isTrashed: row.is_trashed,
    fileSize: row.file_size,
    fileMtimeMs: row.file_mtime_ms,
    sha256: row.sha256,
    fileIdentity: row.file_identity,
  }
}

export function openCoreVault(
  root: string,
  opts?: {
    method?: ImportMethod
    expectedVaultId?: string
    allowCreate?: boolean
    initialSchema?: 1 // Internal legacy fixture creation only.
    lastWalCheckpointOk?: boolean | null
    vaultName?: string
    onImportProgress?: (p: ImportBatchProgress) => void
    onUndoChange?: (state: ReturnType<UndoManager['getState']>) => void
    onAssetModified?: (assetId: string, contentRev: number) => void
    shouldAbortImport?: () => boolean
  },
) {
  requireTestVolume(root)
  const location = safePath(dirname(root), basename(root))
  const fresh = !lstatSync(location, { throwIfNoEntry: false })
  let expectedId: string | undefined
  let vaultName = opts?.vaultName?.trim() || 'Photo Crow'

  if (fresh) {
    if (opts?.expectedVaultId || opts?.allowCreate === false) throw new Error('Registered Vault missing')
    // Exclusive creation: two competing first launches cannot both initialize.
    mkdirSync(location)
    mkdirSync(safePath(root, '.photocrow'))
  } else {
    const manifest = readVaultManifest(root)
    if (opts?.expectedVaultId && manifest.vaultId !== opts.expectedVaultId) {
      throw new Error('Registered Vault identity mismatch')
    }
    expectedId = manifest.vaultId
    vaultName = manifest.name
    for (const name of ['library.db', 'vault.lock.db']) {
      if (lstatSync(databasePath(root, name)).size < 100) throw new Error('Incomplete Vault')
    }
  }

  const release = acquireVaultLock(root, fresh)
  let stop: (() => void) | undefined
  let catalog: Database.Database | undefined
  let closed = false
  let lastWalCheckpointOk = opts?.lastWalCheckpointOk ?? null
  let undoRef: UndoManager | undefined

  function close(): boolean | null {
    if (closed) return lastWalCheckpointOk
    closed = true
    undoRef?.clear()
    try {
      if (catalog?.open) {
        try {
          const res = catalog.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>
          lastWalCheckpointOk = Array.isArray(res) && res.length === 1 && res[0].busy === 0
        } catch {
          lastWalCheckpointOk = false
        }
        catalog.close()
      }
    } finally {
      try {
        stop?.()
      } finally {
        release()
      }
    }
    return lastWalCheckpointOk
  }

  try {
    const vaultId = fresh ? createLayout(root, vaultName) : readVaultId(root)
    if (!fresh && expectedId !== vaultId) throw new Error('Vault changed during open')
    const sessionId = randomUUID()
    catalog = openCatalog(root, vaultId, fresh ? () => {} : undefined, opts?.initialSchema)
    stop = diagnostics(root, vaultId, fresh)
    const db = catalog
    const schema = Number(db.pragma('user_version', { simple: true }))
    const undo = createUndoManager(db, opts?.onUndoChange)
    undoRef = undo
    const importEngine = createImportEngine(root, db)
    const recovery = importEngine.recover()
    const recoveredOps = recovery.recovered
    const metadata = createMetadataRepo(db, undo)
    const query = createQueryEngine(db)
    const trash = createTrashEngine(root, db, {
      undo,
      onRestoredAsset: (id, rev) => opts?.onAssetModified?.(id, rev),
    })
    const purgeRecovery = trash.recoverPurgeOps()
    const reconcileEngine = createReconcileEngine(root, db, {
      onModifiedAsset: (id, rev) => opts?.onAssetModified?.(id, rev),
      getAssetDetail: id => metadata.getAssetDetail(id),
    })
    const defaultMethod: ImportMethod = opts?.method ?? 'link'
    const defaultOnProgress = opts?.onImportProgress

    // Auto-create a daily verified snapshot on open when library already has assets.
    try {
      const existingAssets = Number(db.prepare('SELECT count(*) FROM assets').pluck().get() ?? 0)
      if (!fresh && existingAssets > 0 && shouldCreateDailySnapshot(root, vaultId)) {
        createSnapshot(root, db, vaultId, 'daily')
      }
    } catch {
      // Non-fatal: surface snapshot status in diagnostics without blocking open.
    }

    const assetCountStmt = db
      .prepare("SELECT count(*) FROM assets WHERE is_trashed = 0 AND status = 'ok'")
      .pluck()
    const trashedCountStmt = db
      .prepare('SELECT count(*) FROM assets WHERE is_trashed = 1')
      .pluck()
    const missingCountStmt = db
      .prepare("SELECT count(*) FROM assets WHERE is_trashed = 0 AND status = 'missing'")
      .pluck()
    const sqliteVersionStmt = db.prepare('SELECT sqlite_version()').pluck()
    const listFirstStmt = db.prepare<[number], AssetRow>(`
      SELECT id, docid, file_name, ext, media_kind, mime_type, width, height,
             file_size, sha256, content_rev, added_at, rel_path, status,
             title, author, rating, reviewed_at
      FROM assets
      WHERE is_trashed = 0 AND status = 'ok'
      ORDER BY added_at DESC, docid DESC
      LIMIT ?
    `)
    const listAfterStmt = db.prepare<[number, number, number, number], AssetRow>(`
      SELECT id, docid, file_name, ext, media_kind, mime_type, width, height,
             file_size, sha256, content_rev, added_at, rel_path, status,
             title, author, rating, reviewed_at
      FROM assets
      WHERE is_trashed = 0 AND status = 'ok'
        AND (added_at < ? OR (added_at = ? AND docid < ?))
      ORDER BY added_at DESC, docid DESC
      LIMIT ?
    `)
    const revealAssetStmt = db.prepare<[string], AuthorizeRow>(`
      SELECT id, content_rev, rel_path, rel_path_raw, rel_path_ci, ext, media_kind, mime_type,
             file_size, file_mtime_ms, file_identity, status, is_trashed
      FROM assets
      WHERE id = ? AND status = 'ok' AND is_trashed = 0
    `)
    const authAssetStmt = db.prepare<[string, number], AuthorizeRow>(`
      SELECT id, content_rev, rel_path, rel_path_raw, rel_path_ci, ext, media_kind, mime_type,
             file_size, file_mtime_ms, file_identity, status, is_trashed
      FROM assets
      WHERE id = ? AND content_rev = ? AND status = 'ok' AND is_trashed = 0
    `)
    const activeOpStmt = db.prepare<[string, string, string]>(`
      SELECT 1 FROM file_ops
      WHERE state NOT IN ('done', 'cancelled')
        AND (asset_id = ? OR result_asset_id = ? OR target_path_ci = ?)
      LIMIT 1
    `)
    const openConflictStmt = db.prepare<[string]>(`
      SELECT 1 FROM fs_conflicts c, json_each(c.candidates_json, '$.paths')
      WHERE c.resolved_at IS NULL
        AND json_type(c.candidates_json, '$.paths') = 'array'
        AND json_each.type = 'text'
        AND json_each.value = ?
      LIMIT 1
    `)
    const thumbAssetStmt = db.prepare<[string, number], ThumbAssetRow>(`
      SELECT id, content_rev, rel_path_raw, rel_path_ci, ext, media_kind, mime_type, status, is_trashed,
             file_size, file_mtime_ms, sha256, file_identity
      FROM assets
      WHERE id = ? AND content_rev = ? AND media_kind IN ('image', 'animation')
    `)
    const allImageAssetsStmt = db.prepare<[], ThumbAssetRow>(`
      SELECT id, content_rev, rel_path_raw, rel_path_ci, ext, media_kind, mime_type, status, is_trashed,
             file_size, file_mtime_ms, sha256, file_identity
      FROM assets
      WHERE status = 'ok' AND is_trashed = 0 AND media_kind IN ('image', 'animation')
      ORDER BY added_at DESC, docid DESC
    `)

    function snapshot(thumbGen: number): VaultSnapshot {
      const sqlite = sqliteVersionStmt.get()
      if (typeof sqlite !== 'string') throw new Error('SQLite version unavailable')
      const undoState = undo.getState()
      const snaps = listSnapshots(root, vaultId)
      return {
        vaultId,
        vaultName,
        sessionId,
        schema,
        migrated: fresh,
        lastWalCheckpointOk,
        readOnly: false,
        sqlite,
        sharp: sharp.versions.sharp,
        vips: sharp.versions.vips,
        assetCount: Number(assetCountStmt.get() ?? 0),
        trashedCount: Number(trashedCountStmt.get() ?? 0),
        thumbRecipe: THUMB_RECIPE,
        thumbGen,
        pendingAttention: importEngine.countAttention(),
        openConflicts: reconcileEngine.listOpenConflicts().length,
        returnedTrash: trash.scanReturnedPendingTrash().length,
        interruptedPastes: recovery.interruptedPastes,
        recoveredOps: recoveredOps + purgeRecovery.attention,
        canUndo: undoState.canUndo,
        canRedo: undoState.canRedo,
        undoLabel: undoState.undoLabel,
        redoLabel: undoState.redoLabel,
        lastSnapshotAt: snaps.find(s => s.verified)?.createdAt ?? null,
      }
    }

    function listAssets(cursor?: AssetPageCursor | null, limit = 100): AssetPage {
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 100))
      const total = Number(assetCountStmt.get() ?? 0)
      const rows = cursor
        ? listAfterStmt.all(cursor.addedAt, cursor.addedAt, cursor.docid, safeLimit + 1)
        : listFirstStmt.all(safeLimit + 1)
      const hasMore = rows.length > safeLimit
      const pageRows = hasMore ? rows.slice(0, safeLimit) : rows
      const last = hasMore ? pageRows[pageRows.length - 1] : undefined
      return {
        items: pageRows.map(mapAssetRow),
        nextCursor: last ? { addedAt: last.added_at, docid: last.docid } : null,
        total,
      }
    }

    async function importPng(png: Uint8Array): Promise<ImportBatchResult> {
      if (!(png instanceof Uint8Array) || !png.byteLength || png.byteLength > MAX_PASTE_BYTES) {
        throw new Error('Invalid pasted image')
      }
      const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
      return importEngine.runBatch(uuid7(), [{
        opId: uuid7(), sourceName: `Clipboard-${stamp}.png`, png,
      }], { method: defaultMethod, onProgress: defaultOnProgress })
    }

    async function importFiles(
      paths: string[],
      callOpts?: {
        viewed?: import('./files').ViewedStamp
        keepCopies?: boolean
        batchId?: string
        method?: ImportMethod
        onProgress?: (p: ImportBatchProgress) => void
        onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void
      },
    ): Promise<ImportBatchResult> {
      const batchId = callOpts?.batchId ?? uuid7()
      if (callOpts?.viewed && paths.length !== 1) throw new Error('Expected one viewed file')
      const sources = paths.map(p => ({
        opId: uuid7(),
        treeStamp: callOpts?.viewed,
        sourcePath: p,
        sourceName: basename(p),
      }))
      return importEngine.runBatch(batchId, sources, {
        keepCopies: callOpts?.keepCopies,
        method: callOpts?.method ?? defaultMethod,
        onProgress: callOpts?.onProgress ?? defaultOnProgress,
        shouldAbort: opts?.shouldAbortImport,
        onCommittedMoveSource: callOpts?.onCommittedMoveSource,
      })
    }

    async function importFolder(
      folderPath: string,
      callOpts?: {
        keepCopies?: boolean
        batchId?: string
        method?: ImportMethod
        onProgress?: (p: ImportBatchProgress) => void
        onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void
      },
    ): Promise<ImportBatchResult> {
      const batchId = callOpts?.batchId ?? uuid7()
      const onProgress = callOpts?.onProgress ?? defaultOnProgress
      onProgress?.({
        batchId,
        phase: 'scanning',
        total: 0,
        done: 0,
        failed: 0,
        attention: 0,
      })
      const { sources, scan } = await walkExternalFolder(
        root, folderPath, opts?.shouldAbortImport, legacyBranchProofs(db),
      )
      const result = await importEngine.runBatch(batchId, sources, {
        keepCopies: callOpts?.keepCopies,
        method: callOpts?.method ?? defaultMethod,
        onProgress,
        shouldAbort: opts?.shouldAbortImport,
        onCommittedMoveSource: callOpts?.onCommittedMoveSource,
      })
      return { ...result, scan }
    }

    async function importDrop(
      paths: string[],
      callOpts: {
        sessionId: string
        targetFolderId?: string | null
        keepCopies?: boolean
        batchId?: string
        method?: ImportMethod
        onProgress?: (p: ImportBatchProgress) => void
        onCommittedMoveSource?: (candidate: MoveTrashCandidate) => void
      },
    ): Promise<ImportBatchResult> {
      if (callOpts.sessionId !== sessionId) {
        throw Object.assign(new Error('Vault or session changed'), { code: 'OP_CONFLICT' })
      }
      const targetFolderId = callOpts.targetFolderId ?? undefined
      if (targetFolderId !== undefined) {
        const exists = db.prepare<[string], number>('SELECT 1 FROM folders WHERE id = ?').pluck().get(targetFolderId)
        if (exists === undefined) throw safeDomainError('NOT_FOUND')
      }
      const batchId = callOpts.batchId ?? uuid7()
      const onProgress = callOpts.onProgress ?? defaultOnProgress
      onProgress?.({
        batchId,
        phase: 'scanning',
        total: 0,
        done: 0,
        failed: 0,
        attention: 0,
      })

      const within = (base: string, p: string): boolean => {
        const rel = relative(base, p)
        return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
      }

      const vaultReal = realpathSync.native(root)
      // NTFS can store distinct NFC and NFD entries. The portable Vault path
      // key is for destinations only. Preserve the spelling and order of inputs.
      const unique = new Set(paths)
      const seenEntries = new Set<string>()

      const scan: NonNullable<ImportBatchResult['scan']> = {
        nestedVaults: [],
        unreadable: [],
        skippedLinks: 0,
        unsupported: 0,
      }
      let scannedAnyDir = false
      const sources: Array<{
        opId: string
        sourcePath: string
        sourceName: string
        treePath?: string[]
        treeStamp?: TreeStamp
        targetFolderId?: string
      }> = []
      const legacy = targetFolderId ? new Map() : legacyBranchProofs(db)
      const withTarget = targetFolderId !== undefined ? { targetFolderId } : {}

      for (const rawPath of unique) {
        if (typeof rawPath !== 'string' || !isAbsolute(rawPath) || rawPath.includes('\0')) {
          scan.unreadable.push('.')
          continue
        }
        const resolved = resolve(rawPath)
        const name = basename(resolved) || '.'
        let st
        try {
          st = lstatSync(resolved, { bigint: true })
        } catch {
          if (resolved.split(sep).some(seg => isServiceDirName(seg))) {
            scan.unreadable.push(name)
          } else {
            sources.push({ opId: uuid7(), sourcePath: resolved, sourceName: name, ...withTarget })
          }
          continue
        }
        if (st.isSymbolicLink()) {
          scan.skippedLinks++
          continue
        }
        // Case variants of the same Windows entry count once. A folded name
        // alone is insufficient, including in case-sensitive directories.
        const key = process.platform === 'win32'
          ? `${fileIdentity(st)}:${resolved.toLowerCase()}`
          : resolved
        if (seenEntries.has(key)) continue
        seenEntries.add(key)
        if (st.isDirectory()) {
          scannedAnyDir = true
          const walked = await walkExternalFolder(root, resolved, opts?.shouldAbortImport, legacy)
          for (const src of walked.sources) {
            sources.push({ ...src, ...withTarget })
          }
          const formatEntry = (e: string) => (e === '.' ? name : unique.size > 1 ? `${name}/${e}` : e)
          for (const e of walked.scan.nestedVaults) scan.nestedVaults.push(formatEntry(e))
          for (const e of walked.scan.unreadable) scan.unreadable.push(formatEntry(e))
          scan.skippedLinks += walked.scan.skippedLinks
          scan.unsupported += walked.scan.unsupported
        } else if (st.isFile()) {
          let real: string
          try {
            real = realpathSync.native(resolved)
          } catch {
            scan.unreadable.push(name)
            continue
          }
          if (within(vaultReal, real)) {
            sources.push({ opId: uuid7(), sourcePath: resolved, sourceName: name, ...withTarget })
          } else if (
            resolved.split(sep).some(seg => isServiceDirName(seg)) ||
            real.split(sep).some(seg => isServiceDirName(seg))
          ) {
            scan.unreadable.push(name)
          } else if (relative(resolved, real) !== '') {
            scan.skippedLinks++
          } else if (!isExternalTreeEntry(real) || !isExternalTreeEntry(resolved)) {
            scan.nestedVaults.push(name)
          } else {
            sources.push({ opId: uuid7(), sourcePath: resolved, sourceName: name, ...withTarget })
          }
        } else {
          scan.unreadable.push(name)
        }
      }

      const result = await importEngine.runBatch(batchId, sources, {
        keepCopies: callOpts.keepCopies,
        method: callOpts.method ?? defaultMethod,
        onProgress,
        shouldAbort: opts?.shouldAbortImport,
        onCommittedMoveSource: callOpts.onCommittedMoveSource,
      })
      const hasScan =
        scannedAnyDir ||
        scan.nestedVaults.length > 0 ||
        scan.unreadable.length > 0 ||
        scan.skippedLinks > 0 ||
        scan.unsupported > 0
      return hasScan ? { ...result, scan } : result
    }

    function checkedOriginal(session: string, id: string, rev: number, forDrag = false) {
      if (!db.open || session !== sessionId || !Number.isSafeInteger(rev) || rev < 1) {
        throw new Error('Session or revision mismatch')
      }
      const row = authAssetStmt.get(id, rev)
      if (!row) throw new Error('Asset unavailable')
      if (
        row.rel_path.startsWith('.photocrow/') ||
        row.rel_path_raw.startsWith('.photocrow/') ||
        row.rel_path_ci.startsWith('.photocrow/')
      ) {
        throw new Error('Protected asset path')
      }
      if (
        row.rel_path_ci !== pathKey(row.rel_path) ||
        row.rel_path_ci !== pathKey(row.rel_path_raw)
      ) {
        throw new Error('Asset path normalization mismatch')
      }
      const format = mediaFormat(row.media_kind, row.mime_type, row.ext)
      if (!format || (!format.original && !forDrag)) {
        throw new Error('Unsupported media MIME type')
      }
      if (activeOpStmt.get(row.id, row.id, row.rel_path_ci)) {
        throw new Error('Asset has an active file operation')
      }
      if (openConflictStmt.get(row.rel_path_ci)) {
        throw new Error('Asset path has an open conflict')
      }
      const file = safePath(root, row.rel_path_raw)
      const actual = lstatSync(file, { bigint: true })
      if (!actual.isFile() || actual.nlink < 1n) {
        throw new Error('Invalid asset file')
      }
      if (actual.size !== BigInt(row.file_size)) {
        throw new Error('Asset file size changed')
      }
      if (row.file_identity !== null && fileIdentity(actual) !== row.file_identity) {
        throw new Error('Asset file identity changed')
      }
      if (Number(actual.mtimeMs) !== row.file_mtime_ms) {
        throw new Error('Asset file modified')
      }
      // A same-size rewrite may even restore mtime. Compare the container to
      // the probed catalog format, not the filename (MOV under .mp4 is valid).
      if (!forDrag && row.media_kind === 'video') {
        const head = readVideoHeader(root, row.rel_path_raw, actual) // includes checkInput
        if (videoContainer(head) !== row.ext) throw new Error('Video container changed')
      } else {
        checkInput(root, actual)
      }
      return { row, file, actual }
    }

    function authorizeAsset(session: string, id: string, rev: number, kind: 'asset' | 'original'): MediaGrant {
      const { row, actual } = checkedOriginal(session, id, rev)
      return {
        kind,
        rel: row.rel_path_raw,
        dev: String(actual.dev),
        ino: String(actual.ino),
        size: Number(actual.size),
        mtimeNs: String(actual.mtimeNs),
        ctimeNs: String(actual.ctimeNs),
        mime: row.mime_type,
      }
    }

    function authorizeDrag(session: string, items: DragItem[]): DragGrant[] {
      if (!items.length || items.length > MAX_DRAG_ITEMS) throw new Error('Invalid drag selection')
      const seen = new Set<string>()
      for (const item of items) {
        if (seen.has(item.id)) throw new Error('Duplicate drag selection')
        seen.add(item.id)
      }
      // This synchronous operation runs in the sole writer. A failed member
      // aborts the whole reply, never handing out a partial selection.
      return items.map(({ id, contentRev }) => {
        const { row, file, actual } = checkedOriginal(session, id, contentRev, true)
        if (!isCandidateImageExt(file)) {
          throw new Error('Original unavailable for drag')
        }
        return {
          kind: 'drag', session, id, contentRev, file, rel: row.rel_path_raw,
          dev: String(actual.dev), ino: String(actual.ino), size: Number(actual.size),
          mtimeNs: String(actual.mtimeNs), ctimeNs: String(actual.ctimeNs),
        }
      })
    }

    function isSafeAssetPath(relPathRaw: string): boolean {
      if (/^\.photocrow(?:\/|$)/i.test(relPathRaw)) return false
      try {
        safePath(root, relPathRaw)
        return true
      } catch {
        return false
      }
    }

    function getAssetForThumb(id: string, rev: number): AssetForThumb | null {
      const row = thumbAssetStmt.get(id, rev)
      if (!row || !mediaFormat(row.media_kind, row.mime_type, row.ext)?.thumbnail) return null
      if (row.rel_path_ci !== pathKey(row.rel_path_raw)) return null
      if (!isSafeAssetPath(row.rel_path_raw)) return null
      if (activeOpStmt.get(row.id, row.id, row.rel_path_ci)) return null
      if (openConflictStmt.get(row.rel_path_ci)) return null
      return mapThumbRow(row)
    }

    function listAllImageAssets(): AssetForThumb[] {
      return allImageAssetsStmt
        .all()
        .filter(
          row =>
            mediaFormat(row.media_kind, row.mime_type, row.ext)?.thumbnail &&
            row.rel_path_ci === pathKey(row.rel_path_raw) &&
            isSafeAssetPath(row.rel_path_raw) &&
            !activeOpStmt.get(row.id, row.id, row.rel_path_ci) &&
            !openConflictStmt.get(row.rel_path_ci),
        )
        .map(mapThumbRow)
    }

    function cancelAttention(opId: string): ImportItemSummary {
      return importEngine.cancelAttention(opId)
    }

    function authorizeReveal(session: string, id: string): RevealGrant {
      if (!db.open || session !== sessionId) {
        throw new Error('Session mismatch')
      }
      const row = revealAssetStmt.get(id)
      if (!row) throw new Error('Asset unavailable')
      if (
        row.rel_path.startsWith('.photocrow/') ||
        row.rel_path_raw.startsWith('.photocrow/') ||
        row.rel_path_ci.startsWith('.photocrow/')
      ) {
        throw new Error('Protected asset path')
      }
      if (
        row.rel_path_ci !== pathKey(row.rel_path) ||
        row.rel_path_ci !== pathKey(row.rel_path_raw)
      ) {
        throw new Error('Asset path normalization mismatch')
      }
      if (activeOpStmt.get(row.id, row.id, row.rel_path_ci)) {
        throw new Error('Asset has an active file operation')
      }
      if (openConflictStmt.get(row.rel_path_ci)) {
        throw new Error('Asset path has an open conflict')
      }
      const file = safePath(root, row.rel_path_raw)
      const actual = lstatSync(file, { bigint: true })
      if (!actual.isFile() || actual.nlink < 1n) {
        throw new Error('Invalid asset file')
      }
      if (actual.size !== BigInt(row.file_size)) {
        throw new Error('Asset file size changed')
      }
      if (row.file_identity !== null) {
        if (fileIdentity(actual) !== row.file_identity) {
          throw new Error('Asset file identity changed')
        }
      } else if (Number(actual.mtimeMs) !== row.file_mtime_ms) {
        throw new Error('Asset file modified')
      }
      // Block hardlink aliases pointing to private .photocrow metadata (ERR-019 / DATA 3.2).
      checkInput(root, actual)
      return {
        rel: row.rel_path_raw,
        dev: String(actual.dev),
        ino: String(actual.ino),
      }
    }

    function getDiagnostics(thumbDiagnostics: { iccFallbacks: number; lastError: string | null }): DiagnosticsSnapshot {
      const sqlite = String(sqliteVersionStmt.get() ?? '')
      const attentionOps = [
        ...listImportAttentionOps(db),
        ...trash.listPurgeAttentionOps(),
      ].sort((a, b) => b.updatedAt - a.updatedAt)
      return {
        vaultId,
        vaultName,
        readOnly: false,
        schema,
        sqlite,
        sharp: sharp.versions.sharp,
        vips: sharp.versions.vips,
        assetCount: Number(assetCountStmt.get() ?? 0),
        trashedCount: Number(trashedCountStmt.get() ?? 0),
        missingCount: Number(missingCountStmt.get() ?? 0),
        lastWalCheckpointOk,
        snapshots: listSnapshots(root, vaultId),
        lastReconcile: reconcileEngine.getLastReport(),
        conflicts: reconcileEngine.listOpenConflicts(),
        attentionOps,
        returnedTrash: trash.scanReturnedPendingTrash(),
        thumbDiagnostics,
      }
    }

    return {
      root,
      vaultId,
      vaultName,
      sessionId,
      readOnly: false as const,
      db,
      snapshot,
      assetCount: () => Number(assetCountStmt.get() ?? 0),
      listAssets,
      importFiles,
      async importClip(input: ClipImport) {
        if (input.vaultId !== vaultId || input.sessionId !== sessionId) {
          throw Object.assign(new Error('Vault or session changed'), { code: 'OP_CONFLICT' })
        }
        return importEngine.importClip(input, defaultMethod)
      },
      clipStatus: importEngine.clipStatus,
      listDuplicates: importEngine.listDuplicates,
      async renderDuplicatePreview(session: string, opId: string): Promise<DuplicatePreviewResult> {
        if (!db.open || session !== sessionId) {
          return { ok: false, kind: 'duplicate-preview', opId, reason: 'STALE' }
        }
        return importEngine.renderDuplicatePreview(opId)
      },
      resolveDuplicate: importEngine.resolveDuplicate,
      exactInput: importEngine.exactInput,
      cleanUnusedStage: importEngine.cleanUnusedStage,
      importPng,
      importFolder,
      importDrop,
      ...createEagleSession(root, db, importEngine.runBatch, defaultMethod, defaultOnProgress, opts?.shouldAbortImport),
      authorizeAsset,
      authorizeDrag,
      authorizeReveal,
      copyAssetImage: (session: string, assetId: string) => renderClipboardImage(root, db, sessionId, session, assetId),
      getAssetForThumb,
      listAllImageAssets,
      cancelAttention,
      retryAttention: (opId: string) => importEngine.retryAttention(opId),
      queryAssets: query.queryAssets,
      // Reconciliation & conflicts
      reconcile: (mode: ReconcileMode) => reconcileEngine.reconcile({ mode }),
      listConflicts: () => reconcileEngine.listOpenConflicts(),
      resolveConflict: (conflictId: string, resolution: ConflictResolution) =>
        reconcileEngine.resolveConflict(conflictId, resolution),
      relinkMissingAsset: (assetId: string, absPath: string) =>
        reconcileEngine.relinkMissingAsset(assetId, absPath),
      // Trash, purge & returned recycle bin
      trashAssets: (ids: string[], undoGroupId?: string) => trash.trashAssets(ids, undoGroupId),
      restoreAssets: (ids: string[], undoGroupId?: string) => trash.restoreAssets(ids, undoGroupId),
      previewPurge: (ids?: string[]) => trash.previewPurge(ids),
      purgeMissingAssets: (ids: string[]) => trash.purgeMissingAssets(ids),
      stagePurge: (ids: string[]) => trash.stagePurge(ids),
      completePurgeDispatch: (opId: string, ok: boolean) => trash.completePurgeDispatch(opId, ok),
      resolvePurgeAttention: (opId: string, action: PurgeAttentionAction) =>
        trash.resolvePurgeAttention(opId, action),
      restoreReturnedTrash: (opId: string) => trash.restoreReturnedTrash(opId),
      // Undo / Redo
      afterMerge: undo.afterMerge,
      getUndoState: () => undo.getState(),
      undo: () => undo.undo(),
      redo: () => undo.redo(),
      // History, diagnostics, snapshots & export
      listImportHistory: (limit?: number) => listImportBatches(db, limit),
      getImportBatchItems: (batchId: string) => getImportBatchItems(db, batchId),
      getDiagnostics,
      createSnapshot: (kind: SnapshotKind = 'manual') => createSnapshot(root, db, vaultId, kind),
      runMaintenance: (mOpts: { rebuildFts?: boolean; vacuum?: boolean }) => runMaintenance(db, mOpts),
      exportMetadataJson: (destPath: string) => exportMetadataJson(root, db, vaultId, vaultName, destPath),
      exportFolderCollection: (folderId: string, destDir: string) =>
        exportFolderCollection(root, db, vaultId, folderId, destDir),
      exportLibraryToOsFolders: (callOpts: ExportOsFoldersCallOptions) =>
        exportLibraryToOsFolders(root, db, callOpts),
      ...metadata,
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}

/**
 * Opens a verified snapshot strictly read-only (VAULT_BUSY / recovery fallback).
 * Never touches live library.db or vault.lock.db.
 */
export function openReadOnlySnapshotVault(vaultRoot: string, snapshotFileName: string, expectedVaultId?: string) {
  const backupFile = safePath(vaultRoot, `.photocrow/backups/${snapshotFileName}`)
  const verified = openVerifiedSnapshot(backupFile, expectedVaultId)
  const { db } = verified
  const sessionId = randomUUID()
  const vaultName = (() => {
    try {
      return readVaultManifest(vaultRoot).name
    } catch {
      return 'Photo Crow'
    }
  })()
  const metadata = createMetadataRepo(db)
  const query = createQueryEngine(db)
  const sqliteVersionStmt = db.prepare('SELECT sqlite_version()').pluck()
  const assetCountStmt = db.prepare("SELECT count(*) FROM assets WHERE is_trashed = 0 AND status = 'ok'").pluck()
  const trashedCountStmt = db.prepare('SELECT count(*) FROM assets WHERE is_trashed = 1').pluck()
  const missingCountStmt = db.prepare("SELECT count(*) FROM assets WHERE is_trashed = 0 AND status = 'missing'").pluck()
  const listFirstStmt = db.prepare<[number], AssetRow>(`
    SELECT id, docid, file_name, ext, media_kind, mime_type, width, height,
           file_size, sha256, content_rev, added_at, rel_path, status,
           title, author, rating, reviewed_at
    FROM assets
    WHERE is_trashed = 0 AND status = 'ok'
    ORDER BY added_at DESC, docid DESC
    LIMIT ?
  `)
  const listAfterStmt = db.prepare<[number, number, number, number], AssetRow>(`
    SELECT id, docid, file_name, ext, media_kind, mime_type, width, height,
           file_size, sha256, content_rev, added_at, rel_path, status,
           title, author, rating, reviewed_at
    FROM assets
    WHERE is_trashed = 0 AND status = 'ok'
      AND (added_at < ? OR (added_at = ? AND docid < ?))
    ORDER BY added_at DESC, docid DESC
    LIMIT ?
  `)

  return {
    root: vaultRoot,
    vaultId: verified.vaultId,
    vaultName,
    sessionId,
    readOnly: true as const,
    db,
    snapshot(thumbGen: number): VaultSnapshot {
      const snaps = listSnapshots(vaultRoot, verified.vaultId)
      return {
        vaultId: verified.vaultId,
        vaultName,
        sessionId,
        schema: verified.schema,
        migrated: false,
        readOnly: true,
        sqlite: String(sqliteVersionStmt.get() ?? ''),
        sharp: sharp.versions.sharp,
        vips: sharp.versions.vips,
        assetCount: Number(assetCountStmt.get() ?? 0),
        trashedCount: Number(trashedCountStmt.get() ?? 0),
        thumbRecipe: THUMB_RECIPE,
        thumbGen,
        pendingAttention: 0,
        openConflicts: 0,
        returnedTrash: 0,
        recoveredOps: 0,
        interruptedPastes: 0,
        canUndo: false,
        canRedo: false,
        undoLabel: null,
        redoLabel: null,
        lastSnapshotAt: snaps.find(s => s.verified)?.createdAt ?? null,
      }
    },
    listAssets(cursor?: AssetPageCursor | null, limit = 100): AssetPage {
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 100))
      const total = Number(assetCountStmt.get() ?? 0)
      const rows = cursor
        ? listAfterStmt.all(cursor.addedAt, cursor.addedAt, cursor.docid, safeLimit + 1)
        : listFirstStmt.all(safeLimit + 1)
      const hasMore = rows.length > safeLimit
      const pageRows = hasMore ? rows.slice(0, safeLimit) : rows
      const last = hasMore ? pageRows[pageRows.length - 1] : undefined
      return {
        items: pageRows.map(mapAssetRow),
        nextCursor: last ? { addedAt: last.added_at, docid: last.docid } : null,
        total,
      }
    },
    queryAssets: query.queryAssets,
    getTaxonomy: metadata.getTaxonomy,
    getAssetDetail: metadata.getAssetDetail,
    getDiagnostics(thumbDiagnostics: { iccFallbacks: number; lastError: string | null }): DiagnosticsSnapshot {
      return {
        vaultId: verified.vaultId,
        vaultName,
        readOnly: true,
        schema: verified.schema,
        sqlite: String(sqliteVersionStmt.get() ?? ''),
        sharp: sharp.versions.sharp,
        vips: sharp.versions.vips,
        assetCount: Number(assetCountStmt.get() ?? 0),
        trashedCount: Number(trashedCountStmt.get() ?? 0),
        missingCount: Number(missingCountStmt.get() ?? 0),
        lastWalCheckpointOk: null,
        snapshots: listSnapshots(vaultRoot, verified.vaultId),
        lastReconcile: null,
        conflicts: [],
        attentionOps: [],
        returnedTrash: [],
        thumbDiagnostics,
      }
    },
    listImportHistory: (limit?: number) => listImportBatches(db, limit),
    getImportBatchItems: (batchId: string) => getImportBatchItems(db, batchId),
    copyAssetImage: (session: string, assetId: string) => renderClipboardImage(vaultRoot, db, sessionId, session, assetId),
    exportLibraryToOsFolders: (callOpts: ExportOsFoldersCallOptions) =>
      exportLibraryToOsFolders(vaultRoot, db, callOpts),
    close() {
      if (db.open) db.close()
    },
  }
}
