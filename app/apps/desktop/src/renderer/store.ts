import { create } from 'zustand'
import type { MessageKey } from './i18n'
import type { AssetQuery, VaultListEntry, VaultSnapshot, VaultSwitchResult } from '@photo-crow/shared-types'
import {
  CARD_WIDTH_DEFAULT,
  PAGE_LIMIT,
  DEFAULT_QUERY,
  EMPTY_TAXONOMY,
  EMPTY_UNDO_STATE,
  isSameSession,
  undoStateFromSnapshot,
  errorBanner,
  noticeBanner,
  actionLabel,
  errorMessageFromCode,
  buildQueryKey,
  type AppStoreState,
} from './store/model'
import { resetPageQueue, fetchQueryPage, fetchTaxonomyOrFallback } from './store/pages'
import { createStoreContext } from './store/context'
import { createImportActions } from './store/imports'
import { createFilterActions, createRefreshActions } from './store/filters'
import { createSelectionActions } from './store/selection'
import { createMetadataActions } from './store/metadata'
import { createTaxonomyActions } from './store/taxonomy'
import { createRecoveryActions } from './store/recovery'
import { createMaintenanceActions } from './store/maintenance'

export {
  CARD_WIDTH_MIN,
  CARD_WIDTH_MAX,
  CARD_WIDTH_DEFAULT,
  type SessionState,
  type NoticeAction,
  type TagGroupEditor,
  type ActiveDialog,
  DEFAULT_QUERY,
  EMPTY_TAXONOMY,
  EMPTY_UNDO_STATE,
  bannerText,
  errorBanner,
  noticeBanner,
  hasQueryFilters,
  buildQueryKey,
  type AppStoreState,
} from './store/model'

