import type { SnapshotKind } from '@photo-crow/shared-types'
import {
  isSameSession,
  errorBanner,
  noticeBanner,
  errorMessageFromCode,
  type AppStoreState,
} from './model'
import type { StoreContext } from './context'

export function createMaintenanceActions(context: StoreContext) {
  const { set, get, applyQuery } = context

  return {
    // --- v0.0.4: History, Diagnostics & Export ---

    async openImportHistory() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot) return
      set({ ...errorBanner(null), activeDialog: { type: 'import-history' } })
      try {
        const importHistory = await window.photoCrow.listImportHistory(100)
        if (!isSameSession(get().snapshot, snapshot)) return
        set({ importHistory })
        const firstId = importHistory[0]?.batchId ?? null
        if (firstId) {
          await get().selectImportBatch(firstId)
        } else {
          set({ selectedBatchId: null, batchItems: [] })
        }
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.history')))
        }
      }
    },

    async selectImportBatch(batchId: string) {
      const snapshot = get().snapshot
      if (!snapshot) return
      set({ selectedBatchId: batchId, batchItems: [] })
      try {
        const batchItems = await window.photoCrow.getImportBatchItems(batchId)
        if (!isSameSession(get().snapshot, snapshot) || get().selectedBatchId !== batchId) return
        set({ batchItems })
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.batch')))
        }
      }
    },

    async openBatchInGrid(batchId: string) {
      set({ activeDialog: null })
      const prev = get().query
      await applyQuery({
        ...prev,
        scope: 'batch',
        folderId: null,
        batchId,
      }, { recordHistory: true })
    },

    async retryAttentionOp(opId: string) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        await window.photoCrow.retryAttentionOp(opId)
        if (!isSameSession(get().snapshot, snapshot)) return
        const selectedBatchId = get().selectedBatchId
        if (get().activeDialog?.type === 'import-history' && selectedBatchId) {
          await get().selectImportBatch(selectedBatchId)
          const importHistory = await window.photoCrow.listImportHistory(100)
          set({ importHistory })
        }
        if (get().activeDialog?.type === 'diagnostics') {
          await get().refreshDiagnostics()
        }
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.retry')))
        }
      }
    },

    async cancelAttentionOp(opId: string) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        await window.photoCrow.cancelAttentionOp(opId)
        if (!isSameSession(get().snapshot, snapshot)) return
        const selectedBatchId = get().selectedBatchId
        if (get().activeDialog?.type === 'import-history' && selectedBatchId) {
          await get().selectImportBatch(selectedBatchId)
          const importHistory = await window.photoCrow.listImportHistory(100)
          set({ importHistory })
        }
        if (get().activeDialog?.type === 'diagnostics') {
          await get().refreshDiagnostics()
        }
        await get().refreshSnapshotStatus()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.cancelOperation')))
        }
      }
    },

    async cancelAllDuplicateAttentionOps(opIds: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly || opIds.length === 0) return { done: 0, failed: 0 }
      set(errorBanner(null))
      let done = 0
      let failed = 0
      let lastError: unknown = null
      for (const opId of opIds) {
        if (!isSameSession(get().snapshot, snapshot)) break
        try {
          await window.photoCrow.cancelAttentionOp(opId)
          done++
        } catch (error) {
          failed++
          lastError = error
        }
      }
      if (!isSameSession(get().snapshot, snapshot)) return { done, failed }
      if (failed > 0 && lastError) {
        set(errorBanner(errorMessageFromCode(lastError, 'shell.cancelOperation')))
      }
      const selectedBatchId = get().selectedBatchId
      if (get().activeDialog?.type === 'import-history' && selectedBatchId) {
        await get().selectImportBatch(selectedBatchId)
        const importHistory = await window.photoCrow.listImportHistory(100)
        set({ importHistory })
      }
      if (get().activeDialog?.type === 'diagnostics') {
        await get().refreshDiagnostics()
      }
      await get().refreshSnapshotStatus()
      return { done, failed }
    },

    async importAllDuplicateAttentionOpsAsCopy(opIds: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly || opIds.length === 0) return { done: 0, failed: 0 }
      set(errorBanner(null))
      let done = 0
      let failed = 0
      let lastError: unknown = null
      for (const opId of opIds) {
        if (!isSameSession(get().snapshot, snapshot)) break
        try {
          await window.photoCrow.resolveDuplicate({ opId, action: 'copy' })
          done++
        } catch (error) {
          failed++
          lastError = error
        }
      }
      if (!isSameSession(get().snapshot, snapshot)) return { done, failed }
      if (failed > 0 && lastError) {
        set(errorBanner(errorMessageFromCode(lastError, 'shell.importFiles')))
      }
      const selectedBatchId = get().selectedBatchId
      if (get().activeDialog?.type === 'import-history' && selectedBatchId) {
        await get().selectImportBatch(selectedBatchId)
        const importHistory = await window.photoCrow.listImportHistory(100)
        set({ importHistory })
      }
      if (get().activeDialog?.type === 'diagnostics') {
        await get().refreshDiagnostics()
      }
      await get().refreshCurrentQuery({ preserveLoadedRange: true })
      await get().refreshTaxonomy()
      await get().refreshSnapshotStatus()
      return { done, failed }
    },

    async openDiagnostics() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot) return
      set({ activeDialog: { type: 'diagnostics' }, ...errorBanner(null) })
      await get().refreshDiagnostics()
    },

    async refreshDiagnostics() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot) return
      try {
        const diagnostics = await window.photoCrow.getDiagnostics()
        if (!isSameSession(get().snapshot, snapshot)) return
        set({ diagnostics, lastReconcile: diagnostics.lastReconcile })
        // Manual refresh can discover changes on disk. Never publish counts from a stale panel.
        if (snapshot.pendingAttention !== diagnostics.attentionOps.length ||
            snapshot.openConflicts !== diagnostics.conflicts.length ||
            snapshot.returnedTrash !== diagnostics.returnedTrash.length) {
          await get().refreshSnapshotStatus()
        }
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.diagnostics')))
        }
      }
    },

    async createSnapshot(kind: SnapshotKind = 'manual') {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        const entry = await window.photoCrow.createSnapshot(kind)
        if (!isSameSession(get().snapshot, snapshot)) return
        set({
          ...noticeBanner(t => t('shell.snapshotCreated', { file: entry.fileName })),
          noticeAction: null,
        })
        await get().refreshDiagnostics()
        await get().refreshSnapshotStatus()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.createSnapshot')))
        }
      }
    },

    async runMaintenance(opts: { rebuildFts?: boolean; vacuum?: boolean }) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return null
      set(errorBanner(null))
      try {
        const res = await window.photoCrow.runMaintenance(opts)
        if (!isSameSession(get().snapshot, snapshot)) return null
        set({
          ...noticeBanner(t => t('shell.maintenanceDone', {
            integrity: res.integrityOk ? 'OK' : t('shell.error'),
            fk: res.foreignKeysOk ? 'OK' : t('shell.error'),
            fts: res.fts ? ', FTS=' + (res.fts.ok ? 'OK' : t('shell.discrepancy')) : '',
            vacuum: res.vacuumed ? t('shell.vacuumDone') : '',
          })),
          noticeAction: null,
        })
        await get().refreshDiagnostics()
        return res
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.maintenance')))
        }
        return null
      }
    },

    async exportMetadataJson() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot) return
      set(errorBanner(null))
      try {
        const res = await window.photoCrow.exportMetadataJson()
        if (!res || !isSameSession(get().snapshot, snapshot)) return
        set({
          ...noticeBanner(t => t('shell.jsonSaved', {
            file: res.fileName, items: res.assetCount, folders: res.folderCount,
            tags: res.tagCount, sources: res.sourceCount,
          })),
          noticeAction: null,
        })
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.exportJson')))
        }
      }
    },

    async exportFolderCollection(folderId: string) {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot) return
      set(errorBanner(null))
      try {
        const res = await window.photoCrow.exportFolderCollection(folderId)
        if (!res || !isSameSession(get().snapshot, snapshot)) return
        set({
          ...noticeBanner(t => t('shell.folderExported', {
            name: res.folderName, files: res.exportedFiles, missing: res.missingCount, errors: res.errorCount,
          })),
          noticeAction: null,
        })
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.exportFolder')))
        }
      }
    },
  } satisfies Partial<AppStoreState>
}
