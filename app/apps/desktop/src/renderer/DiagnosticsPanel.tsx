import { useState } from 'react'
import type {
  AttentionOpItem,
  ConflictResolution,
  DiagnosticsSnapshot,
  FsConflictItem,
  PurgeAttentionAction,
  ReconcileMode,
} from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { useI18n } from './preferences-store'
import { useAppStore } from './store'

type DiagnosticsPanelProps = {
  diagnostics: DiagnosticsSnapshot | null
  reconciling: boolean
  regenerating: boolean
  activeVaultEntryId: string | null
  onClose: () => void
  onRefresh: () => void
  onRunReconcile: (mode: ReconcileMode) => void
  onResolveConflict: (id: string, resolution: ConflictResolution) => void
  onRetryAttentionOp: (opId: string) => void
  onCancelAttentionOp: (opId: string) => void
  onOpenDuplicates?: () => void
  onResolvePurgeAttention: (opId: string, action: PurgeAttentionAction) => void
  onRestoreReturnedTrash: (opId: string) => void
  onCreateSnapshot: () => void
  onOpenReadOnlySnapshot: (entryId: string, fileName: string) => void
  onRestoreSnapshot: (entryId: string, fileName: string) => void
  onRunMaintenance: (opts: { rebuildFts?: boolean; vacuum?: boolean }) => void
  onRegenerateThumbnails: () => void
  onExportJson: () => void
  onExportOsFolders: () => void
}

