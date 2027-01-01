import { MAX_PASTE_BYTES } from '@photo-crow/shared-types'
import type { AppEvent, ThumbSize, VaultSnapshot } from '@photo-crow/shared-types'
import {
  isSameSession,
  errorBanner,
  noticeBanner,
  actionLabel,
  errorMessageFromCode,
  clampCardWidth,
  type AppStoreState,
} from './model'
import type { StoreContext } from './context'

export function createImportActions(
  context: StoreContext,
  hydrateReadyVault: (snapshot: VaultSnapshot) => Promise<void>,
) {
  const { set, get, runtime } = context

  return {
    async pasteImage(image) {
      const { snapshot, importing, session } = get()
      if (session !== 'ready' || !snapshot) return
      if (snapshot.readOnly) {
        set(errorBanner('shell.readOnly'))
        return
      }
      if (importing) {
        set(errorBanner('shell.pasteWait'))
        return
      }
      if (!image || image.type !== 'image/png' || !image.size || image.size > MAX_PASTE_BYTES) {
        set(errorBanner('shell.pasteFormat'))
        return
      }
      set({ importing: true, ...errorBanner(null) })
      try {
        const bytes = new Uint8Array(await image.arrayBuffer())
        if (!isSameSession(get().snapshot, snapshot)) return
        const result = await window.photoCrow.importPng(bytes)
        if (!isSameSession(get().snapshot, snapshot)) return
        set({ lastImportResult: result })
        if (result.failed) set(errorBanner('shell.pasteRead'))
        await get().refreshCurrentQuery()
        if (!isSameSession(get().snapshot, snapshot)) return
        await Promise.all([get().refreshTaxonomy(), get().refreshSnapshotStatus()])
        if (!isSameSession(get().snapshot, snapshot)) return
        if (result.imported > 0) {
          const firstImportedId = result.items?.find(i => i.outcome === 'imported' && i.assetId)?.assetId
          if (firstImportedId && !get().assets.some(a => a.id === firstImportedId)) {
            set({
              ...noticeBanner('shell.pasteInbox'),
              noticeAction: {
                ...actionLabel('shell.openInbox'),
                run: () => void get().setScope('inbox'),
              },
            })
          }
        }
      } catch {
        if (isSameSession(get().snapshot, snapshot)) set(errorBanner('shell.pasteFailed'))
      } finally {
        if (isSameSession(get().snapshot, snapshot)) set({ importing: false })
      }
    },

    async pasteClipboardFiles() {
      const state = get()
      const snapshot = state.snapshot
      if (
        state.session !== 'ready' ||
        !snapshot ||
        snapshot.readOnly ||
        state.importing ||
        state.purging ||
        runtime.switching
      ) {
        return false
      }
      const targetFolderId = state.query.scope === 'folder' ? (state.query.folderId ?? null) : null
      const targetFolder =
        targetFolderId !== null
          ? state.taxonomy.folders.find(f => f.id === targetFolderId) ?? null
          : null
      set({ importing: true, ...errorBanner(null) })
      try {
        const result = await window.photoCrow.pasteClipboardFiles(snapshot.sessionId, targetFolderId)
        if (!isSameSession(get().snapshot, snapshot)) return true
        if (!result) return false
        set({ lastImportResult: result })
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        await get().refreshTaxonomy()
        await get().refreshSnapshotStatus()
        if (!isSameSession(get().snapshot, snapshot)) return true
        if (targetFolderId !== null && targetFolder && result.imported > 0) {
          set({
            ...noticeBanner(t => t('shell.importedFolder', { name: targetFolder.name, count: result.imported })),
            noticeAction: null,
          })
        } else if (result.imported > 0) {
          const firstImportedId = result.items?.find(i => i.outcome === 'imported' && i.assetId)?.assetId
          if (firstImportedId && !get().assets.some(a => a.id === firstImportedId)) {
            set({
              ...noticeBanner(t => t('shell.importedInbox', { count: result.imported })),
              noticeAction: {
                ...actionLabel('shell.openInbox'),
                run: () => void get().setScope('inbox'),
              },
            })
          }
        }
        return true
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.pasteFailed')))
        }
        return true
      } finally {
        if (isSameSession(get().snapshot, snapshot)) set({ importing: false })
      }
    },

    async importFiles(keepCopies = false) {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || snapshot.readOnly || get().importing) return
      set({ importing: true, ...errorBanner(null) })
      try {
        const result = await window.photoCrow.importFiles(keepCopies)
        if (!isSameSession(get().snapshot, snapshot)) return
        if (result) {
          set({ lastImportResult: result })
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
          await get().refreshTaxonomy()
          await get().refreshSnapshotStatus()
        }
      } catch {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner('shell.importFiles'))
        }
      } finally {
        if (isSameSession(get().snapshot, snapshot)) set({ importing: false })
      }
    },

    async importFolder(keepCopies = false) {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || snapshot.readOnly || get().importing) return
      set({ importing: true, ...errorBanner(null) })
      try {
        const result = await window.photoCrow.importFolder(keepCopies)
        if (!isSameSession(get().snapshot, snapshot)) return
        if (result) {
          set({ lastImportResult: result })
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
          await get().refreshTaxonomy()
          await get().refreshSnapshotStatus()
        }
      } catch {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner('shell.importFolder'))
        }
      } finally {
        if (isSameSession(get().snapshot, snapshot)) set({ importing: false })
      }
    },

    async importDropped(opts) {
      const state = get()
      const snapshot = state.snapshot
      if (
        state.session !== 'ready' ||
        !snapshot ||
        snapshot.readOnly ||
        state.importing ||
        state.purging ||
        runtime.switching
      ) {
        return null
      }
      const targetFolderId = opts?.targetFolderId ?? null
      const targetFolder =
        targetFolderId !== null
          ? state.taxonomy.folders.find(f => f.id === targetFolderId) ?? null
          : null
      if (targetFolderId !== null && !targetFolder) {
        set(errorBanner('shell.missingFolder'))
        void get().refreshTaxonomy()
        return null
      }
      set({ importing: true, ...errorBanner(null) })
      try {
        const result = await window.photoCrow.importDropped({
          sessionId: snapshot.sessionId,
          targetFolderId,
          keepCopies: opts?.keepCopies,
        })
        if (!isSameSession(get().snapshot, snapshot)) return null
        if (result) {
          set({ lastImportResult: result })
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
          await get().refreshTaxonomy()
          await get().refreshSnapshotStatus()
          if (!isSameSession(get().snapshot, snapshot)) return result
          if (targetFolderId !== null && targetFolder && result.imported > 0) {
            const viewingTarget =
              get().query.scope === 'folder' && get().query.folderId === targetFolderId
            set({
              ...noticeBanner(t => t('shell.importedFolder', { name: targetFolder.name, count: result.imported })),
              noticeAction: viewingTarget
                ? null
                : {
                    ...actionLabel('shell.openFolder'),
                    run: () => void get().selectFolder(targetFolderId),
                  },
            })
          } else if (targetFolderId === null && result.imported > 0) {
            const firstImportedId = result.items.find(
              i => i.outcome === 'imported' && i.assetId,
            )?.assetId
            if (firstImportedId && !get().assets.some(a => a.id === firstImportedId)) {
              set({
                ...noticeBanner(t => t('shell.importedInbox', { count: result.imported })),
                noticeAction: {
                  ...actionLabel('shell.openInbox'),
                  run: () => void get().setScope('inbox'),
                },
              })
            }
          }
        }
        return result
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set({
            ...errorBanner(errorMessageFromCode(error, 'shell.importDrop')),
          })
          if (String(error).includes('NOT_FOUND')) {
            void get().refreshTaxonomy()
          }
        }
        return null
      } finally {
        if (isSameSession(get().snapshot, snapshot)) {
          set({ importing: false })
        }
      }
    },

    async regenerateThumbnails() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || snapshot.readOnly || get().regenerating) return
      set({ regenerating: true, ...errorBanner(null) })
      try {
        const progress = await window.photoCrow.regenerateThumbnails()
        if (!isSameSession(get().snapshot, snapshot)) return
        set(state => ({
          thumbProgress: progress,
          thumbGen: Math.max(state.thumbGen, progress.generation),
        }))
      } catch {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner('shell.regenerate'))
        }
      } finally {
        if (isSameSession(get().snapshot, snapshot)) set({ regenerating: false })
      }
    },

    setCardWidth(width: number) {
      set({ cardWidth: clampCardWidth(width) })
    },

    prioritize(assetIds: string[], size: ThumbSize) {
      if (get().session !== 'ready' || assetIds.length === 0) return
      void window.photoCrow.prioritizeThumbnails(assetIds, size).catch(() => {
        // Non-fatal priority hint.
      })
    },

    handleEvent(event: AppEvent) {
      switch (event.type) {
        case 'folders:changed': {
          const { snapshot, activeDialog, selectedBatchId } = get()
          if (event.sessionId === snapshot?.sessionId && activeDialog?.type === 'import-history' && selectedBatchId) {
            void get().selectImportBatch(selectedBatchId)
          }
          break
        }
        case 'clip:changed':
          if (event.result.outcome === 'attention') {
            set({ ...noticeBanner('shell.linkDuplicate'), noticeAction: {
              ...actionLabel('shell.review'), run: () => get().setDialog({ type: 'capture', tab: 'duplicates' }),
            } })
          } else if (event.result.outcome === 'imported') {
            set({ ...noticeBanner('shell.linkImported'), noticeAction: {
              ...actionLabel('shell.openInbox'), run: () => void get().setScope('inbox'),
            } })
          }
          void get().refreshSnapshotStatus()
          void get().refreshTaxonomy()
          void get().refreshCurrentQuery()
          break
        case 'drag:unavailable':
          set(state => ({
            vaultChange: state.vaultChange + 1,
            ...errorBanner('shell.sendOriginals'),
          }))
          break
        case 'export:progress':
          set({ osExportProgress: event.progress })
          break
        case 'import:progress':
          set({ importProgress: event.progress })
          break
        case 'palette:changed':
          if (get().query.color && event.sessionId === get().snapshot?.sessionId) {
            void get().refreshCurrentQuery({ preserveLoadedRange: true })
          }
          break
        case 'thumb:progress':
          set(state => ({
            thumbProgress: event.progress,
            thumbGen:
              event.progress.phase === 'done'
                ? Math.max(state.thumbGen, event.progress.generation)
                : state.thumbGen,
          }))
          break
        case 'vault:changed':
          set(state => ({
            vaultChange: state.vaultChange + 1,
            thumbGen: Math.max(state.thumbGen, event.thumbGen),
          }))
          // The import reply already refreshes the loaded range.
          if (!get().importing && !get().reconciling && !get().purging) {
            void get().refreshCurrentQuery({ preserveLoadedRange: true })
            void get().refreshTaxonomy()
          }
          break
        case 'vault:switched': {
          // UI-initiated switches hydrate from their reply, once.
          if (runtime.switching) return
          const current = get().snapshot
          if (current && current.vaultId === event.vaultId && current.sessionId === event.sessionId) {
            return
          }
          void (async () => {
            try {
              const nextSnap = await window.photoCrow.status()
              if (nextSnap.sessionId === event.sessionId && nextSnap.vaultId === event.vaultId) {
                await hydrateReadyVault(nextSnap)
              }
            } catch {
              set(errorBanner('shell.loadLibrary'))
            }
          })()
          break
        }
        case 'reconcile:done':
          // A manual run also receives a reply and refreshes the UI itself.
          if (get().reconciling) break
          set({ lastReconcile: event.report })
          void get().refreshCurrentQuery({ preserveLoadedRange: true })
          void get().refreshTaxonomy()
          void get().refreshSnapshotStatus()
          if (get().activeDialog?.type === 'diagnostics') {
            void get().refreshDiagnostics()
          }
          break
        case 'undo:changed': {
          const action = get().noticeAction
          const stale = action?.undoTrashGroupId && action.undoTrashGroupId !== event.state.undoTrashGroup?.id
          set(stale ? { undoState: event.state, noticeAction: null, ...noticeBanner(null) } : { undoState: event.state })
          break
        }
      }
    },
  } satisfies Partial<AppStoreState>
}
