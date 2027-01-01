import type { StoreApi } from 'zustand'
import {
  cloneAssetQuery,
  isSameNavigationLocation,
  pushNavigationEntry,
  type NavigationEntry,
} from '../navigation'
import { MAX_UNDO_DEPTH } from '@photo-crow/shared-types'
import type { AssetQuery, VaultSnapshot } from '@photo-crow/shared-types'
import {
  PAGE_LIMIT,
  MAX_IPC_LIMIT,
  isSameSession,
  errorBanner,
  noticeBanner,
  errorMessageFromCode,
  buildQueryKey,
  type SelectionSnapshot,
  type AppStoreState,
} from './model'
import { updatePages } from './pages'

type Store = StoreApi<AppStoreState>

// Shared by every action group, outside the observable Zustand state.
export function createStoreContext(set: Store['setState'], get: Store['getState']) {
  const runtime = { selectionRevision: 0, editSequence: 0, switching: false, detailToken: 0 }

  // Keep viewport history local to this window. The data process identifies
  // the actual replayed group, including no-ops, partial groups and evictions.
  const selections = new Map<string, { before: SelectionSnapshot; after?: SelectionSnapshot }>()
  function captureSelection(): SelectionSnapshot {
    const { queryToken, assets, total, selectedIds, activeId, selectionAnchorId, readPosition } = get()
    return {
      queryToken, revision: runtime.selectionRevision, loaded: assets.length, total,
      selectedIds, activeId, selectionAnchorId, position: readPosition(),
    }
  }

  function captureNavigationEntry(): NavigationEntry {
    const { query, fromSavedQuery, queryLoading, pendingNavigation, assets, selectedIds, activeId, selectionAnchorId, restorePosition, readPosition } = get()
    if (queryLoading) {
      // The grid still belongs to the previous query. Only a history traversal
      // has a destination snapshot to carry across another immediate step.
      if (pendingNavigation) return pendingNavigation
      return {
        query: cloneAssetQuery(query),
        fromSavedQuery,
        loadedCount: PAGE_LIMIT,
        selectedIds: [],
        activeId: null,
        selectionAnchorId: null,
        position: null,
      }
    }
    return {
      query: cloneAssetQuery(query),
      fromSavedQuery,
      loadedCount: Math.max(PAGE_LIMIT, assets.length),
      selectedIds: [...selectedIds],
      activeId,
      selectionAnchorId,
      position: restorePosition ?? readPosition(),
    }
  }

  async function applyQuery(
    nextQuery: AssetQuery,
    opts?: { recordHistory?: boolean; navRestore?: NavigationEntry; bumpNavRevision?: boolean; fromSavedQuery?: boolean },
  ): Promise<void> {
    const state = get()
    const token = state.queryToken + 1
    const key = buildQueryKey(nextQuery)
    const historyPatch: Partial<AppStoreState> = {}
    if (opts?.recordHistory && !isSameNavigationLocation(state.query, nextQuery)) {
      historyPatch.navBackStack = pushNavigationEntry(state.navBackStack, captureNavigationEntry())
      historyPatch.navForwardStack = []
    }
    if (opts?.bumpNavRevision) {
      historyPatch.navigationRevision = state.navigationRevision + 1
    }
    const navRestore = opts?.navRestore
    if (navRestore) {
      runtime.selectionRevision++
    }
    set({
      ...historyPatch,
      ...(state.noticeAction?.missingQueryReference && { ...noticeBanner(null), noticeAction: null }),
      query: nextQuery,
      fromSavedQuery: navRestore ? Boolean(navRestore.fromSavedQuery)
        : opts?.fromSavedQuery ?? (!opts?.recordHistory && state.fromSavedQuery),
      queryKey: key,
      queryToken: token,
      queryLoading: true,
      pendingNavigation: navRestore ?? null,
      selectingAll: false,
      restorePosition: null,
      ...errorBanner(null),
    })
    const restoreSnapshot = navRestore
      ? (): SelectionSnapshot => ({
          queryToken: token,
          revision: runtime.selectionRevision,
          loaded: Math.max(PAGE_LIMIT, navRestore.loadedCount),
          total: 0,
          selectedIds: [...navRestore.selectedIds],
          activeId: navRestore.activeId,
          selectionAnchorId: navRestore.selectionAnchorId,
          position: navRestore.position,
        })
      : undefined
    await updatePages(get, set, navRestore ? 'restore' : 'replace', token, nextQuery, restoreSnapshot)
    if (get().queryToken === token && get().query === nextQuery) {
      set({ queryLoading: false, pendingNavigation: null })
    }
  }

  function targetIdsOrSelection(explicit?: string[]): string[] {
    if (get().selectingAll || get().queryLoading) return []
    if (explicit) return explicit
    const selected = get().selectedIds
    if (selected.length > 0) return selected
    const active = get().activeId
    return active ? [active] : []
  }

  // Invalidate even a notice whose refresh is still in flight.
  const clearStaleUndoNotice = () => {
    runtime.editSequence++
    if (get().noticeAction?.undoTrashGroupId || get().noticeText === 'shell.unchangedMembership') {
      set({ ...noticeBanner(null), noticeAction: null })
    }
  }

  // A logical edit can span multiple IPC calls. Keep the entire group ahead of
  // the next edit or replay, without holding up reads or queuing UI refreshes.
  let historyTail: Promise<unknown> = Promise.resolve()
  let failedEdit = 0
  function enqueueHistory<T>(snapshot: VaultSnapshot, work: () => Promise<T>): Promise<T | undefined> {
    if (runtime.switching) return Promise.reject(new Error('VAULT_SWITCHING'))
    const generation = failedEdit
    const next = historyTail.then(() => {
      if (!isSameSession(get().snapshot, snapshot)) return
      // An Undo already queued behind a failed write must not undo the prior edit.
      if (generation !== failedEdit) throw new Error('EDIT_INTERRUPTED')
      return work()
    })
    historyTail = next.catch(() => { failedEdit = generation + 1 })
    return next
  }

  function runChunkedIds<T>(
    ids: string[],
    snapshot: VaultSnapshot,
    fn: (chunk: string[], undoGroupId: string) => Promise<T>,
    groupId = crypto.randomUUID(),
  ): Promise<T | undefined> {
    const before = captureSelection()
    if (ids.length === before.selectedIds.length && ids.every((id, i) => before.selectedIds[i] === id)) {
      selections.set(groupId, { before })
      if (selections.size > MAX_UNDO_DEPTH) selections.delete(selections.keys().next().value!)
    }
    return enqueueHistory(snapshot, async () => {
      let last: T | undefined
      try {
        for (let i = 0; i < ids.length; i += MAX_IPC_LIMIT) {
          if (!isSameSession(get().snapshot, snapshot)) return
          last = await fn(ids.slice(i, i + MAX_IPC_LIMIT), groupId)
        }
      } catch (error) {
        // A later IPC packet may fail after earlier packets committed.
        if (isSameSession(get().snapshot, snapshot)) {
          await Promise.all([get().refreshCurrentQuery(), get().refreshTaxonomy(), get().refreshUndoState()])
          if (get().activeId && isSameSession(get().snapshot, snapshot)) await get().loadActiveDetail()
        }
        throw error
      }
      return last
    })
  }

  async function replay(action: 'undo' | 'redo') {
    const { snapshot, session } = get()
    if (session !== 'ready' || !snapshot || snapshot.readOnly) return
    clearStaleUndoNotice()
    set(errorBanner(null))
    const current = captureSelection()
    try {
      const result = await enqueueHistory(snapshot, () => window.photoCrow[action]())
      if (!result || !isSameSession(get().snapshot, snapshot)) return
      const { applied, appliedGroupId, affectedAssetIds: _ids, ...undoState } = result
      set({ undoState })
      if (!applied) return
      const history = appliedGroupId ? selections.get(appliedGroupId) : undefined
      if (history && action === 'undo') history.after = current
      const saved = action === 'undo' ? history?.before : history?.after
      // Never replace a newer selection, switch filters or expose hidden IDs.
      const restore = () => saved && saved.queryToken === get().queryToken &&
        saved.revision === runtime.selectionRevision ? saved : undefined
      await updatePages(get, set, 'refresh', get().queryToken, get().query, restore)
      if (!isSameSession(get().snapshot, snapshot)) return
      await get().refreshTaxonomy()
      if (get().activeId && isSameSession(get().snapshot, snapshot)) await get().loadActiveDetail()
    } catch (error) {
      if (isSameSession(get().snapshot, snapshot)) {
        const fallback = action === 'undo' ? 'shell.undoFailed' : 'shell.redoFailed'
        set(errorBanner(errorMessageFromCode(error, fallback)))
      }
    }
  }

  return {
    set, get, runtime, selections,
    captureNavigationEntry, applyQuery, targetIdsOrSelection,
    clearStaleUndoNotice, enqueueHistory, runChunkedIds, replay,
    get historyTail() { return historyTail },
  }
}

export type StoreContext = ReturnType<typeof createStoreContext>
