import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AppEvent,
  AssetItem,
  AssetPageCursor,
  AssetQuery,
  AssetQueryCursor,
  AssetQueryPage,
  FolderItem,
  TagItem,
} from '@photo-crow/shared-types'
import { clearDuplicateNotice } from './CaptureDialog'
import { reportHistoryError } from './Lightbox'
import { FilterBar } from './FilterBar'
import { SidebarTagGroups } from './TagGroups'
import {
  MAX_RECENT_FOLDERS,
  buildFolderMap,
  filterFolderTargets,
  foldFolderText,
  formatNavigationEntryLabel,
  getFolderAncestorIds,
  getFolderParentPath,
  getFolderPath,
  pruneNavigationStack,
  pushNavigationEntry,
  recordRecentFolder,
  type NavigationEntry,
} from './navigation'
import { bannerText, buildQueryKey, hasQueryFilters, useAppStore } from './store'
import { translate } from './i18n'
import { toSavedQuery } from './query-model'

const get = useAppStore.getState

it('ERR-093 · resolving a duplicate clears both notice representations', () => {
  useAppStore.setState({ noticeText: 'shell.linkDuplicate', noticeMessage: 'duplicate' })
  clearDuplicateNotice()
  expect(get()).toMatchObject({ noticeText: null, noticeMessage: null, noticeAction: null, lastImportResult: null })
})

it('ERR-093 · only current history failures replace the previous localized alert', () => {
  useAppStore.setState({
    snapshot: { sessionId: 'current' } as NonNullable<ReturnType<typeof get>['snapshot']>,
    errorText: 'shell.listChanged',
  })
  reportHistoryError('old')
  expect(get().errorText).toBe('shell.listChanged')
  reportHistoryError('current')
  expect(get().errorText).toBe('mediaUi.viewer.historyError')
  expect(bannerText(get().errorText!, (key, params) => translate('en', key, params)))
    .toBe('Could not save this view to local history.')
})

async function openFeed() {
  let total = 700
  let emit: (event: AppEvent) => void
  // Identical timestamps exercise the docid tie-breaker of the feed cursor.
  const listAssets = vi.fn(async (cursor: AssetPageCursor | null, limit: number) => {
    const first = cursor ? cursor.docid - 1 : total
    const items = Array.from({ length: Math.min(limit, first) }, (_, i) => {
      const docid = first - i
      return { docid, id: String(docid), addedAt: 1 } as AssetItem
    })
    return { items, total, nextCursor: first > limit ? { addedAt: 1, docid: first - limit + 1 } : null }
  })
  const importFiles = async () => {
    total++
    emit({ type: 'vault:changed', assetCount: total, thumbGen: 1 })
    return { imported: 1 }
  }
  vi.stubGlobal('window', {
    photoCrow: {
      status: async () => ({ sessionId: 'test', thumbGen: 1 }),
      onEvent: (listener: typeof emit) => {
        emit = listener
        return () => {}
      },
      listAssets,
      importFiles,
      importFolder: importFiles,
    },
  })
  await get().open()
  for (let i = 1; i < 6; i++) await get().loadMore()
  expect(get().assets).toHaveLength(600)
  listAssets.mockClear()
  return listAssets
}

afterEach(() => {
  get().dispose()
  useAppStore.setState(useAppStore.getInitialState(), true)
  vi.unstubAllGlobals()
})

describe('093 · A2 upgrade refresh', () => {
  it('blocks snapshots, busy imports and double clicks, then rehydrates a fresh session', async () => {
    await openFeed()
    const snapshot = { ...get().snapshot!, schema: 1, readOnly: false }
    const upgrade = vi.fn(async () => ({
      ok: true as const, vaults: [], snapshot: { ...snapshot, schema: 2, sessionId: 'next' },
    }))
    window.photoCrow.upgradeVault = upgrade
    useAppStore.setState({ snapshot: { ...snapshot, readOnly: true } })
    await get().upgradeVault()
    useAppStore.setState({ snapshot, importing: true })
    await get().upgradeVault()
    expect(upgrade).not.toHaveBeenCalled()
    useAppStore.setState({ importing: false, activeDialog: { type: 'diagnostics' } })
    await Promise.all([get().upgradeVault(), get().upgradeVault()])
    expect(upgrade).toHaveBeenCalledExactlyOnceWith(snapshot.sessionId)
    expect(get()).toMatchObject({
      session: 'ready', snapshot: { schema: 2, sessionId: 'next' }, upgrading: false, activeDialog: null,
    })
  })

  it('shows the localized failure after a failed migration reopens v1', async () => {
    await openFeed()
    const snapshot = { ...get().snapshot!, schema: 1, readOnly: false }
    useAppStore.setState({ snapshot })
    window.photoCrow.upgradeVault = async () => ({
      ok: true, vaults: [], snapshot: { ...snapshot, sessionId: 'reopened' },
    })
    await get().upgradeVault()
    expect(get()).toMatchObject({
      snapshot: { schema: 1, sessionId: 'reopened' }, upgrading: false, errorText: 'shell.diag.upgradeFailed',
    })
  })
})

describe('ERR-072 · diagnostics badge snapshot', () => {
  it('does not resurrect a resolved warning when an earlier status reply arrives late', async () => {
    await openFeed()
    const current = get().snapshot!
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    window.photoCrow.status = vi.fn()
      .mockImplementationOnce(async () => { await waiting; return { ...current, pendingAttention: 1 } })
      .mockResolvedValue({ ...current, pendingAttention: 0 })
    const previous = get().refreshSnapshotStatus()
    await get().refreshSnapshotStatus()
    release()
    await previous
    expect(get().snapshot?.pendingAttention).toBe(0)
  })

  it('refreshes the toolbar counts when a manual diagnostic check discovers other warnings', async () => {
    await openFeed()
    const snapshot = get().snapshot!
    const counts = { pendingAttention: 0, openConflicts: 1, returnedTrash: 2 }
    window.photoCrow.getDiagnostics = vi.fn().mockResolvedValue({
      ...snapshot, attentionOps: [], conflicts: [{}], returnedTrash: [{}, {}],
    })
    window.photoCrow.status = vi.fn().mockResolvedValue({ ...snapshot, ...counts })
    await get().openDiagnostics()
    expect(get().snapshot).toMatchObject(counts)
  })
})

describe('loaded gallery pages after import', () => {
  it('keeps all 600 loaded assets and advances from the original tail without duplicate refresh', async () => {
    const listAssets = await openFeed()
    const before = get().assets
    await get().importFiles()
    expect(listAssets.mock.calls).toEqual([[null, 500], [{ addedAt: 1, docid: 202 }, 101]])
    expect(get().assets[0].docid).toBe(701)
    expect(get().assets.slice(1)).toEqual(before)
    expect(get().total).toBe(701)
    expect(get().nextCursor).toEqual({ sort: 'added_desc', addedAt: 1, docid: 101 })
    await get().loadMore()
    expect(get().assets.map(item => item.docid)).toEqual(Array.from({ length: 701 }, (_, i) => 701 - i))
    expect(get().nextCursor).toBeNull()
  })

  it('serializes a refresh with an overlapping append without dropping the newest or oldest page', async () => {
    const listAssets = await openFeed()
    const list = listAssets.getMockImplementation()!
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    listAssets.mockImplementationOnce(async (cursor, limit) => {
      await gate
      return list(cursor, limit)
    })
    const importing = get().importFolder()
    await Promise.resolve()
    const loading = get().loadMore()
    resume()
    await Promise.all([importing, loading])
    expect(get().loadingMore).toBe(false)
    expect(get().assets.map(item => item.docid)).toEqual(Array.from({ length: 701 }, (_, i) => 701 - i))
    expect(get().nextCursor).toBeNull()
  })

  it('keeps the previous range and cursor if the second refresh page fails', async () => {
    const listAssets = await openFeed()
    const before = get()
    listAssets.mockImplementationOnce(listAssets.getMockImplementation()!).mockRejectedValueOnce(new Error('offline'))
    await get().importFiles()
    expect(get().assets).toBe(before.assets)
    expect(get().nextCursor).toBe(before.nextCursor)
    expect(get().total).toBe(before.total)
    expect(get().errorMessage).toBeTruthy()
  })

  it('keeps the cursor after an append error, but clears unrelated results after a failed filter change', async () => {
    const listAssets = await openFeed()
    get().selectAsset('700')
    const before = get()
    listAssets.mockRejectedValueOnce(new Error('offline'))
    await get().loadMore()
    expect(get().assets).toBe(before.assets)
    expect(get().nextCursor).toBe(before.nextCursor)
    expect(get().activeId).toBe('700')
    expect(get().errorMessage).toBeTruthy()
    listAssets.mockRejectedValueOnce(new Error('private details'))
    await get().setScope('inbox')
    expect(get()).toMatchObject({
      assets: [], total: 0, nextCursor: null, selectedIds: [], activeId: null,
      selectionAnchorId: null, activeDetail: null, queryLoading: false,
    })
    expect(get().errorMessage).toBe('Не удалось загрузить результаты.')
  })
})

describe('UX-01 · selected results and command history', () => {
  async function setup() {
    const rows = Array.from({ length: 502 }, (_, index) => ({
      id: String(index), docid: index + 1, addedAt: 502 - index, rating: 0,
    } as AssetItem))
    let group = ''
    const reviewed = new Set<string>()
    const queryAssets = vi.fn(async (query: AssetQuery, cursor: AssetQueryCursor | null, limit: number) => {
      const all = query.scope === 'inbox'
        ? rows.filter(a => a.id !== '501' && !reviewed.has(a.id))
        : rows
      const start = cursor ? all.findIndex(a => a.docid === cursor.docid) + 1 : 0
      const items = all.slice(start, start + limit)
      const last = items.at(-1)
      return {
        items, total: all.length, effectiveSort: 'added_desc',
        nextCursor: last && start + limit < all.length
          ? { sort: 'added_desc', addedAt: last.addedAt, docid: last.docid } : null,
      }
    })
    const setAssetsReviewed = vi.fn(async (ids: string[], _on: boolean, id: string) => {
      group = id
      for (const assetId of ids) reviewed.add(assetId)
    })
    const setAssetsRating = vi.fn(async (ids: string[], rating: number) => {
      for (const id of ids) rows[Number(id)].rating = rating
    })
    const appendAssetNotes = vi.fn(async (_ids: string[], _note: string, _group: string) => {})
    const api = {
      status: async () => ({ sessionId: 'bulk', thumbGen: 1 }),
      onEvent: () => () => {},
      queryAssets, setAssetsReviewed, setAssetsRating, appendAssetNotes,
      undo: vi.fn(async () => {
        reviewed.clear()
        return { applied: true, appliedGroupId: group, canRedo: true }
      }),
      redo: vi.fn(async () => {
        for (const row of rows) reviewed.add(row.id)
        return { applied: true, appliedGroupId: group, canRedo: false }
      }),
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    await get().setScope('inbox')
    expect(get().assets).toHaveLength(100)
    return api
  }

  it('selects the full filter, then reopens all 501 results at the same anchor after one Undo', async () => {
    const api = await setup()
    await get().selectAll()
    const before = get().selectedIds
    expect(before).toHaveLength(501)
    expect(before).not.toContain('501')
    const position = { id: '252', index: 252, offset: -7 }
    useAppStore.setState({ readPosition: () => position })
    await get().markReviewedAndAdvance()
    expect(get()).toMatchObject({ total: 0, selectedIds: [], activeId: null })
    const calls = api.setAssetsReviewed.mock.calls
    expect(calls.map(([ids]) => ids.length)).toEqual([500, 1])
    expect(calls[0][2]).toEqual(expect.any(String))
    expect(calls[0][2]).toBe(calls[1][2])
    await get().undo()
    expect(get()).toMatchObject({ total: 501, selectedIds: before, restorePosition: position })
    expect(api.undo).toHaveBeenCalledOnce()
    await get().redo()
    expect(get()).toMatchObject({ total: 0, selectedIds: [] })
  })

  it('restores the second packet even when Delete emptied All and removed its tail cursor', async () => {
    const api = await setup()
    await get().setScope('all')
    await get().selectAll()
    const selected = get().selectedIds
    let group = ''
    window.photoCrow.trashAssets = async (_ids, groupId) => { group = groupId! }
    api.queryAssets.mockResolvedValueOnce({ items: [], total: 0, effectiveSort: 'added_desc', nextCursor: null })
    await get().trashSelectedOrIds()
    expect(get().selectedIds).toHaveLength(0)
    api.undo.mockResolvedValueOnce({ applied: true, appliedGroupId: group, canRedo: true })
    await get().undo()
    expect(get().selectedIds).toEqual(selected)
    expect(get().assets).toHaveLength(502)
  })

  it('advances beyond a loaded boundary and preserves a later manual selection during Undo', async () => {
    await setup()
    get().selectAsset('99')
    await get().markReviewedAndAdvance()
    expect(get().activeId).toBe('100')
    get().selectAsset('3')
    await get().undo()
    expect(get().selectedIds).toEqual(['3'])
  })

  it('does not change filters on Undo or keep a hidden selection', async () => {
    await setup()
    await get().selectAll()
    await get().markReviewedAndAdvance()
    await get().setScope('all')
    await get().undo()
    expect(get().query.scope).toBe('all')
    expect(get().selectedIds).toEqual([])
  })

  it('cancels selection on Esc and on a different query, never selecting a partial page', async () => {
    const api = await setup()
    const selecting = get().selectAll()
    get().clearSelection()
    await selecting
    expect(get()).toMatchObject({ selectingAll: false, selectedIds: [] })
    await Promise.all([get().selectAll(), get().setScope('all')])
    expect(get()).toMatchObject({ selectingAll: false, selectedIds: [], total: 502 })
    api.queryAssets.mockImplementationOnce(api.queryAssets.getMockImplementation()!).mockRejectedValueOnce(Error('offline'))
    await get().selectAll()
    expect(get()).toMatchObject({ selectingAll: false, selectedIds: [], total: 502 })
    expect(get().assets).toHaveLength(100)
    expect(get().errorMessage).toContain('выделить')
  })

  it('a click or range selection during Ctrl+A cancels further reads and wins over a late page', async () => {
    const api = await setup()
    const query = api.queryAssets.getMockImplementation()!
    let resume!: () => void
    const ready = new Promise<void>(resolve => { resume = resolve })
    api.queryAssets.mockClear().mockImplementationOnce(async (...args) => {
      await ready
      return query(...args)
    })
    const selecting = get().selectAll()
    await Promise.resolve()
    expect(get().selectingAll).toBe(true)
    get().selectAsset('4')
    expect(get()).toMatchObject({ selectingAll: false, selectedIds: ['4'] })
    get().stepSelection(1, true)
    resume()
    await selecting
    expect(api.queryAssets).toHaveBeenCalledOnce()
    expect(get()).toMatchObject({ selectingAll: false, selectedIds: ['4', '5'], activeId: '5' })
  })

  it('ERR-068: skips an append during a slow filter change and confirms a manual retry', async () => {
    const api = await setup()
    await get().setScope('all')
    get().selectAsset('0')
    get().selectAsset('1', 'toggle')
    const query = api.queryAssets.getMockImplementation()!
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    api.queryAssets.mockImplementationOnce(async (...args) => {
      await gate
      return query(...args)
    })
    const changing = get().setScope('inbox')
    expect(await get().appendSelectionNote('Клён')).toBe(false)
    expect(get()).toMatchObject({ queryLoading: true, errorMessage: null, selectedIds: ['0', '1'] })
    resume()
    await changing
    expect(api.appendAssetNotes).not.toHaveBeenCalled()
    expect(await get().appendSelectionNote('Клён')).toBe(true)
    expect(api.appendAssetNotes).toHaveBeenCalledExactlyOnceWith(['0', '1'], 'Клён', expect.any(String))
  })

  it('ERR-068: never confirms an empty, cancelled or partially failed note group', async () => {
    const api = await setup()
    expect(await get().appendSelectionNote('Клён')).toBe(false)
    const selecting = get().selectAll()
    expect(await get().appendSelectionNote('Клён')).toBe(false)
    await selecting
    expect(await get().appendSelectionNote('  ')).toBe(false)
    expect(api.appendAssetNotes).not.toHaveBeenCalled()
    api.appendAssetNotes.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('failed'))
    expect(await get().appendSelectionNote('Клён')).toBe(false)
    expect(api.appendAssetNotes.mock.calls.map(([ids]) => ids.length)).toEqual([500, 1])
    expect(get().errorMessage).toContain('Проверьте результат')
  })

  it('groups notes and refreshes committed rows after the second rating packet fails', async () => {
    const api = await setup()
    await get().selectAll()
    expect(await get().appendSelectionNote(' Новый текст ')).toBe(true)
    const calls = api.appendAssetNotes.mock.calls
    expect(calls.map(([ids]) => ids.length)).toEqual([500, 1])
    expect(calls[0][1]).toBe('Новый текст')
    expect(calls[0][2]).toEqual(expect.any(String))
    expect(calls[0][2]).toBe(calls[1][2])
    api.queryAssets.mockClear()
    api.setAssetsRating.mockImplementationOnce(api.setAssetsRating.getMockImplementation()!).mockRejectedValueOnce(Error('failed'))
    await Promise.all([get().setRating(4), get().undo()])
    expect(api.queryAssets).toHaveBeenCalledTimes(2)
    expect(get().assets.filter(a => a.rating === 4)).toHaveLength(500)
    expect(get().errorMessage).toBeTruthy()
    expect(api.undo).not.toHaveBeenCalled()
  })
})

