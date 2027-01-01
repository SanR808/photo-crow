import type {
  AssetItem,
  AssetQuery,
  AssetQueryCursor,
  AssetQueryPage,
  TaxonomySnapshot,
} from '@photo-crow/shared-types'
import {
  PAGE_LIMIT,
  MAX_IPC_LIMIT,
  isSameSession,
  errorBanner,
  isDefaultAddedDesc,
  type SelectionSnapshot,
  type AppStoreState,
} from './model'

export function mergeUniqueAssets(existing: AssetItem[], incoming: AssetItem[]): AssetItem[] {
  const seen = new Set(existing.map(item => item.id))
  const next = [...existing]
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      next.push(item)
    }
  }
  return next
}

// A refresh and an append both replace the cursor. Read it only when the
// previous operation has committed, even if the requests overlap in the UI.
let pageQueue = Promise.resolve()

export function resetPageQueue() {
  pageQueue = Promise.resolve()
}

export function canUseLegacyListFallback(): boolean {
  return typeof window !== 'undefined' && typeof window.photoCrow?.queryAssets !== 'function'
}

export async function fetchQueryPage(
  query: AssetQuery,
  cursor: AssetQueryCursor | null,
  limit: number,
): Promise<AssetQueryPage> {
  if (canUseLegacyListFallback()) {
    const legacyCursor = cursor && typeof cursor.addedAt === 'number'
      ? { addedAt: cursor.addedAt, docid: cursor.docid }
      : null
    const page = await window.photoCrow.listAssets(legacyCursor, limit)
    return {
      items: page.items,
      total: page.total,
      effectiveSort: 'added_desc',
      nextCursor: page.nextCursor
        ? { sort: 'added_desc', addedAt: page.nextCursor.addedAt, docid: page.nextCursor.docid }
        : null,
    }
  }
  return window.photoCrow.queryAssets(query, cursor, limit)
}

export async function fetchTaxonomyOrFallback(total: number): Promise<TaxonomySnapshot> {
  if (typeof window.photoCrow.getTaxonomy === 'function') {
    const tax = await window.photoCrow.getTaxonomy()
    return {
      ...tax,
      counts: {
        all: tax.counts.all ?? total,
        inbox: tax.counts.inbox ?? total,
        untagged: tax.counts.untagged ?? total,
        unfoldered: tax.counts.unfoldered ?? total,
        missing: tax.counts.missing ?? 0,
        trash: tax.counts.trash ?? 0,
      },
    }
  }
  return {
    counts: {
      all: total,
      inbox: total,
      untagged: total,
      unfoldered: total,
      missing: 0,
      trash: 0,
    },
    folders: [],
    tags: [],
  }
}

