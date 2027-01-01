import { FilterBar } from './FilterBar'
import { MasonryGrid } from './MasonryGrid'
import { useAppStore } from './store'
import { localizedVaultFailure } from './i18n'
import type { useShellDrag } from './useShellDrag'
import type { OpenAsset, ShellState } from './useShellState'

interface AppContentProps {
  shell: ShellState
  dragging: ReturnType<typeof useShellDrag>
  externalDropTargetName: string | null
  backTitle: string
  forwardTitle: string
  isFiltered: boolean
  flushSearch: () => void
  handleResetFilters: () => void
  safeOpenViewer: OpenAsset
}

export function AppContent({
  shell, dragging, externalDropTargetName, backTitle, forwardTitle, isFiltered,
  flushSearch, handleResetFilters, safeOpenViewer,
}: AppContentProps) {
  const {
    t, locale, formatDate, hoverPreview, session, snapshot, assets, total, nextCursor, query, queryKey,
    effectiveSort, taxonomy, loadingMore, queryLoading, importing, regenerating, purging, cardWidth,
    thumbGen, errorMessage, noticeMessage, noticeAction, selectedIds, activeId, cardDrag, navBackStack,
    navForwardStack, vaults, vaultFailure, open, clearError, clearNotice, loadMore, importFiles,
    importFolder, prioritize, setScope, goBack, goForward, toggleIncludeSubfolders, toggleTagFilter,
    setRatingFilter, setMediaKindFilter, setSort, selectAsset, setActiveId, clearSelection, setDialog,
    markReviewedAndAdvance, switchVault, createVault, openExistingVault, openReadOnlySnapshot,
    restoreSnapshot, restoreSelectedOrIds, openPurgeConfirm, scrollElRef, gridMode, viewing, openViewer,
    isTrashView, isBatchView, ready, readOnly,
  } = shell
  const {
    externalDropActive, drag, handleStartFolderDrag, handleEndFolderDrag,
  } = dragging

  return (
    <main className="app-main" aria-busy={queryLoading} data-search={query.search ?? ''}>
      {ready && externalDropActive && (
        <div className="external-drop-overlay" data-testid="external-drop-overlay" role="status" aria-live="polite">
          <div className="external-drop-card">
            <strong>{t('status.dropTitle')}</strong>
            <span>
              {externalDropTargetName
                ? t('status.dropToFolder', { name: externalDropTargetName })
                : t('status.dropToInbox')}
            </span>
          </div>
        </div>
      )}
      {ready && snapshot.lastWalCheckpointOk === false && (
        <div className="inline-alert" role="alert" data-testid="wal-warning">
          {t('status.walWarning')}
        </div>
      )}
      {errorMessage && (ready || Boolean(vaultFailure) || errorMessage !== t('shell.openFailed')) && (
        <div className="inline-alert" role="alert">
          <span>{errorMessage}</span>
          <button type="button" className="icon-btn" aria-label={t('common.hideMessage')} onClick={clearError}>
            ×
          </button>
        </div>
      )}

      {noticeMessage && (
        <div className="status-notice" data-testid="notice-banner" role="status">
          <span>{noticeMessage}</span>
          <div className="status-notice-actions">
            {noticeAction && (
              <button
                type="button"
                className="btn-mini btn-mini-accent"
                onClick={() => {
                  const run = noticeAction.run
                  clearNotice()
                  run()
                }}
              >
                {noticeAction.labelKey ? t(noticeAction.labelKey) : noticeAction.label}
              </button>
            )}
            <button type="button" className="icon-btn" aria-label={t('common.hideNotice')} onClick={clearNotice}>
              ×
            </button>
          </div>
        </div>
      )}

      {ready ? (
        <>
          <FilterBar
            query={query}
            effectiveSort={effectiveSort}
            folders={taxonomy.folders}
            tags={taxonomy.tags}
            selectedCount={selectedIds.length}
            readOnly={readOnly || purging}
            canGoBack={navBackStack.length > 0}
            canGoForward={navForwardStack.length > 0}
            backTitle={backTitle}
            forwardTitle={forwardTitle}
            onGoBack={() => void goBack()}
            onGoForward={() => void goForward()}
            onClearSelection={clearSelection}
            onClearColor={() => { flushSearch(); void useAppStore.getState().clearColor() }}
            onRandom={() => { flushSearch(); void useAppStore.getState().setDiscovery({ kind: 'random', seed: crypto.getRandomValues(new Uint32Array(1))[0] }) }}
            onOld={() => { flushSearch(); void useAppStore.getState().setDiscovery({ kind: 'old', sessionId: snapshot.sessionId, before: Date.now() - 30 * 86400000 }) }}
            onCompare={() => openViewer(selectedIds[0], false, true)}
            onView={() => { if (!isTrashView && activeId) safeOpenViewer(activeId) }}
            onToggleIncludeSubfolders={() => void toggleIncludeSubfolders()}
            onToggleTagFilter={id => void toggleTagFilter(id)}
            onSetRatingFilter={r => void setRatingFilter(r)}
            onSetMediaKindFilter={k => void setMediaKindFilter(k)}
            onDiscovery={() => { flushSearch(); setDialog({ type: 'discovery' }) }}
            onMoreFilters={() => { flushSearch(); setDialog({ type: 'more-filters' }) }}
            onSetSort={s => void setSort(s)}
            onResetFilters={handleResetFilters}
            onOpenFolderPicker={() => { if (!readOnly && !isTrashView) setDialog({ type: 'folder-picker' }) }}
            onOpenTagPicker={() => { if (!readOnly && !isTrashView) setDialog({ type: 'tag-picker' }) }}
            onMarkReviewed={() => { if (!readOnly && !isTrashView) void markReviewedAndAdvance() }}
            onStartSelectionFolderDrag={e => handleStartFolderDrag(e)}
            onEndSelectionFolderDrag={handleEndFolderDrag}
          />

          {taxonomy.counts.all === 0 && !isFiltered ? (
            <section className="state-panel" aria-label={t('empty.vaultTitle')}>
              <h2 className="state-title">{t('empty.vaultTitle')}</h2>
              <p className="state-text">
                {t('empty.vaultText')}
              </p>
              <div className="state-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={importing || readOnly}
                  onClick={() => void importFiles()}
                >
                  {t('header.importFiles')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={importing || readOnly}
                  onClick={() => void importFolder()}
                >
                  {t('header.importFolder')}
                </button>
              </div>
            </section>
          ) : total === 0 ? (
            <section className="state-panel" aria-label={isTrashView ? t('empty.trashTitle') : t('empty.resultsTitle')}>
              <h2 className="state-title">
                {isTrashView ? t('empty.trashTitle') : t('empty.resultsTitle')}
              </h2>
              <p className="state-text">
                {isTrashView
                  ? t('empty.trashText')
                  : query.scope === 'unfoldered'
                    ? t('empty.unfolderedText')
                    : t('empty.filteredText')}
              </p>
              {isFiltered && (
                <div className="state-actions">
                  <button type="button" className="btn" onClick={handleResetFilters}>
                    {t('empty.resetFilters')}
                  </button>
                </div>
              )}
            </section>
          ) : (
            <MasonryGrid
              mode={gridMode}
              items={assets}
              total={total}
              nextCursor={errorMessage ? null : nextCursor}
              queryKey={queryKey}
              loadingMore={loadingMore}
              cardWidth={cardWidth}
              sessionId={snapshot.sessionId}
              thumbRecipe={snapshot.thumbRecipe}
              thumbGen={regenerating ? null : thumbGen}
              selectedIds={selectedIds}
              activeId={activeId}
              viewing={viewing}
              isTrashView={isTrashView}
              isBatchView={isBatchView}
              readOnly={readOnly || purging}
              hoverPreview={hoverPreview}
              drag={drag}
              onView={safeOpenViewer}
              scrollElRef={scrollElRef}
              onSelectCard={selectAsset}
              onFocusActive={setActiveId}
              onClearSelection={clearSelection}
              onLoadMore={() => void loadMore()}
              onPrioritize={prioritize}
              onRestoreIds={ids => void restoreSelectedOrIds(ids)}
              onPurgeIds={ids => void openPurgeConfirm(ids)}
              onShowAllFromBatch={() => void setScope('all')}
              onStartFolderDrag={handleStartFolderDrag}
              onEndFolderDrag={handleEndFolderDrag}
              onCopyImage={id => void useAppStore.getState().copyAssetImage(id)}
              draggingAssetIds={cardDrag?.assetIds}
            />
          )}
        </>
      ) : vaultFailure ? (
        <section className="state-panel recovery-panel" data-testid="vault-recovery-screen" role="alert">
          <h1 className="state-title">
            {vaultFailure.kind === 'busy'
              ? t('recovery.busyTitle')
              : t('recovery.title')}
          </h1>
          <p className="state-text">{localizedVaultFailure(locale, vaultFailure.message)} {t('shell.recovery.preserve')}</p>
          {vaultFailure.kind === 'recovery' && (
            <p className="state-text">{t('shell.recovery.moved')}</p>
          )}

          {vaultFailure.snapshots.length > 0 && (
            <div className="recovery-section">
              <h2 className="diag-section-title">{t('recovery.snapshotsTitle')}</h2>
              <ul className="diag-list">
                {vaultFailure.snapshots.map(snap => (
                  <li key={snap.id} className="diag-list-item">
                    <div className="diag-item-main">
                      <strong className="mono-break">{snap.fileName}</strong>
                      <span className="inspector-muted">
                        {snap.kind} · {formatDate(snap.createdAt)} ·{' '}
                        {snap.verified ? t('shell.diag.verified') : t('shell.diag.incompatible')}
                      </span>
                    </div>
                    <div className="diag-item-actions">
                      {vaultFailure.canOpenReadOnlySnapshot && (
                        <button
                          type="button"
                          className="btn-mini"
                          disabled={!snap.verified}
                          onClick={() => void openReadOnlySnapshot(vaultFailure.vaultEntryId, snap.fileName)}
                        >
                          {t('recovery.openReadOnly')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-mini btn-mini-accent"
                        disabled={!snap.verified}
                        onClick={() => void restoreSnapshot(vaultFailure.vaultEntryId, snap.fileName, true)}
                      >
                        {t('recovery.restoreCopy')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={() => void open()}>
              {t('common.retry')}
            </button>
            <button type="button" className="btn" onClick={() => void createVault()}>
              {t('header.createVault')}
            </button>
            <button type="button" className="btn" onClick={() => void openExistingVault()}>
              {t('shell.recovery.other')}
            </button>
          </div>

          {vaults.filter(v => v.id !== vaultFailure.vaultEntryId).length > 0 && (
            <div className="recovery-section">
              <h2 className="diag-section-title">{t('recovery.otherVaults')}</h2>
              <div className="diag-btn-row">
                {vaults
                  .filter(v => v.id !== vaultFailure.vaultEntryId)
                  .map(v => (
                    <button
                      key={v.id}
                      type="button"
                      className="btn-mini"
                      onClick={() => void switchVault(v.id)}
                    >
                      {v.name}
                    </button>
                  ))}
              </div>
            </div>
          )}
        </section>
      ) : session === 'failed' ? (
        <section className="state-panel" role="alert">
          <h1 className="state-title">{t('empty.openFailedTitle')}</h1>
          <p className="state-text">
            {t('empty.openFailedText')}
          </p>
          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={() => void open()}>
              {t('common.retry')}
            </button>
          </div>
        </section>
      ) : (
        <section className="state-panel" role="status">
          <p className="state-text">{t('empty.opening')}</p>
        </section>
      )}
    </main>
  )
}
