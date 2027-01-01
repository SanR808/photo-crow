import { getLocale, getT } from '../preferences-store'
import { queryErrorMessage } from '../i18n'
import {
  compileSavedQuery,
  DEFAULT_COLOR_TOLERANCE,
  toSavedQuery,
  type QueryCompileResult,
} from '../query-model'
import {
  cloneAssetQuery,
  isNavigationEntryValid,
  popValidNavigationEntry,
  pruneNavigationStack,
  pruneRecentFolders,
  pushNavigationEntry,
  recordRecentFolder,
} from '../navigation'
import type { AssetQuery, AssetScope, AssetSort, MediaKind, RatingFilter } from '@photo-crow/shared-types'
import {
  DEFAULT_QUERY,
  isSameSession,
  undoStateFromSnapshot,
  errorBanner,
  noticeBanner,
  actionLabel,
  type AppStoreState,
} from './model'
import { fetchTaxonomyOrFallback, updatePages } from './pages'
import type { StoreContext } from './context'

export function createRefreshActions({ set, get }: StoreContext) {
  let statusRequest = 0

  return {
    async refreshTaxonomy() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || typeof window.photoCrow.getTaxonomy !== 'function') return
      try {
        const taxonomy = await fetchTaxonomyOrFallback(get().total)
        if (!isSameSession(get().snapshot, snapshot)) return
        const validFolderIds = new Set(taxonomy.folders.map(f => f.id))
        set(state => ({
          taxonomy,
          recentFolderIds: pruneRecentFolders(state.recentFolderIds, validFolderIds),
          navBackStack: pruneNavigationStack(state.navBackStack, validFolderIds),
          navForwardStack: pruneNavigationStack(state.navForwardStack, validFolderIds),
        }))
      } catch {
        // Non-fatal refresh failure.
      }
    },

    async refreshUndoState() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || typeof window.photoCrow.getUndoState !== 'function') return
      try {
        const undoState = await window.photoCrow.getUndoState()
        if (!isSameSession(get().snapshot, snapshot)) return
        set({ undoState })
      } catch {
        // Non-fatal.
      }
    },

    async refreshSnapshotStatus() {
      const snapshot = get().snapshot
      if (get().session !== 'ready' || !snapshot || typeof window.photoCrow.status !== 'function') return
      const request = ++statusRequest
      try {
        const next = await window.photoCrow.status()
        if (request !== statusRequest || !isSameSession(get().snapshot, snapshot) || !isSameSession(next, snapshot)) return
        const prevUndo = get().undoState
        const sameUndoSummary =
          prevUndo.canUndo === Boolean(next.canUndo) &&
          prevUndo.canRedo === Boolean(next.canRedo) &&
          prevUndo.undoLabel === (next.undoLabel ?? null) &&
          prevUndo.redoLabel === (next.redoLabel ?? null)
        set(sameUndoSummary ? { snapshot: next } : { snapshot: next, undoState: undoStateFromSnapshot(next) })
      } catch {
        // Non-fatal.
      }
    },

    async loadMore() {
      const state = get()
      if (state.session !== 'ready' || !state.snapshot || state.loadingMore || !state.nextCursor) {
        return
      }
      const token = state.queryToken
      const q = state.query
      set({ loadingMore: true })
      await updatePages(get, set, 'append', token, q)
      if (isSameSession(get().snapshot, state.snapshot)) set({ loadingMore: false })
    },

    async refreshCurrentQuery(opts) {
      const state = get()
      if (state.session !== 'ready' || !state.snapshot) return
      const mode = opts?.preserveLoadedRange === false ? 'replace' : 'refresh'
      await updatePages(get, set, mode, state.queryToken, state.query)
    },
  } satisfies Partial<AppStoreState>
}

