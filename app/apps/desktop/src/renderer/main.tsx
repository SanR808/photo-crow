import { useCallback, useEffect, useMemo } from 'react'
import { createRoot } from 'react-dom/client'
// Keep the existing cascade independent of which shell component imports each view first.
import './capture.css'
import './bulk.css'
import './lightbox.css'
import './compare.css'
import './discovery.css'
import './grid-modes.css'
import './similar.css'
import './advanced.css'
import './settings.css'
import { AppHeader } from './AppHeader'
import { AppContent } from './AppContent'
import { AppDialogs } from './AppDialogs'
import { Inspector } from './Inspector'
import { Compare } from './Compare'
import { Lightbox } from './Lightbox'
import { buildFolderMap, formatNavigationEntryLabel } from './navigation'
import { Sidebar } from './Sidebar'
import { SmartFolders } from './SmartFolders'
import { hasQueryFilters, useAppStore } from './store'
import { useShellState } from './useShellState'
import { useShellDrag } from './useShellDrag'
import { useGlobalInput } from './useGlobalInput'
import { usePaletteCommands } from './usePaletteCommands'
import './style.css'

function App() {
  const shell = useShellState()
  const {
    t, loadPreferences, setBridgeState, snapshot, total, query, taxonomy, selectingAll, purging,
    importProgress, thumbProgress, lastImportResult, selectedIds, activeDetail, detailLoading,
    activeDialog, cardDrag, folderDrag, recentFolderIds, navBackStack, navForwardStack,
    navigationRevision, vaults, open, dispose, clearLastImportResult, setScope, selectFolder,
    toggleTagFilter, setSearch, resetFilters, setDialog, updateMeta, setRating, appendSelectionNote,
    markReviewedAndAdvance, returnToInbox, addSource, updateSource, removeSource, openDeleteFolder,
    setFolderForSelection, setTagForSelection, addTagByNameForSelection, revealAsset,
    relinkMissingAsset, trashSelectedOrIds, restoreSelectedOrIds, openPurgeConfirm, openImportHistory,
    openDiagnostics, exportFolderCollection, scrollElRef, searchDraft, setSearchDraft, searchTimerRef,
    viewer, comparison, openViewer, isTrashView, ready, readOnly,
  } = shell
  const dragging = useShellDrag(shell)
  const {
    externalDropAllowed, externalDropActive, externalDropFolderId, drag, handleExternalHoverFolder,
    handleExternalDropOnFolder, handleDropCardsOnFolder, handleStartFolderTreeDrag,
    handleEndFolderTreeDrag, handleDropFolderOnTarget,
  } = dragging

  const closeViewer = useCallback((mouseBack = false) => {
    viewer.close(mouseBack)
    requestAnimationFrame(() => scrollElRef.current?.focus({ preventScroll: true }))
  }, [viewer.close])

  const safeOpenViewer = useCallback(
    (id: string, fullscreen = false) => {
      if (useAppStore.getState().query.scope === 'trash') return
      openViewer(id, fullscreen)
    },
    [openViewer],
  )

  useEffect(() => {
    void loadPreferences()
    void open()
    return () => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
      dispose()
    }
  }, [loadPreferences, open, dispose])

  useEffect(() => {
    if (!ready) return
    let active = true
    void window.photoCrow.bridge('state').then(state => {
      if (active) setBridgeState(state)
    }).catch(() => { /* optional indicator */ })
    return () => { active = false }
  }, [ready, activeDialog?.type])

  const handleResetFilters = useCallback(() => {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
    setSearchDraft('')
    void resetFilters()
  }, [resetFilters])

  // Sync search input when filters are reset programmatically.
  useEffect(() => {
    if (!(query.search ?? '') && searchDraft) {
      setSearchDraft('')
    }
  }, [query.search])

  // Sync search draft and drop stale debounce on Back/Forward/Reset/Vault switch.
  useEffect(() => {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
    setSearchDraft(useAppStore.getState().query.search ?? '')
  }, [navigationRevision])

  const handleSearchChange = useCallback(
    (value: string) => {
      setSearchDraft(value)
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current)
      }
      searchTimerRef.current = window.setTimeout(() => {
        searchTimerRef.current = null
        void setSearch(value)
      }, 150)
    },
    [setSearch],
  )

  const handleSearchSubmit = useCallback(
    (value: string) => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
      void setSearch(value)
    },
    [setSearch],
  )

  const closeDialog = useCallback(
    (returnFocusToGrid = false) => {
      setDialog(null)
      if (returnFocusToGrid) {
        window.requestAnimationFrame(() => {
          scrollElRef.current?.focus()
        })
      }
    },
    [setDialog],
  )

  // Assigning the last unfiled/untagged item removes it from this filter.
  useEffect(() => {
    if (!selectedIds.length && (activeDialog?.type === 'folder-picker' || activeDialog?.type === 'tag-picker')) {
      closeDialog(true)
    }
  }, [selectedIds.length, activeDialog, closeDialog])

  useEffect(() => {
    if (!lastImportResult?.items.some(item => item.errorCode === 'DUPLICATE_SHA256')) return
    if (!useAppStore.getState().activeDialog) setDialog({ type: 'capture', tab: 'duplicates' })
  }, [lastImportResult, setDialog])

  useGlobalInput(shell, safeOpenViewer)

  const activeVaultEntry = vaults.find(v => v.isActive) ?? null
  const folderMap = useMemo(() => buildFolderMap(taxonomy.folders), [taxonomy.folders])
  const externalDropTargetName = externalDropFolderId
    ? folderMap.get(externalDropFolderId)?.name ?? null
    : null
  const lastBack = navBackStack.length > 0 ? navBackStack[navBackStack.length - 1] : null
  const lastForward = navForwardStack.length > 0 ? navForwardStack[navForwardStack.length - 1] : null
  const backTitle = lastBack
    ? t('filter.backTitleTarget', { target: formatNavigationEntryLabel(lastBack, folderMap) })
    : t('filter.backTitle')
  const forwardTitle = lastForward
    ? t('filter.forwardTitleTarget', { target: formatNavigationEntryLabel(lastForward, folderMap) })
    : t('filter.forwardTitle')

  const palette = usePaletteCommands(shell, safeOpenViewer, handleResetFilters)
  const isFiltered = hasQueryFilters(query)
  const flushSearch = () => {
    if (searchTimerRef.current !== null) handleSearchSubmit(searchDraft)
  }

  return (
    <div className="app-shell">
      <AppHeader
        shell={shell}
        activeVaultEntry={activeVaultEntry}
        handleSearchChange={handleSearchChange}
        handleSearchSubmit={handleSearchSubmit}
        flushSearch={flushSearch}
      />

      {ready && snapshot?.schema === 1 && (
        <div className="readonly-banner legacy-banner" role="status">
          <span>{t('shell.diag.legacy')}</span>
          <button type="button" className="btn" onClick={() => void openDiagnostics()}>{t('header.diagnostics')}</button>
        </div>
      )}
      {ready && readOnly && (
        <div className="readonly-banner" data-testid="readonly-banner" role="status">
          <span>{t('status.readOnlyBanner')}</span>
        </div>
      )}

      {ready && (
        <div className="status-bar" role="status" aria-live="polite">
          {selectingAll && <span>{t('status.selectingAll')}</span>}
          <span className="status-pill">
            <span className="status-dot" aria-hidden="true" />
            <span>{t('status.total', { count: taxonomy.counts.all })}</span>
          </span>

          {isFiltered && (
            <span className="status-pill">
              <span>{t('status.found', { count: total })}</span>
            </span>
          )}

          {importProgress && importProgress.phase !== 'done' ? (
            <span className="status-summary" data-testid="import-progress">
              <span>
                {importProgress.phase === 'scanning'
                  ? t('status.scanning')
                  : t('status.importing', { done: importProgress.done, total: importProgress.total })}
              </span>
              {importProgress.failed > 0 && (
                <span className="status-err">{t('status.errors', { count: importProgress.failed })}</span>
              )}
              {importProgress.attention > 0 && (
                <span className="status-warn">{t('status.attention', { count: importProgress.attention })}</span>
              )}
            </span>
          ) : lastImportResult ? (() => {
            const duplicateCount = lastImportResult.items.filter(
              item => item.errorCode === 'DUPLICATE_SHA256' && item.outcome !== 'imported',
            ).length
            const otherAttention = Math.max(0, lastImportResult.attention - duplicateCount)
            const realErrors = lastImportResult.items.length > 0
              ? lastImportResult.items.filter(
                item => item.outcome === 'failed' && item.errorCode !== 'DUPLICATE_SHA256',
              ).length
              : lastImportResult.failed
            return (
              <span className="status-summary" data-testid="import-result">
                <span>{t('status.imported', { count: lastImportResult.imported })}</span>
                <span>{t('status.skipped', { count: lastImportResult.skipped })}</span>
                {realErrors > 0 && (
                  <span className="status-err" data-testid="import-result-errors">
                    {t('status.errors', { count: realErrors })}
                  </span>
                )}
                {duplicateCount > 0 && (
                  <span className="status-info" data-testid="import-result-duplicates">
                    {t('status.duplicates', { count: duplicateCount })}
                  </span>
                )}
                {otherAttention > 0 && (
                  <span className="status-warn" data-testid="import-result-attention">
                    {t('status.attention', { count: otherAttention })}
                  </span>
                )}
                {(lastImportResult.movedToTrash ?? 0) > 0 && (
                  <span className="status-info" data-testid="import-result-moved">
                    {t('status.movedToTrash', { count: lastImportResult.movedToTrash! })}
                  </span>
                )}
                {(lastImportResult.moveTrashFailed ?? 0) > 0 && (
                  <span className="status-warn" data-testid="import-result-move-failed">
                    {t('status.moveTrashFailed', { count: lastImportResult.moveTrashFailed! })}
                  </span>
                )}
                {lastImportResult.scan && (
                  <span className="status-warn" data-testid="scan-summary">
                    {lastImportResult.scan.nestedVaults.length > 0 && <span>{t('status.nestedVaults', { count: lastImportResult.scan.nestedVaults.length })} </span>}
                    {lastImportResult.scan.unreadable.length > 0 && <span>{t('status.unreadable', { count: lastImportResult.scan.unreadable.length })} </span>}
                    {lastImportResult.scan.skippedLinks + lastImportResult.scan.unsupported > 0 &&
                      <span>{t('status.outsideImport', { count: lastImportResult.scan.skippedLinks + lastImportResult.scan.unsupported })}</span>}
                  </span>
                )}
                <button type="button" className="btn-mini" onClick={() => void openImportHistory()}>
                  {t('status.details')}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  data-testid="btn-dismiss-import-result"
                  aria-label={t('status.dismissImport')}
                  title={t('status.dismissImport')}
                  onClick={clearLastImportResult}
                >
                  ×
                </button>
              </span>
            )
          })() : null}

          {thumbProgress && (thumbProgress.phase === 'running' || thumbProgress.failed > 0) && (
            <span className="status-summary">
              <span>
                {t('status.thumbs', { done: thumbProgress.done, total: thumbProgress.total })}
              </span>
              {thumbProgress.failed > 0 && (
                <span className="status-err">{t('status.thumbErrors', { count: thumbProgress.failed })}</span>
              )}
            </span>
          )}
        </div>
      )}

      <div className={ready ? 'app-workspace' : 'app-workspace app-workspace-single'}>
        {ready && (
          <Sidebar
            key={snapshot.sessionId}
            smartFolders={<SmartFolders key={snapshot.sessionId} onFlushSearch={flushSearch} />}
            taxonomy={taxonomy}
            scope={query.scope}
            activeFolderId={query.folderId ?? null}
            activeTagIds={query.tagIds ?? []}
            recentFolderIds={recentFolderIds}
            ready={ready}
            readOnly={readOnly}
            activeCardDrag={cardDrag}
            activeFolderDrag={folderDrag}
            vaultId={snapshot.vaultId}
            sessionId={snapshot.sessionId}
            purging={purging}
            onDropCardsOnFolder={handleDropCardsOnFolder}
            onStartFolderTreeDrag={handleStartFolderTreeDrag}
            onEndFolderTreeDrag={handleEndFolderTreeDrag}
            onDropFolderOnTarget={handleDropFolderOnTarget}
            externalDropAllowed={externalDropAllowed}
            onExternalDropOnFolder={handleExternalDropOnFolder}
            onExternalHoverFolder={handleExternalHoverFolder}
            onSelectScope={scope => void setScope(scope)}
            onSelectFolder={id => void selectFolder(id)}
            onOpenFolderJump={() => setDialog({ type: 'folder-jump' })}
            onToggleTagFilter={id => void toggleTagFilter(id)}
            onCreateFolder={parentId => setDialog({ type: 'create-folder', parentId })}
            onRenameFolder={folder => setDialog({ type: 'rename-folder', folder })}
            onMoveFolder={folder => setDialog({ type: 'move-folder', folder })}
            onDeleteFolder={id => void openDeleteFolder(id)}
            onCreateTag={() => setDialog({ type: 'create-tag' })}
            onRenameTag={tag => setDialog({ type: 'rename-tag', tag })}
            onDeleteTag={tag => setDialog({ type: 'delete-tag', tag })}
            onOpenSimilar={snapshot.schema >= 2 ? () => setDialog({ type: 'similar' }) : undefined}
            onOpenImportHistory={() => void openImportHistory()}
            onExportFolder={folderId => void exportFolderCollection(folderId)}
          />
        )}

        <AppContent
          shell={shell}
          dragging={dragging}
          externalDropTargetName={externalDropTargetName}
          backTitle={backTitle}
          forwardTitle={forwardTitle}
          isFiltered={isFiltered}
          flushSearch={flushSearch}
          handleResetFilters={handleResetFilters}
          safeOpenViewer={safeOpenViewer}
        />

        {ready && (
          <Inspector
            selectedIds={selectedIds}
            detail={activeDetail}
            loading={detailLoading}
            folders={taxonomy.folders}
            tags={taxonomy.tags}
            readOnly={readOnly || purging}
            isTrashView={isTrashView}
            onOpenFolderPicker={() => setDialog({ type: 'folder-picker' })}
            onOpenTagPicker={() => setDialog({ type: 'tag-picker' })}
            onUpdateMeta={updateMeta}
            onSetRating={rating => void setRating(rating)}
            onAppendNote={appendSelectionNote}
            onMarkReviewed={() => void markReviewedAndAdvance()}
            onReturnToInbox={() => void returnToInbox()}
            onUnassignFolder={folderId => void setFolderForSelection(folderId, false)}
            onRemoveTag={tagId => void setTagForSelection(tagId, false)}
            onAddTagByName={name => addTagByNameForSelection(name)}
            onAddSource={addSource}
            onUpdateSource={updateSource}
            onRemoveSource={sourceId => void removeSource(sourceId)}
            onRevealAsset={assetId => void revealAsset(assetId)}
            onRelinkAsset={assetId => void relinkMissingAsset(assetId)}
            onTrashSelection={ids => void trashSelectedOrIds(ids)}
            onRestoreSelection={ids => void restoreSelectedOrIds(ids)}
            onPurgeSelection={ids => void openPurgeConfirm(ids)}
          />
        )}
      </div>

      {ready && (
        <footer className="app-footer">
          <span className="footer-hint" role="status" data-testid="drag-status" data-state={drag.status}>
            {externalDropActive ? t('footer.dropHint', { target: externalDropTargetName ? `«${externalDropTargetName}»` : 'Inbox' }) :
              folderDrag ? t('footer.folderDrag') :
              cardDrag ? t('footer.cardDrag', { count: cardDrag.assetIds.length }) :
              isTrashView ? t('footer.trash') :
              drag.status === 'ready' ? t('footer.dragReady') :
              drag.status === 'preparing' ? t('footer.dragPreparing') :
              drag.status === 'unavailable' ? t('footer.dragUnavailable') :
              t('footer.default')}
          </span>
          <span>{t('footer.schema', { value: snapshot.schema })}</span>
          <span>SQLite {snapshot.sqlite}</span>
          <span>sharp {snapshot.sharp}</span>
          <span>libvips {snapshot.vips}</span>
          <span>{t('footer.preview', { value: snapshot.thumbRecipe })}</span>
        </footer>
      )}

      {ready && !isTrashView && viewer.item && (comparison.length >= 2 ?
        <Compare items={comparison} sessionId={snapshot.sessionId} onClose={() => closeViewer()} /> :
        <Lightbox
          onSettings={() => { closeViewer(); setDialog({ type: 'settings', tab: 'general' }) }}
          item={viewer.item}
          sessionId={snapshot.sessionId}
          index={viewer.index}
          total={total}
          startFullscreen={viewer.fullscreen}
          onStep={viewer.step}
          onClose={closeViewer}
        />
      )}

      <AppDialogs
        shell={shell}
        activeVaultEntry={activeVaultEntry}
        palette={palette}
        safeOpenViewer={safeOpenViewer}
        closeDialog={closeDialog}
      />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
