import { useCallback, useMemo } from 'react'
import {
  executeCommand,
  isCommandAvailable,
  type CommandHandlers,
  type CommandId,
  type CommandPaletteContext,
} from './command-palette'
import { hasQueryFilters, useAppStore } from './store'
import { startEagle } from './EagleDialog'
import type { OpenAsset, ShellState } from './useShellState'

function buildCommandPaletteContext(
  state: ReturnType<typeof useAppStore.getState>,
  isViewing: boolean,
): CommandPaletteContext {
  const ready = state.session === 'ready' && state.snapshot !== null
  const readOnly = Boolean(state.snapshot?.readOnly)
  const hasFilters = hasQueryFilters(state.query)
  const attentionCount = state.snapshot
    ? state.snapshot.openConflicts + state.snapshot.pendingAttention + state.snapshot.returnedTrash
    : 0
  const activeAsset = state.activeId
    ? state.assets.find(a => a.id === state.activeId) ??
      (state.activeDetail?.id === state.activeId ? state.activeDetail : null)
    : null
  const selectedSet = new Set(state.selectedIds)
  let selectedInboxCount = 0
  let selectedReviewedCount = 0
  for (const asset of state.assets) {
    if (!selectedSet.has(asset.id)) continue
    if (asset.reviewedAt === null) selectedInboxCount += 1
    else selectedReviewedCount += 1
  }
  if (selectedInboxCount === 0 && selectedReviewedCount === 0 && activeAsset) {
    if (activeAsset.reviewedAt === null) selectedInboxCount = 1
    else selectedReviewedCount = 1
  }

  return {
    ready,
    readOnly,
    viewing: isViewing,
    importing: state.importing,
    reconciling: state.reconciling,
    regenerating: state.regenerating,
    purging: state.purging,
    selectingAll: state.selectingAll,
    queryLoading: state.queryLoading,
    scope: state.query.scope,
    hasFilters,
    includeSubfolders: state.query.includeSubfolders ?? true,
    total: state.total,
    firstAssetId: state.assets[0]?.id ?? null,
    selectedCount: state.selectedIds.length,
    activeAssetId: state.activeId,
    activeAssetStatus: activeAsset?.status ?? null,
    activeAssetReviewed: activeAsset ? activeAsset.reviewedAt !== null : null,
    activeAssetTrashed: Boolean(activeAsset?.isTrashed),
    selectedInboxCount,
    selectedReviewedCount,
    canUndo: state.undoState.canUndo,
    canRedo: state.undoState.canRedo,
    undoLabel: state.undoState.undoLabel,
    redoLabel: state.undoState.redoLabel,
    attentionCount,
  }
}

