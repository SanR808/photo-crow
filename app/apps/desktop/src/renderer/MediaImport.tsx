import { useEffect, useRef, useState } from 'react'
import type { ClipStatus, MediaProgress } from '@photo-crow/shared-types'
import type { MessageKey } from './i18n'
import { useI18n } from './preferences-store'

type Row = { url: string; opId: string; message: MessageKey; done?: boolean; failed?: boolean }

const links = (text: string) => new Set(text.split(/\r?\n/).map(url => url.trim()).filter(Boolean))

export function mediaRows(text: string): Row[] {
  return Array.from(links(text), url => ({ url, opId: crypto.randomUUID(), message: 'mediaImport.waiting' }))
}

function mediaError(error: unknown, explain: (error: unknown) => MessageKey): MessageKey {
  const code = String(error)
  if (code.includes('TOOL_MISSING')) return 'mediaTool.missing'
  if (code.includes('TOOL_HASH')) return 'mediaTool.hash'
  if (code.includes('TOOL_BUSY')) return 'mediaTool.busy'
  if (code.includes('TOOL_MANIFEST')) return 'mediaTool.manifest'
  if (code.includes('TOOL_FAILED')) return 'mediaTool.failed'
  if (code.includes('MEDIA_UNAVAILABLE')) return 'mediaImport.unavailable'
  return explain(error)
}

export async function runMediaBatch(
  batch: Row[], signal: AbortSignal, download: (row: Row) => Promise<ClipStatus>,
  changed: (rows: Row[]) => void, explain: (error: unknown) => MessageKey,
) {
  const rows = batch.map(row => row.done ? row : { ...row, failed: false, message: 'mediaImport.waiting' as const })
  changed(rows.slice())
  for (const [index, row] of rows.entries()) {
    if (row.done) continue
    if (signal.aborted) {
      rows[index] = { ...row, failed: true, message: 'mediaUi.capture.cancelled' }
      continue
    }
    try {
      const { outcome } = await download(row)
      if (outcome === 'failed' || outcome === 'cancelled') {
        // The writer recorded this failure. A deliberate retry is a new operation.
        rows[index] = { ...row, opId: crypto.randomUUID(), failed: true,
          message: outcome === 'cancelled' ? 'mediaUi.capture.cancelled' : 'mediaUi.capture.importError' }
      } else if (outcome === 'unknown' || outcome === 'pending') {
        rows[index] = { ...row, failed: true, message: 'mediaUi.capture.error' }
      } else {
        rows[index] = { ...row, done: true, message: outcome === 'attention' ? 'mediaImport.review'
          : outcome === 'imported' ? 'mediaImport.saved' : 'mediaImport.existing' }
      }
    } catch (error) {
      // Reuse opId on transport errors. A previous write may already have committed.
      rows[index] = { ...row, failed: true, message: mediaError(error, explain) }
    }
    changed(rows.slice())
  }
  if (signal.aborted) changed(rows)
}

export function MediaImport({ active, initialUrl, sessionId, vaultName, busy, run, explain, onSettings }: {
  active: boolean; initialUrl: string; sessionId: string; vaultName: string; busy: boolean
  run: (work: () => Promise<void>) => Promise<void>
  explain: (error: unknown) => MessageKey
  onSettings: () => void
}) {
  const { t, formatBytes } = useI18n()
  const [draft, setDraft] = useState<string>()
  const [rows, setRows] = useState<Row[]>([])
  const [progress, setProgress] = useState<MediaProgress & { opId: string }>()
  const [stopping, setStopping] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  if (!active) return null

  const text = draft ?? initialUrl
  const overLimit = !rows.length && links(text).size > 100
  const retry = rows.some(row => row.failed)
  async function start() {
    if (controller.current || overLimit || !text.trim() || (rows.length && !retry)) return
    const api = window.photoCrow
    controller.current = new AbortController()
    const { signal } = controller.current
    const batch = rows.length ? rows : mediaRows(text)
    setDraft(batch.map(row => row.url).join('\n'))
    try {
      await runMediaBatch(batch, signal, async ({ url, opId }) => {
        setProgress({ opId, phase: 'waiting', bytes: 0 })
        const cancel = () => { void api.cancelMedia(sessionId, opId).catch(() => {}) }
        signal.addEventListener('abort', cancel, { once: true })
        let finished = false
        const poll = async () => {
          try {
            const next = await api.mediaProgress(sessionId, opId)
            if (!finished) setProgress({ ...next, opId })
          } catch { /* The download reply carries the authoritative result. */ }
        }
        const timer = window.setInterval(poll, 300)
        try {
          return await api.downloadMedia(url, sessionId, opId)
        } finally {
          finished = true
          window.clearInterval(timer)
          signal.removeEventListener('abort', cancel)
        }
      }, setRows, explain)
    } finally {
      setProgress(undefined)
      setStopping(false)
      controller.current = null
    }
  }

  return <form className="capture-body" onSubmit={e => { e.preventDefault(); void run(start) }}>
    <label htmlFor="capture-media">{t('mediaImport.label')}</label>
    <textarea className="modal-input" id="capture-media" rows={3} spellCheck={false} autoComplete="off"
      value={text} disabled={busy} readOnly={!!rows.length} onChange={e => setDraft(e.target.value)} />
    <p className="modal-text">{t('mediaImport.hint', { vault: vaultName })}</p>
    {overLimit && <p role="alert" className="status-err">{t('mediaImport.limit')}</p>}
    {rows.length > 0 && <ol className="media-results" aria-live="polite">
      {rows.map(row => <li key={row.opId} className={row.failed ? 'status-err' : row.done ? 'status-ok' : undefined}>
        {progress?.opId === row.opId && progress.phase !== 'waiting'
          ? t(progress.phase === 'importing' ? 'mediaImport.importing' : 'common.loading') : t(row.message)}
      </li>)}
    </ol>}
    {progress && <>
      <div role="status">{t('mediaImport.item', { index: rows.findIndex(row => row.opId === progress.opId) + 1, count: rows.length })}
        {' '}{progress.phase === 'downloading' ? t('mediaImport.progress', { bytes: formatBytes(progress.bytes) })
          : t(progress.phase === 'importing' ? 'mediaImport.importing' : 'mediaImport.waiting')}
      </div>
      <progress aria-label={t('capture.tabMedia')} value={progress.total ? progress.bytes : undefined}
        max={progress.total || 1} />
    </>}
    <div className="modal-actions">
      {busy ? <button className="btn" type="button" disabled={stopping}
        onClick={() => { setStopping(true); controller.current?.abort() }}>
        {t(stopping ? 'mediaImport.stopping' : 'mediaImport.cancel')}
      </button> : <>
        <button className="btn" type="button" onClick={onSettings}>{t('mediaTool.settings')}</button>
        {!!rows.length && <button className="btn" type="button"
          onClick={() => { setRows([]); setDraft('') }}>{t('mediaImport.new')}</button>}
        {(!rows.length || retry) && <button className="btn btn-primary" type="submit" disabled={overLimit || !text.trim()}>
          {t(retry ? 'mediaImport.retry' : 'mediaImport.start')}
        </button>}
      </>}
    </div>
  </form>
}