export const useAppStore = create<AppStoreState>((set, get) => {
  const context = createStoreContext(set, get)
  const { runtime, selections, replay } = context
  let hydration = 0

  async function hydrateReadyVault(
    snapshot: VaultSnapshot,
    vaultsOverride?: VaultListEntry[],
  ): Promise<void> {
    const token = ++hydration
    selections.clear()
    resetPageQueue()
    runtime.detailToken++
    const prevUnsub = get().eventUnsub
    if (prevUnsub) prevUnsub()
    // The data process has already opened the new Vault. Retire the old view
    // before the first await, even when both libraries contain the same IDs.
    set({
      session: 'opening',
      snapshot: null,
      lastTagId: null,
      lastFolderId: null,
      activeDialog: null,
      vaultFailure: null,
      eventUnsub: null,
      cardDrag: null,
      folderDrag: null,
      recentFolderIds: [],
      navBackStack: [],
      navForwardStack: [],
      pendingNavigation: null,
      navigationRevision: get().navigationRevision + 1,
    })

    const initialQuery: AssetQuery = { ...DEFAULT_QUERY, tagIds: [] }
    const page = await fetchQueryPage(initialQuery, null, PAGE_LIMIT)
    const taxonomy = await fetchTaxonomyOrFallback(page.total)
    let vaults = vaultsOverride ?? get().vaults
    if (!vaultsOverride && typeof window.photoCrow.listVaults === 'function') {
      try {
        vaults = await window.photoCrow.listVaults()
      } catch {
        // Non-fatal
      }
    }
    let undoState = undoStateFromSnapshot(snapshot)
    if (typeof window.photoCrow.getUndoState === 'function') {
      try {
        undoState = await window.photoCrow.getUndoState()
      } catch {
        // Non-fatal
      }
    }

    if (token !== hydration) return
    const unsub = window.photoCrow.onEvent(event => {
      if (token === hydration && isSameSession(get().snapshot, snapshot)) get().handleEvent(event)
    })
    set({
      session: 'ready',
      snapshot,
      vaultFailure: null,
      vaults,
      undoState,
      lastReconcile: null,
      diagnostics: null,
      importHistory: [],
      selectedBatchId: null,
      batchItems: [],
      ...errorBanner(snapshot.interruptedPastes ? 'shell.pasteInterrupted' : null),
      ...noticeBanner(null),
      noticeAction: null,
      thumbGen: snapshot.thumbGen,
      assets: page.items,
      total: page.total,
      nextCursor: page.nextCursor,
      effectiveSort: page.effectiveSort,
      query: initialQuery,
      fromSavedQuery: false,
      queryKey: buildQueryKey(initialQuery),
      queryToken: get().queryToken + 1,
      queryLoading: false,
      loadingMore: false,
      importing: false,
      regenerating: false,
      reconciling: false,
      purging: false,
      importProgress: null,
      osExportProgress: null,
      thumbProgress: null,
      lastImportResult: null,
      taxonomy,
      eventUnsub: unsub,
      selectingAll: false,
      cardDrag: null,
      folderDrag: null,
      restorePosition: null,
      selectedIds: [],
      activeId: null,
      selectionAnchorId: null,
      activeDetail: null,
      detailLoading: false,
      activeDialog: null,
    })
  }

  async function changeVault(request: () => Promise<VaultSwitchResult | null>, message: MessageKey) {
    if (runtime.switching || get().purging) return
    runtime.switching = true
    set({ ...errorBanner(null), ...noticeBanner(null), noticeAction: null })
    try {
      await context.historyTail
      const result = await request()
      if (!result) return
      if (result.ok) {
        await hydrateReadyVault(result.snapshot, result.vaults)
      } else {
        set({
          session: 'failed',
          snapshot: null,
          vaults: result.vaults,
          vaultFailure: result.failure,
          ...errorBanner(null),
          cardDrag: null,
          folderDrag: null,
          recentFolderIds: [],
          navBackStack: [],
          navForwardStack: [],
          pendingNavigation: null,
          navigationRevision: get().navigationRevision + 1,
        })
      }
    } catch (error) {
      if (get().session === 'opening') set({ session: 'failed' })
      set(errorBanner(errorMessageFromCode(error, message)))
    } finally {
      runtime.switching = false
    }
  }

  return {
    session: 'opening',
    vaultChange: 0,
    snapshot: null,
    assets: [],
    total: 0,
    nextCursor: null,
    query: { ...DEFAULT_QUERY },
    fromSavedQuery: false,
    queryKey: buildQueryKey(DEFAULT_QUERY),
    queryToken: 0,
    effectiveSort: 'added_desc',
    taxonomy: { ...EMPTY_TAXONOMY },
    loadingMore: false,
    queryLoading: false,
    importing: false,
    regenerating: false,
    reconciling: false,
    purging: false,
    cardWidth: CARD_WIDTH_DEFAULT,
    thumbGen: 0,
    importProgress: null,
    osExportProgress: null,
    thumbProgress: null,
    lastImportResult: null,
    lastReconcile: null,
    ...errorBanner(null),
    ...noticeBanner(null),
    noticeAction: null,
    eventUnsub: null,

    vaults: [],
    vaultFailure: null,
    undoState: { ...EMPTY_UNDO_STATE },
    diagnostics: null,
    importHistory: [],
    selectedBatchId: null,
    batchItems: [],

    selectedIds: [],
    selectingAll: false,
    cardDrag: null,
    folderDrag: null,
    readPosition: () => null,
    restorePosition: null,
    lastTagId: null,
    lastFolderId: null,
    recentFolderIds: [],
    navBackStack: [],
    navForwardStack: [],
    pendingNavigation: null,
    navigationRevision: 0,
    activeId: null,
    selectionAnchorId: null,
    activeDetail: null,
    detailLoading: false,
    activeDialog: null,

    async open() {
      resetPageQueue()
      const prevUnsub = get().eventUnsub
      if (prevUnsub) prevUnsub()

      const initialQuery: AssetQuery = { ...DEFAULT_QUERY, tagIds: [] }
      set({
        session: 'opening',
        snapshot: null,
        vaultFailure: null,
        assets: [],
        total: 0,
        nextCursor: null,
        query: initialQuery,
        fromSavedQuery: false,
        queryKey: buildQueryKey(initialQuery),
        queryToken: 1,
        effectiveSort: 'added_desc',
        taxonomy: { ...EMPTY_TAXONOMY },
        loadingMore: false,
        queryLoading: false,
        importing: false,
        regenerating: false,
        reconciling: false,
        purging: false,
        importProgress: null,
        thumbProgress: null,
        lastImportResult: null,
        ...errorBanner(null),
        ...noticeBanner(null),
        noticeAction: null,
        eventUnsub: null,
        selectedIds: [],
        cardDrag: null,
        folderDrag: null,
        activeId: null,
        selectionAnchorId: null,
        activeDetail: null,
        detailLoading: false,
        activeDialog: null,
        recentFolderIds: [],
        navBackStack: [],
        navForwardStack: [],
        pendingNavigation: null,
        navigationRevision: get().navigationRevision + 1,
      })

      try {
        const snapshot = await window.photoCrow.status()
        await hydrateReadyVault(snapshot)
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err ?? '')
        const looksRecoverable =
          raw.includes('VAULT_BUSY') ||
          raw.includes('RECOVERY') ||
          raw.includes('CORRUPT') ||
          raw.includes('RESTORE') ||
          raw.includes('INVALID_BACKUP')

        if (
          typeof window.photoCrow?.listVaults === 'function' &&
          typeof window.photoCrow?.switchVault === 'function'
        ) {
          try {
            const vaults = await window.photoCrow.listVaults()
            const target = vaults.find(v => v.isActive) ?? vaults[0]
            if (target) {
              const sw = await window.photoCrow.switchVault(target.id)
              if (!sw.ok) {
                set({
                  session: 'failed',
                  vaults: sw.vaults,
                  vaultFailure: sw.failure,
                  ...errorBanner(null),
                  cardDrag: null,
                  folderDrag: null,
                  recentFolderIds: [],
                  navBackStack: [],
                  navForwardStack: [],
                  pendingNavigation: null,
                  navigationRevision: get().navigationRevision + 1,
                })
                return
              }
              await hydrateReadyVault(sw.snapshot, sw.vaults)
              return
            }
            set({ vaults })
          } catch {
            // Fall through to generic failed screen.
          }
        }

        set({
          session: 'failed',
          ...errorBanner(looksRecoverable ? errorMessageFromCode(err, 'shell.openFailed') : 'shell.openFailed'),
        })
      }
    },

    dispose() {
      hydration++
      const unsub = get().eventUnsub
      if (unsub) unsub()
      set({ eventUnsub: null, cardDrag: null, folderDrag: null })
    },

    clearError() {
      set(errorBanner(null))
    },

    clearNotice() {
      set({ ...noticeBanner(null), noticeAction: null })
    },

    clearLastImportResult() {
      set({ lastImportResult: null })
    },

    ...createRefreshActions(context),

    ...createImportActions(context, hydrateReadyVault),
    ...createFilterActions(context),
    ...createSelectionActions(context),
    ...createMetadataActions(context),
    ...createTaxonomyActions(context),

    // --- v0.0.4: Multi-vault & recovery ---

    async loadVaults() {
      if (typeof window.photoCrow.listVaults !== 'function') return
      try {
        const vaults = await window.photoCrow.listVaults()
        set({ vaults })
      } catch {
        // Non-fatal.
      }
    },

    switchVault(id: string) {
      return changeVault(() => window.photoCrow.switchVault(id), 'shell.switchVault')
    },

    upgrading: false,
    async upgradeVault() {
      const { snapshot, importing, regenerating, reconciling, purging } = get()
      if (runtime.switching || importing || regenerating || reconciling || purging ||
          !snapshot || snapshot.readOnly || snapshot.schema !== 1) return
      set({ upgrading: true })
      try {
        await changeVault(() => window.photoCrow.upgradeVault(snapshot.sessionId), 'shell.diag.upgradeFailed')
        if (get().snapshot?.schema === 1) {
          set({ activeDialog: null, ...errorBanner('shell.diag.upgradeFailed') })
        }
      } finally {
        set({ upgrading: false })
      }
    },

    createVault() {
      return changeVault(() => window.photoCrow.createVault(), 'shell.createVault')
    },

    openExistingVault() {
      return changeVault(() => window.photoCrow.openExistingVault(), 'shell.openFailed')
    },

    async removeVaultFromList(id: string) {
      try {
        const vaults = await window.photoCrow.removeVaultFromList(id)
        set({ vaults })
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.forgetVault')))
      }
    },

    openReadOnlySnapshot(entryId: string, fileName: string) {
      return changeVault(() => window.photoCrow.openReadOnlySnapshot(entryId, fileName), 'shell.openSnapshot')
    },

    async restoreSnapshot(entryId: string, fileName: string, asNewClone = true) {
      set({ ...errorBanner(null), ...noticeBanner(null), noticeAction: null })
      try {
        const report = await window.photoCrow.restoreSnapshot(entryId, fileName, asNewClone)
        if (!report) return
        set({
          ...noticeBanner(t => t('shell.snapshotRestored', {
            count: report.assetsTotal, verified: report.verifiedOriginals,
            missing: report.missingOriginals, mismatches: report.hashMismatches,
          })),
          noticeAction: report.registeredVaultEntryId
            ? {
                ...actionLabel('shell.openCopy'),
                run: () => void get().switchVault(report.registeredVaultEntryId!),
              }
            : null,
        })
        await get().loadVaults()
      } catch (error) {
        set(errorBanner(errorMessageFromCode(error, 'shell.restoreSnapshot')))
      }
    },

    ...createRecoveryActions(context),
    // --- v0.0.4: Undo / Redo ---

    undo: () => replay('undo'),
    redo: () => replay('redo'),

    ...createMaintenanceActions(context),
  }
})
