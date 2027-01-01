import { resolveCardDragIds, type CardDragPayload } from '../card-drag'
import { evaluateFolderDrop, type FolderDragPayload } from '../folder-drag'
import {
  type ActiveDialog,
  isSameSession,
  type Translator,
  errorBanner,
  noticeBanner,
  errorMessageFromCode,
  type AppStoreState,
} from './model'
import { updatePages } from './pages'
import type { StoreContext } from './context'

export function createSelectionActions(context: StoreContext) {
  const { set, get, runtime, clearStaleUndoNotice, runChunkedIds } = context

  return {
    async selectAll() {
      const state = get()
      if (state.session !== 'ready' || !state.snapshot || state.queryLoading || state.selectingAll ||
          !state.total || state.activeDialog || state.purging) return
      get().clearSelection()
      const revision = runtime.selectionRevision
      set({ selectingAll: true, ...errorBanner(null) })
      await updatePages(get, set, 'select-all', state.queryToken, state.query, undefined,
        () => get().selectingAll && runtime.selectionRevision === revision)
      if (isSameSession(get().snapshot, state.snapshot) && revision === runtime.selectionRevision) {
        set({ selectingAll: false })
      }
    },

    beginCardDrag(anchorAssetId?: string | null): CardDragPayload | null {
      const state = get()
      const { session, snapshot, purging, query, selectingAll, queryLoading, selectedIds, assets } = state
      if (
        session !== 'ready' ||
        !snapshot ||
        snapshot.readOnly ||
        purging ||
        runtime.switching ||
        query.scope === 'trash' ||
        selectingAll ||
        queryLoading
      ) {
        return null
      }
      const rawIds = resolveCardDragIds(selectedIds, anchorAssetId)
      const trashedIds = new Set(assets.filter(a => a.isTrashed === true).map(a => a.id))
      const assetIds = rawIds.filter(id => !trashedIds.has(id))
      if (assetIds.length === 0) return null
      const cardDrag: CardDragPayload = {
        token: crypto.randomUUID(),
        vaultId: snapshot.vaultId,
        sessionId: snapshot.sessionId,
        assetIds,
        sourceCardId: anchorAssetId ?? null,
      }
      set({ cardDrag, folderDrag: null })
      return cardDrag
    },

    cancelCardDrag() {
      if (get().cardDrag !== null) {
        set({ cardDrag: null })
      }
    },

    beginFolderDrag(folderId: string): FolderDragPayload | null {
      const state = get()
      const { session, snapshot, purging, taxonomy } = state
      if (
        session !== 'ready' ||
        !snapshot ||
        snapshot.readOnly ||
        purging ||
        runtime.switching
      ) {
        return null
      }
      const folder = taxonomy.folders.find(f => f.id === folderId)
      if (!folder) return null
      const folderDrag: FolderDragPayload = {
        token: crypto.randomUUID(),
        vaultId: snapshot.vaultId,
        sessionId: snapshot.sessionId,
        folderId: folder.id,
        currentParentId: folder.parentId,
      }
      set({ folderDrag, cardDrag: null })
      return folderDrag
    },

    cancelFolderDrag() {
      if (get().folderDrag !== null) {
        set({ folderDrag: null })
      }
    },

    async dropFolderOnTarget(newParentId: string | null, token: string): Promise<boolean> {
      const state = get()
      const drag = state.folderDrag
      if (drag !== null) set({ folderDrag: null })
      const snapshot = state.snapshot
      const verdict = evaluateFolderDrop(drag, {
        ready: state.session === 'ready' && !runtime.switching,
        readOnly: Boolean(snapshot?.readOnly),
        purging: state.purging,
        vaultId: snapshot?.vaultId ?? null,
        sessionId: snapshot?.sessionId ?? null,
        targetParentId: newParentId,
        folders: state.taxonomy.folders,
        transferToken: token,
        requireTokenMatch: true,
      })
      if (!verdict.allowed) {
        if (verdict.reason === 'self' || verdict.reason === 'descendant') {
          set(errorBanner('shell.folderCycle'))
        } else if (verdict.reason === 'target_missing' || verdict.reason === 'source_missing') {
          set(errorBanner('shell.missingFolder'))
          void get().refreshTaxonomy()
        }
        return false
      }
      const sourceName = state.taxonomy.folders.find(f => f.id === drag!.folderId)?.name ?? ''
      const targetName =
        newParentId === null
          ? ''
          : state.taxonomy.folders.find(f => f.id === newParentId)?.name ?? ''
      set(errorBanner(null))
      try {
        await window.photoCrow.moveFolder(drag!.folderId, newParentId)
        if (!isSameSession(get().snapshot, snapshot)) return false
        await get().refreshTaxonomy()
        if (!isSameSession(get().snapshot, snapshot)) return false
        if (get().query.scope === 'folder') {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
          if (!isSameSession(get().snapshot, snapshot)) return false
        }
        const noticeMessage = (t: Translator) =>
          newParentId === null
            ? t('shell.movedRoot', { name: sourceName })
            : t('shell.movedFolder', { name: sourceName, target: targetName })
        set({ ...noticeBanner(noticeMessage), noticeAction: null })
        return true
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.moveFolder')))
          void get().refreshTaxonomy()
        }
        return false
      }
    },

    async dropCardsOnFolder(folderId: string, token: string): Promise<boolean> {
      const state = get()
      const drag = state.cardDrag
      if (drag !== null) set({ cardDrag: null })
      const snapshot = state.snapshot
      if (
        !drag ||
        !token ||
        drag.token !== token ||
        state.session !== 'ready' ||
        !snapshot ||
        snapshot.readOnly ||
        state.purging ||
        runtime.switching ||
        state.query.scope === 'trash' ||
        drag.vaultId !== snapshot.vaultId ||
        drag.sessionId !== snapshot.sessionId
      ) {
        return false
      }
      const targetFolder = state.taxonomy.folders.find(f => f.id === folderId)
      if (!targetFolder) {
        set(errorBanner('shell.missingFolder'))
        void get().refreshTaxonomy()
        return false
      }
      const ids = Array.from(new Set(drag.assetIds))
      if (ids.length === 0) return false
      const beforeCount = targetFolder.assetCount
      let appliedCount = 0
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const confirmed = await runChunkedIds(ids, snapshot, async (chunk, undoGroupId) => {
          await window.photoCrow.setAssetsFolder(chunk, folderId, true, undoGroupId, snapshot.sessionId)
          appliedCount += chunk.length
          return true
        })
        if (!confirmed || !isSameSession(get().snapshot, snapshot)) return false
        set({ lastFolderId: folderId })
        await get().refreshTaxonomy()
        if (!isSameSession(get().snapshot, snapshot)) return false
        const q = get().query
        if (q.scope === 'unfoldered' || q.scope === 'folder') {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
          if (!isSameSession(get().snapshot, snapshot)) return false
        }
        if (get().activeId) {
          await get().loadActiveDetail(get().activeId)
          if (!isSameSession(get().snapshot, snapshot)) return false
        }
        await get().refreshUndoState()
        if (!isSameSession(get().snapshot, snapshot)) return false
        const afterFolder = get().taxonomy.folders.find(f => f.id === folderId)
        const delta = afterFolder
          ? Math.max(0, Math.min(ids.length, afterFolder.assetCount - beforeCount))
          : ids.length
        const noticeMessage = (t: Translator) =>
          delta === 0
            ? t('shell.alreadyInFolder', { name: targetFolder.name })
            : delta < ids.length
              ? t('shell.someAdded', { name: targetFolder.name, count: delta, existing: ids.length - delta })
              : ids.length === 1
                ? t('shell.oneAdded', { name: targetFolder.name })
                : t('shell.manyAdded', { name: targetFolder.name, count: delta })
        set({ ...noticeBanner(noticeMessage), noticeAction: null })
        return true
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          if (appliedCount > 0) {
            set({
              ...errorBanner(t => t('shell.partialAdd', { count: appliedCount, total: ids.length })),
            })
          } else {
            set({
              ...errorBanner(errorMessageFromCode(error, 'shell.addToFolder')),
            })
            if (String(error).includes('NOT_FOUND')) {
              void get().refreshTaxonomy()
            }
          }
        }
        return false
      }
    },

    selectAsset(assetId: string, mode = 'single') {
      const { assets, selectedIds, selectionAnchorId } = get()
      if (!assets.some(a => a.id === assetId)) return
      runtime.selectionRevision++

      let nextSelected: string[]
      let nextAnchor = selectionAnchorId

      if (mode === 'toggle') {
        if (selectedIds.includes(assetId)) {
          nextSelected = selectedIds.filter(id => id !== assetId)
        } else {
          nextSelected = [...selectedIds, assetId]
        }
        nextAnchor = assetId
      } else if (mode === 'range' && selectionAnchorId) {
        const startIdx = assets.findIndex(a => a.id === selectionAnchorId)
        const endIdx = assets.findIndex(a => a.id === assetId)
        if (startIdx >= 0 && endIdx >= 0) {
          const [lo, hi] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx]
          nextSelected = assets.slice(lo, hi + 1).map(a => a.id)
        } else {
          nextSelected = [assetId]
          nextAnchor = assetId
        }
      } else {
        nextSelected = [assetId]
        nextAnchor = assetId
      }

      const nextActive = nextSelected.includes(assetId)
        ? assetId
        : (nextSelected.at(-1) ?? null)

      set(state => ({
        selectedIds: nextSelected,
        selectingAll: false,
        activeId: nextActive,
        selectionAnchorId: nextActive ? nextAnchor : null,
        activeDetail:
          nextSelected.length === 1 && state.activeDetail?.id === nextActive
            ? state.activeDetail
            : null,
        detailLoading: nextSelected.length === 1 && nextActive !== null && state.activeDetail?.id !== nextActive,
      }))

      if (nextActive && nextSelected.length === 1) {
        void get().loadActiveDetail(nextActive)
      }
    },

    setActiveId(assetId: string) {
      const { selectedIds, activeId } = get()
      if (activeId === assetId || !selectedIds.includes(assetId)) return
      set({ activeId: assetId, selectionAnchorId: assetId })
    },

    stepSelection(delta: number, extend = false) {
      const { assets, activeId } = get()
      if (assets.length === 0) return
      const currentIdx = activeId ? assets.findIndex(a => a.id === activeId) : -1
      const nextIdx =
        currentIdx < 0
          ? delta >= 0 ? 0 : assets.length - 1
          : Math.max(0, Math.min(assets.length - 1, currentIdx + delta))
      get().selectAsset(assets[nextIdx].id, extend ? 'range' : 'single')
    },

    clearSelection() {
      runtime.detailToken++
      runtime.selectionRevision++
      set({
        selectingAll: false,
        selectedIds: [],
        activeId: null,
        selectionAnchorId: null,
        activeDetail: null,
        detailLoading: false,
      })
    },

    async loadActiveDetail(explicitId?: string | null) {
      const state = get()
      if (state.selectedIds.length > 1) {
        runtime.detailToken++
        set({ activeDetail: null, detailLoading: false })
        return
      }
      const targetId = explicitId === undefined ? state.activeId : explicitId
      if (!targetId || typeof window.photoCrow.getAssetDetail !== 'function') {
        runtime.detailToken++
        set({ activeDetail: null, detailLoading: false })
        return
      }
      const myToken = ++runtime.detailToken
      set(prev => ({
        detailLoading: true,
        activeDetail: prev.activeDetail?.id === targetId ? prev.activeDetail : null,
      }))
      try {
        const detail = await window.photoCrow.getAssetDetail(targetId)
        if (runtime.detailToken !== myToken) return
        if (get().activeId === targetId && get().selectedIds.length <= 1) {
          set({ activeDetail: detail, detailLoading: false })
        } else {
          set({ detailLoading: false })
        }
      } catch {
        if (runtime.detailToken === myToken) {
          set({ detailLoading: false })
        }
      }
    },

    setDialog(dialog: ActiveDialog) {
      set({ activeDialog: dialog })
    },
  } satisfies Partial<AppStoreState>
}
