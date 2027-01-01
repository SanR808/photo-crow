import { CommandPalette } from './CommandPalette'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { ExportOsFoldersDialog } from './ExportOsFoldersDialog'
import { CaptureDialog } from './CaptureDialog'
import { EagleDialog } from './EagleDialog'
import { Dialogs } from './Dialogs'
import { ImportHistoryView } from './ImportHistoryView'
import { DiscoveryDialog } from './Discovery'
import { SimilarDialog } from './SimilarDialog'
import { MoreFiltersDialog, SearchHistoryDialog } from './SearchDialogs'
import { SettingsDialog } from './SettingsDialog'
import type { usePaletteCommands } from './usePaletteCommands'
import type { OpenAsset, ShellState } from './useShellState'

interface AppDialogsProps {
  shell: ShellState
  activeVaultEntry: ShellState['vaults'][number] | null
  palette: ReturnType<typeof usePaletteCommands>
  safeOpenViewer: OpenAsset
  closeDialog: (returnFocusToGrid?: boolean) => void
}

export function AppDialogs({ shell, activeVaultEntry, palette, safeOpenViewer, closeDialog }: AppDialogsProps) {
  const {
    setBridgeState, snapshot, query, taxonomy, regenerating, reconciling, lastImportResult, selectedIds,
    activeDetail, activeDialog, diagnostics, importHistory, selectedBatchId, batchItems,
    regenerateThumbnails, selectFolder, setDialog, createFolder, renameFolder, moveFolder,
    confirmDeleteFolder, setFolderForSelection, createTag, renameTag, deleteTag, setTagForSelection,
    addTagByNameForSelection, openReadOnlySnapshot, restoreSnapshot, runReconcile, resolveConflict,
    confirmPurge, confirmPurgeMissing, resolvePurgeAttention, restoreReturnedTrash, selectImportBatch,
    openBatchInGrid, retryAttentionOp, cancelAttentionOp, refreshDiagnostics, createSnapshot,
    runMaintenance, exportMetadataJson, gridMode, setGridMode, viewing, ready, readOnly,
  } = shell
  const { commandPaletteContext, runPaletteCommand } = palette

  return (
    <>
      {ready && !readOnly && activeDialog?.type === 'eagle' && (
        <EagleDialog key={snapshot.sessionId} snapshot={snapshot} dialog={activeDialog} onClose={() => closeDialog(true)} />
      )}
      {ready && activeDialog?.type === 'similar' && (
        <SimilarDialog key={snapshot.sessionId} snapshot={snapshot} onClose={() => closeDialog(false)} />
      )}
      {ready && activeDialog?.type === 'search-history' && (
        <SearchHistoryDialog key={snapshot.sessionId} sessionId={snapshot.sessionId} onClose={() => closeDialog(false)} />
      )}
      {ready && activeDialog?.type === 'discovery' && (
        <DiscoveryDialog key={snapshot.sessionId} sessionId={snapshot.sessionId} mode={gridMode}
          setMode={setGridMode} readOnly={readOnly} close={() => closeDialog(true)} />
      )}
      {ready && activeDialog?.type === 'more-filters' && (
        <MoreFiltersDialog key={snapshot.sessionId} onClose={() => closeDialog(false)} />
      )}
      {ready && activeDialog?.type === 'diagnostics' && (
        <DiagnosticsPanel
          diagnostics={diagnostics}
          reconciling={reconciling}
          regenerating={regenerating}
          activeVaultEntryId={activeVaultEntry?.id ?? null}
          onClose={() => closeDialog(false)}
          onRefresh={() => void refreshDiagnostics()}
          onRunReconcile={mode => void runReconcile(mode)}
          onResolveConflict={(id, resolution) => void resolveConflict(id, resolution)}
          onRetryAttentionOp={opId => void retryAttentionOp(opId)}
          onCancelAttentionOp={opId => void cancelAttentionOp(opId)}
          onOpenDuplicates={() => setDialog({ type: 'capture', tab: 'duplicates' })}
          onResolvePurgeAttention={(opId, action) => void resolvePurgeAttention(opId, action)}
          onRestoreReturnedTrash={opId => void restoreReturnedTrash(opId)}
          onCreateSnapshot={() => void createSnapshot('manual')}
          onOpenReadOnlySnapshot={(entryId, fileName) => void openReadOnlySnapshot(entryId, fileName)}
          onRestoreSnapshot={(entryId, fileName) => void restoreSnapshot(entryId, fileName, true)}
          onRunMaintenance={opts => void runMaintenance(opts)}
          onRegenerateThumbnails={() => void regenerateThumbnails()}
          onExportJson={() => void exportMetadataJson()}
          onExportOsFolders={() => setDialog({ type: 'export-os-folders' })}
        />
      )}

      {ready && activeDialog?.type === 'export-os-folders' && (
        <ExportOsFoldersDialog key={snapshot.sessionId} onClose={() => closeDialog(false)} />
      )}

      {ready && activeDialog?.type === 'import-history' && (
        <ImportHistoryView
          lastResult={lastImportResult}
          onDuplicates={() => setDialog({ type: 'capture', tab: 'duplicates' })}
          batches={importHistory}
          selectedBatchId={selectedBatchId}
          items={batchItems}
          readOnly={readOnly}
          onClose={() => closeDialog(false)}
          onSelectBatch={id => void selectImportBatch(id)}
          onOpenBatchInGrid={id => void openBatchInGrid(id)}
          onRetryOp={retryAttentionOp}
          onCancelOp={opId => void cancelAttentionOp(opId)}
        />
      )}

      {ready && activeDialog?.type === 'capture' && activeDialog.tab !== 'chrome' && (
        <CaptureDialog key={snapshot.sessionId} initial={activeDialog} snapshot={snapshot}
          onClose={() => closeDialog(true)} onOpen={safeOpenViewer} />
      )}
      {ready && (activeDialog?.type === 'settings' || (activeDialog?.type === 'capture' && activeDialog.tab === 'chrome')) && (
        <SettingsDialog
          key={`${snapshot.sessionId}:${activeDialog.type === 'settings' ? activeDialog.tab ?? 'general' : 'clipper'}`}
          initialTab={activeDialog.type === 'settings' ? activeDialog.tab ?? 'general' : 'clipper'}
          sessionId={snapshot.sessionId}
          readOnly={readOnly}
          onBridgeState={setBridgeState}
          onClose={() => closeDialog(true)}
        />
      )}
      {ready && !viewing && activeDialog?.type === 'command-palette' && (
        <CommandPalette
          context={commandPaletteContext}
          onDismiss={() => closeDialog(false)}
          onRunCommand={runPaletteCommand}
        />
      )}

      {ready && activeDialog?.type !== 'settings' && activeDialog?.type !== 'discovery' && activeDialog?.type !== 'capture' && activeDialog?.type !== 'diagnostics' && activeDialog?.type !== 'export-os-folders' && activeDialog?.type !== 'import-history' && activeDialog?.type !== 'command-palette' && (
        <Dialogs
          dialog={activeDialog}
          folders={taxonomy.folders}
          tags={taxonomy.tags}
          activeDetail={activeDetail}
          selectedCount={selectedIds.length}
          activeScope={query.scope}
          activeFolderId={query.folderId ?? null}
          onJumpToFolder={id => void selectFolder(id)}
          onClose={closeDialog}
          onCreateFolder={createFolder}
          onRenameFolder={renameFolder}
          onMoveFolder={moveFolder}
          onConfirmDeleteFolder={confirmDeleteFolder}
          onSetFolderForSelection={(folderId, assign) => setFolderForSelection(folderId, assign)}
          onCreateTag={createTag}
          onRenameTag={renameTag}
          onDeleteTag={deleteTag}
          onSetTagForSelection={(tagId, assign) => setTagForSelection(tagId, assign)}
          onAddTagByNameForSelection={name => addTagByNameForSelection(name)}
          onConfirmPurge={confirmPurge}
          onConfirmPurgeMissing={confirmPurgeMissing}
          onOpenPurgeMissingConfirm={preview => setDialog({ type: 'purge-missing-confirm', preview })}
        />
      )}
    </>
  )
}