describe('v0.0.2 selection and query results after edits', () => {
  const a = { id: 'a', docid: 1, addedAt: 1, rating: 2 } as AssetItem
  const b = { id: 'b', docid: 2, addedAt: 2, rating: 1 } as AssetItem

  function page(items: AssetItem[], effectiveSort: AssetQueryPage['effectiveSort'] = 'added_desc'): AssetQueryPage {
    return { items, total: items.length, nextCursor: null, effectiveSort }
  }

  async function openQuery() {
    const queryAssets = vi.fn(async () => page([a, b]))
    vi.stubGlobal('window', {
      photoCrow: {
        status: async () => ({ sessionId: 'test', thumbGen: 1 }),
        onEvent: () => () => {},
        queryAssets,
        getAssetDetail: async (id: string) => ({ id }),
        setAssetsRating: async () => {},
        updateAssetMeta: async () => ({ ...a, title: 'New' }),
        addAssetSource: async () => ({ status: 'added', detail: a }),
        updateAssetSource: async () => a,
        removeAssetSource: async () => a,
      },
    })
    await get().open()
    return queryAssets
  }

  it.each(['replace', 'refresh'])('opens the surviving selection after %s removes the active card', async mode => {
    const queryAssets = await openQuery()
    await get().setScope('unfoldered')
    get().selectAsset('a')
    get().selectAsset('b', 'toggle')
    queryAssets.mockResolvedValueOnce(page([a]))
    if (mode === 'replace') await get().selectFolder('folder')
    else await get().refreshCurrentQuery()
    expect(get()).toMatchObject({
      selectedIds: ['a'], activeId: 'a', selectionAnchorId: 'a',
      activeDetail: { id: 'a' }, detailLoading: false,
    })
    get().selectAsset('a', 'toggle')
    expect(get()).toMatchObject({ selectedIds: [], activeId: null, selectionAnchorId: null, activeDetail: null })
  })

  it('refreshes active search after editing an indexed field or a source', async () => {
    const queryAssets = await openQuery()
    await get().setSearch('old')
    get().selectAsset('a')
    queryAssets.mockResolvedValueOnce(page([b], 'relevance'))
    await get().updateMeta('a', { title: 'New' })
    expect(get().assets).toEqual([b])
    expect(get().selectedIds).toEqual([])
    queryAssets.mockResolvedValueOnce(page([a, b], 'relevance'))
    await get().addSource('a', { url: 'https://example.org/old' })
    expect(get().assets).toEqual([a, b])
    queryAssets.mockResolvedValueOnce(page([b, a], 'relevance'))
    await get().updateSource('source', { author: 'Old' })
    expect(get().assets).toEqual([b, a])
    queryAssets.mockResolvedValueOnce(page([b], 'relevance'))
    await get().removeSource('source')
    expect(get().assets).toEqual([b])
  })

  it('refreshes rating order and cursor even without a rating filter', async () => {
    const queryAssets = await openQuery()
    const middle = Array.from({ length: 98 }, (_, i) => ({ ...a, id: String(i), docid: i + 3, addedAt: 101 - i }))
    const oldCursor = { sort: 'rating_desc' as const, rating: 1, addedAt: 2, docid: 2 }
    queryAssets.mockResolvedValueOnce({
      ...page([...middle, a, b], 'rating_desc'), total: 101, nextCursor: oldCursor,
    })
    await get().setSort('rating_desc')
    const cursor = { sort: 'rating_desc' as const, rating: 2, addedAt: 1, docid: 1 }
    queryAssets.mockResolvedValueOnce({
      ...page([{ ...b, rating: 5 }, ...middle, a], 'rating_desc'), total: 101, nextCursor: cursor,
    })
    await get().setRating(5, ['b'])
    expect(get().assets).toEqual([{ ...b, rating: 5 }, ...middle, a])
    expect(get().nextCursor).toEqual(cursor)
  })
})

describe('v0.0.2 query cancellation and Inbox review advance', () => {
  it.each(['success', 'failure'])('discards stale queryAssets %s when the filter changes', async result => {
    let started!: () => void
    const slowStarted = new Promise<void>(resolve => { started = resolve })
    let resolveSlow!: (v: unknown) => void
    const slowPromise = new Promise(resolve => { resolveSlow = resolve })
    const fastItems = [{ id: 'fresh', docid: 2, addedAt: 2 } as AssetItem]
    const staleItems = [{ id: 'stale', docid: 1, addedAt: 1 } as AssetItem]

    const queryAssets = vi.fn(async (q: AssetQuery, _c: AssetQueryCursor | null, _l: number) => {
      if (q.search === 'slow') {
        started()
        await slowPromise
        if (result === 'failure') throw new Error('offline')
        return { items: staleItems, total: 1, nextCursor: null, effectiveSort: 'relevance' as const }
      }
      if (q.search === 'fast') {
        return { items: fastItems, total: 1, nextCursor: null, effectiveSort: 'relevance' as const }
      }
      return { items: [], total: 0, nextCursor: null, effectiveSort: 'added_desc' as const }
    })

    vi.stubGlobal('window', {
      photoCrow: {
        status: async () => ({ sessionId: 'test', thumbGen: 1 }),
        onEvent: () => () => {},
        queryAssets,
        getTaxonomy: async () => ({
          counts: { all: 2, inbox: 2, untagged: 2, unfoldered: 2, missing: 0 },
          folders: [],
          tags: [],
        }),
        getAssetDetail: async () => null,
      },
    })

    await get().open()
    const pSlow = get().setSearch('slow')
    await slowStarted
    const pFast = get().setSearch('fast')
    // Serial page queue: the next fetch can start only after the old one settles.
    resolveSlow(null)
    await Promise.all([pSlow, pFast])
    expect(get().errorMessage).toBeNull()
    expect(get().assets.map(a => a.id)).toEqual(['fresh'])
  })

  it('advances selection to the next item on markReviewedAndAdvance in Inbox and All', async () => {
    let inboxIds = ['a1', 'a2', 'a3']
    const makeItem = (id: string, docid: number): AssetItem =>
      ({ id, docid, fileName: `${id}.png`, addedAt: docid, reviewedAt: null, rating: 0, status: 'ok', title: '', author: '' } as AssetItem)

    vi.stubGlobal('window', {
      photoCrow: {
        status: async () => ({ sessionId: 'test', thumbGen: 1 }),
        onEvent: () => () => {},
        queryAssets: vi.fn(async (q: AssetQuery) => {
          const ids = q.scope === 'inbox' ? inboxIds : ['a1', 'a2', 'a3']
          return {
            items: ids.map((id, idx) => makeItem(id, 3 - idx)),
            total: ids.length,
            nextCursor: null,
            effectiveSort: 'added_desc' as const,
          }
        }),
        getTaxonomy: async () => ({
          counts: { all: 3, inbox: inboxIds.length, untagged: 3, unfoldered: 3, missing: 0 },
          folders: [],
          tags: [],
        }),
        setAssetsReviewed: vi.fn(async (ids: string[], reviewed: boolean) => {
          if (reviewed) inboxIds = inboxIds.filter(id => !ids.includes(id))
        }),
        getAssetDetail: async (id: string) => ({ ...makeItem(id, 1), notes: '', sources: [], folderIds: [], tags: [] }),
      },
    })

    await get().open()
    await get().setScope('inbox')
    get().selectAsset('a1', 'single')
    await get().markReviewedAndAdvance()
    expect(get().activeId).toBe('a2')
    expect(get().assets.map(a => a.id)).toEqual(['a2', 'a3'])

    await get().setScope('all')
    get().selectAsset('a2', 'single')
    await get().markReviewedAndAdvance()
    expect(get().activeId).toBe('a3')
  })
})

