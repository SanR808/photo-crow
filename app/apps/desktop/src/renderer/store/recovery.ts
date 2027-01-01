import type { ConflictResolution, PurgeAttentionAction, PurgePreview, ReconcileMode } from '@photo-crow/shared-types'
import {
  MAX_IPC_LIMIT,
  isSameSession,
  errorBanner,
  noticeBanner,
  actionLabel,
  errorMessageFromCode,
  type AppStoreState,
} from './model'
import type { StoreContext } from './context'

export function createRecoveryActions(context: StoreContext) {
  const { set, get, runtime, targetIdsOrSelection, clearStaleUndoNotice, runChunkedIds } = context

  // Keep one confirmation for the exact list the user saw. IPC accepts at most 500 IDs.
  async function runPurge(ids: string[], missing: boolean) {
    const { snapshot, activeDialog, purging } = get()
    if (!snapshot || snapshot.readOnly || purging || runtime.switching || !ids.length) return
    if (missing
      ? activeDialog?.type !== 'purge-missing-confirm' || ids !== activeDialog.preview.missingIds
      : activeDialog?.type !== 'purge-confirm' || ids !== activeDialog.preview.okIds
    ) return

    const current = () => isSameSession(get().snapshot, snapshot)
    const targets = [...new Set(ids)]
    let purged = 0, attention = 0, skipped = 0, failed = 0
    set({ purging: true, activeDialog: null, ...errorBanner(null), noticeAction: null })
    try {
      for (let i = 0; i < targets.length; i += MAX_IPC_LIMIT) {
        if (!current()) return
        set(noticeBanner(t => t('shell.purgeProgress', { count: i, total: targets.length })))
        const chunk = targets.slice(i, i + MAX_IPC_LIMIT)
        const result = missing
          ? await window.photoCrow.purgeMissingAssets(chunk)
          : await window.photoCrow.purgeAssets(chunk)
        purged += result.purged
        attention += result.attention
        failed += result.failed
        skipped += Math.max(result.skipped, chunk.length - result.purged - result.attention - result.failed)
      }
      if (!current()) return
      set({
        ...noticeBanner(t => {
          const summary = [t(missing ? 'shell.purgeMissing' : 'shell.purgePermanent') + ': ' + purged]
          if (attention) summary.push(t('shell.needsAttention', { count: attention }))
          if (skipped) summary.push(t('shell.skipped', { count: skipped }))
          if (failed) summary.push(t('shell.failed', { count: failed }))
          return summary.join(', ') + '.'
        }),
        noticeAction: attention || failed
          ? { ...actionLabel('shell.openDiagnostics'), run: () => void get().openDiagnostics() }
          : null,
      })
    } catch {
      if (current()) set({
        ...noticeBanner(null),
        ...errorBanner(t => t('shell.purgeInterrupted', { count: purged, total: targets.length })),
      })
    } finally {
      if (current()) {
        set({ purging: false })
        await Promise.all([get().refreshCurrentQuery(), get().refreshTaxonomy(), get().refreshSnapshotStatus(), get().refreshUndoState()])
      }
    }
  }

  return {
    // --- v0.0.4: Reconcile & conflicts ---

    async runReconcile(mode: ReconcileMode) {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || snapshot.readOnly || get().reconciling || get().purging) return
      set({ reconciling: true, ...errorBanner(null) })
      try {
        const report = await window.photoCrow.reconcile(mode)
        if (!isSameSession(get().snapshot, snapshot)) return
        set({
          lastReconcile: report,
          ...noticeBanner(t => t('shell.scanDone', {
            adopted: report.adopted, rebound: report.rebound, missing: report.markedMissing,
            conflicts: report.newConflicts, partial: report.partialScan ? t('shell.partialScan') : '',
          })),
          noticeAction:
            report.newConflicts > 0
              ? { ...actionLabel('shell.openDiagnostics'), run: () => void get().openDiagnostics() }
              : null,
        })
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        if (!isSameSession(get().snapshot, snapshot)) return
        if (get().activeId) await get().loadActiveDetail()
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
        if (get().activeDialog?.type === 'diagnostics') {
          await get().refreshDiagnostics()
        }
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.reconcile')))
        }
      } finally {
        if (isSameSession(get().snapshot, snapshot)) set({ reconciling: false })
      }
    },

    async resolveConflict(id: string, resolution: ConflictResolution) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        await window.photoCrow.resolveConflict(id, resolution)
        if (!isSameSession(get().snapshot, snapshot)) return
        await get().refreshDiagnostics()
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        if (!isSameSession(get().snapshot, snapshot)) return
        if (get().activeId) await get().loadActiveDetail()
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.resolveConflict')))
        }
      }
    },

    async relinkMissingAsset(assetId: string) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        const detail = await window.photoCrow.relinkMissingAsset(assetId)
        if (!isSameSession(get().snapshot, snapshot) || !detail) return
        set(state => ({
          activeDetail: state.activeDetail?.id === assetId ? detail : state.activeDetail,
          ...noticeBanner(t => t('shell.relinked', { name: detail.fileName })),
          noticeAction: null,
        }))
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.relink')))
        }
      }
    },

    // --- v0.0.4: Trash & Purge ---

    async trashSelectedOrIds(explicitIds?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly || get().query.scope === 'trash') return
      const ids = targetIdsOrSelection(explicitIds)
      if (ids.length === 0) return
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const sequence = runtime.editSequence
        const groupId = crypto.randomUUID()
        await runChunkedIds(ids, snapshot, (chunk, id) => window.photoCrow.trashAssets(chunk, id), groupId)
        if (!isSameSession(get().snapshot, snapshot)) return
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
        await get().refreshUndoState()
        const group = get().undoState.undoTrashGroup
        if (sequence !== runtime.editSequence || !isSameSession(get().snapshot, snapshot) || group?.id !== groupId) return
        set({
          ...noticeBanner(group.count === 1 ? 'shell.trashed' : t => t('shell.trashedMany', { count: group.count })),
          noticeAction: {
            ...actionLabel('header.undo'),
            undoTrashGroupId: groupId,
            run: () => {
              if (sequence === runtime.editSequence && isSameSession(get().snapshot, snapshot) &&
                  get().undoState.undoTrashGroup?.id === groupId) {
                void get().undo()
              }
            },
          },
        })
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          await Promise.all([get().refreshCurrentQuery(), get().refreshTaxonomy(), get().refreshSnapshotStatus(), get().refreshUndoState()])
          if (isSameSession(get().snapshot, snapshot)) {
            set(errorBanner(errorMessageFromCode(error, 'shell.trashFailed')))
          }
        }
      }
    },

    async restoreSelectedOrIds(explicitIds?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      const ids = targetIdsOrSelection(explicitIds)
      if (ids.length === 0) return
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        await runChunkedIds(ids, snapshot, (chunk, undoGroupId) =>
          window.photoCrow.restoreAssets(chunk, undoGroupId),
        )
        if (!isSameSession(get().snapshot, snapshot)) return
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
        await get().refreshUndoState()
        if (!isSameSession(get().snapshot, snapshot)) return
        set({
          ...noticeBanner(ids.length === 1 ? 'shell.restored' : t => t('shell.restoredMany', { count: ids.length })),
          noticeAction: null,
        })
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.restoreTrash')))
        }
      }
    },

    async openPurgeConfirm(ids?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly || runtime.switching || get().purging || ids?.length === 0) return
      set(errorBanner(null))
      try {
        const targets = ids && [...new Set(ids)]
        const preview: PurgePreview = targets ? {
          totalCount: 0, okCount: 0, missingCount: 0, blockedCount: 0, totalBytes: 0,
          okIds: [], missingIds: [], missingItems: [],
        } : await window.photoCrow.previewPurge()
        if (targets) {
          for (let i = 0; i < targets.length; i += MAX_IPC_LIMIT) {
            if (!isSameSession(get().snapshot, snapshot) || runtime.switching) return
            const part = await window.photoCrow.previewPurge(targets.slice(i, i + MAX_IPC_LIMIT))
            preview.totalCount += part.totalCount
            preview.okCount += part.okCount
            preview.missingCount += part.missingCount
            preview.blockedCount += part.blockedCount
            preview.totalBytes += part.totalBytes
            preview.okIds.push(...part.okIds)
            preview.missingIds.push(...part.missingIds)
            preview.missingItems.push(...part.missingItems)
          }
        }
        if (!isSameSession(get().snapshot, snapshot) || runtime.switching || get().purging) return
        if (preview.totalCount === 0 && preview.missingCount === 0) {
          set({ ...noticeBanner('shell.nothingToDelete'), noticeAction: null })
          return
        }
        set({
          activeDialog:
            preview.okCount === 0 && preview.missingCount > 0
              ? { type: 'purge-missing-confirm', preview }
              : { type: 'purge-confirm', preview },
        })
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.preparePurge')))
        }
      }
    },

    confirmPurge: ids => runPurge(ids, false),
    confirmPurgeMissing: ids => runPurge(ids, true),

    async resolvePurgeAttention(opId: string, action: PurgeAttentionAction) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        await window.photoCrow.resolvePurgeAttention(opId, action)
        if (!isSameSession(get().snapshot, snapshot)) return
        await get().refreshDiagnostics()
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.resolvePurge')))
        }
      }
    },

    async restoreReturnedTrash(opId: string) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      set(errorBanner(null))
      try {
        const res = await window.photoCrow.restoreReturnedTrash(opId)
        if (!isSameSession(get().snapshot, snapshot)) return
        set({
          ...noticeBanner(t => t(res.usedFallbackName ? 'shell.restoredRenamed' : 'shell.restoredFile', { path: res.restoredPath })),
          noticeAction: null,
        })
        await get().refreshDiagnostics()
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.restorePending')))
        }
      }
    },
  } satisfies Partial<AppStoreState>
}