export function updatePages(
  get: () => AppStoreState,
  set: (partial: Partial<AppStoreState>) => void,
  mode: 'replace' | 'restore' | 'refresh' | 'append' | 'select-all',
  expectedToken: number,
  expectedQuery: AssetQuery,
  restore?: () => SelectionSnapshot | undefined,
  stillSelecting?: () => boolean,
): Promise<void> {
  const snapshot = get().snapshot
  const active = () =>
    snapshot &&
    get().session === 'ready' &&
    isSameSession(get().snapshot, snapshot) &&
    get().queryToken === expectedToken &&
    (!stillSelecting || stillSelecting())

  pageQueue = pageQueue
    .then(async () => {
      if (!active()) return
      const { assets, total, nextCursor } = get()

      if (mode === 'append') {
        if (!nextCursor) return
        const page = await fetchQueryPage(expectedQuery, nextCursor, PAGE_LIMIT)
        if (!active()) return
        set({
          assets: mergeUniqueAssets(assets, page.items),
          total: page.total,
          nextCursor: page.nextCursor,
          effectiveSort: page.effectiveSort,
        })
        return
      }

      const useTailBoundary = mode === 'refresh' && isDefaultAddedDesc(expectedQuery)
      const commitPage = (page: AssetQueryPage) => {
        const state = get()
        const saved = restore?.()
        const selection = saved ?? state
        let selectedIds = selection.selectedIds
        if (mode === 'select-all') {
          selectedIds = page.items.map(item => item.id)
          if (new Set(selectedIds).size !== page.total || selectedIds.length !== page.total) {
            set(errorBanner('shell.listChanged'))
            return
          }
        } else if (selectedIds.length) {
          const availableIds = new Set(page.items.map(item => item.id))
          selectedIds = selectedIds.filter(id => availableIds.has(id))
        }
        const position = mode === 'select-all' ? state.readPosition() : saved?.position
        const preferred = selection.activeId ?? position?.id
        const activeId = preferred && selectedIds.includes(preferred)
          ? preferred
          : selectedIds.at(-1) ?? null
        const selectionAnchorId = selection.selectionAnchorId && selectedIds.includes(selection.selectionAnchorId)
          ? selection.selectionAnchorId
          : activeId
        const singleId = selectedIds.length === 1 ? activeId : null
        const activeDetail = state.activeDetail?.id === singleId ? state.activeDetail : null
        const loadDetail = mode === 'replace' || (mode === 'restore' && singleId !== null) || state.selectedIds.length > 1 || state.activeId !== singleId
        set({
          assets: page.items,
          total: page.total,
          nextCursor: page.nextCursor,
          effectiveSort: page.effectiveSort,
          selectedIds,
          activeId,
          selectionAnchorId,
          ...(position && page.items.length ? { restorePosition: position } : {}),
          activeDetail,
          detailLoading: singleId !== null && (loadDetail || state.detailLoading),
        })
        if (singleId && loadDetail) void get().loadActiveDetail(singleId)
      }

      if (mode === 'replace') {
        const page = await fetchQueryPage(expectedQuery, null, PAGE_LIMIT)
        if (active()) commitPage(page)
        return
      }

      // mode === 'refresh': preserve loaded range > 500 across imports (ERR-011).
      const previousLast = useTailBoundary ? assets.at(-1) : undefined
      const refreshed: AssetItem[] = []
      const saved = restore?.()
      let target = mode === 'select-all'
        ? Number.MAX_SAFE_INTEGER
        : mode === 'restore'
          ? Math.max(PAGE_LIMIT, saved?.loaded ?? 0)
          : Math.max(PAGE_LIMIT, assets.length, saved?.loaded ?? 0)
      let cursor: AssetQueryCursor | null = null
      for (;;) {
        const limit = Math.min(MAX_IPC_LIMIT, target - refreshed.length)
        const page = await fetchQueryPage(expectedQuery, cursor, limit)
        if (!active()) return
        refreshed.push(...page.items)
        cursor = page.nextCursor
        if (mode === 'refresh' && saved) target = Math.max(target, saved.loaded + page.total - saved.total)
        if (cursor && !page.items.length) throw new Error('EMPTY_PAGE')
        if (!previousLast) {
          if (!cursor || refreshed.length >= target) {
            commitPage({ ...page, items: refreshed })
            return
          }
          continue
        }
        if (
          !cursor ||
          (refreshed.length >= target && (
            (cursor.addedAt !== undefined && cursor.addedAt < previousLast.addedAt) ||
            (cursor.addedAt === previousLast.addedAt && cursor.docid <= previousLast.docid)
          ))
        ) {
          commitPage({ ...page, items: refreshed })
          return
        }
        target = Math.max(target, assets.length + page.total - total)
        if (target <= refreshed.length) target += PAGE_LIMIT
      }
    })
    .catch(() => {
      if (!active()) return
      if (mode === 'replace' || mode === 'restore') {
        // The previous page belongs to a different query.
        get().clearSelection()
        set({ assets: [], total: 0, nextCursor: null, ...errorBanner('shell.loadResults') })
      } else if (mode === 'select-all') {
        set(errorBanner('shell.selectAll'))
      } else {
        // Preserve the committed range and cursor so the user can retry.
        set(errorBanner('shell.refreshItems'))
      }
    })

  return pageQueue
}