describe('v0.0.4 store actions and v0.0.3 review fixes', () => {
  const itemA = { id: 'a', docid: 1, fileName: 'a.png', addedAt: 1, rating: 0, status: 'ok', title: '', author: '', reviewedAt: null } as AssetItem
  const itemB = { id: 'b', docid: 2, fileName: 'b.png', addedAt: 2, rating: 0, status: 'ok', title: '', author: '', reviewedAt: null } as AssetItem

  function makeV4PhotoCrow(overrides: Record<string, unknown> = {}) {
    return {
      status: vi.fn(async () => ({
        vaultId: 'v1',
        vaultName: 'Основная',
        sessionId: 's1',
        schema: 4,
        migrated: false,
        readOnly: false,
        sqlite: '3',
        sharp: '0.33',
        vips: '8',
        assetCount: 2,
        trashedCount: 0,
        thumbRecipe: 'v1',
        thumbGen: 1,
        pendingAttention: 0,
        openConflicts: 0,
        returnedTrash: 0,
        recoveredOps: 0,
        interruptedPastes: 0,
        canUndo: false,
        canRedo: false,
        undoLabel: null,
        redoLabel: null,
        lastSnapshotAt: null,
      })),
      onEvent: () => () => {},
      queryAssets: vi.fn(async () => ({
        items: [itemA, itemB],
        total: 2,
        nextCursor: null,
        effectiveSort: 'added_desc' as const,
      })),
      getTaxonomy: vi.fn(async () => ({
        counts: { all: 2, inbox: 2, untagged: 2, unfoldered: 2, missing: 0, trash: 0 },
        folders: [],
        tags: [],
      })),
      getAssetDetail: vi.fn(async (id: string) => ({
        ...(id === 'a' ? itemA : itemB),
        notes: '',
        createdAt: 1,
        modifiedAt: 1,
        sources: [],
        folderIds: [],
        tags: [],
      })),
      listVaults: vi.fn(async () => [{ id: 've1', name: 'Основная', vaultId: 'v1', isActive: true, lastOpenedAt: 1, exists: true }]),
      getUndoState: vi.fn(async () => ({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, undoCount: 0, redoCount: 0 })),
      importPng: vi.fn(async () => ({
        batchId: 'b1',
        total: 1,
        imported: 1,
        skipped: 0,
        failed: 0,
        attention: 0,
        items: [{ opId: 'op1', fileName: 'pasted.png', outcome: 'imported', assetId: 'pasted-1' }],
      })),
      trashAssets: vi.fn(async (_ids: string[], _groupId?: string) => {}),
      restoreAssets: vi.fn(async () => {}),
      undo: vi.fn(async () => ({
        applied: true,
        affectedAssetIds: ['a'],
        canUndo: false,
        canRedo: true,
        undoLabel: null,
        redoLabel: 'В корзину',
        undoCount: 0,
        redoCount: 1,
      })),
      redo: vi.fn(async () => ({
        applied: true,
        affectedAssetIds: ['a'],
        canUndo: true,
        canRedo: false,
        undoLabel: 'В корзину',
        redoLabel: null,
        undoCount: 1,
        redoCount: 0,
      })),
      ...overrides,
    }
  }

  it('ERR-026 allows quick, full and quick again when a status refresh replaces the snapshot', async () => {
    const reconcile = vi.fn(async (mode: 'quick' | 'full') => {
      await get().refreshSnapshotStatus()
      return { mode, adopted: 0, rebound: 0, markedMissing: 0, newConflicts: 0 }
    })
    vi.stubGlobal('window', { photoCrow: makeV4PhotoCrow({ reconcile }) })
    await get().open()
    for (const mode of ['quick', 'full', 'quick'] as const) {
      const pending = get().runReconcile(mode)
      await get().runReconcile(mode)
      await pending
      expect(get().reconciling).toBe(false)
      expect(get().lastReconcile?.mode).toBe(mode)
    }
    expect(reconcile.mock.calls).toEqual([['quick'], ['full'], ['quick']])
  })

  it.each(['selected', 'all', 'missing'])('ERR-022 confirms just the previewed 501 IDs in chunks (%s)', async mode => {
    const ids = Array.from({ length: 501 }, (_, i) => String(i))
    const missing = mode === 'missing'
    const previewPurge = vi.fn(async (targets: string[] = ids) => ({
      totalCount: targets.length, okCount: missing ? 0 : targets.length, missingCount: missing ? targets.length : 0,
      blockedCount: 0, totalBytes: targets.length, okIds: missing ? [] : targets, missingIds: missing ? targets : [],
      missingItems: missing ? targets.map(id => ({ id, fileName: id, relPath: id })) : [],
    }))
    const purge = vi.fn(async (targets: string[]) => ({
      purged: targets.length, attention: 0, skipped: 0, failed: 0, purgedIds: targets, errors: [],
    }))
    vi.stubGlobal('window', { photoCrow: makeV4PhotoCrow({
      previewPurge, [missing ? 'purgeMissingAssets' : 'purgeAssets']: purge,
    }) })
    await get().open()
    await get().openPurgeConfirm([])
    expect(previewPurge).not.toHaveBeenCalled()
    await get().openPurgeConfirm(mode === 'all' ? undefined : [...ids, ids[0]])
    const dialog = get().activeDialog
    if (dialog?.type !== 'purge-confirm' && dialog?.type !== 'purge-missing-confirm') throw Error('no preview')
    expect(dialog.preview.totalCount).toBe(501)
    if (mode === 'all') expect(previewPurge).toHaveBeenCalledWith()
    else expect(previewPurge.mock.calls).toEqual([[ids.slice(0, 500)], [ids.slice(500)]])
    await get().confirmPurge(['extra'])
    expect(purge).not.toHaveBeenCalled()
    if (missing) await get().confirmPurgeMissing(dialog.preview.missingIds)
    else await get().confirmPurge(dialog.preview.okIds)
    expect(purge.mock.calls).toEqual([[ids.slice(0, 500)], [ids.slice(500)]])
    expect(get().noticeMessage).toContain('501')
    expect(get().purging).toBe(false)
  })

  it('FS-07 clears the previous import, rejects stale progress and ignores an old reply after switching', async () => {
    const listeners: Array<(event: AppEvent) => void> = []
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const api = makeV4PhotoCrow({
      onEvent: (listener: (event: AppEvent) => void) => { listeners.push(listener); return () => {} },
      importFiles: async () => { await pending; return { imported: 8 } },
      switchVault: async () => ({ ok: true, snapshot: { vaultId: 'v2', sessionId: 's2', thumbGen: 1 }, vaults: [] }),
    })
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    await get().pasteImage(new Blob(['test'], { type: 'image/png' }))
    expect(get().lastImportResult?.imported).toBe(1)
    const importing = get().importFiles()
    const emitOld = () => {
      listeners[0]({ type: 'import:progress', progress: { phase: 'scanning' } } as AppEvent)
      listeners[0]({ type: 'thumb:progress', progress: { phase: 'running' } } as AppEvent)
    }
    emitOld()
    expect(get().importProgress?.phase).toBe('scanning')
    await get().switchVault('ve2')
    emitOld()
    finish()
    await importing
    expect(get()).toMatchObject({
      snapshot: { vaultId: 'v2' }, importing: false, lastImportResult: null, importProgress: null, thumbProgress: null,
    })
  })

  it('sets active-filter notice with Inbox action when pasteImage imports outside current filter', async () => {
    const api = makeV4PhotoCrow()
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    await get().setRatingFilter('5')
    const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    await get().pasteImage(blob)
    expect(get().noticeMessage).toBe('Изображение добавлено в Inbox. Из-за активного фильтра откройте «Inbox» или «Все».')
    expect(get().noticeAction?.label).toBe('Открыть Inbox')
    get().noticeAction?.run()
    expect(get().query.scope).toBe('inbox')
  })

  it('supports setActiveId without clearing multi-selection', async () => {
    vi.stubGlobal('window', { photoCrow: makeV4PhotoCrow() })
    await get().open()
    get().selectAsset('a', 'single')
    get().selectAsset('b', 'toggle')
    expect(get().selectedIds).toEqual(['a', 'b'])
    expect(get().activeId).toBe('b')
    get().setActiveId('a')
    expect(get().selectedIds).toEqual(['a', 'b'])
    expect(get().activeId).toBe('a')
  })

  it('handles trash, restore, undo, and redo preserving state cleanly', async () => {
    let groupId = ''
    const api = makeV4PhotoCrow({
      trashAssets: vi.fn(async (_ids: string[], id: string) => { groupId = id }),
      getUndoState: async () => ({
        canUndo: !!groupId, canRedo: false, undoLabel: 'Move to trash', redoLabel: null, undoCount: 1, redoCount: 0,
        undoTrashGroup: groupId ? { id: groupId, count: 1 } : undefined,
      }),
    })
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    get().selectAsset('a', 'single')
    await get().trashSelectedOrIds()
    expect(api.trashAssets).toHaveBeenCalledWith(['a'], expect.any(String))
    expect(get().noticeMessage).toContain('корзину')

    await get().restoreSelectedOrIds(['a'])
    expect(api.restoreAssets).toHaveBeenCalledWith(['a'], expect.any(String))

    await get().undo()
    expect(api.undo).toHaveBeenCalledTimes(1)
    expect(get().undoState.canRedo).toBe(true)

    await get().redo()
    expect(api.redo).toHaveBeenCalledTimes(1)
    expect(get().undoState.canUndo).toBe(true)
  })

  it('populates vaultFailure when open() fails with VAULT_BUSY and switchVault reports busy', async () => {
    const failure = {
      kind: 'busy' as const,
      message: 'Библиотека занята другим экземпляром.',
      vaultEntryId: 've1',
      vaultName: 'Основная',
      canOpenReadOnlySnapshot: true,
      snapshots: [{ id: 'sn1', fileName: 'snap.sqlite', kind: 'manual' as const, createdAt: 1, sizeBytes: 100, verified: true, includesOriginals: false as const }],
    }
    const api = makeV4PhotoCrow({
      status: vi.fn(async () => { throw new Error('VAULT_BUSY') }),
      switchVault: vi.fn(async () => ({ ok: false, failure, vaults: [{ id: 've1', name: 'Основная', vaultId: 'v1', isActive: true, lastOpenedAt: 1, exists: true }] })),
    })
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    expect(get().session).toBe('failed')
    expect(get().vaultFailure).toEqual(failure)
  })

  it('ERR-043: clears stale trash undo notice after a later edit changes the undo stack', async () => {
    let undoCount = 0
    let undoLabel: string | null = null
    let groupId = ''
    const api = makeV4PhotoCrow({
      trashAssets: vi.fn(async (_ids: string[], id: string) => { groupId = id; undoCount = 1; undoLabel = 'Move to trash' }),
      setAssetsRating: vi.fn(async () => { undoCount = 2; undoLabel = 'Рейтинг 5' }),
      getUndoState: vi.fn(async () => ({
        canUndo: undoCount > 0, canRedo: false, undoLabel, redoLabel: null, undoCount, redoCount: 0,
        undoTrashGroup: undoCount === 1 ? { id: groupId, count: 1 } : undefined,
      })),
    })
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    get().selectAsset('a', 'single')
    await get().trashSelectedOrIds()
    expect(get().noticeAction?.label).toBe('Отменить')
    const stale = get().noticeAction
    expect(stale?.undoTrashGroupId).toBe(groupId)

    await get().setRating(5, ['b'])
    expect(get().noticeAction).toBeNull()
    stale?.run()
    await Promise.resolve()
    expect(api.undo).not.toHaveBeenCalled()
  })

  it('ERR-043: a no-op delete cannot attach Undo to a different group with the same label and depth', async () => {
    const api = makeV4PhotoCrow({
      getUndoState: async () => ({
        canUndo: true, canRedo: false, undoLabel: 'Move to trash', redoLabel: null, undoCount: 50, redoCount: 0,
        undoTrashGroup: { id: 'previous', count: 1 },
      }),
    })
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    await get().trashSelectedOrIds(['a'])
    expect(get().noticeAction).toBeNull()
    expect(get().noticeMessage).toBeNull()
  })

  it('ERR-053: serializes rapid Undo and Redo after the entire deletion, with no late notice', async () => {
    const calls: string[] = []
    const api = makeV4PhotoCrow()
    api.trashAssets.mockImplementation(async ids => { calls.push('trash ' + ids.length) })
    const undo = api.undo.getMockImplementation()!
    const redo = api.redo.getMockImplementation()!
    api.undo.mockImplementation(async () => { calls.push('undo'); return undo() })
    api.redo.mockImplementation(async () => { calls.push('redo'); return redo() })
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    const ids = Array.from({ length: 1001 }, (_, i) => String(i))
    await Promise.all([get().trashSelectedOrIds(ids), get().undo(), get().redo()])
    expect(calls).toEqual(['trash 500', 'trash 500', 'trash 1', 'undo', 'redo'])
    expect(get().noticeAction).toBeNull()
  })

  it('does not replay the prior edit on failed Delete and accepts a fresh command afterwards', async () => {
    const api = makeV4PhotoCrow()
    api.trashAssets.mockRejectedValueOnce(new Error('write failed'))
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    await Promise.all([get().trashSelectedOrIds(['a']), get().undo()])
    expect(api.undo).not.toHaveBeenCalled()
    await get().undo()
    expect(api.undo).toHaveBeenCalledTimes(1)
  })

  it('ERR-044: chunks selections > 500 with a shared undoGroupId', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `id-${i}`)
    const api = makeV4PhotoCrow()
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()

    await get().trashSelectedOrIds(ids)
    expect(api.trashAssets).toHaveBeenCalledTimes(2)
    const call1 = (api.trashAssets as ReturnType<typeof vi.fn>).mock.calls[0]
    const call2 = (api.trashAssets as ReturnType<typeof vi.fn>).mock.calls[1]
    expect(call1[0]).toHaveLength(500)
    expect(call2[0]).toHaveLength(1)
    expect(typeof call1[1]).toBe('string')
    expect(call1[1]).toBe(call2[1])
  })
})

function makeFolder(id: string, name: string, parentId: string | null = null, sortOrder = 0): FolderItem {
  return {
    id,
    parentId,
    name,
    description: '',
    color: null,
    icon: null,
    sortOrder,
    createdAt: 1,
    assetCount: 0,
  }
}

function makeNavItem(index: number): AssetItem {
  return {
    id: `item-${index}`,
    docid: index + 1,
    fileName: `file-${index}.jpg`,
    ext: 'jpg',
    mediaKind: 'image',
    mimeType: 'image/jpeg',
    width: 800,
    height: 600,
    fileSize: 100,
    sha256: '0'.repeat(64),
    contentRev: 1,
    addedAt: 10000 - index,
    relPath: `img/${index}.jpg`,
    status: 'ok',
    title: '',
    author: '',
    rating: 0,
    reviewedAt: null,
  }
}

