import { useEffect, useRef, useState } from 'react'
import { getT, useI18n, getLocale } from './preferences-store'
import type { ImportBatchItemDetail, ImportBatchResult, ImportBatchSummary } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'

type ImportHistoryViewProps = {
  lastResult: ImportBatchResult | null
  onDuplicates: () => void
  batches: ImportBatchSummary[]
  selectedBatchId: string | null
  items: ImportBatchItemDetail[]
  readOnly: boolean
  onClose: () => void
  onSelectBatch: (batchId: string) => void
  onOpenBatchInGrid: (batchId: string) => void
  onRetryOp: (opId: string) => Promise<void>
  onCancelOp: (opId: string) => void
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString(getLocale(), {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function sourceLabel(batch: ImportBatchSummary): string {
  const t = getT()
  if (batch.sourceKind === 'clipboard') return t('mediaUi.history.clipboard')
  if (batch.sourceKind === 'clip') return t('mediaUi.history.url')
  if (batch.sourceKind === 'adopt' || batch.kind === 'adopt') return t('mediaUi.history.adopt')
  return t('header.importFiles')
}

const errors = new Map(Object.entries({
  CORRUPT_IMAGE: 'mediaUi.history.corrupt',
  UNSUPPORTED_FORMAT: 'mediaUi.history.unsupported',
  IMAGE_TOO_LARGE: 'mediaUi.history.tooLarge',
  ENOENT: 'mediaUi.history.missing',
  EACCES: 'mediaUi.history.access',
  EPERM: 'mediaUi.history.denied',
  ENOSPC: 'mediaUi.history.full',
  STAGE_FAILED: 'mediaUi.history.stage',
  SOURCE_CHANGED: 'mediaUi.history.changed',
  SOURCE_INSIDE_VAULT: 'mediaUi.history.inside',
  DUPLICATE_SHA256: 'mediaUi.history.duplicate',
  RESTORED_REQUIRES_REVIEW: 'mediaUi.history.review',
  STAGING_CHANGED: 'mediaUi.history.staged',
  DESTINATION_CHANGED: 'mediaUi.history.destination',
  RESERVATION_CONFLICT: 'mediaUi.history.conflict',
  PASTE_INTERRUPTED: 'mediaUi.history.paste',
  CLIP_INTERRUPTED: 'mediaUi.history.clip',
  TREE_INTERRUPTED: 'mediaUi.history.scan',
} as const))

function needsReview(item: ImportBatchItemDetail) {
  return item.state === 'failed' || item.state === 'attention' || (item.state === 'cancelled' && item.outcome === 'cancelled')
}

function describeItem(item: ImportBatchItemDetail) {
  const t = getT()
  if (needsReview(item)) {
    const message = errors.get(item.errorCode ?? '')
    return message ? t(message) : (item.state !== 'cancelled'
      ? t('mediaUi.history.attention') : t('mediaUi.history.cancelled'))
  }
  switch (item.outcome) {
    case 'adopted': return t('mediaUi.history.adopted')
    case 'merged': return t('mediaUi.history.merged')
    case 'source_added': return t('mediaUi.history.source')
    case 'opened': return t('mediaUi.history.opened')
    case 'skipped': return t('mediaUi.history.skipped')
    case 'imported': return t('mediaUi.history.imported')
    default: return t('mediaUi.history.processing')
  }
}

function ScanReport({ scan }: { scan: NonNullable<ImportBatchResult['scan']> }) {
  const { t } = useI18n()
  const { nestedVaults, unreadable, skippedLinks, unsupported } = scan
  if (!nestedVaults.length && !unreadable.length && !skippedLinks && !unsupported) return null
  return (
    <details className="scan-report" open={nestedVaults.length + unreadable.length > 0}>
      <summary>{t('mediaUi.history.report')}</summary>
      {nestedVaults.length > 0 && <p>{t('mediaUi.history.nested')} {nestedVaults.join(', ')}</p>}
      {unreadable.length > 0 && <p>{t('mediaUi.history.unreadable')} {unreadable.join(', ')}</p>}
      <p>{t('mediaUi.history.outside', { skippedLinks, unsupported })}</p>
    </details>
  )
}

const pageSize = 50

export function ImportHistoryView({
  lastResult,
  onDuplicates,
  batches,
  selectedBatchId,
  items,
  readOnly,
  onClose,
  onSelectBatch,
  onOpenBatchInGrid,
  onRetryOp,
  onCancelOp,
}: ImportHistoryViewProps) {
  const { t } = useI18n()
  const selectedBatch = batches.find(b => b.batchId === selectedBatchId) ?? null
  const [problemsOnly, setProblemsOnly] = useState(false)
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  useEffect(() => { setPage(0); setProblemsOnly(false) }, [selectedBatchId])
  const problems = items.filter(needsReview)
  const visible = problemsOnly ? problems : items
  const pages = Math.ceil(visible.length / pageSize)
  const current = Math.min(page, Math.max(0, pages - 1))
  const retryable = items.filter(item => item.canRetry)

  async function retry(list: ImportBatchItemDetail[]) {
    if (busy || readOnly) return
    setBusy(true)
    try {
      for (const item of list) {
        if (!active.current) break
        await onRetryOp(item.opId)
      }
    } finally {
      if (active.current) setBusy(false)
    }
  }

  return (
    <ModalFrame
      title={t('sidebar.importHistory')}
      titleId="import-history-title"
      testId="import-history-modal"
      wide
      onClose={onClose}
    >
      {problems.length > 0 && <p className="modal-text">{t('ux.history')}</p>}
      {lastResult?.scan && <ScanReport scan={lastResult.scan} />}
      {batches.length === 0 ? (
        <p className="modal-text">{t('mediaUi.history.empty')}</p>
      ) : (
        <div className="history-layout">
          <ul className="history-batch-list" aria-label={t('mediaUi.history.batches')}>
            {batches.map(batch => {
              const active = batch.batchId === selectedBatchId
              return (
                <li key={batch.batchId}>
                  <button
                    type="button"
                    className={active ? 'history-batch-btn history-batch-btn-active' : 'history-batch-btn'}
                    disabled={busy}
                    onClick={() => onSelectBatch(batch.batchId)}
                  >
                    <div className="history-batch-top">
                      <strong>{sourceLabel(batch)}</strong>
                      <span className="inspector-muted">{formatDate(batch.createdAt)}</span>
                    </div>
                    <div className="history-batch-stats">
                      <span>{t('mediaUi.history.importCount')} {batch.imported}</span>
                      {!!batch.merged && <span>{t('mediaUi.history.mergeCount')} {batch.merged}</span>}
                      {!!batch.sourceAdded && <span>{t('mediaUi.history.sourceCount')} {batch.sourceAdded}</span>}
                      {batch.adopted > 0 && <span>{t('mediaUi.history.adoptCount', { count: batch.adopted })}</span>}
                      <span>{t('mediaUi.history.skipCount')} {batch.skipped}</span>
                      {batch.failed > 0 && <span className="status-err">{t('mediaUi.history.errors')} {batch.failed}</span>}
                      {batch.attention > 0 && <span className="status-warn">{t('mediaUi.history.alerts')} {batch.attention}</span>}
                    </div>
                    <div className="inspector-muted">
                      {t('mediaUi.history.survivors', { survivingAssetCount: batch.survivingAssetCount, total: batch.total })}
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>

          <div className="history-detail">
            {selectedBatch ? (
              <>
                <div className="history-detail-header">
                  <div>
                    <strong>{sourceLabel(selectedBatch)}</strong>
                    <div className="inspector-muted">{formatDate(selectedBatch.createdAt)}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || selectedBatch.survivingAssetCount === 0}
                    onClick={() => onOpenBatchInGrid(selectedBatch.batchId)}
                  >
                    {t('mediaUi.history.show')}
                  </button>
                </div>

                <div className="history-controls">
                  <label>
                    <input type="checkbox" checked={problemsOnly}
                      onChange={e => { setPage(0); setProblemsOnly(e.target.checked) }} />
                    {t('mediaUi.history.problems', { count: problems.length })}
                  </label>
                  {retryable.length > 0 && (
                    <button type="button" className="btn-mini" disabled={readOnly || busy}
                      title={t('mediaUi.history.retryHint')}
                      onClick={() => void retry(retryable)}>{t('mediaUi.history.retry', { count: retryable.length })}</button>
                  )}
                  {items.some(item => item.state === 'attention' && item.errorCode === 'DUPLICATE_SHA256') &&
                    <button type="button" className="btn-mini" disabled={busy} onClick={onDuplicates}>{t('capture.tabDuplicates')}</button>}
                </div>
                {items.length === 0 ? (
                  <p className="modal-text">{t('mediaUi.history.loading')}</p>
                ) : visible.length === 0 ? (
                  <p className="modal-text">{t('mediaUi.history.noProblems')}</p>
                ) : (
                  <ul className="history-item-list" key={selectedBatch.batchId + current + problemsOnly} aria-label={t('mediaUi.history.items')}>
                    {visible.slice(current * pageSize, (current + 1) * pageSize).map(item => (
                      <li key={item.opId} className="history-item-row">
                        <div className="history-item-info">
                          <span className="history-item-name" title={[...(item.treePath ?? []),item.fileName].join('/')}>
                            {item.treePath && <span className="inspector-muted">{item.treePath.join(' / ')} / </span>}
                            {item.fileName}
                          </span>
                          {item.missingTarget && (
                            <span className="inspector-muted mono-break">
                              {t('mediaUi.history.noFolder')}
                              {item.inInbox && t('mediaUi.history.inbox')}
                              {item.state === 'attention' && item.errorCode === 'DUPLICATE_SHA256' && t('mediaUi.history.copyInbox')}
                              {item.missingTarget.sourceBranch.length > 0 && (
                                <> {t('mediaUi.capture.branch')} <bdi>{item.missingTarget.sourceBranch.join(' / ')}</bdi></>
                              )}
                            </span>
                          )}
                          <span className={item.state === 'failed' || (item.state === 'cancelled' && item.errorCode) ? 'status-err' : needsReview(item) ? 'status-warn' : 'inspector-muted'} title={item.errorCode ?? undefined}>
                            {describeItem(item)}
                          </span>
                        </div>
                        {(item.canRetry || item.canCancel) && (
                          <div className="history-item-actions">
                            {item.canRetry && (
                              <button
                                type="button"
                                className="btn-mini btn-mini-accent"
                                disabled={readOnly || busy}
                                onClick={() => void retry([item])}
                              >
                                {t('common.retry')}
                              </button>
                            )}
                            {item.canCancel && (
                              <button
                                type="button"
                                className="btn-mini btn-mini-danger"
                                disabled={readOnly || busy}
                                onClick={() => onCancelOp(item.opId)}
                              >
                                {t('mediaUi.history.cancel')}
                              </button>
                            )}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {pages > 1 && (
                  <div className="history-controls">
                    <button className="btn-mini" disabled={!current} onClick={() => setPage(current - 1)}>{t('filter.back')}</button>
                    <span>{t('mediaUi.history.page', { page: current + 1, pages })}</span>
                    <button className="btn-mini" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>{t('mediaUi.history.next')}</button>
                  </div>
                )}
              </>
            ) : (
              <p className="modal-text">{t('mediaUi.history.select')}</p>
            )}
          </div>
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
