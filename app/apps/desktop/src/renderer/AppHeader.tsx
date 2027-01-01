import { CrowIcon } from './CrowIcon'
import { startEagle } from './EagleDialog'
import { CARD_WIDTH_MAX, CARD_WIDTH_MIN, errorBanner, useAppStore } from './store'
import { localizedUndoLabel } from './i18n'
import type { ShellState } from './useShellState'

interface AppHeaderProps {
  shell: ShellState
  activeVaultEntry: ShellState['vaults'][number] | null
  handleSearchChange: (value: string) => void
  handleSearchSubmit: (value: string) => void
  flushSearch: () => void
}

export function AppHeader({
  shell, activeVaultEntry, handleSearchChange, handleSearchSubmit, flushSearch,
}: AppHeaderProps) {
  const {
    t, locale, prefs, bridgeState, snapshot, importing, regenerating, reconciling, purging, cardWidth,
    vaults, undoState, importFiles, importFolder, regenerateThumbnails, setCardWidth,
    setDialog, switchVault, createVault, openExistingVault, runReconcile, undo, redo, openDiagnostics,
    exportMetadataJson, searchInputRef, searchDraft, setSearchDraft, ready, readOnly,
  } = shell
  const vaultName = activeVaultEntry && activeVaultEntry.vaultId === snapshot?.vaultId
    ? activeVaultEntry.name
    : snapshot?.vaultName
  const vaultTitle = snapshot?.readOnly && vaultName
    ? t('header.vaultReadOnly', { name: vaultName })
    : vaultName
  const activeVaultTooltip = activeVaultEntry
    ? `${activeVaultEntry.name}${activeVaultEntry.exists ? '' : t('header.vaultMissing')}`
    : (vaultTitle || t('header.activeVault'))
  // The detailed report belongs to the last panel visit. Imports update the live snapshot.
  const attentionCount = snapshot ? snapshot.openConflicts + snapshot.pendingAttention + snapshot.returnedTrash : 0
  const clipperTone = bridgeState?.error
    ? 'err'
    : bridgeState?.enabled
      ? bridgeState.paired
        ? 'ok'
        : 'warn'
      : 'off'
  const clipperLabel = bridgeState?.enabled
    ? bridgeState.paired
      ? t('titlebar.clipperOn')
      : t('titlebar.clipperWaiting')
    : t('titlebar.clipperOff')

  return (
    <>
      <div className="window-titlebar" data-testid="window-titlebar">
        <div className="titlebar-brand">
          <CrowIcon size={18} className="titlebar-icon" />
          <strong className="titlebar-name">Photo Crow</strong>
          <span className="version-badge">v1.0.1</span>
          {ready && vaultTitle && (
            <span className="titlebar-vault" title={vaultTitle}>{vaultTitle}</span>
          )}
        </div>
        <div className="titlebar-actions">
          <button
            type="button"
            className={`titlebar-btn titlebar-clipper is-${clipperTone}`}
            data-testid="titlebar-clipper-status"
            title={t('titlebar.clipperTitle')}
            aria-label={clipperLabel}
            onClick={() => setDialog({ type: 'settings', tab: 'clipper' })}
          >
            <span className="titlebar-clipper-dot" aria-hidden="true" />
            <span>{t('titlebar.clipper')}</span>
          </button>
          <button
            type="button"
            className="titlebar-btn titlebar-settings-btn"
            data-testid="btn-settings"
            title={t('titlebar.settingsTitle')}
            aria-label={t('titlebar.settings')}
            onClick={() => setDialog({ type: 'settings', tab: 'general' })}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span>{t('titlebar.settings')}</span>
          </button>
        </div>
      </div>

      <header className="app-header">
        <div className="vault-controls" role="group" aria-label={t('header.vaultGroup')}>
          <select
            className="vault-switcher"
            data-testid="vault-switcher"
            title={activeVaultTooltip}
            onFocus={() => void useAppStore.getState().loadVaults()}
            aria-label={t('header.activeVault')}
            value={activeVaultEntry?.id ?? ''}
            disabled={purging || (!ready && vaults.length === 0)}
            onChange={e => {
              if (e.target.value) void switchVault(e.target.value)
            }}
          >
            {vaults.length === 0 && snapshot && (
              <option value="">{vaultTitle || t('header.vaultPrimary')}</option>
            )}
            {vaults.map(v => (
              <option key={v.id} value={v.id}>
                {v.name}{v.exists ? '' : t('header.vaultMissing')}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn-mini"
            title={t('header.createVault')}
            aria-label={t('header.createVault')}
            disabled={purging}
            onClick={() => void createVault()}
          >
            {t('header.newVault')}
          </button>
          <button
            type="button"
            className="btn-mini"
            title={t('header.openVaultLabel')}
            aria-label={t('header.openVaultLabel')}
            disabled={purging}
            onClick={() => void openExistingVault()}
          >
            {t('header.openVault')}
          </button>
        </div>

        <div className="undo-group" role="group" aria-label={t('header.undoRedoGroup')}>
          <button
            type="button"
            className="btn btn-icon"
            data-testid="btn-undo"
            aria-label={t('header.undo')}
            title={undoState.undoLabel ? t('header.undoTitleLabel', { label: localizedUndoLabel(locale, undoState.undoLabel) }) : t('header.undoTitle')}
            disabled={!ready || readOnly || !undoState.canUndo}
            onClick={() => void undo()}
          >
            ↶
          </button>
          <button
            type="button"
            className="btn btn-icon"
            data-testid="btn-redo"
            aria-label={t('header.redo')}
            title={undoState.redoLabel ? t('header.redoTitleLabel', { label: localizedUndoLabel(locale, undoState.redoLabel) }) : t('header.redoTitle')}
            disabled={!ready || readOnly || !undoState.canRedo}
            onClick={() => void redo()}
          >
            ↷
          </button>
        </div>

        <form
          className="search-form"
          role="search"
          onSubmit={e => {
            e.preventDefault()
            handleSearchSubmit(searchDraft)
            if (ready && !readOnly && searchDraft.trim()) {
              void window.photoCrow.rememberSearch(useAppStore.getState().getSavedQuery()).catch(() => {
                const state = useAppStore.getState()
                if (state.session === 'ready' && state.snapshot?.sessionId === snapshot.sessionId) {
                  useAppStore.setState(errorBanner('shell.saveHistory'))
                }
              })
            }
          }}
        >
          <input
            ref={searchInputRef}
            type="search"
            className="search-input"
            autoComplete="off"
            aria-label={t('header.searchLabel')}
            placeholder={t('header.searchPlaceholder')}
            maxLength={200}
            disabled={!ready}
            value={searchDraft}
            onChange={e => handleSearchChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && searchDraft) {
                e.stopPropagation()
                handleSearchSubmit('')
                setSearchDraft('')
              }
            }}
          />
          {searchDraft && (
            <button
              type="button"
              className="search-clear"
              aria-label={t('header.clearSearch')}
              onClick={() => {
                setSearchDraft('')
                handleSearchSubmit('')
              }}
            >
              ×
            </button>
          )}
          <button type="button" className="search-history" data-testid="btn-search-history"
            aria-label={t('header.searchHistory')} title={t('header.searchHistory')} disabled={!ready || purging}
            onClick={() => { flushSearch(); setDialog({ type: 'search-history' }) }}>↺</button>
        </form>

        <div className="header-actions" role="toolbar" aria-label={t('header.toolbar')}>
          {prefs.showImportFiles && <button
            type="button"
            className="btn btn-primary"
            disabled={!ready || readOnly || importing}
            onClick={() => void importFiles()}
          >
            {t('header.importFiles')}
          </button>}
          {prefs.showImportFolder && <button
            type="button"
            className="btn"
            disabled={!ready || readOnly || importing}
            title={t('header.importFolderTitle')}
            onClick={() => void importFolder()}
          >
            {t('header.importFolder')}
          </button>}
          {prefs.showImportUrl && <button type="button" className="btn" data-testid="btn-capture" disabled={!ready || readOnly || importing}
            onClick={() => setDialog({ type: 'capture', tab: 'url' })}>{t('header.importUrl')}</button>}
          {prefs.showImportEagle && <button type="button" className="btn" data-testid="btn-header-import-eagle"
            title={t('eagle.title')} disabled={!ready || readOnly || importing || purging}
            onClick={() => void startEagle()}>{t('header.importEagle')}</button>}
          {prefs.showReconcile && <button
            type="button"
            className="btn"
            data-testid="btn-reconcile"
            disabled={!ready || readOnly || reconciling || purging}
            onClick={() => void runReconcile('quick')}
          >
            {reconciling ? t('header.reconciling') : t('header.reconcile')}
          </button>}
          {prefs.showDiagnostics && <button
            type="button"
            className="btn"
            data-testid="btn-diagnostics"
            disabled={!ready}
            onClick={() => void openDiagnostics()}
          >
            {t('header.diagnostics')}
            {attentionCount > 0 && (
              <span className="btn-badge" data-testid="diagnostics-badge">{attentionCount}</span>
            )}
          </button>}
          {prefs.showExportJson && <button
            type="button"
            className="btn"
            data-testid="btn-export-json"
            disabled={!ready}
            onClick={() => void exportMetadataJson()}
          >
            {t('header.exportJson')}
          </button>}
          {prefs.showCommands && <button
            type="button"
            className="btn"
            data-testid="btn-command-palette"
            title={t('header.commandsTitle')}
            disabled={!ready}
            onClick={() => setDialog({ type: 'command-palette' })}
          >
            {t('header.commands')}
          </button>}
          {prefs.showRegenThumbs && <button
            type="button"
            className="btn"
            disabled={!ready || readOnly || regenerating}
            onClick={() => void regenerateThumbnails()}
          >
            {regenerating ? t('header.regenThumbsBusy') : t('header.regenThumbs')}
          </button>}

          <label className="size-control">
            <span>{t('header.cardSize')}</span>
            <input
              type="range"
              className="size-slider"
              aria-label={t('header.cardSizeLabel')}
              min={CARD_WIDTH_MIN}
              max={CARD_WIDTH_MAX}
              step={10}
              value={cardWidth}
              disabled={!ready}
              onChange={event => setCardWidth(Number(event.target.value))}
            />
            <span className="size-value">{cardWidth}px</span>
          </label>
        </div>
      </header>
    </>
  )
}