describe('C1 · navigation helpers and store state', () => {
  it('C1.1: resolves folder paths, duplicate leaves, cycles, yo/e folding, multi-token ranking, and labels', () => {
    const folders: FolderItem[] = [
      makeFolder('root-a', 'Проекты'),
      makeFolder('a-refs', 'Рефы', 'root-a'),
      makeFolder('root-b', 'Личное'),
      makeFolder('b-refs', 'Рефы', 'root-b'),
      makeFolder('yo', 'Съёмка'),
      makeFolder('child', 'Рефы съёмки', 'yo'),
      makeFolder('cyc-1', 'Цикл1', 'cyc-2'),
      makeFolder('cyc-2', 'Цикл2', 'cyc-1'),
    ]
    const byId = buildFolderMap(folders)

    expect(foldFolderText('Съёмка Ёлка')).toBe('съемка елка')
    expect(getFolderPath(byId.get('a-refs')!, byId)).toBe('Проекты / Рефы')
    expect(getFolderParentPath(byId.get('root-a')!, byId)).toBe('')
    expect(getFolderParentPath(byId.get('a-refs')!, byId)).toBe('Проекты')
    expect(getFolderAncestorIds('child', byId)).toEqual(['yo'])
    expect(getFolderAncestorIds('cyc-1', byId)).toEqual(['cyc-2'])
    expect(getFolderPath(byId.get('cyc-1')!, byId)).toBe('Цикл2 / Цикл1')
    expect(getFolderAncestorIds('missing', byId)).toEqual([])

    // Empty query preserves original order
    expect(filterFolderTargets(folders, '   ').map(t => t.folder.id)).toEqual(folders.map(f => f.id))

    // Duplicate leaf names return exact rank-0 matches in original order
    expect(filterFolderTargets(folders, 'рефы').map(t => t.folder.id)).toEqual(['a-refs', 'b-refs', 'child'])

    // yo/e folding and multi-token path match
    expect(filterFolderTargets(folders, 'съемка').map(t => t.folder.id)).toEqual(['yo', 'child'])
    expect(filterFolderTargets(folders, 'личное рефы').map(t => t.folder.id)).toEqual(['b-refs'])
    expect(filterFolderTargets(folders, 'несществующаяпапка')).toEqual([])

    // Entry labels
    const entry = (scope: AssetQuery['scope'], folderId: string | null = null): NavigationEntry => ({
      query: { scope, folderId, batchId: null, tagIds: [] },
      loadedCount: 100,
      selectedIds: [],
      activeId: null,
      selectionAnchorId: null,
      position: null,
    })
    expect(formatNavigationEntryLabel(entry('folder', 'a-refs'), byId)).toBe('Проекты / Рефы')
    expect(formatNavigationEntryLabel(entry('folder', 'deleted'), byId)).toBe('Папка')
    expect(formatNavigationEntryLabel(entry('all'), byId)).toBe('Все работы')
    expect(formatNavigationEntryLabel(entry('inbox'), byId)).toBe('Inbox')
    expect(formatNavigationEntryLabel(entry('untagged'), byId)).toBe('Без тегов')
    expect(formatNavigationEntryLabel(entry('unfoldered'), byId)).toBe('Без папки')
    expect(formatNavigationEntryLabel(entry('missing'), byId)).toBe('Недоступные')
    expect(formatNavigationEntryLabel(entry('trash'), byId)).toBe('Корзина')
    expect(formatNavigationEntryLabel(entry('batch'), byId)).toBe('Выбранный импорт')
  })

  it('C1.2: deduplicates, caps recents, rejects unknown folder, prunes deleted subtree, and resets across vaults', async () => {
    let recents: string[] = []
    for (let i = 0; i < MAX_RECENT_FOLDERS + 3; i += 1) {
      recents = recordRecentFolder(recents, `f-${i}`)
    }
    expect(recents).toHaveLength(MAX_RECENT_FOLDERS)
    expect(recents[0]).toBe(`f-${MAX_RECENT_FOLDERS + 2}`)
    recents = recordRecentFolder(recents, `f-${MAX_RECENT_FOLDERS}`)
    expect(recents[0]).toBe(`f-${MAX_RECENT_FOLDERS}`)
    expect(new Set(recents).size).toBe(recents.length)

    let folders = [
      makeFolder('f1', 'A'),
      makeFolder('f2', 'B', 'f1'),
      makeFolder('f3', 'C', 'f2'),
      makeFolder('f4', 'D'),
    ]
    const setAssetsFolder = vi.fn()
    let currentVault = 'v1'
    let currentReadOnly = false
    const api = {
      status: vi.fn(async () => ({
        vaultId: currentVault,
        vaultName: currentVault,
        sessionId: `s-${currentVault}`,
        readOnly: currentReadOnly,
        thumbGen: 1,
      })),
      onEvent: () => () => {},
      queryAssets: vi.fn(async () => ({
        items: [makeNavItem(0)],
        total: 1,
        nextCursor: null,
        effectiveSort: 'added_desc' as const,
      })),
      getTaxonomy: vi.fn(async () => ({
        counts: { all: 1, inbox: 1, untagged: 1, unfoldered: 1, missing: 0, trash: 0 },
        folders,
        tags: [],
      })),
      getAssetDetail: vi.fn(async (id: string) => ({ ...makeNavItem(0), id, notes: '', createdAt: 1, modifiedAt: 1, sources: [], folderIds: [], tags: [] })),
      deleteFolder: vi.fn(async (id: string) => {
        const drop = new Set([id])
        let grew = true
        while (grew) {
          grew = false
          for (const f of folders) {
            if (f.parentId && drop.has(f.parentId) && !drop.has(f.id)) {
              drop.add(f.id)
              grew = true
            }
          }
        }
        folders = folders.filter(f => !drop.has(f.id))
      }),
      setAssetsFolder,
      switchVault: vi.fn(async () => ({
        ok: true,
        snapshot: { vaultId: 'v2', vaultName: 'v2', sessionId: 's-v2', readOnly: false, thumbGen: 1 },
        vaults: [],
      })),
      openReadOnlySnapshot: vi.fn(async () => ({
        ok: true,
        snapshot: { vaultId: 'v2', vaultName: 'ro', sessionId: 's-ro', readOnly: true, thumbGen: 1 },
        vaults: [],
      })),
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()

    // Unknown folderId is rejected without changing query or recents
    const callsBefore = api.queryAssets.mock.calls.length
    await get().selectFolder('unknown-id')
    expect(get().recentFolderIds).toEqual([])
    expect(get().query.scope).toBe('all')
    expect(api.queryAssets).toHaveBeenCalledTimes(callsBefore)

    // Order & dedup
    await get().selectFolder('f1')
    await get().selectFolder('f2')
    await get().selectFolder('f3')
    await get().selectFolder('f1')
    expect(get().recentFolderIds).toEqual(['f1', 'f3', 'f2'])
    // Selecting active folder again moves it to front without resetting scroll or issuing query
    const afterReclickCalls = api.queryAssets.mock.calls.length
    useAppStore.setState({ restorePosition: { id: 'item-0', index: 0, offset: 5 } })
    await get().selectFolder('f1')
    expect(api.queryAssets).toHaveBeenCalledTimes(afterReclickCalls)
    expect(get().restorePosition).toEqual({ id: 'item-0', index: 0, offset: 5 })

    // Deleting active parent folder prunes folder + descendants and leaves without pushing deleted folder
    await get().confirmDeleteFolder('f1')
    expect(get().recentFolderIds).toEqual([])
    expect(get().query.scope).toBe('all')
    expect(get().navBackStack.some(e => e.query.folderId === 'f1' || e.query.folderId === 'f2' || e.query.folderId === 'f3')).toBe(false)

    // Vault switch clears recents and navigation stacks even with identical folder IDs
    await get().selectFolder('f4')
    expect(get().recentFolderIds).toEqual(['f4'])
    expect(get().navBackStack.length).toBeGreaterThan(0)
    const revBeforeSwitch = get().navigationRevision
    currentVault = 'v2'
    await get().switchVault('ve2')
    expect(get().recentFolderIds).toEqual([])
    expect(get().navBackStack).toEqual([])
    expect(get().navForwardStack).toEqual([])
    expect(get().navigationRevision).toBeGreaterThan(revBeforeSwitch)

    // Read-only snapshot switch resets navigation
    await get().selectFolder('f4')
    expect(get().recentFolderIds).toEqual(['f4'])
    currentReadOnly = true
    await get().openReadOnlySnapshot('ve2', 'snap.sqlite')
    expect(get().recentFolderIds).toEqual([])
    expect(get().navBackStack).toEqual([])
    expect(get().navForwardStack).toEqual([])

    // Failed vault switch resets navigation
    await get().selectFolder('f4')
    expect(get().recentFolderIds).toEqual(['f4'])
    const revBeforeFail = get().navigationRevision
    api.switchVault.mockResolvedValueOnce({
      ok: false,
      failure: {
        kind: 'busy',
        message: 'Busy',
        vaultEntryId: 've3',
        vaultName: 'v3',
        canOpenReadOnlySnapshot: false,
        snapshots: [],
      },
      vaults: [],
    } as never)
    await get().switchVault('ve3')
    expect(get().session).toBe('failed')
    expect(get().recentFolderIds).toEqual([])
    expect(get().navBackStack).toEqual([])
    expect(get().navForwardStack).toEqual([])
    expect(get().navigationRevision).toBeGreaterThan(revBeforeFail)
    expect(setAssetsFolder).not.toHaveBeenCalled()
  })

  it('ERR-076: preserves the destination across consecutive back and forward steps while a page is pending', async () => {
    const items = [makeNavItem(1), makeNavItem(2)]
    const page = () => ({ items: [...items], total: items.length, nextCursor: null, effectiveSort: 'added_desc' })
    const queryAssets = vi.fn(async () => page())
    vi.stubGlobal('window', { photoCrow: {
      status: async () => ({ vaultId: 'v', sessionId: 's', thumbGen: 1 }),
      onEvent: () => () => {},
      getAssetDetail: async (id: string) => ({ id }),
      queryAssets,
    } })
    await get().open()
    await get().selectFolder('a')
    get().selectAsset('item-1')
    get().selectAsset('item-2', 'toggle')
    const position = { id: 'item-1', index: 0, offset: 27 }
    useAppStore.setState({ readPosition: () => position })
    await get().selectFolder('b')
    useAppStore.setState({ readPosition: () => null })

    let signalStarted!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { signalStarted = resolve })
    const waiting = new Promise<void>(resolve => { release = resolve })
    queryAssets.mockImplementationOnce(async () => {
      signalStarted()
      await waiting
      return page()
    })
    const first = get().goBack()
    await started
    const second = get().goBack()
    release()
    await Promise.all([first, second])
    expect(get().query.scope).toBe('all')
    await get().goForward()
    expect(get().query.folderId).toBe('a')
    expect(get().selectedIds).toEqual(['item-1', 'item-2'])
    expect(get().activeId).toBe('item-2')
    expect(get().selectionAnchorId).toBe('item-2')
    expect(get().restorePosition).toEqual(position)

    // Leave before the grid has consumed its scroll target, then skip A in the other direction.
    await get().goBack()
    await Promise.all([get().goForward(), get().goForward()])
    expect(get().query.folderId).toBe('b')
    items.pop()
    await get().goBack()
    expect(get().selectedIds).toEqual(['item-1'])
    expect(get().activeId).toBe('item-1')
    expect(get().restorePosition).toEqual(position)
  })

  it('C1.3: round-trips full query/multi-page/selection/position back & forward, skips deleted, guards mid-flight, and prunes deleted tags', async () => {
    const allItems = Array.from({ length: 260 }, (_, i) => makeNavItem(i))
    const deletedIds = new Set<string>()
    let folders = [makeFolder('fa', 'Папка A'), makeFolder('fb', 'Папка B'), makeFolder('fc', 'Папка C')]
    let gate: (() => void) | null = null
    const setAssetsFolder = vi.fn()

    const queryAssets = vi.fn(async (q: AssetQuery, cursor: AssetQueryCursor | null, limit: number) => {
      if (gate) {
        const wait = new Promise<void>(resolve => {
          const done = gate!
          gate = null
          setTimeout(() => { done(); resolve() }, 0)
        })
        await wait
      }
      const source = allItems.filter(item => !deletedIds.has(item.id))
      const pool = q.scope === 'folder' && q.folderId === 'fa' ? source : source.slice(0, 50)
      const start = cursor ? pool.findIndex(item => item.docid === cursor.docid) + 1 : 0
      const items = pool.slice(start, start + limit)
      const last = items.at(-1)
      return {
        items,
        total: pool.length,
        effectiveSort: q.sort ?? 'added_desc',
        nextCursor: last && start + limit < pool.length
          ? { sort: q.sort ?? 'added_desc', addedAt: last.addedAt, docid: last.docid }
          : null,
      }
    })

    const api = {
      status: vi.fn(async () => ({ vaultId: 'v1', vaultName: 'v1', sessionId: 's1', readOnly: false, thumbGen: 1 })),
      onEvent: () => () => {},
      queryAssets,
      getTaxonomy: vi.fn(async () => ({
        counts: { all: allItems.length, inbox: 0, untagged: 0, unfoldered: 0, missing: 0, trash: 0 },
        folders,
        tags: [],
      })),
      getAssetDetail: vi.fn(async (id: string) => ({ ...makeNavItem(0), id, notes: '', createdAt: 1, modifiedAt: 1, sources: [], folderIds: [], tags: [] })),
      deleteTag: vi.fn(async () => {}),
      setAssetsFolder,
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()

    // Navigate to Folder A, configure filters/search/sort/includeSubfolders, load 2 pages, select cards & position
    await get().selectFolder('fa')
    await get().toggleIncludeSubfolders()
    await get().toggleTagFilter('t1')
    await get().setRatingFilter('4+')
    await get().setMediaKindFilter('image')
    await get().setSearch('sunset')
    await get().setSort('name_asc')
    await get().loadMore()
    expect(get().assets).toHaveLength(200)
    get().selectAsset('item-150', 'single')
    get().selectAsset('item-151', 'toggle')
    const savedPos = { id: 'item-150', index: 150, offset: -6 }
    useAppStore.setState({ readPosition: () => savedPos })

    // Move to Folder B -> pushes A; tweaking filters inside B does NOT push extra history entries
    const stackBeforeB = get().navBackStack.length
    await get().selectFolder('fb')
    expect(get().navBackStack).toHaveLength(stackBeforeB + 1)
    await get().setSort('rating_desc')
    await get().setRatingFilter('5')
    await get().setSearch('other')
    expect(get().navBackStack).toHaveLength(stackBeforeB + 1)

    // ERR-076: preserve the full page boundary even if A was skipped during a rapid Back.
    await Promise.all([get().goBack(), get().goBack()])
    expect(get().navForwardStack.at(-1)?.loadedCount).toBe(200)
    await get().goForward()
    expect(get().selectedIds).toEqual(['item-150', 'item-151'])
    await get().goForward()

    // Delete item-151 before going back so restore never resurrects deleted IDs
    deletedIds.add('item-151')
    await get().goBack()
    expect(get().query).toMatchObject({
      scope: 'folder',
      folderId: 'fa',
      includeSubfolders: false,
      tagIds: ['t1'],
      ratingFilter: '4+',
      mediaKind: 'image',
      search: 'sunset',
      sort: 'name_asc',
    })
    expect(get().assets).toHaveLength(200)
    expect(get().selectedIds).toEqual(['item-150'])
    expect(get().activeId).toBe('item-150')
    expect(get().restorePosition).toEqual(savedPos)

    // Go forward returns to Folder B with its latest in-place filters
    await get().goForward()
    expect(get().query).toMatchObject({
      scope: 'folder',
      folderId: 'fb',
      ratingFilter: '5',
      search: 'other',
      sort: 'rating_desc',
    })

    // deleteTag prunes tagId from both back and forward stacks without mutating input
    const tagSample: NavigationEntry[] = [
      {
        query: { scope: 'all', folderId: null, batchId: null, tagIds: ['t1', 't2'] },
        loadedCount: 100,
        selectedIds: [],
        activeId: null,
        selectionAnchorId: null,
        position: null,
      },
    ]
    const pruned = pruneNavigationStack(tagSample, new Set(['fa', 'fb', 'fc']), 't1')
    expect(pruned[0].query.tagIds).toEqual(['t2'])
    expect(tagSample[0].query.tagIds).toEqual(['t1', 't2'])

    await get().deleteTag('t1')
    expect(get().navBackStack.every(e => !e.query.tagIds?.includes('t1'))).toBe(true)

    // Deleted intermediate folder is skipped on goBack
    await get().selectFolder('fc')
    folders = folders.filter(f => f.id !== 'fb')
    await get().refreshTaxonomy()
    await get().goBack()
    expect(get().query.folderId).toBe('fa')

    // All-deleted back stack is a clean no-op
    useAppStore.setState({
      navBackStack: [
        {
          query: { scope: 'folder', folderId: 'ghost-1', batchId: null, tagIds: [] },
          loadedCount: 100,
          selectedIds: [],
          activeId: null,
          selectionAnchorId: null,
          position: null,
        },
      ],
    })
    const queryBeforeNoop = get().query
    const revBeforeNoop = get().navigationRevision
    const callsBeforeNoop = api.queryAssets.mock.calls.length
    await get().goBack()
    expect(get().query).toBe(queryBeforeNoop)
    expect(get().navigationRevision).toBe(revBeforeNoop)
    expect(get().navBackStack).toEqual([])
    expect(api.queryAssets).toHaveBeenCalledTimes(callsBeforeNoop)

    // queryLoading mid-flight guard: captureNavigationEntry yields safe empty selection/position
    let resolvePending!: () => void
    const pendingPromise = new Promise<void>(resolve => { resolvePending = resolve })
    queryAssets.mockImplementationOnce(async () => {
      await pendingPromise
      return { items: [makeNavItem(0)], total: 1, nextCursor: null, effectiveSort: 'added_desc' }
    })
    const midFlight = get().setScope('inbox')
    expect(get().queryLoading).toBe(true)
    const pushedDuringFlight = get().selectFolder('fc')
    resolvePending()
    await Promise.all([midFlight, pushedDuringFlight])
    const captured = get().navBackStack.at(-1)!
    expect(captured.loadedCount).toBe(100)
    expect(captured.selectedIds).toEqual([])
    expect(captured.position).toBeNull()

    // pushNavigationEntry respects limit cap
    let capped: NavigationEntry[] = []
    for (let i = 0; i < 60; i += 1) {
      capped = pushNavigationEntry(capped, {
        query: { scope: 'folder', folderId: `f-${i}`, batchId: null, tagIds: [] },
        loadedCount: 100,
        selectedIds: [],
        activeId: null,
        selectionAnchorId: null,
        position: null,
      })
    }
    expect(capped).toHaveLength(50)
    expect(capped[0].query.folderId).toBe('f-10')
    expect(capped.at(-1)?.query.folderId).toBe('f-59')
    expect(setAssetsFolder).not.toHaveBeenCalled()
  })
})

function makeTag(id: string, name: string): TagItem {
  return {
    id,
    name,
    nameNorm: name.trim().toLowerCase(),
    color: null,
    createdAt: 1,
    assetCount: 0,
  }
}

describe('J1 · saved query model integration and FilterBar missing references', () => {
  const folderId = '11111111-1111-4111-8111-111111111111'
  const tagId1 = '22222222-2222-4222-8222-222222222222'
  const tagId2 = '33333333-3333-4333-8333-333333333333'
  const missingFolderId = '44444444-4444-4444-8444-444444444444'
  const missingTagId = '55555555-5555-4555-8555-555555555555'

  async function setupJ1Store() {
    const initialAsset = makeNavItem(0)
    const folders = [makeFolder(folderId, 'Рефы')]
    const tags = [makeTag(tagId1, 'ёж'), makeTag(tagId2, '3D')]
    const queryAssets = vi.fn(async (q: AssetQuery) => {
      const hasMissing =
        (q.folderId && !folders.some(f => f.id === q.folderId)) ||
        (q.tagIds ?? []).some(id => !tags.some(t => t.id === id))
      const items = hasMissing ? [] : [initialAsset]
      return {
        items,
        total: items.length,
        nextCursor: null,
        effectiveSort: q.sort ?? 'added_desc',
      }
    })
    const api = {
      status: vi.fn(async () => ({
        vaultId: 'v-j1',
        vaultName: 'J1',
        sessionId: 's-j1',
        readOnly: false,
        thumbGen: 1,
      })),
      onEvent: () => () => {},
      queryAssets,
      deleteFolder: vi.fn(async () => { folders.splice(0, 1) }),
      deleteTag: vi.fn(async () => { tags.splice(0, 1) }),
      getTaxonomy: vi.fn(async () => ({
        counts: { all: 1, inbox: 1, untagged: 0, unfoldered: 0, missing: 0, trash: 0 },
        folders,
        tags,
      })),
      getAssetDetail: vi.fn(async () => ({
        ...initialAsset,
        notes: '',
        createdAt: 1,
        modifiedAt: 1,
        sources: [],
        folderIds: [],
        tags: [],
      })),
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    return { api, folders, tags, initialAsset }
  }

  it('round-trips active filter state through getSavedQuery() and applySavedQuery()', async () => {
    const { api } = await setupJ1Store()

    await get().selectFolder(folderId)
    await get().toggleTagFilter(tagId1)
    await get().setRatingFilter('4+')
    await get().setMediaKindFilter('image')
    await get().setSearch('ёж "рыжий"')
    await get().setSort('name_asc')

    const saved = get().getSavedQuery()
    expect(saved).toMatchObject({
      version: 1,
      scope: 'folder',
      folderId,
      includeSubfolders: true,
      match: 'all',
      sort: 'name_asc',
    })
    expect(saved.conditions).toEqual(
      expect.arrayContaining([
        { field: 'text', op: 'literal', value: 'ёж "рыжий"' },
        { field: 'tag', op: 'eq', value: tagId1 },
        { field: 'rating', op: 'gte', value: 4 },
        { field: 'mediaKind', op: 'eq', value: 'image' },
      ]),
    )

    await get().resetFilters()
    expect(get().query.scope).toBe('all')
    expect(get().query.tagIds).toEqual([])
    expect(get().query.search).toBe('')

    useAppStore.setState({ recentFolderIds: [] })
    api.queryAssets.mockClear()
    const compiled = await get().applySavedQuery(saved)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    expect(compiled.missingReferences).toEqual([])
    expect(get().recentFolderIds).toEqual([folderId])
    expect(get().query).toMatchObject({
      scope: 'folder',
      folderId,
      includeSubfolders: true,
      tagIds: [tagId1],
      ratingFilter: '4+',
      mediaKind: 'image',
      search: 'ёж "рыжий"',
      sort: 'name_asc',
    })
    expect(get().noticeMessage).toBeNull()
    expect(get().errorMessage).toBeNull()
    expect(api.queryAssets).toHaveBeenCalledOnce()
  })

  it('fails closed on invalid saved queries without calling queryAssets or widening results', async () => {
    const { api, initialAsset } = await setupJ1Store()
    await get().selectFolder(folderId)
    await get().toggleTagFilter(tagId1)
    const priorQuery = get().query
    const priorAssets = get().assets

    const invalidInputs: Array<{ name: string; input: unknown }> = [
      {
        name: 'unknown version 2',
        input: { version: 2, scope: 'all', match: 'all', conditions: [] },
      },
      {
        name: 'unknown operator regex',
        input: {
          version: 1,
          scope: 'all',
          match: 'all',
          conditions: [{ field: 'text', op: 'regex', value: 'cat.*' }],
        },
      },
      {
        name: 'unsupported nesting groups',
        input: { version: 1, scope: 'all', match: 'all', groups: [], conditions: [] },
      },
      {
        name: 'unsupported match any',
        input: { version: 1, scope: 'all', match: 'any', conditions: [] },
      },
      {
        name: 'raw tag name instead of UUID',
        input: {
          version: 1,
          scope: 'all',
          match: 'all',
          conditions: [{ field: 'tag', op: 'eq', value: 'ёж' }],
        },
      },
    ]

    for (const { input } of invalidInputs) {
      api.queryAssets.mockClear()
      const res = await get().applySavedQuery(input)
      expect(res.ok).toBe(false)
      expect(api.queryAssets).not.toHaveBeenCalled()
      expect(get().query).toBe(priorQuery)
      expect(get().assets).toBe(priorAssets)
      expect(get().assets).toEqual([initialAsset])
      expect(get().errorMessage).toMatch(/[А-Яа-яЁё]/)
    }

    // Session not ready guard
    useAppStore.setState({ session: 'opening' })
    api.queryAssets.mockClear()
    const notReady = await get().applySavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [],
    })
    expect(notReady).toMatchObject({
      ok: false,
      error: { code: 'INVALID_QUERY', path: '$' },
    })
    expect(api.queryAssets).not.toHaveBeenCalled()
  })

  it('keeps missing folder/tag UUIDs intact in queryAssets and surfaces a reset notice', async () => {
    const { api } = await setupJ1Store()
    useAppStore.setState({ recentFolderIds: [] })
    api.queryAssets.mockClear()

    const compiled = await get().applySavedQuery({
      version: 1,
      scope: 'folder',
      folderId: missingFolderId,
      includeSubfolders: true,
      match: 'all',
      conditions: [{ field: 'tag', op: 'eq', value: missingTagId }],
    })

    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    expect(compiled.missingReferences).toEqual([
      { kind: 'folder', id: missingFolderId },
      { kind: 'tag', id: missingTagId },
    ])
    expect(api.queryAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'folder',
        folderId: missingFolderId,
        tagIds: [missingTagId],
      }),
      null,
      100,
    )
    expect(get().recentFolderIds).toEqual([])
    expect(get().total).toBe(0)
    expect(get().assets).toEqual([])
    expect(get().noticeMessage).toContain('папка и тег')
    expect(get().noticeMessage).toContain('не расширена')
    expect(get().noticeAction?.label).toBe('Сбросить фильтры')

    get().noticeAction?.run()
    await vi.waitFor(() => {
      expect(get().query.scope).toBe('all')
      expect(get().query.tagIds).toEqual([])
    })
  })

  it('J2.2 keeps predicates after deleting an active tag and folder, including Back navigation', async () => {
    const { api } = await setupJ1Store()
    const saved = toSavedQuery({ scope: 'folder', folderId, tagIds: [tagId1], domain: 'example.org' })
    await get().applySavedQuery(saved)
    await get().setScope('inbox')
    await get().deleteTag(tagId1)
    await get().goBack()
    expect(get().query.tagIds).toEqual([tagId1])
    expect(get().total).toBe(0)
    await get().confirmDeleteFolder(folderId)
    expect(get().getSavedQuery()).toEqual(saved)
    expect(get().total).toBe(0)
    expect(get().noticeMessage).toContain('папка и тег')
    expect(api.queryAssets).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: 'folder', folderId, tagIds: [tagId1] }), null, 100,
    )
  })

  it('J2.2 keeps a missing tag as the only active predicate until explicit removal', async () => {
    await setupJ1Store()
    await get().applySavedQuery(toSavedQuery({ scope: 'all', tagIds: [tagId1] }))
    await get().deleteTag(tagId1)
    expect(get().query.tagIds).toEqual([tagId1])
    expect(get().total).toBe(0)
    expect(get().noticeMessage).toContain('тег')
    await get().toggleTagFilter(tagId1)
    expect(get().total).toBe(1)
    expect(get().noticeMessage).toBeNull()
  })

  it('J2.2 keys and resets each new filter independently', async () => {
    await setupJ1Store()
    const queries: AssetQuery[] = [
      { scope: 'all', orientation: 'portrait' },
      { scope: 'all', domain: 'example.org' },
      { scope: 'all', format: 'png' },
    ]
    const keys = new Set([get().queryKey])
    for (const query of queries) {
      await get().applySavedQuery(toSavedQuery(query))
      expect(hasQueryFilters(get().query)).toBe(true)
      expect(get().queryKey).toBe(buildQueryKey(query))
      keys.add(get().queryKey)
    }
    expect(keys.size).toBe(4)
    await get().resetFilters()
    expect(hasQueryFilters(get().query)).toBe(false)
    expect(get().fromSavedQuery).toBe(false)
  })

  it('renders FilterBar warning banner, missing-tag chip, and reset button only when references are missing', () => {
    const folders = [makeFolder(folderId, 'Рефы')]
    const tags = [makeTag(tagId1, 'ёж')]
    const noop = () => {}
    const renderBar = (query: AssetQuery) =>
      renderToStaticMarkup(
        createElement(FilterBar, {
          query,
          effectiveSort: 'added_desc',
          folders,
          tags,
          selectedCount: 0,
          onClearSelection: noop,
          onView: noop,
          onRandom: noop, onOld: noop, onClearColor: noop,
          onCompare: noop,
          onToggleIncludeSubfolders: noop,
          onToggleTagFilter: noop,
          onSetRatingFilter: noop,
          onSetMediaKindFilter: noop,
          onSetSort: noop,
          onResetFilters: noop,
          onOpenFolderPicker: noop,
          onOpenTagPicker: noop,
          onMarkReviewed: noop,
        }),
      )

    const missingFolderHtml = renderBar({
      scope: 'folder',
      folderId: missingFolderId,
      includeSubfolders: true,
      tagIds: [],
    })
    expect(missingFolderHtml).toContain('data-testid="query-missing-ref"')
    expect(missingFolderHtml).toContain('Папка (не найдена)')
    expect(missingFolderHtml).toContain('Сбросить')
    expect(missingFolderHtml).not.toContain('data-testid="chip-missing-tag"')

    const missingTagHtml = renderBar({
      scope: 'all',
      tagIds: [missingTagId],
    })
    expect(missingTagHtml).toContain('data-testid="query-missing-ref"')
    expect(missingTagHtml).toContain('data-testid="chip-missing-tag"')
    expect(missingTagHtml).toContain('Удалённый тег')
    expect(missingTagHtml).toContain('Сбросить')

    const normalHtml = renderBar({
      scope: 'folder',
      folderId,
      includeSubfolders: true,
      tagIds: [tagId1],
    })
    expect(normalHtml).not.toContain('data-testid="query-missing-ref"')
    expect(normalHtml).not.toContain('data-testid="chip-missing-tag"')
    expect(normalHtml).toContain('Папка: Рефы')
    expect(normalHtml).toContain('#ёж')
  })
})

