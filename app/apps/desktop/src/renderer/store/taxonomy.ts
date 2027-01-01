import { getT } from '../preferences-store'
import { toSavedQuery } from '../query-model'
import { pruneNavigationStack } from '../navigation'
import type { TaxonomySnapshot } from '@photo-crow/shared-types'
import {
  isSameSession,
  errorBanner,
  noticeBanner,
  errorMessageFromCode,
  type AppStoreState,
} from './model'
import type { StoreContext } from './context'

export function createTaxonomyActions(context: StoreContext) {
  const { set, get, runtime, applyQuery, targetIdsOrSelection, clearStaleUndoNotice, runChunkedIds } = context

  async function updateMembership(
    kind: 'tag' | 'folder', targetId: string, assign: boolean, explicitIds?: string[], repeat = false,
  ) {
    const { snapshot, session } = get()
    if (session !== 'ready' || !snapshot || snapshot.readOnly || runtime.switching) return
    const ids = targetIdsOrSelection(explicitIds)
    if (!ids.length) return
    clearStaleUndoNotice()
    const sequence = runtime.editSequence
    const before = get().taxonomy
    const targetCount = (tax: TaxonomySnapshot) =>
      (kind === 'tag' ? tax.tags : tax.folders).find(t => t.id === targetId)?.assetCount
    if (repeat) get().clearNotice()
    set(errorBanner(null))
    let processed = 0
    try {
      const confirmed = await runChunkedIds(ids, snapshot, async (chunk, undoGroupId) => {
        if (kind === 'folder') {
          await window.photoCrow.setAssetsFolder(chunk, targetId, assign, undoGroupId, snapshot.sessionId)
        } else if (assign) {
          await window.photoCrow.assignTag({
            vaultId: snapshot.vaultId, sessionId: snapshot.sessionId, requestId: crypto.randomUUID(),
            assetIds: chunk, tagId: targetId, undoGroupId,
          })
        } else {
          await window.photoCrow.setAssetsTag(chunk, targetId, false, undoGroupId)
        }
        processed += chunk.length
        return true
      })
      if (!confirmed || !isSameSession(get().snapshot, snapshot)) return
      if (assign) set(kind === 'tag' ? { lastTagId: targetId } : { lastFolderId: targetId })
      await get().refreshTaxonomy()
      if (!isSameSession(get().snapshot, snapshot)) return
      const after = get().taxonomy
      if (repeat && sequence === runtime.editSequence && before !== after &&
          targetCount(after) !== undefined && targetCount(after) === targetCount(before)) {
        set({ ...noticeBanner('shell.unchangedMembership'), noticeAction: null })
      }
      const q = get().query
      const affectsQuery = kind === 'folder'
        ? q.scope === 'unfoldered' || q.scope === 'folder'
        : q.advanced || q.scope === 'untagged' || q.tagIds?.length || q.search?.trim()
      if (affectsQuery) await get().refreshCurrentQuery({ preserveLoadedRange: true })
      if (!isSameSession(get().snapshot, snapshot)) return
      if (get().activeId) await get().loadActiveDetail(get().activeId)
      await get().refreshUndoState()
    } catch (error) {
      if (!isSameSession(get().snapshot, snapshot)) return
      const reason = errorMessageFromCode(error, kind === 'tag' ? 'shell.updateTag' : 'shell.updateFolder')
      set(errorBanner(processed ? t => t('shell.processed', { count: processed, total: ids.length, reason: t(reason) }) : reason))
    }
  }

  return {
    async createFolder(name: string, parentId: string | null) {
      set(errorBanner(null))
      try {
        const folder = await window.photoCrow.createFolder({ name, parentId })
        await get().refreshTaxonomy()
        return folder
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.createFolder')))
        return null
      }
    },

    async renameFolder(folderId: string, name: string) {
      set(errorBanner(null))
      try {
        const folder = await window.photoCrow.renameFolder(folderId, name)
        await get().refreshTaxonomy()
        return folder
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.renameFolder')))
        return null
      }
    },

    async moveFolder(folderId: string, newParentId: string | null) {
      set(errorBanner(null))
      try {
        const folder = await window.photoCrow.moveFolder(folderId, newParentId)
        await get().refreshTaxonomy()
        if (get().query.scope === 'folder') {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
        }
        return folder
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.moveFolder')))
        return null
      }
    },

    async openDeleteFolder(folderId: string) {
      set(errorBanner(null))
      try {
        const preview = await window.photoCrow.previewDeleteFolder(folderId)
        set({ activeDialog: { type: 'delete-folder', preview } })
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.prepareDeleteFolder')))
      }
    },

    async confirmDeleteFolder(folderId: string) {
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const deletedIds = new Set<string>([folderId])
        const folders = get().taxonomy.folders
        let grew = true
        while (grew) {
          grew = false
          for (const f of folders) {
            if (f.parentId && deletedIds.has(f.parentId) && !deletedIds.has(f.id)) {
              deletedIds.add(f.id)
              grew = true
            }
          }
        }
        await window.photoCrow.deleteFolder(folderId)
        set(state => ({
          activeDialog: null,
          recentFolderIds: state.recentFolderIds.filter(id => !deletedIds.has(id)),
          navBackStack: state.navBackStack.filter(entry =>
            entry.query.scope !== 'folder' || (Boolean(entry.query.folderId) && !deletedIds.has(entry.query.folderId!)),
          ),
          navForwardStack: state.navForwardStack.filter(entry =>
            entry.query.scope !== 'folder' || (Boolean(entry.query.folderId) && !deletedIds.has(entry.query.folderId!)),
          ),
        }))
        await get().refreshTaxonomy()
        const q = get().query
        if (q.scope === 'folder' && q.folderId && deletedIds.has(q.folderId)) {
          if (get().fromSavedQuery) await get().applySavedQuery(toSavedQuery(q), true, q.discovery)
          else await applyQuery({ ...q, scope: 'all', folderId: null, batchId: null }, { recordHistory: false, bumpNavRevision: true })
        } else {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
        }
        if (get().activeId) {
          await get().loadActiveDetail(get().activeId)
        }
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.deleteFolder')))
      }
    },

    async repeatAssignment(kind) {
      const state = get()
      if (state.session !== 'ready' || !state.snapshot || state.snapshot.readOnly || runtime.switching ||
          state.purging || state.query.scope === 'trash' || !state.selectedIds.length) return
      const target = kind === 'tag'
        ? state.taxonomy.tags.find(t => t.id === state.lastTagId)
        : state.taxonomy.folders.find(f => f.id === state.lastFolderId)
      if (!target) return
      await updateMembership(kind, target.id, true, state.selectedIds, true)
    },

    setFolderForSelection: (id, assign, ids) => updateMembership('folder', id, assign, ids),

    async changeTagGroup(change) {
      const { snapshot, session, purging } = get()
      if (!snapshot || session !== 'ready' || runtime.switching || purging) return getT()('shell.libraryBusy')
      if (snapshot.readOnly) return getT()('shell.libraryReadOnly')
      try {
        const api = window.photoCrow
        switch (change.action) {
          case 'create': await api.createTagGroup(change.name); break
          case 'rename': await api.renameTagGroup(change.id, change.name); break
          case 'delete': await api.deleteTagGroup(change.id); break
          case 'assign': await api.setTagGroup(change.tagId, change.groupId); break
        }
        // Group changes leave tag IDs, asset membership and search predicates intact.
        if (isSameSession(get().snapshot, snapshot)) await get().refreshTaxonomy()
        return null
      } catch (err) {
        return getT()(errorMessageFromCode(err, 'shell.changeGroup'))
      }
    },

    async createTag(name: string) {
      set(errorBanner(null))
      try {
        const tag = await window.photoCrow.createTag(name)
        await get().refreshTaxonomy()
        return tag
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.createTag')))
        return null
      }
    },

    async renameTag(tagId: string, name: string) {
      set(errorBanner(null))
      try {
        const tag = await window.photoCrow.renameTag(tagId, name)
        await get().refreshTaxonomy()
        await get().refreshCurrentQuery({ preserveLoadedRange: true })
        if (get().activeId) {
          await get().loadActiveDetail(get().activeId)
        }
        return tag
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.renameTag')))
        return null
      }
    },

    async deleteTag(tagId: string) {
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        await window.photoCrow.deleteTag(tagId)
        set({ activeDialog: null })
        await get().refreshTaxonomy()
        const validFolderIds = new Set(get().taxonomy.folders.map(f => f.id))
        set(state => ({
          navBackStack: pruneNavigationStack(state.navBackStack, validFolderIds, tagId),
          navForwardStack: pruneNavigationStack(state.navForwardStack, validFolderIds, tagId),
        }))
        const q = get().query
        if (q.tagIds?.includes(tagId)) {
          if (get().fromSavedQuery) await get().applySavedQuery(toSavedQuery(q), true, q.discovery)
          else await applyQuery({ ...q, tagIds: q.tagIds.filter(id => id !== tagId) })
        } else {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
        }
        if (get().activeId) {
          await get().loadActiveDetail(get().activeId)
        }
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.deleteTag')))
      }
    },

    setTagForSelection: (id, assign, ids) => updateMembership('tag', id, assign, ids),

    async addTagByNameForSelection(name: string, explicitIds?: string[]) {
      const snapshot = get().snapshot
      if (!snapshot || snapshot.readOnly) return null
      const ids = targetIdsOrSelection(explicitIds)
      clearStaleUndoNotice()
      set(errorBanner(null))
      try {
        const tag =
          ids.length > 0
            ? await runChunkedIds(ids, snapshot, (chunk, undoGroupId) =>
                window.photoCrow.addTagByNameToAssets(chunk, name, undoGroupId),
              )
            : await window.photoCrow.createTag(name)
        if (!tag || !isSameSession(get().snapshot, snapshot)) return null
        if (ids.length) set({ lastTagId: tag.id })
        await get().refreshTaxonomy()
        const q = get().query
        if (q.advanced || q.scope === 'untagged' || (q.search ?? '').trim()) {
          await get().refreshCurrentQuery({ preserveLoadedRange: true })
        }
        if (get().activeId) {
          await get().loadActiveDetail(get().activeId)
        }
        await get().refreshUndoState()
        return tag
      } catch (error) {
        if (isSameSession(get().snapshot, snapshot)) {
          set(errorBanner(errorMessageFromCode(error, 'shell.addTag')))
        }
        return null
      }
    },

    async revealAsset(assetId: string) {
      set({ ...errorBanner(null), ...noticeBanner(null), noticeAction: null })
      try {
        const result = await window.photoCrow.revealAssetInFolder(assetId)
        if (!result.ok) {
          set(errorBanner('shell.unavailable'))
        }
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.revealFile')))
      }
    },

    async copyAssetImage(assetId: string) {
      const snapshot = get().snapshot
      if (!snapshot) return false
      try {
        const result = await window.photoCrow.copyAssetImage(snapshot.sessionId, assetId)
        if (!isSameSession(get().snapshot, snapshot)) return false
        if (result.ok) {
          set({ ...noticeBanner('mediaUi.copyImage.copied'), noticeAction: null })
          return true
        }
        const key = result.reason === 'UNSUPPORTED_MEDIA'
          ? 'mediaUi.copyImage.unsupported'
          : result.reason === 'FILE_UNAVAILABLE'
            ? 'mediaUi.copyImage.unavailable'
            : 'mediaUi.copyImage.failed'
        set({ ...noticeBanner(key), noticeAction: null })
        return false
      } catch {
        if (isSameSession(get().snapshot, snapshot)) {
          set({ ...noticeBanner('mediaUi.copyImage.failed'), noticeAction: null })
        }
        return false
      }
    },
  } satisfies Partial<AppStoreState>
}
