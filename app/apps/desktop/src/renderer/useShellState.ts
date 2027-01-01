import { useMemo, useRef, useState } from 'react'
import type { LayoutMode } from './Discovery'
import { useViewer } from './useViewer'
import { useI18n, usePreferencesStore } from './preferences-store'
import { bannerText, useAppStore } from './store'
import type { BridgeState } from '@photo-crow/shared-types'

// Keep the individual subscriptions on App, including the localized banner selectors.
export function useShellState() {
  const { t, locale, formatDate } = useI18n()
  const loadPreferences = usePreferencesStore(s => s.loadPreferences)
  const prefs = usePreferencesStore(s => s.preferences)
  const hoverPreview = usePreferencesStore(s => s.preferences.hoverPreview)
  const mouseSideNavFolders = usePreferencesStore(s => s.preferences.mouseSideNavFolders)
  const mouseForwardReopensViewer = usePreferencesStore(s => s.preferences.mouseForwardReopensViewer)
  const [bridgeState, setBridgeState] = useState<BridgeState | null>(null)
  const session = useAppStore(s => s.session)
  const snapshot = useAppStore(s => s.snapshot)
  const assets = useAppStore(s => s.assets)
  const total = useAppStore(s => s.total)
  const nextCursor = useAppStore(s => s.nextCursor)
  const query = useAppStore(s => s.query)
  const queryKey = useAppStore(s => s.queryKey)
  const effectiveSort = useAppStore(s => s.effectiveSort)
  const taxonomy = useAppStore(s => s.taxonomy)
  const loadingMore = useAppStore(s => s.loadingMore)
  const selectingAll = useAppStore(s => s.selectingAll)
  const queryLoading = useAppStore(s => s.queryLoading)
  const importing = useAppStore(s => s.importing)
  const regenerating = useAppStore(s => s.regenerating)
  const reconciling = useAppStore(s => s.reconciling)
  const purging = useAppStore(s => s.purging)
  const cardWidth = useAppStore(s => s.cardWidth)
  const thumbGen = useAppStore(s => s.thumbGen)
  const importProgress = useAppStore(s => s.importProgress)
  const thumbProgress = useAppStore(s => s.thumbProgress)
  const lastImportResult = useAppStore(s => s.lastImportResult)
  const errorMessage = useAppStore(s => s.errorText ? bannerText(s.errorText, t) : s.errorMessage)
  const noticeMessage = useAppStore(s => s.noticeText ? bannerText(s.noticeText, t) : s.noticeMessage)
  const noticeAction = useAppStore(s => s.noticeAction)
  const selectedIds = useAppStore(s => s.selectedIds)
  const activeId = useAppStore(s => s.activeId)
  const activeDetail = useAppStore(s => s.activeDetail)
  const detailLoading = useAppStore(s => s.detailLoading)
  const activeDialog = useAppStore(s => s.activeDialog)
  const cardDrag = useAppStore(s => s.cardDrag)
  const folderDrag = useAppStore(s => s.folderDrag)
  const recentFolderIds = useAppStore(s => s.recentFolderIds)
  const navBackStack = useAppStore(s => s.navBackStack)
  const navForwardStack = useAppStore(s => s.navForwardStack)
  const navigationRevision = useAppStore(s => s.navigationRevision)

  const vaults = useAppStore(s => s.vaults)
  const vaultFailure = useAppStore(s => s.vaultFailure)
  const undoState = useAppStore(s => s.undoState)
  const diagnostics = useAppStore(s => s.diagnostics)
  const importHistory = useAppStore(s => s.importHistory)
  const selectedBatchId = useAppStore(s => s.selectedBatchId)
  const batchItems = useAppStore(s => s.batchItems)

  const open = useAppStore(s => s.open)
  const dispose = useAppStore(s => s.dispose)
  const clearError = useAppStore(s => s.clearError)
  const clearNotice = useAppStore(s => s.clearNotice)
  const clearLastImportResult = useAppStore(s => s.clearLastImportResult)
  const loadMore = useAppStore(s => s.loadMore)
  const importFiles = useAppStore(s => s.importFiles)
  const importFolder = useAppStore(s => s.importFolder)
  const importDropped = useAppStore(s => s.importDropped)
  const regenerateThumbnails = useAppStore(s => s.regenerateThumbnails)
  const setCardWidth = useAppStore(s => s.setCardWidth)
  const prioritize = useAppStore(s => s.prioritize)

  const setScope = useAppStore(s => s.setScope)
  const selectFolder = useAppStore(s => s.selectFolder)
  const goBack = useAppStore(s => s.goBack)
  const goForward = useAppStore(s => s.goForward)
  const toggleIncludeSubfolders = useAppStore(s => s.toggleIncludeSubfolders)
  const toggleTagFilter = useAppStore(s => s.toggleTagFilter)
  const setRatingFilter = useAppStore(s => s.setRatingFilter)
  const setMediaKindFilter = useAppStore(s => s.setMediaKindFilter)
  const setSearch = useAppStore(s => s.setSearch)
  const setSort = useAppStore(s => s.setSort)
  const resetFilters = useAppStore(s => s.resetFilters)

  const selectAsset = useAppStore(s => s.selectAsset)
  const setActiveId = useAppStore(s => s.setActiveId)
  const clearSelection = useAppStore(s => s.clearSelection)
  const setDialog = useAppStore(s => s.setDialog)
  const beginCardDrag = useAppStore(s => s.beginCardDrag)
  const cancelCardDrag = useAppStore(s => s.cancelCardDrag)
  const dropCardsOnFolder = useAppStore(s => s.dropCardsOnFolder)
  const beginFolderDrag = useAppStore(s => s.beginFolderDrag)
  const cancelFolderDrag = useAppStore(s => s.cancelFolderDrag)
  const dropFolderOnTarget = useAppStore(s => s.dropFolderOnTarget)

  const updateMeta = useAppStore(s => s.updateMeta)
  const setRating = useAppStore(s => s.setRating)
  const appendSelectionNote = useAppStore(s => s.appendSelectionNote)
  const markReviewedAndAdvance = useAppStore(s => s.markReviewedAndAdvance)
  const returnToInbox = useAppStore(s => s.returnToInbox)

  const addSource = useAppStore(s => s.addSource)
  const updateSource = useAppStore(s => s.updateSource)
  const removeSource = useAppStore(s => s.removeSource)

  const createFolder = useAppStore(s => s.createFolder)
  const renameFolder = useAppStore(s => s.renameFolder)
  const moveFolder = useAppStore(s => s.moveFolder)
  const openDeleteFolder = useAppStore(s => s.openDeleteFolder)
  const confirmDeleteFolder = useAppStore(s => s.confirmDeleteFolder)
  const setFolderForSelection = useAppStore(s => s.setFolderForSelection)

  const createTag = useAppStore(s => s.createTag)
  const renameTag = useAppStore(s => s.renameTag)
  const deleteTag = useAppStore(s => s.deleteTag)
  const setTagForSelection = useAppStore(s => s.setTagForSelection)
  const addTagByNameForSelection = useAppStore(s => s.addTagByNameForSelection)
  const revealAsset = useAppStore(s => s.revealAsset)

  const switchVault = useAppStore(s => s.switchVault)
  const createVault = useAppStore(s => s.createVault)
  const openExistingVault = useAppStore(s => s.openExistingVault)
  const openReadOnlySnapshot = useAppStore(s => s.openReadOnlySnapshot)
  const restoreSnapshot = useAppStore(s => s.restoreSnapshot)

  const runReconcile = useAppStore(s => s.runReconcile)
  const resolveConflict = useAppStore(s => s.resolveConflict)
  const relinkMissingAsset = useAppStore(s => s.relinkMissingAsset)

  const trashSelectedOrIds = useAppStore(s => s.trashSelectedOrIds)
  const restoreSelectedOrIds = useAppStore(s => s.restoreSelectedOrIds)
  const openPurgeConfirm = useAppStore(s => s.openPurgeConfirm)
  const confirmPurge = useAppStore(s => s.confirmPurge)
  const confirmPurgeMissing = useAppStore(s => s.confirmPurgeMissing)
  const resolvePurgeAttention = useAppStore(s => s.resolvePurgeAttention)
  const restoreReturnedTrash = useAppStore(s => s.restoreReturnedTrash)

  const undo = useAppStore(s => s.undo)
  const redo = useAppStore(s => s.redo)

  const openImportHistory = useAppStore(s => s.openImportHistory)
  const selectImportBatch = useAppStore(s => s.selectImportBatch)
  const openBatchInGrid = useAppStore(s => s.openBatchInGrid)
  const retryAttentionOp = useAppStore(s => s.retryAttentionOp)
  const cancelAttentionOp = useAppStore(s => s.cancelAttentionOp)
  const openDiagnostics = useAppStore(s => s.openDiagnostics)
  const refreshDiagnostics = useAppStore(s => s.refreshDiagnostics)
  const createSnapshot = useAppStore(s => s.createSnapshot)
  const runMaintenance = useAppStore(s => s.runMaintenance)
  const exportMetadataJson = useAppStore(s => s.exportMetadataJson)
  const exportFolderCollection = useAppStore(s => s.exportFolderCollection)

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const scrollElRef = useRef<HTMLDivElement | null>(null)
  const [searchDraft, setSearchDraft] = useState('')
  const searchTimerRef = useRef<number | null>(null)
  const [gridMode, setGridMode] = useState<LayoutMode>('masonry')
  const viewer = useViewer()
  const comparison = useMemo(() => {
    if (!viewer.comparing) return []
    const selected = new Set(selectedIds)
    return assets.filter(a => selected.has(a.id))
  }, [viewer.comparing, assets, selectedIds])
  const viewing = Boolean(viewer.item)
  const viewingRef = useRef(viewing)
  viewingRef.current = viewing
  const openViewer = viewer.open
  const isTrashView = query.scope === 'trash'
  const isBatchView = query.scope === 'batch'
  const ready = session === 'ready' && snapshot !== null
  const readOnly = Boolean(snapshot?.readOnly)

  return {
    t, locale, formatDate, loadPreferences, prefs, hoverPreview, mouseSideNavFolders,
    mouseForwardReopensViewer, bridgeState, setBridgeState, session, assets, total, nextCursor, query,
    queryKey, effectiveSort, taxonomy, loadingMore, selectingAll, queryLoading, importing, regenerating,
    reconciling, purging, cardWidth, thumbGen, importProgress, thumbProgress, lastImportResult,
    errorMessage, noticeMessage, noticeAction, selectedIds, activeId, activeDetail, detailLoading,
    activeDialog, cardDrag, folderDrag, recentFolderIds, navBackStack, navForwardStack,
    navigationRevision, vaults, vaultFailure, undoState, diagnostics, importHistory, selectedBatchId,
    batchItems, open, dispose, clearError, clearNotice, clearLastImportResult, loadMore, importFiles,
    importFolder, importDropped, regenerateThumbnails, setCardWidth, prioritize, setScope, selectFolder,
    goBack, goForward, toggleIncludeSubfolders, toggleTagFilter, setRatingFilter, setMediaKindFilter,
    setSearch, setSort, resetFilters, selectAsset, setActiveId, clearSelection, setDialog,
    beginCardDrag, cancelCardDrag, dropCardsOnFolder, beginFolderDrag, cancelFolderDrag,
    dropFolderOnTarget, updateMeta, setRating, appendSelectionNote, markReviewedAndAdvance,
    returnToInbox, addSource, updateSource, removeSource, createFolder, renameFolder, moveFolder,
    openDeleteFolder, confirmDeleteFolder, setFolderForSelection, createTag, renameTag, deleteTag,
    setTagForSelection, addTagByNameForSelection, revealAsset, switchVault, createVault,
    openExistingVault, openReadOnlySnapshot, restoreSnapshot, runReconcile, resolveConflict,
    relinkMissingAsset, trashSelectedOrIds, restoreSelectedOrIds, openPurgeConfirm, confirmPurge,
    confirmPurgeMissing, resolvePurgeAttention, restoreReturnedTrash, undo, redo, openImportHistory,
    selectImportBatch, openBatchInGrid, retryAttentionOp, cancelAttentionOp, openDiagnostics,
    refreshDiagnostics, createSnapshot, runMaintenance, exportMetadataJson, exportFolderCollection,
    searchInputRef, scrollElRef, searchDraft, setSearchDraft, searchTimerRef, gridMode, setGridMode,
    viewer, comparison, viewing, viewingRef, openViewer, isTrashView, isBatchView, readOnly,
    ...(ready ? { ready: true, snapshot } as const : { ready: false, snapshot } as const),
  }
}

export type ShellState = ReturnType<typeof useShellState>
export type OpenAsset = (id: string, fullscreen?: boolean) => void