describe('K1 · sidebar tag groups', () => {
  const tag = makeTag('22222222-2222-4222-8222-222222222222', 'Лиса')
  const group = { id: 'a', name: 'Звери', nameNorm: 'звери', color: null, sortOrder: 0 }
  const other = { ...group, id: 'b', name: 'Персонажи', nameNorm: 'персонажи' }

  it('K1.1 shows empty groups and ungrouped tags exactly once, with editing disabled for read-only', () => {
    const html = renderToStaticMarkup(createElement(SidebarTagGroups, {
      taxonomy: {
        ...get().taxonomy, tagGroups: [group, other],
        tags: [{ ...tag, groupId: group.id }, makeTag('t2', 'Лес')],
      },
      readOnly: true,
      onCreateTag: () => {},
      renderTags: tags => tags.map(t => t.name).join(', '),
    }))
    expect(html).toContain('В группе нет тегов')
    expect(html).toContain('Без группы')
    expect(html.match(/Лиса/g)).toHaveLength(1)
    expect(html.match(/Лес/g)).toHaveLength(1)
    expect(html.match(/disabled=""/g)).toHaveLength(8)
  })

  it('K1.2 surfaces duplicate names without refreshing and blocks writes in read-only mode', async () => {
    await openFeed()
    const create = vi.fn(async () => { throw new Error('TAG_GROUP_ALREADY_EXISTS') })
    window.photoCrow.createTagGroup = create
    useAppStore.setState({ taxonomy: { ...get().taxonomy, tagGroups: [group] } })
    const taxonomy = get().taxonomy
    const message = await get().changeTagGroup({ action: 'create', name: 'ЗВЕРИ' })
    expect(message).toBe('Группа с таким именем уже существует.')
    expect(get().taxonomy).toBe(taxonomy)
    useAppStore.setState({ snapshot: { ...get().snapshot!, readOnly: true } })
    expect(await get().changeTagGroup({ action: 'create', name: 'Лес' })).toContain('для чтения')
    expect(create).toHaveBeenCalledOnce()
  })

  it('K1.3 refreshes only taxonomy after assigning, moving and removing a smart query tag', async () => {
    const listAssets = await openFeed()
    let groupId: string | null = null
    const taxonomy = { ...get().taxonomy, tagGroups: [group, other] }
    window.photoCrow.getTaxonomy = async () => ({ ...taxonomy, tags: [{ ...tag, groupId }] })
    window.photoCrow.setTagGroup = vi.fn(async (tagId: string, target: string | null) => {
      if (tagId !== tag.id) throw new Error('INVALID_TAG_ID')
      groupId = target
    })
    await get().refreshTaxonomy()
    const saved = toSavedQuery({ scope: 'all', search: 'лиса', tagIds: [tag.id], sort: 'name_asc' })
    await get().applySavedQuery(saved)
    listAssets.mockClear()
    const key = get().queryKey
    for (const target of [group.id, other.id, null]) {
      expect(await get().changeTagGroup({ action: 'assign', tagId: tag.id, groupId: target })).toBeNull()
      expect(get().taxonomy.tags).toEqual([{ ...tag, groupId: target }])
      expect(get().getSavedQuery()).toEqual(saved)
      expect(get().queryKey).toBe(key)
      expect(get().fromSavedQuery).toBe(true)
    }
    expect(listAssets).not.toHaveBeenCalled()
  })
})