export function createFilterActions(context: StoreContext) {
  const { set, get, runtime, captureNavigationEntry, applyQuery } = context

  async function navigateHistory(direction: 'back' | 'forward'): Promise<void> {
    const state = get()
    if (state.session !== 'ready' || !state.snapshot || state.purging || runtime.switching) return
    const validIds = typeof window.photoCrow?.getTaxonomy === 'function'
      ? new Set(state.taxonomy.folders.map(f => f.id))
      : null
    const sourceStack = direction === 'back' ? state.navBackStack : state.navForwardStack
    const oppositeStack = direction === 'back' ? state.navForwardStack : state.navBackStack
    const { entry, rest } = popValidNavigationEntry(sourceStack, validIds)
    if (!entry) {
      if (rest.length !== sourceStack.length) {
        set(direction === 'back' ? { navBackStack: rest } : { navForwardStack: rest })
      }
      return
    }
    const currentEntry = captureNavigationEntry()
    const nextOpposite = isNavigationEntryValid(currentEntry, validIds)
      ? pushNavigationEntry(oppositeStack, currentEntry)
      : oppositeStack
    const nextRecent = entry.query.scope === 'folder' && entry.query.folderId
      ? recordRecentFolder(state.recentFolderIds, entry.query.folderId)
      : state.recentFolderIds
    set(
      direction === 'back'
        ? { navBackStack: rest, navForwardStack: nextOpposite, recentFolderIds: nextRecent }
        : { navForwardStack: rest, navBackStack: nextOpposite, recentFolderIds: nextRecent },
    )
    await applyQuery(cloneAssetQuery(entry.query), { recordHistory: false, navRestore: entry, bumpNavRevision: true })
  }

  return {
    async setScope(scope: AssetScope) {
      const prev = get().query
      const next: AssetQuery = {
        ...prev,
        scope,
        folderId: scope === 'folder' ? prev.folderId ?? null : null,
        batchId: scope === 'batch' ? prev.batchId ?? null : null,
      }
      await applyQuery(next, { recordHistory: true })
    },

    async selectFolder(folderId: string) {
      if (typeof window.photoCrow?.getTaxonomy === 'function' && !get().taxonomy.folders.some(f => f.id === folderId)) {
        return
      }
      set(state => ({
        recentFolderIds: recordRecentFolder(state.recentFolderIds, folderId),
      }))
      const prev = get().query
      if (prev.scope === 'folder' && prev.folderId === folderId && !get().queryLoading) {
        return
      }
      await applyQuery({ ...prev, scope: 'folder', folderId, batchId: null }, { recordHistory: true })
    },

    async toggleIncludeSubfolders() {
      const prev = get().query
      await applyQuery({ ...prev, includeSubfolders: prev.includeSubfolders === false })
    },

    async toggleTagFilter(tagId: string) {
      const prev = get().query
      const current = prev.tagIds ?? []
      const exists = current.includes(tagId)
      const nextTagIds = exists ? current.filter(id => id !== tagId) : [...current, tagId]
      await applyQuery({ ...prev, tagIds: nextTagIds })
    },

    async searchColor(hex: string) {
      const query = get().query
      const color = { hex, tolerance: query.color?.tolerance ?? DEFAULT_COLOR_TOLERANCE }
      await applyQuery({ ...query, color, sort: 'relevance' }, { recordHistory: true, bumpNavRevision: true })
    },

    async clearColor() {
      const query = get().query
      const sort = query.sort === 'relevance' && !query.search?.trim() ? 'added_desc' : query.sort
      await applyQuery({ ...query, color: undefined, sort }, { recordHistory: true, bumpNavRevision: true })
    },

    async setRatingFilter(ratingFilter: RatingFilter) {
      await applyQuery({ ...get().query, ratingFilter })
    },

    async setMediaKindFilter(mediaKind: MediaKind | null) {
      await applyQuery({ ...get().query, mediaKind })
    },

    async setSearch(search: string) {
      const prev = get().query
      const hadSearch = Boolean((prev.search ?? '').trim())
      const hasSearch = Boolean(search.trim())
      let sort = prev.sort ?? 'added_desc'
      if (!hadSearch && hasSearch) sort = 'relevance'
      else if (hadSearch && !hasSearch && !prev.color && sort === 'relevance') sort = 'added_desc'
      await applyQuery({ ...prev, search, sort })
    },

    async setDiscovery(discovery) {
      const { query } = get()
      await applyQuery({ ...query, discovery })
    },

    async setSort(sort: AssetSort) {
      const { query } = get()
      await applyQuery({ ...query, sort, discovery: query.discovery?.kind === 'random' ? undefined : query.discovery })
    },

    async resetFilters() {
      await applyQuery({ ...DEFAULT_QUERY, tagIds: [] }, { recordHistory: true, bumpNavRevision: true })
    },

    getSavedQuery() {
      return toSavedQuery(get().query)
    },

    async applySavedQuery(input: unknown, fromSavedQuery = true, discovery?: AssetQuery['discovery']): Promise<QueryCompileResult> {
      const { session, snapshot, purging } = get()
      if (session !== 'ready' || !snapshot || purging || runtime.switching) {
        return {
          ok: false,
          error: {
            code: 'INVALID_QUERY',
            path: '$',
            message: getT()('shell.queryUnavailable'),
          },
        }
      }
      const compiled = compileSavedQuery(
        input,
        typeof window.photoCrow?.getTaxonomy === 'function' ? get().taxonomy : undefined,
      )
      if (!compiled.ok) {
        set(errorBanner(() => queryErrorMessage(getLocale(), compiled.error)))
        return compiled
      }
      if (
        compiled.assetQuery.scope === 'folder' &&
        compiled.assetQuery.folderId &&
        !compiled.missingReferences.some(r => r.kind === 'folder')
      ) {
        set(state => ({
          recentFolderIds: recordRecentFolder(state.recentFolderIds, compiled.assetQuery.folderId!),
        }))
      }
      if (discovery) compiled.assetQuery.discovery = discovery
      await applyQuery(compiled.assetQuery, { recordHistory: true, bumpNavRevision: true, fromSavedQuery })
      if (compiled.missingReferences.length > 0 && get().query === compiled.assetQuery && isSameSession(get().snapshot, snapshot)) {
        const hasMissingFolder = compiled.missingReferences.some(r => r.kind === 'folder')
        const missingTagCount = compiled.missingReferences.filter(r => r.kind === 'tag').length
        set({
          ...noticeBanner(t => {
            const parts: string[] = []
            if (hasMissingFolder) parts.push(t('shell.folder'))
            if (missingTagCount === 1) parts.push(t('shell.tag'))
            else if (missingTagCount > 1) parts.push(t('shell.tags', { count: missingTagCount }))
            return t('shell.missingRefs', { parts: parts.join(t('shell.and')) })
          }),
          noticeAction: {
            missingQueryReference: true,
            ...actionLabel('empty.resetFilters'),
            run: () => void get().resetFilters(),
          },
        })
      }
      return compiled
    },

    goBack: () => navigateHistory('back'),
    goForward: () => navigateHistory('forward'),
  } satisfies Partial<AppStoreState>
}
