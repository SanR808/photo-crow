import { useState } from 'react'
import type { EaglePreview, ImportBatchResult, VaultSnapshot } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { useI18n } from './preferences-store'
import { errorBanner, useAppStore, type ActiveDialog } from './store'
import './eagle.css'

const store = useAppStore.getState
type EagleDialogState = Extract<ActiveDialog, { type: 'eagle' }>

export async function startEagle() {
  const { snapshot, importing, purging, session } = store()
  if (!snapshot || session !== 'ready' || snapshot.readOnly || importing || purging) return
  const scanning = { type: 'eagle' } as const
  useAppStore.setState({ activeDialog: scanning, importing: true, importProgress: null, ...errorBanner(null) })
  try {
    const preview = await window.photoCrow.previewEagle(snapshot.sessionId)
    if (store().activeDialog === scanning) store().setDialog(preview ? { type: 'eagle', preview } : null)
  } catch {
    if (store().activeDialog === scanning) store().setDialog({ type: 'eagle', invalid: true })
  } finally {
    if (store().snapshot?.sessionId === snapshot.sessionId) {
      useAppStore.setState({ importing: false, importProgress: null })
    }
  }
}

function report(preview: EaglePreview, result: ImportBatchResult) {
  let duplicates = 0
  let skipped = preview.deleted + preview.unsupported
  let errors = preview.broken
  for (const item of result.items) {
    if (item.errorCode === 'DUPLICATE_SHA256') duplicates++
    else if (item.outcome === 'skipped') skipped++
    else if (item.outcome !== 'imported') errors++
  }
  return {
    imported: result.imported, duplicates, skipped, errors,
    ...(result.cancelled && { remaining: Math.max(0, preview.ready - result.total) }),
    ...(preview.smartFolders > 0 && { smartFolders: preview.smartFolders }),
  }
}

type CountKey = keyof EaglePreview | keyof ReturnType<typeof report>

export function EagleDialog({ snapshot, dialog, onClose }: {
  snapshot: VaultSnapshot; dialog: EagleDialogState; onClose: () => void
}) {
  const { t, locale } = useI18n()
  const { preview, invalid } = dialog
  const { sessionId } = snapshot
  const progress = useAppStore(s => s.importProgress)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [failed, setFailed] = useState(false)
  const [result, setResult] = useState<ImportBatchResult>()
  const scanning = !preview && !invalid
  const current = () => store().snapshot?.sessionId === sessionId

  async function confirm() {
    if (!current() || !preview || store().importing || store().purging) return
    setBusy(true)
    useAppStore.setState({ importing: true, importProgress: null })
    try {
      const batch = await window.photoCrow.importEagle(sessionId, preview.token)
      if (!current()) return
      useAppStore.setState({ lastImportResult: batch })
      setResult(batch)
    } catch {
      setFailed(true)
    } finally {
      if (current()) {
        useAppStore.setState({ importing: false, importProgress: null })
        setBusy(false)
        // The writer may already have committed files when the user stops.
        await Promise.allSettled([store().refreshCurrentQuery({ preserveLoadedRange: true }),
          store().refreshTaxonomy(), store().refreshSnapshotStatus()])
      }
    }
  }

  function dismiss() {
    if (!result && !invalid && !failed) {
      setStopping(true)
      void window.photoCrow.cancelEagle(sessionId).catch(() => setStopping(false))
    }
    if (!busy) onClose()
  }

  const counts = preview && (result ? report(preview, result) : {
    ready: preview.ready, total: preview.total, folders: preview.folders, tags: preview.tags,
    deleted: preview.deleted, unsupported: preview.unsupported, broken: preview.broken, smartFolders: preview.smartFolders,
  })
  const done = Boolean(result || invalid || failed)
  const status = scanning ? t('status.scanning') : t('status.importing', {
    done: progress?.done ?? 0, total: preview?.ready ?? 0,
  })
  return (
    <ModalFrame title={t('eagle.title')} titleId="eagle-title" testId="eagle-dialog" locked={busy} onClose={dismiss}>
      {invalid || failed ? <p role="alert" className="modal-text">{t(invalid ? 'eagle.invalid' : 'eagle.failed')}</p>
        : scanning || busy ? <>
          <p role="status">{stopping ? t('mediaImport.stopping') : status}</p>
          <progress className="eagle-progress" aria-label={status} value={scanning ? undefined : progress?.done ?? 0}
            max={preview?.ready || 1} />
          {busy && <p className="modal-text">{t('eagle.stopHint')}</p>}
        </> : counts && <>
          <p className="modal-text" role="status">{result
            ? t(result.cancelled ? 'eagle.stopped' : 'eagle.complete')
            : t('eagle.hint', { vault: snapshot.vaultName })}</p>
          <dl className="eagle-counts" data-testid={result ? 'eagle-result' : 'eagle-preview'}>
            {Object.entries(counts).map(([key, count]) => (
              <div key={key}>
                <dt>{t(`eagle.${key as CountKey}`)}</dt>
                <dd data-testid={`eagle-${key}`}>{count.toLocaleString(locale)}</dd>
              </div>
            ))}
          </dl>
        </>}
      <div className="modal-actions">
        <button className="btn" data-testid={done ? 'eagle-close' : 'eagle-cancel'}
          disabled={busy && stopping} onClick={dismiss}>{t(done ? 'common.close' : 'common.cancel')}</button>
        {preview && !busy && !done && <button className="btn btn-primary" data-testid="eagle-confirm"
          disabled={!preview.ready && !preview.folders} onClick={() => void confirm()}>{t('eagle.confirm')}</button>}
      </div>
    </ModalFrame>
  )
}