describe('C3 · internal card drag to folder store actions', () => {
  function makeAsset(id: string, docid: number, overrides: Partial<AssetItem> = {}): AssetItem {
    return {
      id,
      docid,
      fileName: `${id}.png`,
      ext: '.png',
      mediaKind: 'image',
      mimeType: 'image/png',
      width: 100,
      height: 100,
      fileSize: 1024,
      sha256: `sha-${id}`,
      contentRev: 1,
      addedAt: docid,
      relPath: `${id}.png`,
      status: 'ok',
      title: '',
      author: '',
      rating: 0,
      reviewedAt: null,
      ...overrides,
    }
  }

  function makeTestFolder(id: string, name: string, assetCount = 0): FolderItem {
    return {
      id,
      parentId: null,
      name,
      description: '',
      color: null,
      icon: null,
      sortOrder: 0,
      createdAt: 1,
      assetCount,
    }
  }

  async function setupC3Store(opts?: {
    count?: number
    readOnly?: boolean
    trashedIds?: Set<string>
    initialMembers?: Record<string, string[]>
  }) {
    const count = opts?.count ?? 3
    const items = Array.from({ length: count }, (_, i) =>
      makeAsset(`a-${i}`, i + 1, {
        isTrashed: opts?.trashedIds?.has(`a-${i}`) ?? false,
      }),
    )
    const folderMembers = new Map<string, Set<string>>([
      ['f-target', new Set(opts?.initialMembers?.['f-target'] ?? [])],
      ['f-other', new Set(opts?.initialMembers?.['f-other'] ?? [])],
    ])
    let folders: FolderItem[] = [
      makeTestFolder('f-target', 'Референсы', folderMembers.get('f-target')!.size),
      makeTestFolder('f-other', 'Прочее', folderMembers.get('f-other')!.size),
    ]
    const syncFolderCounts = () => {
      folders = folders.map(f => ({
        ...f,
        assetCount: folderMembers.get(f.id)?.size ?? 0,
      }))
    }
    const queryAssets = vi.fn(async (q: AssetQuery, cursor: AssetQueryCursor | null, limit: number) => {
      const filtered =
        q.scope === 'folder' && q.folderId
          ? items.filter(it => folderMembers.get(q.folderId!)?.has(it.id))
          : q.scope === 'unfoldered'
            ? items.filter(it => ![...folderMembers.values()].some(set => set.has(it.id)))
            : items
      const start = cursor ? filtered.findIndex(it => it.docid === cursor.docid) + 1 : 0
      const pageItems = filtered.slice(start, start + limit)
      const last = pageItems.at(-1)
      return {
        items: pageItems,
        total: filtered.length,
        nextCursor:
          last && start + limit < filtered.length
            ? { sort: q.sort ?? 'added_desc', addedAt: last.addedAt, docid: last.docid }
            : null,
        effectiveSort: q.sort ?? 'added_desc',
      }
    })
    const setAssetsFolder = vi.fn(
      async (ids: string[], folderId: string, assign: boolean, _undoGroupId?: string) => {
        const set = folderMembers.get(folderId)
        if (!set) throw new Error('NOT_FOUND')
        for (const id of ids) {
          if (assign) set.add(id)
          else set.delete(id)
        }
        syncFolderCounts()
      },
    )
    const getTaxonomy = vi.fn(async () => ({
      counts: { all: items.length, inbox: items.length, untagged: items.length, unfoldered: 0, missing: 0, trash: 0 },
      folders: folders.map(f => ({ ...f })),
      tags: [],
    }))
    const getUndoState = vi.fn(async () => ({
      canUndo: true,
      canRedo: false,
      undoLabel: 'Папка',
      redoLabel: null,
      undoCount: 1,
      redoCount: 0,
    }))
    const getAssetDetail = vi.fn(async (id: string) => ({
      ...(items.find(it => it.id === id) ?? items[0]),
      notes: '',
      createdAt: 1,
      modifiedAt: 1,
      sources: [],
      folderIds: [...folderMembers.entries()].filter(([, set]) => set.has(id)).map(([fid]) => fid),
      tags: [],
    }))

    const api = {
      status: vi.fn(async () => ({
        vaultId: 'v-c3',
        vaultName: 'C3',
        sessionId: 's-c3',
        readOnly: opts?.readOnly ?? false,
        thumbGen: 1,
      })),
      onEvent: () => () => {},
      queryAssets,
      setAssetsFolder,
      getTaxonomy,
      getUndoState,
      getAssetDetail,
      switchVault: vi.fn(async () => ({
        ok: true as const,
        snapshot: { vaultId: 'v-c3-2', vaultName: 'C3-2', sessionId: 's-c3-2', readOnly: false, thumbGen: 1 },
        vaults: [],
      })),
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    return {
      api,
      items,
      folderMembers,
      setFolders: (next: FolderItem[]) => { folders = next },
      queryAssets,
      setAssetsFolder,
      getTaxonomy,
      getUndoState,
      getAssetDetail,
    }
  }

  it('D1 · repeats a drop by ID, never by name and never in a snapshot', async () => {
    const { setAssetsFolder, setFolders, folderMembers } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')!
    await get().dropCardsOnFolder('f-target', drag.token)
    get().selectAsset('a-1')
    await get().repeatAssignment('folder')
    expect([...folderMembers.get('f-target')!]).toEqual(['a-0', 'a-1'])
    setFolders([makeTestFolder('f-other', 'Референсы', 0)])
    await get().refreshTaxonomy()
    await get().repeatAssignment('folder')
    expect(setAssetsFolder).toHaveBeenCalledTimes(2)
    const ro = await setupC3Store({ readOnly: true })
    useAppStore.setState({ lastFolderId: 'f-target', selectedIds: ['a-0'] })
    await get().repeatAssignment('folder')
    expect(ro.setAssetsFolder).not.toHaveBeenCalled()
  })

  it('drops 1 card additively (assign: true) and preserves other folder links', async () => {
    const { folderMembers, setAssetsFolder } = await setupC3Store({
      initialMembers: { 'f-other': ['a-0'] },
    })
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    expect(drag).toMatchObject({
      vaultId: 'v-c3',
      sessionId: 's-c3',
      assetIds: ['a-0'],
      sourceCardId: 'a-0',
    })
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(true)
    expect(setAssetsFolder).toHaveBeenCalledExactlyOnceWith(['a-0'], 'f-target', true, expect.any(String), 's-c3')
    expect(folderMembers.get('f-other')?.has('a-0')).toBe(true)
    expect(folderMembers.get('f-target')?.has('a-0')).toBe(true)
    expect(get().cardDrag).toBeNull()
    expect(get().noticeMessage).toBe('Карточка добавлена в папку «Референсы».')
    expect(get().errorMessage).toBeNull()
  })

  it('drops 500 cards in exactly 1 IPC call', async () => {
    const { setAssetsFolder } = await setupC3Store({ count: 500 })
    await get().selectAll()
    expect(get().selectedIds).toHaveLength(500)
    const drag = get().beginCardDrag('a-0')
    expect(drag?.assetIds).toHaveLength(500)
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(true)
    expect(setAssetsFolder).toHaveBeenCalledOnce()
    expect(setAssetsFolder.mock.calls[0][0]).toHaveLength(500)
    expect(setAssetsFolder.mock.calls[0][2]).toBe(true)
    expect(get().noticeMessage).toBe('Добавлено в папку «Референсы»: 500.')
  })

  it('drops 501 cards in exactly 2 IPC calls sharing the same undoGroupId', async () => {
    const { setAssetsFolder } = await setupC3Store({ count: 501 })
    await get().selectAll()
    expect(get().selectedIds).toHaveLength(501)
    const drag = get().beginCardDrag('a-0')
    expect(drag?.assetIds).toHaveLength(501)
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(true)
    expect(setAssetsFolder).toHaveBeenCalledTimes(2)
    expect(setAssetsFolder.mock.calls.map(c => c[0].length)).toEqual([500, 1])
    expect(setAssetsFolder.mock.calls[0][2]).toBe(true)
    expect(setAssetsFolder.mock.calls[1][2]).toBe(true)
    expect(setAssetsFolder.mock.calls[0][3]).toEqual(expect.any(String))
    expect(setAssetsFolder.mock.calls[0][3]).toBe(setAssetsFolder.mock.calls[1][3])
    expect(get().noticeMessage).toBe('Добавлено в папку «Референсы»: 501.')
  })

  it('handles partial failure on chunk 2: reports applied count, refreshes, and keeps undo available', async () => {
    const { setAssetsFolder, getTaxonomy, getUndoState, queryAssets } = await setupC3Store({ count: 501 })
    await get().selectFolder('f-target')
    // Switch to all so all 501 are selectable, then verify refresh triggers
    await get().setScope('all')
    await get().selectAll()
    const drag = get().beginCardDrag('a-0')
    const defaultImpl = setAssetsFolder.getMockImplementation()!
    setAssetsFolder
      .mockImplementationOnce(defaultImpl)
      .mockRejectedValueOnce(new Error('DISK_IO'))

    getTaxonomy.mockClear()
    getUndoState.mockClear()
    queryAssets.mockClear()

    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(false)
    expect(setAssetsFolder).toHaveBeenCalledTimes(2)
    expect(get().errorMessage).toBe(
      'Не удалось добавить все работы в папку (500 из 501 обработано). Применённую часть можно отменить (Ctrl+Z).',
    )
    expect(getTaxonomy).toHaveBeenCalled()
    expect(getUndoState).toHaveBeenCalled()
    expect(queryAssets).toHaveBeenCalled()
    expect(get().undoState.canUndo).toBe(true)
    expect(get().cardDrag).toBeNull()
  })

  it('handles repeat drop additively with delta === 0 notice and assign: true', async () => {
    const { folderMembers, setAssetsFolder } = await setupC3Store({
      initialMembers: { 'f-target': ['a-0', 'a-1'] },
    })
    get().selectAsset('a-0')
    get().selectAsset('a-1', 'toggle')
    const drag = get().beginCardDrag('a-0')
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(true)
    expect(setAssetsFolder).toHaveBeenCalledWith(['a-0', 'a-1'], 'f-target', true, expect.any(String), 's-c3')
    expect(folderMembers.get('f-target')?.size).toBe(2)
    expect(get().noticeMessage).toBe('Все выбранные работы уже в папке «Референсы».')
  })

  it('reports added vs already-present counts for mixed membership', async () => {
    const { setAssetsFolder } = await setupC3Store({
      count: 3,
      initialMembers: { 'f-target': ['a-0'] },
    })
    get().selectAsset('a-0')
    get().selectAsset('a-1', 'toggle')
    get().selectAsset('a-2', 'toggle')
    const drag = get().beginCardDrag('a-1')
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(true)
    expect(setAssetsFolder).toHaveBeenCalledOnce()
    expect(get().noticeMessage).toBe('Добавлено в папку «Референсы»: 2 (уже были в папке: 1).')
  })

  it('rejects drop on a folder deleted before drop with 0 IPC calls and refreshes taxonomy', async () => {
    const { setAssetsFolder, getTaxonomy } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    getTaxonomy.mockClear()
    expect(await get().dropCardsOnFolder('f-deleted', drag!.token)).toBe(false)
    expect(setAssetsFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBe('Папка не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()
    expect(get().cardDrag).toBeNull()
  })

  it.each([
    ['OP_CONFLICT', 'This request key was already used for a different assignment.'],
    ['VAULT_CHANGED', 'The library has changed. Make your selection again.'],
  ])('ERR-090 · renders %s in the current language even after a locale switch', async (code, en) => {
    const { setAssetsFolder } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')!
    setAssetsFolder.mockRejectedValueOnce(Error(code))
    expect(await get().dropCardsOnFolder('f-target', drag.token)).toBe(false)
    const error = get().errorText!
    expect(bannerText(error, (key, params) => translate('en', key, params))).toBe(en)
    expect(bannerText(error, (key, params) => translate('ru', key, params))).toBe(get().errorMessage)
  })

  it('refreshes taxonomy when backend returns NOT_FOUND on drop', async () => {
    const { setAssetsFolder, getTaxonomy } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    setAssetsFolder.mockRejectedValueOnce(new Error('NOT_FOUND'))
    getTaxonomy.mockClear()
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(false)
    expect(get().errorMessage).toBe('Запись не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()
  })

  it('clears cardDrag and makes 0 IPC calls on vault switch mid-drag', async () => {
    const { setAssetsFolder } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    expect(get().cardDrag).not.toBeNull()
    await get().switchVault('v-c3-2')
    expect(get().cardDrag).toBeNull()
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(false)
    expect(setAssetsFolder).not.toHaveBeenCalled()
  })

  it('ignores stale drop if sessionId changes before dropCardsOnFolder', async () => {
    const { setAssetsFolder } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    const snap = get().snapshot!
    useAppStore.setState({ snapshot: { ...snap, sessionId: 's-other' } })
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(false)
    expect(setAssetsFolder).not.toHaveBeenCalled()
    expect(get().cardDrag).toBeNull()
  })

  it('makes cardDrag single-use so double drop with same token executes only once', async () => {
    const { setAssetsFolder } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    const first = get().dropCardsOnFolder('f-target', drag!.token)
    const second = get().dropCardsOnFolder('f-target', drag!.token)
    expect(await first).toBe(true)
    expect(await second).toBe(false)
    expect(setAssetsFolder).toHaveBeenCalledOnce()
  })

  it('supports cancelCardDrag() and blocks readOnly and trash scope', async () => {
    const { setAssetsFolder } = await setupC3Store()
    get().selectAsset('a-0')
    const drag = get().beginCardDrag('a-0')
    expect(drag).not.toBeNull()
    get().cancelCardDrag()
    expect(get().cardDrag).toBeNull()
    expect(await get().dropCardsOnFolder('f-target', drag!.token)).toBe(false)
    expect(setAssetsFolder).not.toHaveBeenCalled()

    await get().setScope('trash')
    expect(get().beginCardDrag('a-0')).toBeNull()

    useAppStore.setState({ query: { ...get().query, scope: 'all' } })
    const snap = get().snapshot!
    useAppStore.setState({ snapshot: { ...snap, readOnly: true } })
    expect(get().beginCardDrag('a-0')).toBeNull()
  })

  it('filters out trashed items in beginCardDrag and rejects during selectingAll/queryLoading', async () => {
    await setupC3Store({ count: 3, trashedIds: new Set(['a-1']) })
    get().selectAsset('a-0')
    get().selectAsset('a-1', 'toggle')
    get().selectAsset('a-2', 'toggle')
    const drag = get().beginCardDrag('a-0')
    expect(drag?.assetIds).toEqual(['a-0', 'a-2'])

    // Anchor on trashed item outside selection -> returns null
    get().selectAsset('a-0', 'single')
    expect(get().beginCardDrag('a-1')).toBeNull()

    // Only trashed item selected -> returns null
    get().selectAsset('a-1', 'single')
    expect(get().beginCardDrag('a-1')).toBeNull()

    get().selectAsset('a-0', 'single')
    useAppStore.setState({ selectingAll: true })
    expect(get().beginCardDrag('a-0')).toBeNull()
    useAppStore.setState({ selectingAll: false, queryLoading: true })
    expect(get().beginCardDrag('a-0')).toBeNull()
  })
})

describe('C4 · folder drag & drop store actions', () => {
  async function setupC4Store(opts?: { readOnly?: boolean }) {
    let folders: FolderItem[] = [
      makeFolder('root-a', 'Проекты', null),
      makeFolder('child-a', 'Рефы', 'root-a'),
      makeFolder('grand-a', 'Цвета', 'child-a'),
      makeFolder('root-b', 'Архив', null),
    ]
    const moveFolder = vi.fn(async (folderId: string, newParentId: string | null) => {
      const target = folders.find(f => f.id === folderId)
      if (!target) throw new Error('NOT_FOUND')
      if (newParentId === folderId) throw new Error('FOLDER_CYCLE')
      if (newParentId !== null && !folders.some(f => f.id === newParentId)) {
        throw new Error('NOT_FOUND')
      }
      const updated: FolderItem = { ...target, parentId: newParentId }
      folders = folders.map(f => (f.id === folderId ? updated : f))
      return updated
    })
    const getTaxonomy = vi.fn(async () => ({
      counts: { all: 1, inbox: 1, untagged: 1, unfoldered: 0, missing: 0, trash: 0 },
      folders: folders.map(f => ({ ...f })),
      tags: [],
    }))
    const queryAssets = vi.fn(async () => ({
      items: [makeNavItem(0)],
      total: 1,
      nextCursor: null,
      effectiveSort: 'added_desc' as const,
    }))
    const api = {
      status: vi.fn(async () => ({
        vaultId: 'v-c4',
        vaultName: 'C4',
        sessionId: 's-c4',
        readOnly: opts?.readOnly ?? false,
        thumbGen: 1,
      })),
      onEvent: () => () => {},
      queryAssets,
      getTaxonomy,
      moveFolder,
      getAssetDetail: vi.fn(async (id: string) => ({
        ...makeNavItem(0),
        id,
        notes: '',
        createdAt: 1,
        modifiedAt: 1,
        sources: [],
        folderIds: [],
        tags: [],
      })),
      switchVault: vi.fn(async () => ({
        ok: true as const,
        snapshot: { vaultId: 'v-c4-2', vaultName: 'C4-2', sessionId: 's-c4-2', readOnly: false, thumbGen: 1 },
        vaults: [],
      })),
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    return { api, moveFolder, getTaxonomy, queryAssets, getFolders: () => folders }
  }

  it('beginFolderDrag creates payload, clears cardDrag, and beginCardDrag clears folderDrag', async () => {
    await setupC4Store()
    get().selectAsset('item-0')
    const cardDrag = get().beginCardDrag('item-0')
    expect(cardDrag).not.toBeNull()
    expect(get().cardDrag).not.toBeNull()

    const folderDrag = get().beginFolderDrag('child-a')
    expect(folderDrag).toMatchObject({
      vaultId: 'v-c4',
      sessionId: 's-c4',
      folderId: 'child-a',
      currentParentId: 'root-a',
    })
    expect(typeof folderDrag!.token).toBe('string')
    expect(folderDrag!.token.length).toBeGreaterThan(0)
    expect(get().cardDrag).toBeNull()
    expect(get().folderDrag).toEqual(folderDrag)

    const cardDrag2 = get().beginCardDrag('item-0')
    expect(cardDrag2).not.toBeNull()
    expect(get().folderDrag).toBeNull()

    expect(get().beginFolderDrag('missing-folder')).toBeNull()
  })

  it('cancelFolderDrag clears folderDrag and invalidates subsequent drop', async () => {
    const { moveFolder } = await setupC4Store()
    const drag = get().beginFolderDrag('child-a')!
    get().cancelFolderDrag()
    expect(get().folderDrag).toBeNull()
    expect(await get().dropFolderOnTarget('root-b', drag.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
  })

  it('moves folder to another parent, refreshes taxonomy and folder query, and sets notice', async () => {
    const { moveFolder, getTaxonomy, queryAssets, getFolders } = await setupC4Store()
    await get().selectFolder('root-a')
    getTaxonomy.mockClear()
    queryAssets.mockClear()

    const drag = get().beginFolderDrag('child-a')!
    expect(await get().dropFolderOnTarget('root-b', drag.token)).toBe(true)
    expect(moveFolder).toHaveBeenCalledExactlyOnceWith('child-a', 'root-b')
    expect(getFolders().find(f => f.id === 'child-a')?.parentId).toBe('root-b')
    expect(getTaxonomy).toHaveBeenCalled()
    expect(queryAssets).toHaveBeenCalled()
    expect(get().folderDrag).toBeNull()
    expect(get().noticeMessage).toBe('Папка «Рефы» перемещена в «Архив».')
    expect(get().noticeAction).toBeNull()
    expect(get().errorMessage).toBeNull()
  })

  it('moves nested folder to root with root notice', async () => {
    const { moveFolder, getFolders } = await setupC4Store()
    const drag = get().beginFolderDrag('child-a')!
    expect(await get().dropFolderOnTarget(null, drag.token)).toBe(true)
    expect(moveFolder).toHaveBeenCalledExactlyOnceWith('child-a', null)
    expect(getFolders().find(f => f.id === 'child-a')?.parentId).toBeNull()
    expect(get().noticeMessage).toBe('Папка «Рефы» перемещена в корень библиотеки.')
  })

  it('enforces single-use token so double drop executes moveFolder only once', async () => {
    const { moveFolder } = await setupC4Store()
    const drag = get().beginFolderDrag('child-a')!
    const first = get().dropFolderOnTarget('root-b', drag.token)
    const second = get().dropFolderOnTarget('root-b', drag.token)
    expect(await first).toBe(true)
    expect(await second).toBe(false)
    expect(moveFolder).toHaveBeenCalledOnce()
  })

  it('rejects self and descendant targets with Russian error and 0 IPC calls', async () => {
    const { moveFolder } = await setupC4Store()
    const dragSelf = get().beginFolderDrag('root-a')!
    expect(await get().dropFolderOnTarget('root-a', dragSelf.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBe('Нельзя переместить папку внутрь самой себя или своей подпапки.')

    useAppStore.setState({ errorMessage: null })
    const dragDesc = get().beginFolderDrag('root-a')!
    expect(await get().dropFolderOnTarget('grand-a', dragDesc.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBe('Нельзя переместить папку внутрь самой себя или своей подпапки.')
  })

  it('treats same-parent drop (including root -> root) as silent no-op with 0 IPC calls', async () => {
    const { moveFolder } = await setupC4Store()
    const drag1 = get().beginFolderDrag('child-a')!
    expect(await get().dropFolderOnTarget('root-a', drag1.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBeNull()

    const drag2 = get().beginFolderDrag('root-a')!
    expect(await get().dropFolderOnTarget(null, drag2.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBeNull()
  })

  it('rejects missing target or source with error and refreshes taxonomy', async () => {
    const { moveFolder, getTaxonomy } = await setupC4Store()
    const drag1 = get().beginFolderDrag('child-a')!
    getTaxonomy.mockClear()
    expect(await get().dropFolderOnTarget('deleted-target', drag1.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBe('Папка не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()

    const drag2 = get().beginFolderDrag('child-a')!
    useAppStore.setState({
      errorMessage: null,
      taxonomy: {
        ...get().taxonomy,
        folders: get().taxonomy.folders.filter(f => f.id !== 'child-a'),
      },
    })
    getTaxonomy.mockClear()
    expect(await get().dropFolderOnTarget('root-b', drag2.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
    expect(get().errorMessage).toBe('Папка не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()
  })

  it('handles concurrent IPC NOT_FOUND and FOLDER_CYCLE errors and refreshes taxonomy', async () => {
    const { moveFolder, getTaxonomy } = await setupC4Store()

    moveFolder.mockRejectedValueOnce(new Error('NOT_FOUND'))
    const drag1 = get().beginFolderDrag('child-a')!
    getTaxonomy.mockClear()
    expect(await get().dropFolderOnTarget('root-b', drag1.token)).toBe(false)
    expect(get().errorMessage).toBe('Запись не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()

    moveFolder.mockRejectedValueOnce(new Error('FOLDER_CYCLE'))
    const drag2 = get().beginFolderDrag('child-a')!
    getTaxonomy.mockClear()
    expect(await get().dropFolderOnTarget('root-b', drag2.token)).toBe(false)
    expect(get().errorMessage).toBe('Нельзя переместить папку внутрь самой себя или своей подпапки.')
    expect(getTaxonomy).toHaveBeenCalled()
  })

  it('blocks beginFolderDrag and cancels drop on readOnly, purging, and vault switch', async () => {
    const { moveFolder } = await setupC4Store({ readOnly: true })
    expect(get().beginFolderDrag('child-a')).toBeNull()

    const snap = get().snapshot!
    useAppStore.setState({ snapshot: { ...snap, readOnly: false }, purging: true })
    expect(get().beginFolderDrag('child-a')).toBeNull()

    useAppStore.setState({ purging: false })
    const drag1 = get().beginFolderDrag('child-a')!
    useAppStore.setState({ purging: true })
    expect(await get().dropFolderOnTarget('root-b', drag1.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()

    useAppStore.setState({ purging: false })
    const drag2 = get().beginFolderDrag('child-a')!
    expect(get().folderDrag).not.toBeNull()
    await get().switchVault('v-c4-2')
    expect(get().folderDrag).toBeNull()
    expect(await get().dropFolderOnTarget('root-b', drag2.token)).toBe(false)
    expect(moveFolder).not.toHaveBeenCalled()
  })
})

describe('C2 · importDropped store action', () => {
  async function setupC2Store(opts?: {
    readOnly?: boolean
    folders?: FolderItem[]
    assets?: AssetItem[]
    importDroppedImpl?: (options: {
      sessionId: string
      targetFolderId?: string | null
      keepCopies?: boolean
    }) => Promise<unknown>
  }) {
    const folders: FolderItem[] = opts?.folders ?? [
      makeFolder('f-ref', 'Референсы', null),
      makeFolder('f-sub', 'Подпапка', 'f-ref'),
    ]
    const assets: AssetItem[] = opts?.assets ?? [makeNavItem(0)]
    const importDropped = vi.fn(
      opts?.importDroppedImpl ??
        (async () => ({
          batchId: 'batch-1',
          total: 2,
          imported: 2,
          skipped: 0,
          failed: 0,
          attention: 0,
          items: [
            { opId: 'op-1', fileName: 'a.png', outcome: 'imported', assetId: 'new-1' },
            { opId: 'op-2', fileName: 'b.png', outcome: 'imported', assetId: 'new-2' },
          ],
        })),
    )
    const getTaxonomy = vi.fn(async () => ({
      counts: {
        all: assets.length,
        inbox: assets.length,
        untagged: assets.length,
        unfoldered: assets.length,
        missing: 0,
        trash: 0,
      },
      folders: folders.map(f => ({ ...f })),
      tags: [],
    }))
    const queryAssets = vi.fn(async () => ({
      items: [...assets],
      total: assets.length,
      nextCursor: null,
      effectiveSort: 'added_desc' as const,
    }))
    const status = vi.fn(async () => ({
      vaultId: 'v-c2',
      vaultName: 'C2',
      sessionId: 's-c2',
      readOnly: opts?.readOnly ?? false,
      thumbGen: 1,
    }))
    const api = {
      status,
      onEvent: () => () => {},
      queryAssets,
      getTaxonomy,
      importDropped,
      switchVault: vi.fn(async () => ({
        ok: true as const,
        snapshot: {
          vaultId: 'v-c2-other',
          vaultName: 'C2-other',
          sessionId: 's-c2-other',
          readOnly: false,
          thumbGen: 1,
        },
        vaults: [],
      })),
    }
    vi.stubGlobal('window', { photoCrow: api })
    await get().open()
    queryAssets.mockClear()
    getTaxonomy.mockClear()
    status.mockClear()
    return { api, importDropped, getTaxonomy, queryAssets, status }
  }

  it('imports to Inbox and offers Open Inbox action when new item is hidden by active filter', async () => {
    const { importDropped, queryAssets, getTaxonomy, status } = await setupC2Store()
    const result = await get().importDropped({ targetFolderId: null, keepCopies: true })
    expect(result?.imported).toBe(2)
    expect(importDropped).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's-c2',
      targetFolderId: null,
      keepCopies: true,
    })
    expect(get().lastImportResult).toEqual(result)
    expect(queryAssets).toHaveBeenCalled()
    expect(getTaxonomy).toHaveBeenCalled()
    expect(status).toHaveBeenCalled()
    expect(get().importing).toBe(false)
    expect(get().noticeMessage).toBe('Файлы добавлены в Inbox (2).')
    expect(get().noticeAction?.label).toBe('Открыть Inbox')

    queryAssets.mockClear()
    get().noticeAction!.run()
    await Promise.resolve()
    expect(get().query.scope).toBe('inbox')
  })

  it('imports to valid targetFolderId with Open Folder notice when viewing another scope', async () => {
    const { importDropped } = await setupC2Store()
    const result = await get().importDropped({ targetFolderId: 'f-ref' })
    expect(result?.imported).toBe(2)
    expect(importDropped).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's-c2',
      targetFolderId: 'f-ref',
      keepCopies: undefined,
    })
    expect(get().noticeMessage).toBe('Импортировано в папку «Референсы»: 2.')
    expect(get().noticeAction?.label).toBe('Открыть папку')

    get().noticeAction!.run()
    await Promise.resolve()
    expect(get().query.scope).toBe('folder')
    expect(get().query.folderId).toBe('f-ref')
  })

  it('omits Open Folder action when already viewing the target folder', async () => {
    await setupC2Store()
    await get().selectFolder('f-ref')
    await get().importDropped({ targetFolderId: 'f-ref' })
    expect(get().noticeMessage).toBe('Импортировано в папку «Референсы»: 2.')
    expect(get().noticeAction).toBeNull()
  })

  it('rejects missing targetFolderId with 0 IPC calls and refreshes taxonomy', async () => {
    const { importDropped, getTaxonomy } = await setupC2Store()
    const result = await get().importDropped({ targetFolderId: 'f-deleted' })
    expect(result).toBeNull()
    expect(importDropped).not.toHaveBeenCalled()
    expect(get().errorMessage).toBe('Папка не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()
    expect(get().importing).toBe(false)
  })

  it('refreshes taxonomy when backend returns NOT_FOUND', async () => {
    const { getTaxonomy } = await setupC2Store({
      importDroppedImpl: async () => {
        throw new Error('NOT_FOUND')
      },
    })
    const result = await get().importDropped({ targetFolderId: 'f-ref' })
    expect(result).toBeNull()
    expect(get().errorMessage).toBe('Запись не найдена или уже удалена.')
    expect(getTaxonomy).toHaveBeenCalled()
    expect(get().importing).toBe(false)
  })

  it('blocks importDropped when readOnly, importing, or purging', async () => {
    const { importDropped } = await setupC2Store({ readOnly: true })
    expect(await get().importDropped({ targetFolderId: null })).toBeNull()
    expect(importDropped).not.toHaveBeenCalled()

    const snap = get().snapshot!
    useAppStore.setState({ snapshot: { ...snap, readOnly: false }, importing: true })
    expect(await get().importDropped({ targetFolderId: null })).toBeNull()
    expect(importDropped).not.toHaveBeenCalled()

    useAppStore.setState({ importing: false, purging: true })
    expect(await get().importDropped({ targetFolderId: null })).toBeNull()
    expect(importDropped).not.toHaveBeenCalled()
  })

  it('discards stale result if vault switches mid-import', async () => {
    let resolveDrop!: (value: unknown) => void
    const pendingDrop = new Promise(resolve => {
      resolveDrop = resolve
    })
    const { queryAssets, getTaxonomy, status } = await setupC2Store({
      importDroppedImpl: () => pendingDrop,
    })

    const dropPromise = get().importDropped({ targetFolderId: 'f-ref' })
    expect(get().importing).toBe(true)

    await get().switchVault('v-c2-other')
    expect(get().snapshot?.sessionId).toBe('s-c2-other')
    queryAssets.mockClear()
    getTaxonomy.mockClear()
    status.mockClear()

    resolveDrop({
      batchId: 'stale-batch',
      total: 1,
      imported: 1,
      skipped: 0,
      failed: 0,
      attention: 0,
      items: [{ opId: 'op-stale', fileName: 'stale.png', outcome: 'imported', assetId: 'stale-1' }],
    })

    expect(await dropPromise).toBeNull()
    expect(get().lastImportResult).toBeNull()
    expect(get().noticeMessage).toBeNull()
    expect(get().importing).toBe(false)
    expect(queryAssets).not.toHaveBeenCalled()
    expect(getTaxonomy).not.toHaveBeenCalled()
    expect(status).not.toHaveBeenCalled()
  })
})

describe('065 · clearLastImportResult and EXPORT_ACCESS_DENIED', () => {
  it('clears lastImportResult without touching other state', async () => {
    vi.stubGlobal('window', {
      photoCrow: {
        status: async () => ({ sessionId: 's-065', vaultId: 'v-065', thumbGen: 1 }),
        onEvent: () => () => {},
        queryAssets: async () => ({ items: [], total: 0, nextCursor: null, effectiveSort: 'added_desc' }),
        getTaxonomy: async () => ({
          counts: { all: 0, inbox: 0, untagged: 0, unfoldered: 0, missing: 0, trash: 0 },
          folders: [],
          tags: [],
        }),
      },
    })
    await get().open()
    const batch = {
      batchId: 'b-065',
      total: 1,
      imported: 0,
      skipped: 1,
      failed: 0,
      attention: 1,
      items: [{ opId: 'op-dup', fileName: 'dup.png', outcome: 'attention' as const, errorCode: 'DUPLICATE_SHA256' }],
    }
    useAppStore.setState({ lastImportResult: batch, noticeMessage: 'Keep me' })
    get().clearLastImportResult()
    expect(get().lastImportResult).toBeNull()
    expect(get().noticeMessage).toBe('Keep me')
  })

  it('shows localized OS drive-root hint when exportMetadataJson fails with EXPORT_ACCESS_DENIED', async () => {
    vi.stubGlobal('window', {
      photoCrow: {
        status: async () => ({ sessionId: 's-065', vaultId: 'v-065', thumbGen: 1 }),
        onEvent: () => () => {},
        queryAssets: async () => ({ items: [], total: 0, nextCursor: null, effectiveSort: 'added_desc' }),
        getTaxonomy: async () => ({
          counts: { all: 0, inbox: 0, untagged: 0, unfoldered: 0, missing: 0, trash: 0 },
          folders: [],
          tags: [],
        }),
        exportMetadataJson: vi.fn(async () => {
          throw new Error('EXPORT_ACCESS_DENIED')
        }),
      },
    })
    await get().open()
    await get().exportMetadataJson()
    expect(get().errorMessage).toBe(
      'Нет прав на запись в выбранную папку (например, в корень системного диска). Выберите обычную папку вне библиотеки.',
    )
  })
})

describe('125 · bulk duplicate attention actions', () => {
  it('cancels all duplicate ops and blocks in readOnly snapshot', async () => {
    const cancelAttentionOp = vi.fn(async () => undefined)
    const resolveDuplicate = vi.fn(async () => ({ outcome: 'imported' }))
    const getDiagnostics = vi.fn(async () => ({
      vaultName: 'V', readOnly: false, schema: 2, sqlite: '3', sharp: '0', vips: '8',
      assetCount: 1, trashedCount: 0, missingCount: 0, lastWalCheckpointOk: true,
      thumbDiagnostics: { iccFallbacks: 0, lastError: null },
      lastReconcile: null, conflicts: [], attentionOps: [], returnedTrash: [], snapshots: [],
    }))
    const status = vi.fn(async () => ({ sessionId: 's-125', vaultId: 'v-125', thumbGen: 1, readOnly: false }))
    vi.stubGlobal('window', {
      photoCrow: {
        status,
        onEvent: () => () => {},
        queryAssets: async () => ({ items: [], total: 0, nextCursor: null, effectiveSort: 'added_desc' }),
        getTaxonomy: async () => ({
          counts: { all: 1, inbox: 0, untagged: 0, unfoldered: 0, missing: 0, trash: 0 },
          folders: [],
          tags: [],
        }),
        cancelAttentionOp,
        resolveDuplicate,
        getDiagnostics,
      },
    })
    await get().open()
    useAppStore.setState({ activeDialog: { type: 'diagnostics' } })

    const cancelled = await get().cancelAllDuplicateAttentionOps(['op-1', 'op-2', 'op-3'])
    expect(cancelled).toEqual({ done: 3, failed: 0 })
    expect(cancelAttentionOp).toHaveBeenCalledTimes(3)
    expect(cancelAttentionOp).toHaveBeenNthCalledWith(1, 'op-1')
    expect(cancelAttentionOp).toHaveBeenNthCalledWith(3, 'op-3')
    expect(getDiagnostics).toHaveBeenCalledTimes(1)

    const copied = await get().importAllDuplicateAttentionOpsAsCopy(['op-4', 'op-5'])
    expect(copied).toEqual({ done: 2, failed: 0 })
    expect(resolveDuplicate).toHaveBeenCalledTimes(2)
    expect(resolveDuplicate).toHaveBeenNthCalledWith(1, { opId: 'op-4', action: 'copy' })
    expect(resolveDuplicate).toHaveBeenNthCalledWith(2, { opId: 'op-5', action: 'copy' })

    // Read-only snapshot must block both bulk actions before calling IPC.
    useAppStore.setState({
      snapshot: { ...(get().snapshot!), readOnly: true },
    })
    cancelAttentionOp.mockClear()
    resolveDuplicate.mockClear()
    expect(await get().cancelAllDuplicateAttentionOps(['op-6'])).toEqual({ done: 0, failed: 0 })
    expect(await get().importAllDuplicateAttentionOpsAsCopy(['op-7'])).toEqual({ done: 0, failed: 0 })
    expect(cancelAttentionOp).not.toHaveBeenCalled()
    expect(resolveDuplicate).not.toHaveBeenCalled()
  })
})
