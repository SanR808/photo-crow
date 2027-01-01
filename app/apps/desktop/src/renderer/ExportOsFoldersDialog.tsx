import { useEffect, useState } from 'react'
import type { OsFolderExportMultiMode, OsFolderExportResult } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { useI18n } from './preferences-store'
import { useAppStore } from './store'
import { errorMessageFromCode } from './store/model'

export function ExportOsFoldersDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const progress = useAppStore(s => s.osExportProgress)
  const [multiFolderMode, setMultiFolderMode] = useState<OsFolderExportMultiMode>('first')
  const [running, setRunning] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [result, setResult] = useState<OsFolderExportResult | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)

  useEffect(() => {
    useAppStore.setState({ osExportProgress: null })
    return () => {
      useAppStore.setState({ osExportProgress: null })
    }
  }, [])

  const startExport = async () => {
    if (running) return
    setRunning(true)
    setCancelling(false)
    setResult(null)
    setErrorText(null)
    useAppStore.setState({ osExportProgress: null })
    try {
      const res = await window.photoCrow.exportLibraryToOsFolders({ multiFolderMode })
      if (res) setResult(res)
    } catch (error) {
      setErrorText(t(errorMessageFromCode(error, 'shell.exportOs.failed')))
    } finally {
      setRunning(false)
      setCancelling(false)
    }
  }

  const cancelExport = () => {
    if (!running || cancelling) return
    setCancelling(true)
    void window.photoCrow.cancelOsFolderExport().catch(() => { /* best effort */ })
  }

  const pct = progress && progress.total > 0
    ? Math.min(100, Math.round((progress.done / progress.total) * 100))
    : 0

  return (
    <ModalFrame
      title={t('shell.exportOs.title')}
      titleId="export-os-folders-title"
      testId="export-os-folders-modal"
      wide
      onClose={running ? () => {} : onClose}
    >
      <p className="modal-text">{t('shell.exportOs.desc')}</p>

      <fieldset className="export-os-options" disabled={running}>
        <legend className="export-os-legend">{t('shell.exportOs.multiLabel')}</legend>
        <label className="export-os-radio">
          <input
            type="radio"
            name="export-os-multi"
            value="first"
            data-testid="export-os-mode-first"
            checked={multiFolderMode === 'first'}
            onChange={() => setMultiFolderMode('first')}
          />
          <span>
            <strong>{t('shell.exportOs.modeFirst')}</strong>
            <span className="inspector-muted">{t('shell.exportOs.modeFirstHint')}</span>
          </span>
        </label>
        <label className="export-os-radio">
          <input
            type="radio"
            name="export-os-multi"
            value="all"
            data-testid="export-os-mode-all"
            checked={multiFolderMode === 'all'}
            onChange={() => setMultiFolderMode('all')}
          />
          <span>
            <strong>{t('shell.exportOs.modeAll')}</strong>
            <span className="inspector-muted">{t('shell.exportOs.modeAllHint')}</span>
          </span>
        </label>
      </fieldset>

      <p className="inspector-muted">{t('shell.exportOs.safetyHint')}</p>

      {running && (
        <div className="export-os-progress" data-testid="export-os-progress" role="status" aria-live="polite">
          <div className="export-os-bar" aria-hidden="true">
            <div className="export-os-bar-fill" style={{ width: `${pct}%` }} />
          </div>
          <div className="export-os-progress-text">
            {progress && progress.total > 0
              ? t('shell.exportOs.progress', {
                  done: progress.done,
                  total: progress.total,
                  copied: progress.copied,
                  errors: progress.errors,
                })
              : t('shell.exportOs.scanning')}
          </div>
        </div>
      )}

      {errorText && (
        <p className="inline-alert inline-alert-err" data-testid="export-os-error" role="alert">
          {errorText}
        </p>
      )}

      {result && (
        <div className="export-os-report" data-testid="export-os-report" role="status">
          <strong>
            {result.cancelled ? t('shell.exportOs.cancelled') : t('shell.exportOs.done')}
          </strong>
          <div className="export-os-summary">
            {t('shell.exportOs.summary', {
              files: result.exportedFiles,
              folders: result.foldersCreated,
              unfoldered: result.unfolderedFiles,
              missing: result.missingCount,
              errors: result.errorCount,
            })}
          </div>
          {result.missingItems.length > 0 && (
            <div className="export-os-list">
              <div className="inspector-muted">
                {t('shell.exportOs.missingList', { count: result.missingItems.length })}
              </div>
              <ul>
                {result.missingItems.slice(0, 20).map(item => (
                  <li key={item.id} className="mono-break">{item.fileName} ({item.relPath})</li>
                ))}
              </ul>
            </div>
          )}
          {result.errors.length > 0 && (
            <div className="export-os-list">
              <div className="status-err">
                {t('shell.exportOs.errorList', { count: result.errors.length })}
              </div>
              <ul>
                {result.errors.slice(0, 20).map((item, idx) => (
                  <li key={`${item.id}-${idx}`} className="mono-break">{item.fileName}: {item.reason}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="modal-actions">
        {running ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="export-os-cancel"
            disabled={cancelling}
            onClick={cancelExport}
          >
            {cancelling ? t('shell.exportOs.cancelling') : t('common.cancel')}
          </button>
        ) : (
          <>
            <button type="button" className="btn" onClick={onClose}>
              {t('common.close')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="export-os-start"
              onClick={() => void startExport()}
            >
              {t('shell.exportOs.start')}
            </button>
          </>
        )}
      </div>
    </ModalFrame>
  )
}
