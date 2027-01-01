import type { AddSourceResult, AssetMetaPatch, SourceInput, SourceUpdateInput } from '@photo-crow/shared-types'
import { isSameSession, errorBanner, errorMessageFromCode, type AppStoreState } from './model'
import type { StoreContext } from './context'

export function createMetadataActions(context: StoreContext) {
  const { set, get, runtime, targetIdsOrSelection, clearStaleUndoNotice, enqueueHistory, runChunkedIds } = context

  async function refreshSearchResults() {
    if (get().query.search?.trim() || get().query.advanced) await get().refreshCurrentQuery()
  }

  return {
    async confirmExact(sessionId, token) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.sessionId !== sessionId || snapshot.readOnly) throw new Error('VAULT_CHANGED')
      clearStaleUndoNotice()
      const result = await enqueueHistory(snapshot, () => window.photoCrow.confirmExact(sessionId, token))
      if (!result || !isSameSession(get().snapshot, snapshot)) throw new Error('VAULT_CHANGED')
      return result
    },

    async confirmMerge(sessionId, token) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.sessionId !== sessionId || snapshot.readOnly) throw new Error('VAULT_CHANGED')
      clearStaleUndoNotice()
      const result = await enqueueHistory(snapshot, () => window.photoCrow.confirmMerge(sessionId, token))
      if (!result || !isSameSession(get().snapshot, snapshot)) throw new Error('VAULT_CHANGED')
      void Promise.all([get().refreshTaxonomy(), get().refreshUndoState(), get().refreshCurrentQuery()]).then(() => {
        if (isSameSession(get().snapshot, snapshot) && get().activeId) void get().loadActiveDetail()
      })
      return result
    },

    async updateMeta(assetId: string, patch: AssetMetaPatch): Promise<boolean> {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return false
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const detail = await enqueueHistory(snapshot, () => window.photoCrow.updateAssetMeta(assetId, patch))
        if (!detail || !isSameSession(get().snapshot, snapshot)) return false
        set(state => ({
          assets: state.assets.map(a =>
            a.id === assetId
              ? { ...a, title: detail.title, author: detail.author, rating: detail.rating }
              : a,
          ),
          activeDetail: state.activeDetail?.id === assetId ? detail : state.activeDetail,
        }))
        await refreshSearchResults()
        await get().refreshUndoState()
        return true
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.saveMetadata')))
        }
        return false
      }
    },

    async appendSelectionNote(text: string) {
      const { session, snapshot, query, purging } = get()
      const ids = targetIdsOrSelection()
      const note = text.trim()
      if (session !== 'ready' || !snapshot || snapshot.readOnly || purging ||
          query.scope === 'trash' || !ids.length || !note) return false
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        // IPC resolves to void. Distinguish its final acknowledgement from a
        // skipped or interrupted group, for which runChunkedIds returns undefined.
        const confirmed = await runChunkedIds(ids, snapshot, async (chunk, group) => {
          await window.photoCrow.appendAssetNotes(chunk, note, group)
          return true
        })
        if (!confirmed || !isSameSession(get().snapshot, snapshot)) return false
        await refreshSearchResults()
        await get().refreshUndoState()
        if (get().activeId && get().selectedIds.length === 1) await get().loadActiveDetail()
        return isSameSession(get().snapshot, snapshot)
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.appendNotes')))
        }
        return false
      }
    },

    async setRating(rating: number, explicitIds?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      const ids = targetIdsOrSelection(explicitIds)
      if (ids.length === 0) return
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        await runChunkedIds(ids, snapshot, (chunk, undoGroupId) =>
          window.photoCrow.setAssetsRating(chunk, rating, undoGroupId),
        )
        if (!isSameSession(get().snapshot, snapshot)) return
        const idSet = new Set(ids)
        set(state => ({
          assets: state.assets.map(a => (idSet.has(a.id) ? { ...a, rating } : a)),
          activeDetail:
            state.activeDetail && idSet.has(state.activeDetail.id)
              ? { ...state.activeDetail, rating }
              : state.activeDetail,
        }))
        if (get().query.advanced || (get().query.ratingFilter ?? 'any') !== 'any' || get().effectiveSort === 'rating_desc') {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
        }
        await get().refreshUndoState()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.rating')))
        }
      }
    },

    async markReviewedAndAdvance(explicitIds?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      const ids = targetIdsOrSelection(explicitIds)
      if (ids.length === 0) return
      const state = get()
      const idSet = new Set(ids)
      const revision = runtime.selectionRevision
      const current = state.assets.findIndex(a => a.id === state.activeId)
      const next = state.assets.find((a, i) => i > current && !idSet.has(a.id))
      const inbox = state.query.scope === 'inbox'
      // At the loaded boundary the first unseen item moves into this slot in Inbox.
      const slot = state.assets.filter(a => !idSet.has(a.id)).length

      clearStaleUndoNotice()
      const sequence = runtime.editSequence
      set(errorBanner(null))
      try {
        await runChunkedIds(ids, snapshot, (chunk, group) =>
          window.photoCrow.setAssetsReviewed(chunk, true, group),
        )
        if (!isSameSession(get().snapshot, snapshot)) return
        if (get().query.scope === 'inbox') {
          await get().refreshCurrentQuery()
        } else {
          const now = Date.now()
          set(prev => ({
            assets: prev.assets.map(a => idSet.has(a.id) ? { ...a, reviewedAt: a.reviewedAt ?? now } : a),
          }))
          if (!next && state.nextCursor && get().queryToken === state.queryToken) await get().loadMore()
        }
        await Promise.all([get().refreshTaxonomy(), get().refreshUndoState()])
        if (!isSameSession(get().snapshot, snapshot) || get().queryToken !== state.queryToken ||
            revision !== runtime.selectionRevision || sequence !== runtime.editSequence || get().errorMessage) return
        const assets = get().assets
        const candidate = next ?? assets[inbox ? slot : state.assets.length] ??
          (inbox ? assets.at(-1) : state.assets[current])
        if (!candidate || !assets.some(a => a.id === candidate.id)) return
        // Programmatic advance is part of this command, not a new user selection.
        const id = candidate.id
        set({
          selectedIds: [id], activeId: id, selectionAnchorId: id,
          activeDetail: null, detailLoading: true,
        })
        await get().loadActiveDetail(id)
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.markReviewed')))
        }
      }
    },

    async returnToInbox(explicitIds?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return
      const ids = targetIdsOrSelection(explicitIds)
      if (ids.length === 0) return
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        await runChunkedIds(ids, snapshot, (chunk, undoGroupId) =>
          window.photoCrow.setAssetsReviewed(chunk, false, undoGroupId),
        )
        if (!isSameSession(get().snapshot, snapshot)) return
        const idSet = new Set(ids)
        set(state => ({
          assets: state.assets.map(a => (idSet.has(a.id) ? { ...a, reviewedAt: null } : a)),
          activeDetail:
            state.activeDetail && idSet.has(state.activeDetail.id)
              ? { ...state.activeDetail, reviewedAt: null }
              : state.activeDetail,
        }))
        await get().refreshTaxonomy()
        await get().refreshUndoState()
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.returnInbox')))
        }
      }
    },

    async addSource(assetId: string, input: SourceInput): Promise<AddSourceResult> {
      clearStaleUndoNotice()
      set(errorBanner(null))
      const res = await window.photoCrow.addAssetSource(assetId, input)
      if (res.status === 'added') {
        set(state => ({
          activeDetail: state.activeDetail?.id === assetId ? res.detail : state.activeDetail,
        }))
        await refreshSearchResults()
      }
      return res
    },

    async updateSource(sourceId: string, patch: SourceUpdateInput): Promise<boolean> {
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const detail = await window.photoCrow.updateAssetSource(sourceId, patch)
        set(state => ({
          activeDetail: state.activeDetail?.id === detail.id ? detail : state.activeDetail,
        }))
        await refreshSearchResults()
        return true
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.updateSource')))
        return false
      }
    },

    async removeSource(sourceId: string) {
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const detail = await window.photoCrow.removeAssetSource(sourceId)
        set(state => ({
          activeDetail: state.activeDetail?.id === detail.id ? detail : state.activeDetail,
        }))
        await refreshSearchResults()
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.deleteSource')))
      }
    },
  } satisfies Partial<AppStoreState>
}