export function usePaletteCommands(shell: ShellState, safeOpenViewer: OpenAsset, handleResetFilters: () => void) {
  const {
    session, snapshot, assets, total, query, selectingAll, queryLoading, importing, regenerating,
    reconciling, purging, selectedIds, activeId, activeDetail, undoState,
    searchInputRef, scrollElRef, viewing, viewingRef,
  } = shell

  const commandPaletteContext = useMemo<CommandPaletteContext>(
    () =>
      buildCommandPaletteContext(
        {
          ...useAppStore.getState(),
          session,
          snapshot,
          assets,
          total,
          query,
          selectingAll,
          queryLoading,
          importing,
          regenerating,
          reconciling,
          purging,
          selectedIds,
          activeId,
          activeDetail,
          undoState,
        },
        viewing,
      ),
    [
      session,
      snapshot,
      assets,
      total,
      query,
      selectingAll,
      queryLoading,
      importing,
      regenerating,
      reconciling,
      purging,
      selectedIds,
      activeId,
      activeDetail,
      undoState,
      viewing,
    ],
  )

  const runPaletteCommand = useCallback(
    (id: CommandId) => {
      const state = useAppStore.getState()
      if (state.activeDialog?.type !== 'command-palette') return

      const liveCtx = buildCommandPaletteContext(state, viewingRef.current)
      if (!isCommandAvailable(id, liveCtx)) return

      const handlers: CommandHandlers = {
        'view-asset': () => {
          const cur = buildCommandPaletteContext(useAppStore.getState(), viewingRef.current)
          const target = cur.activeAssetId ?? cur.firstAssetId
          if (target) safeOpenViewer(target, false)
        },
        'view-fullscreen': () => {
          const cur = buildCommandPaletteContext(useAppStore.getState(), viewingRef.current)
          const target = cur.activeAssetId ?? cur.firstAssetId
          if (target) safeOpenViewer(target, true)
        },
        'assign-folder': () => state.setDialog({ type: 'folder-picker' }),
        'assign-tags': () => state.setDialog({ type: 'tag-picker' }),
        'mark-reviewed': () => {
          void state.markReviewedAndAdvance()
        },
        'return-to-inbox': () => {
          void state.returnToInbox()
        },
        'set-rating-1': () => {
          void state.setRating(1)
        },
        'set-rating-2': () => {
          void state.setRating(2)
        },
        'set-rating-3': () => {
          void state.setRating(3)
        },
        'set-rating-4': () => {
          void state.setRating(4)
        },
        'set-rating-5': () => {
          void state.setRating(5)
        },
        'set-rating-0': () => {
          void state.setRating(0)
        },
        'reveal-asset': () => {
          const target = useAppStore.getState().activeId
          if (target) void state.revealAsset(target)
        },
        'relink-asset': () => {
          const target = useAppStore.getState().activeId
          if (target) void state.relinkMissingAsset(target)
        },
        'trash-selection': () => {
          void state.trashSelectedOrIds()
        },
        'restore-selection': () => {
          void state.restoreSelectedOrIds()
        },
        'purge-selection': () => {
          void state.openPurgeConfirm(useAppStore.getState().selectedIds)
        },
        'empty-trash': () => {
          void state.openPurgeConfirm()
        },
        'select-all': () => {
          void state.selectAll()
        },
        'clear-selection': () => {
          state.clearSelection()
        },
        undo: () => {
          void state.undo()
        },
        redo: () => {
          void state.redo()
        },
        'focus-search': () => {
          // Focus handoff runs after executeCommand via focusTarget === 'search'.
        },
        'scope-all': () => {
          void state.setScope('all')
        },
        'scope-inbox': () => {
          void state.setScope('inbox')
        },
        'scope-untagged': () => {
          void state.setScope('untagged')
        },
        'scope-unfoldered': () => {
          void state.setScope('unfoldered')
        },
        'scope-missing': () => {
          void state.setScope('missing')
        },
        'scope-trash': () => {
          void state.setScope('trash')
        },
        'toggle-subfolders': () => {
          void state.toggleIncludeSubfolders()
        },
        'reset-filters': () => {
          handleResetFilters()
        },
        'import-files': () => {
          void state.importFiles()
        },
        'import-folder': () => {
          void state.importFolder()
        },
        'import-eagle': () => void startEagle(),
        'open-capture': () => {
          state.setDialog({ type: 'capture', tab: 'url' })
        },
        'open-settings': () => {
          state.setDialog({ type: 'settings', tab: 'general' })
        },
        'create-folder': () => {
          state.setDialog({ type: 'create-folder', parentId: null })
        },
        'create-tag': () => {
          state.setDialog({ type: 'create-tag' })
        },
        'create-vault': () => {
          void state.createVault()
        },
        'open-vault': () => {
          void state.openExistingVault()
        },
        'reconcile-quick': () => {
          void state.runReconcile('quick')
        },
        'open-diagnostics': () => {
          void state.openDiagnostics()
        },
        'open-import-history': () => {
          void state.openImportHistory()
        },
        'export-json': () => {
          void state.exportMetadataJson()
        },
        'export-os-folders': () => {
          state.setDialog({ type: 'export-os-folders' })
        },
        'regenerate-thumbs': () => {
          void state.regenerateThumbnails()
        },
        'create-snapshot': () => {
          void state.createSnapshot('manual')
        },
      }

      // Close palette synchronously before executing so viewer/dialog transitions see activeDialog === null.
      state.setDialog(null)

      const res = executeCommand(
        id,
        () => buildCommandPaletteContext(useAppStore.getState(), viewingRef.current),
        handlers,
      )

      if (!res.executed) return
      if (res.focusTarget === 'search') {
        requestAnimationFrame(() => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        })
      } else if (res.focusTarget === 'grid') {
        requestAnimationFrame(() => {
          if (useAppStore.getState().activeDialog === null && !viewingRef.current) {
            scrollElRef.current?.focus({ preventScroll: true })
          }
        })
      }
    },
    [safeOpenViewer, handleResetFilters],
  )

  return { commandPaletteContext, runPaletteCommand }
}