function formatDate(ts: number, locale: string): string {
  return new Date(ts).toLocaleString(locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

type ConflictCandidate = {
  id: string
  relPath: string
  title?: string
  notes?: string
  isTrashed?: boolean
}

function ConflictRow({ conflict, readOnly, onResolve }: {
  conflict: FsConflictItem
  readOnly: boolean
  onResolve: DiagnosticsPanelProps['onResolveConflict']
}) {
  const { t } = useI18n()
  const { details, reason, id } = conflict
  const [chosenPath, setChosenPath] = useState('')
  const ambiguous = reason === 'AMBIGUOUS_MOVE'
  const inTrash = reason === 'TRASHED_FILE_MOVED'
  const paths = ambiguous && Array.isArray(details.candidatePaths)
    ? details.candidatePaths.filter((p): p is string => typeof p === 'string')
    : typeof details.relPath === 'string' ? [details.relPath] : conflict.paths
  const relPath = paths.length === 1 ? paths[0] : paths.includes(chosenPath) ? chosenPath : ''
  const assetId = typeof details.assetId === 'string' ? details.assetId : ''
  const candidates: ConflictCandidate[] = []
  if (ambiguous && Array.isArray(details.candidateAssets)) {
    for (const candidate of details.candidateAssets) {
      if (candidate && typeof candidate.id === 'string' && typeof candidate.relPath === 'string') {
        candidates.push(candidate)
      }
    }
  } else if (inTrash && assetId && typeof details.previousPath === 'string') {
    candidates.push({
      id: assetId, relPath: details.previousPath, isTrashed: true,
      notes: typeof details.notes === 'string' ? details.notes : '',
    })
  }
  const actions: { label: string; resolution: ConflictResolution }[] = []
  if (reason === 'EXTERNAL_REPLACE' && assetId) {
    actions.push({ label: t('shell.diag.newVersion'), resolution: { action: 'new_version', assetId, relPath } })
    actions.push({ label: t('shell.diag.separate'), resolution: { action: 'separate_asset', assetId, relPath } })
  } else if (ambiguous || inTrash) {
    actions.push({ label: t('shell.diag.separate'), resolution: { action: 'adopt_separate', relPath } })
  } else if (reason === 'TRASHED_FILE_CHANGED') {
    actions.push({ label: t('shell.diag.detach'), resolution: { action: 'detach_and_adopt', relPath } })
  } else if (reason !== 'PATH_COLLISION' && paths.length === 1) {
    actions.push({ label: t('shell.diag.adopt'), resolution: { action: 'adopt_file', relPath } })
  }

  return (
    <li className="diag-list-item">
      <div className="diag-item-main">
        <strong>{reason}</strong>
        {ambiguous && paths.length > 1 ? (
          <select className="filter-select" data-testid="conflict-path" aria-label={t('shell.diag.foundFile')}
            disabled={readOnly} value={relPath} onChange={event => setChosenPath(event.target.value)}>
            <option value="">{t('shell.diag.chooseFile')}</option>
            {paths.map(path => <option key={path} value={path}>{path}</option>)}
          </select>
        ) : (
          <span className="inspector-muted mono-break">{paths.join(' · ')}</span>
        )}
      </div>
      <div className="diag-item-actions">
        {actions.map(({ label, resolution }) => (
          <button key={resolution.action} type="button" className="btn-mini"
            data-testid={`conflict-${resolution.action}`} disabled={readOnly || !relPath}
            onClick={() => onResolve(id, resolution)}>
            {label}
          </button>
        ))}
        <button type="button" className="btn-mini btn-mini-danger" disabled={readOnly}
          onClick={() => onResolve(id, { action: 'dismiss' })}>
          {t('common.hide')}
        </button>
      </div>
      {candidates.map(candidate => (
        <div className="diag-candidate" key={candidate.id}>
          <div className="diag-item-main mono-break">
            <strong>{candidate.relPath}</strong>
            {typeof candidate.title === 'string' && candidate.title && <span>{candidate.title}</span>}
            {typeof candidate.notes === 'string' && candidate.notes && (
              <span className="inspector-muted">{candidate.notes}</span>
            )}
          </div>
          <button type="button" className="btn-mini" disabled={readOnly || !relPath}
            data-testid={`conflict-rebind-${candidate.id}`}
            onClick={() => onResolve(id, { action: 'rebind', assetId: candidate.id, relPath })}>
            {candidate.isTrashed ? t('shell.diag.confirmMove') : t('shell.diag.rebind')}
          </button>
        </div>
      ))}
    </li>
  )
}

function AttentionOpRow({
  op,
  readOnly,
  onRetry,
  onCancel,
  onOpenDuplicates,
  onPurgeAction,
}: {
  op: AttentionOpItem
  readOnly: boolean
  onRetry: (opId: string) => void
  onCancel: (opId: string) => void
  onOpenDuplicates?: () => void
  onPurgeAction: (opId: string, action: PurgeAttentionAction) => void
}) {
  const { t } = useI18n()
  const err = op.errorCode ?? ''
  const [confirmCancel, setConfirmCancel] = useState(false)
  const purge = op.kind === 'purge'
  const isDispatchUnknown = purge && (op.isPurgeDispatchUnknown || err === 'PURGE_DISPATCH_UNKNOWN')

  return (
    <li
      className="diag-list-item diag-attention-item"
      onDoubleClick={!purge && err === 'DUPLICATE_SHA256' && !readOnly && onOpenDuplicates ? onOpenDuplicates : undefined}
    >
      <div className="diag-item-main">
        <strong title={op.relPath ?? op.fileName}>{op.fileName}</strong>
        <span className="inspector-muted">
          {op.kind} · {op.state}
          {err ? ` · ${err}` : ''}
          {op.restoredFromState ? t('shell.diag.restored', { state: op.restoredFromState }) : ''}
        </span>
      </div>
      <div className="diag-item-actions">
        {isDispatchUnknown ? (
          <>
            <button
              type="button"
              className="btn-mini btn-mini-danger"
              disabled={readOnly}
              onClick={() => onPurgeAction(op.opId, 'delete_card')}
            >
              {t('shell.diag.deleteWithoutFile')}
            </button>
            <button
              type="button"
              className="btn-mini"
              disabled={readOnly}
              onClick={() => onPurgeAction(op.opId, 'keep_missing')}
            >
              {t('shell.diag.keepMissing')}
            </button>
          </>
        ) : purge && op.hasPendingTrashFile ? (
          <>
            <button type="button" className="btn-mini btn-mini-accent" disabled={readOnly}
              onClick={() => onPurgeAction(op.opId, 'return_file')}>
              {t('shell.diag.returnFile')}
            </button>
            {op.canRetry && err !== 'RESTORED_REQUIRES_REVIEW' && (
              <button type="button" className="btn-mini btn-mini-danger" disabled={readOnly}
                onClick={() => onPurgeAction(op.opId, 'retry_dispatch')}>
                {t('shell.diag.retryTrash')}
              </button>
            )}
          </>
        ) : purge ? (
          confirmCancel ? (
            <>
              <span className="inspector-muted">{t('shell.diag.cancelHint')}</span>
              <button type="button" className="btn-mini" onClick={() => setConfirmCancel(false)}>{t('filter.back')}</button>
              <button type="button" className="btn-mini" disabled={readOnly || !op.canCancel}
                data-testid={`purge-cancel-confirm-${op.opId}`}
                onClick={() => onPurgeAction(op.opId, 'cancel_replaced')}>
                {t('shell.diag.confirmCancel')}
              </button>
            </>
          ) : (
            <button type="button" className="btn-mini" disabled={readOnly || !op.canCancel}
              data-testid={`purge-cancel-${op.opId}`} onClick={() => setConfirmCancel(true)}>
              {t('shell.diag.cancelPurge')}
            </button>
          )
        ) : (
          <>
            {op.canRetry && (
              <button
                type="button"
                className="btn-mini btn-mini-accent"
                disabled={readOnly}
                onClick={() => onRetry(op.opId)}
              >
                {t('common.retry')}
              </button>
            )}
            {err === 'DUPLICATE_SHA256' && onOpenDuplicates && (
              <button
                type="button"
                className="btn-mini btn-mini-accent"
                data-testid={`diag-open-duplicates-${op.opId}`}
                disabled={readOnly}
                onClick={onOpenDuplicates}
              >
                {t('capture.tabDuplicates')}
              </button>
            )}
            {op.canCancel && (
              <button
                type="button"
                className="btn-mini btn-mini-danger"
                disabled={readOnly}
                onClick={() => onCancel(op.opId)}
              >
                {t('shell.diag.cancel')}
              </button>
            )}
          </>
        )}
      </div>
    </li>
  )
}

export function DiagnosticsPanel({
  diagnostics,
  reconciling,
  regenerating,
  activeVaultEntryId,
  onClose,
  onRefresh,
  onRunReconcile,
  onResolveConflict,
  onRetryAttentionOp,
  onCancelAttentionOp,
  onOpenDuplicates,
  onResolvePurgeAttention,
  onRestoreReturnedTrash,
  onCreateSnapshot,
  onOpenReadOnlySnapshot,
  onRestoreSnapshot,
  onRunMaintenance,
  onRegenerateThumbnails,
  onExportJson,
  onExportOsFolders,
}: DiagnosticsPanelProps) {
  const { t, locale, formatBytes } = useI18n()
  const readOnly = Boolean(diagnostics?.readOnly)
  const upgrading = useAppStore(s => s.upgrading)
  const busy = useAppStore(s => s.importing || s.purging)
  const upgradeVault = useAppStore(s => s.upgradeVault)
  const cancelAllDuplicateAttentionOps = useAppStore(s => s.cancelAllDuplicateAttentionOps)
  const importAllDuplicateAttentionOpsAsCopy = useAppStore(s => s.importAllDuplicateAttentionOpsAsCopy)
  const [bulkDupBusy, setBulkDupBusy] = useState(false)
  const [confirmCopyAll, setConfirmCopyAll] = useState(false)
  const duplicateOps = (diagnostics?.attentionOps ?? []).filter(
    op => op.kind === 'import' && op.errorCode === 'DUPLICATE_SHA256' && op.canCancel,
  )

  return (
    <ModalFrame
      title={t('shell.diag.title')}
      titleId="diagnostics-title"
      testId="diagnostics-modal"
      wide
      onClose={onClose}
    >
      {!diagnostics ? (
        <p className="modal-text">{t('shell.diag.loading')}</p>
      ) : (
        <div className="diag-scroll">
          <section className="diag-section" aria-label={t('shell.diag.status')}>
            <div className="inspector-row-between">
              <h2 className="diag-section-title">{t('shell.diag.status')}</h2>
              <button type="button" className="btn-mini" onClick={onRefresh}>
                {t('common.refresh')}
              </button>
            </div>
            {diagnostics.schema === 1 && (
              <div className="modal-text">
                <p>{t('ux.backup')}</p>
                <button type="button" className="btn" data-testid="upgrade-vault"
                  disabled={readOnly || upgrading || busy || reconciling || regenerating}
                  onClick={() => void upgradeVault()}>
                  {t(upgrading ? 'common.loading' : 'shell.diag.upgrade')}
                </button>
              </div>
            )}
            <dl className="diag-kv-grid">
              <dt>{t('header.vaultGroup')}</dt>
              <dd>{diagnostics.vaultName}</dd>
              <dt>{t('shell.diag.mode')}</dt>
              <dd>{diagnostics.readOnly ? t('shell.diag.snapshotMode') : t('shell.diag.writeMode')}</dd>
              <dt>{t('shell.diag.schema')}</dt>
              <dd>{diagnostics.schema}</dd>
              <dt>{t('shell.diag.engines')}</dt>
              <dd>SQLite {diagnostics.sqlite} · sharp {diagnostics.sharp} · libvips {diagnostics.vips}</dd>
              <dt>{t('shell.diag.cards')}</dt>
              <dd>
                {t('shell.diag.counts', {
                  total: diagnostics.assetCount, trashed: diagnostics.trashedCount, missing: diagnostics.missingCount,
                })}
              </dd>
              <dt>{t('shell.diag.checkpoint')}</dt>
              <dd data-testid="wal-status" className={diagnostics.lastWalCheckpointOk ? 'status-ok' : 'status-warn'}>
                {diagnostics.lastWalCheckpointOk === false
                  ? t('shell.diag.incomplete')
                  : diagnostics.lastWalCheckpointOk ? t('shell.diag.complete') : t('shell.diag.noData')}
              </dd>
              <dt>{t('shell.diag.previews')}</dt>
              <dd>
                {t('shell.diag.iccFallbacks', { count: diagnostics.thumbDiagnostics.iccFallbacks })}
                {diagnostics.thumbDiagnostics.lastError ? t('shell.diag.lastError', { error: diagnostics.thumbDiagnostics.lastError }) : ''}
              </dd>
            </dl>
          </section>

          <section className="diag-section" aria-label={t('shell.diag.reconcile')}>
            <h2 className="diag-section-title">{t('shell.diag.reconcile')}</h2>
            <div className="diag-btn-row">
              <button
                type="button"
                className="btn"
                data-testid="diag-reconcile-quick"
                disabled={reconciling || readOnly}
                onClick={() => onRunReconcile('quick')}
              >
                {reconciling ? t('header.reconciling') : t('shell.diag.quick')}
              </button>
              <button
                type="button"
                className="btn"
                data-testid="diag-reconcile-full"
                disabled={reconciling || readOnly}
                onClick={() => onRunReconcile('full')}
              >
                {t('shell.diag.full')}
              </button>
            </div>
            {diagnostics.lastReconcile ? (
              <div className="diag-report">
                <div>
                  {t('shell.diag.modeValue', { mode: t(diagnostics.lastReconcile.mode === 'full' ? 'shell.diag.fullMode' : 'shell.diag.quickMode') })} ·{' '}
                  {formatDate(diagnostics.lastReconcile.finishedAt, locale)}
                </div>
                <div>
                  {t('shell.diag.report', {
                    files: diagnostics.lastReconcile.scannedFiles, adopted: diagnostics.lastReconcile.adopted,
                    rebound: diagnostics.lastReconcile.rebound, missing: diagnostics.lastReconcile.markedMissing,
                    conflicts: diagnostics.lastReconcile.newConflicts,
                  })}
                </div>
                {diagnostics.lastReconcile.partialScan && (
                  <p className="status-warn diag-note">
                    {t('shell.diag.incompleteScan', { count: diagnostics.lastReconcile.unreadablePaths.length })}
                  </p>
                )}
              </div>
            ) : (
              <p className="inspector-muted">{t('shell.diag.notRun')}</p>
            )}
          </section>

          <section className="diag-section" aria-label={t('shell.diag.conflicts')}>
            <h2 className="diag-section-title">{t('shell.diag.fsConflicts')} ({diagnostics.conflicts.length})</h2>
            {diagnostics.conflicts.length === 0 ? (
              <p className="inspector-muted">{t('shell.diag.noConflicts')}</p>
            ) : (
              <ul className="diag-list">
                {diagnostics.conflicts.map(conflict => (
                  <ConflictRow key={conflict.id} conflict={conflict} readOnly={readOnly} onResolve={onResolveConflict} />
                ))}
              </ul>
            )}
          </section>

          <section className="diag-section" aria-label={t('shell.diag.attention')}>
            <h2 className="diag-section-title">{t('shell.diag.attention')} ({diagnostics.attentionOps.length})</h2>
            {duplicateOps.length > 0 && (
              <div className="diag-bulk-bar" data-testid="diag-duplicate-bulk-bar">
                <button
                  type="button"
                  className="btn-mini btn-mini-danger"
                  data-testid="diag-cancel-all-duplicates"
                  disabled={readOnly || bulkDupBusy || busy}
                  onClick={() => {
                    if (readOnly || bulkDupBusy) return
                    setConfirmCopyAll(false)
                    setBulkDupBusy(true)
                    void cancelAllDuplicateAttentionOps(duplicateOps.map(op => op.opId))
                      .finally(() => setBulkDupBusy(false))
                  }}
                >
                  {t('shell.diag.cancelAllDuplicates', { count: duplicateOps.length })}
                </button>
                {confirmCopyAll ? (
                  <>
                    <span className="inspector-muted">
                      {t('shell.diag.importAllCopiesConfirm', { count: duplicateOps.length })}
                    </span>
                    <button
                      type="button"
                      className="btn-mini"
                      disabled={bulkDupBusy}
                      onClick={() => setConfirmCopyAll(false)}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      className="btn-mini btn-mini-accent"
                      data-testid="diag-import-all-copies-confirm"
                      disabled={readOnly || bulkDupBusy || busy}
                      onClick={() => {
                        if (readOnly || bulkDupBusy) return
                        setConfirmCopyAll(false)
                        setBulkDupBusy(true)
                        void importAllDuplicateAttentionOpsAsCopy(duplicateOps.map(op => op.opId))
                          .finally(() => setBulkDupBusy(false))
                      }}
                    >
                      {t('shell.diag.importAllCopiesApply')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn-mini btn-mini-accent"
                    data-testid="diag-import-all-copies"
                    disabled={readOnly || bulkDupBusy || busy}
                    onClick={() => setConfirmCopyAll(true)}
                  >
                    {t('shell.diag.importAllCopies', { count: duplicateOps.length })}
                  </button>
                )}
              </div>
            )}
            {diagnostics.attentionOps.length === 0 ? (
              <p className="inspector-muted">{t('shell.diag.noAttention')}</p>
            ) : (
              <ul className="diag-list">
                {diagnostics.attentionOps.map(op => (
                  <AttentionOpRow
                    key={op.opId}
                    op={op}
                    readOnly={readOnly}
                    onRetry={onRetryAttentionOp}
                    onCancel={onCancelAttentionOp}
                    onOpenDuplicates={onOpenDuplicates}
                    onPurgeAction={onResolvePurgeAttention}
                  />
                ))}
              </ul>
            )}
          </section>

          <section className="diag-section" aria-label={t('shell.diag.returned')}>
            <h2 className="diag-section-title">{t('shell.diag.returned')} ({diagnostics.returnedTrash.length})</h2>
            {diagnostics.returnedTrash.length === 0 ? (
              <p className="inspector-muted">{t('shell.diag.noPending')}</p>
            ) : (
              <ul className="diag-list">
                {diagnostics.returnedTrash.map(item => (
                  <li key={item.opId} className="diag-list-item">
                    <div className="diag-item-main">
                      <strong>{item.fileName}</strong>
                      <span className="inspector-muted mono-break">{item.originalRelPath}</span>
                    </div>
                    <div className="diag-item-actions">
                      <button
                        type="button"
                        className="btn-mini btn-mini-accent"
                        disabled={readOnly}
                        onClick={() => onRestoreReturnedTrash(item.opId)}
                      >
                        {t('shell.diag.restoreSafe')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="diag-section" aria-label={t('shell.diag.snapshots')}>
            <div className="inspector-row-between">
              <h2 className="diag-section-title">{t('shell.diag.dbSnapshots')} ({diagnostics.snapshots.length})</h2>
              <button
                type="button"
                className="btn-mini btn-mini-accent"
                data-testid="diag-create-snapshot"
                disabled={readOnly}
                onClick={onCreateSnapshot}
              >
                {t('shell.diag.create')}
              </button>
            </div>
            <p className="inspector-muted">
              {t('shell.diag.snapshotHint')}
            </p>
            {diagnostics.snapshots.length === 0 ? (
              <p className="inspector-muted">{t('shell.diag.noSnapshots')}</p>
            ) : (
              <ul className="diag-list">
                {diagnostics.snapshots.map(snap => (
                  <li key={snap.id} className="diag-list-item">
                    <div className="diag-item-main">
                      <strong className="mono-break">{snap.fileName}</strong>
                      <span className="inspector-muted">
                        {snap.kind} · {formatDate(snap.createdAt, locale)} · {formatBytes(snap.sizeBytes)} ·{' '}
                        {snap.verified ? t('shell.diag.verified') : t('shell.diag.incompatible')}
                      </span>
                    </div>
                    {activeVaultEntryId && (
                      <div className="diag-item-actions">
                        <button
                          type="button"
                          className="btn-mini"
                          disabled={!snap.verified}
                          onClick={() => onOpenReadOnlySnapshot(activeVaultEntryId, snap.fileName)}
                        >
                          {t('recovery.openReadOnly')}
                        </button>
                        <button
                          type="button"
                          className="btn-mini"
                          disabled={!snap.verified}
                          onClick={() => onRestoreSnapshot(activeVaultEntryId, snap.fileName)}
                        >
                          {t('recovery.restoreCopy')}
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="diag-section" aria-label={t('shell.diag.maintenance')}>
            <h2 className="diag-section-title">{t('shell.diag.maintenance')}</h2>
            <div className="diag-btn-row">
              <button
                type="button"
                className="btn"
                disabled={readOnly}
                onClick={() => onRunMaintenance({ rebuildFts: true })}
              >
                {t('shell.diag.rebuild')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={readOnly}
                onClick={() => onRunMaintenance({ vacuum: true })}
              >
                VACUUM
              </button>
              <button
                type="button"
                className="btn"
                disabled={readOnly || regenerating}
                onClick={onRegenerateThumbnails}
              >
                {regenerating ? t('header.regenThumbsBusy') : t('header.regenThumbs')}
              </button>
              <button type="button" className="btn" onClick={onExportJson}>
                {t('header.exportJson')}
              </button>
              <button
                type="button"
                className="btn"
                data-testid="diag-export-os-folders"
                onClick={onExportOsFolders}
              >
                {t('shell.exportOs.button')}
              </button>
            </div>
          </section>
        </div>
      )}

      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
    </ModalFrame>
  )
}
