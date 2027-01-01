import { useEffect, useRef, useState } from 'react'
import { useI18n } from './preferences-store'
import type { MessageKey } from './i18n'
import type { ClipStatus, DuplicateChoice, DuplicateItem, DuplicateRule, VaultSnapshot } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { MediaImport } from './MediaImport'
import { startEagle } from './EagleDialog'
import { ExactMerge, type ExactTarget } from './ExactMerge'
import {
  applyPreviewOutcome,
  explainDuplicatePreviewReason,
  formatDimensions,
  formatDuplicateBytes,
  formatDuplicateQueueLabel,
  getDuplicateActionGuides,
  getExistingPreviewDescriptor,
  getIncomingPreviewDescriptor,
  readPreviewStatus,
  type PreviewSlotState,
} from './duplicate-compare'
import { noticeBanner, useAppStore, type ActiveDialog } from './store'
import './capture.css'

type Capture = Extract<ActiveDialog, { type: 'capture' }>
const tabIds = ['url', 'media', 'duplicates'] as const
const tabLabels = { url: 'capture.tabUrl', media: 'capture.tabMedia', duplicates: 'capture.tabDuplicates' } as const

export function clearDuplicateNotice() {
  useAppStore.setState({ ...noticeBanner(null), noticeAction: null, lastImportResult: null })
}

function explain(error: unknown): MessageKey {
  const code = String(error)
  if (code.includes('FILE_UNAVAILABLE')) return 'mediaUi.capture.missing'
  if (code.includes('CONFLICT_STALE')) return 'mediaUi.capture.stale'
  if (code.includes('ADDRESS_DENIED')) return 'mediaUi.capture.denied'
  if (code.includes('DOWNLOAD_LIMIT')) return 'mediaUi.capture.limit'
  if (code.includes('DOWNLOAD_CANCELLED')) return 'mediaUi.capture.cancelled'
  if (code.includes('DOWNLOAD_BUSY')) return 'mediaUi.capture.busy'
  if (code.includes('DOWNLOAD_TIMEOUT')) return 'mediaUi.capture.timeout'
  if (code.includes('INVALID_REQUEST')) return 'mediaUi.capture.invalid'
  if (code.includes('DOWNLOAD_FAILED')) return 'mediaUi.capture.downloadError'
  return 'mediaUi.capture.error'
}

function previewReasonForStatus(status: number, header: string | null): string {
  if (header) return explainDuplicatePreviewReason(header)
  if (status === 403) return explainDuplicatePreviewReason('STALE')
  if (status === 404) return explainDuplicatePreviewReason('FILE_UNAVAILABLE')
  if (status === 422) return explainDuplicatePreviewReason('DECODE_FAILED')
  if (status === 415) return explainDuplicatePreviewReason('UNSUPPORTED_FORMAT')
  return explainDuplicatePreviewReason()
}

export function CaptureDialog({ initial, snapshot, onClose, onOpen }: {
  initial: Capture; snapshot: VaultSnapshot; onClose: () => void; onOpen: (id: string) => void
}) {
  const { t } = useI18n()
  const [tab, setTab] = useState<typeof tabIds[number]>(initial.tab === 'duplicates' ? 'duplicates' : 'url')
  const [url, setUrl] = useState(initial.url ?? '')
  const [items, setItems] = useState<DuplicateItem[]>([])
  const [selected, setSelected] = useState('')
  const [editing, setEditing] = useState<ExactTarget>()
  const [rule, setRule] = useState<DuplicateRule>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<MessageKey | ''>('')
  const [message, setMessage] = useState<MessageKey | ''>('')
  const [position, setPosition] = useState(0)
  const thumbGen = useAppStore(s => s.regenerating ? null : s.thumbGen)
  const libraryBusy = useAppStore(s => s.importing || s.purging)

  const activeIndex = items.length > 0 ? (position < items.length ? position : 0) : 0
  const item = items[activeIndex]
  const matches = item?.matches ?? []
  const target = matches.length === 1 ? matches[0] : matches.find(m => m.id === selected)

  const incomingDesc = item ? getIncomingPreviewDescriptor(item, snapshot.sessionId) : null
  const existingDesc = item
    ? getExistingPreviewDescriptor(target, item.opId, snapshot.sessionId, snapshot.thumbRecipe, thumbGen)
    : null

  const activeIncomingKey = incomingDesc?.key ?? ''
  const activeExistingKey = existingDesc?.key ?? ''
  const activeIncomingKeyRef = useRef(activeIncomingKey)
  const activeExistingKeyRef = useRef(activeExistingKey)
  activeIncomingKeyRef.current = activeIncomingKey
  activeExistingKeyRef.current = activeExistingKey

  const [incomingSlot, setIncomingSlot] = useState<PreviewSlotState>({ key: '', status: 'loading' })
  const [existingSlot, setExistingSlot] = useState<PreviewSlotState>({ key: '', status: 'loading' })
  const incomingAbortRef = useRef<AbortController | null>(null)

  const api = window.photoCrow
  const store = useAppStore.getState
  const current = () => store().snapshot?.sessionId === snapshot.sessionId && store().activeDialog === initial
  const listRequest = useRef(0)

  const update = async (keepSelection = false) => {
    const request = ++listRequest.current
    const next = await api.listDuplicates()
    if (request !== listRequest.current || !current()) return
    setItems(next)
    if (!keepSelection) setSelected('')
    setPosition(p => p < next.length ? p : 0)
  }

  useEffect(() => {
    setSelected('')
  }, [item?.opId])

  useEffect(() => {
    return () => {
      incomingAbortRef.current?.abort()
      incomingAbortRef.current = null
    }
  }, [activeIncomingKey])

  useEffect(() => {
    if (snapshot.readOnly) return
    void update().catch(error => setProblem(explain(error)))
    if (tab !== 'duplicates') return
    return api.onEvent(event => {
      if (event.type === 'folders:changed' && event.sessionId === snapshot.sessionId && current()) {
        void update(true).catch(error => setProblem(explain(error)))
      }
    })
  }, [snapshot.sessionId, tab])

  useEffect(() => {
    if (tab !== 'duplicates' || snapshot.readOnly) return
    let active = true
    setRule(undefined)
    void api.getDuplicateRule(snapshot.sessionId).then(value => {
      if (active && current()) setRule(value)
    }).catch(() => {
      if (active && current()) setProblem('mediaUi.capture.ruleError')
    })
    return () => { active = false }
  }, [snapshot.sessionId, tab])

  function handleIncomingError(key: string, previewUrl: string) {
    if (activeIncomingKeyRef.current !== key) return
    setIncomingSlot(prev => applyPreviewOutcome(prev, key, activeIncomingKeyRef.current, 'error', explainDuplicatePreviewReason()))
    incomingAbortRef.current?.abort()
    const controller = new AbortController()
    incomingAbortRef.current = controller
    void fetch(previewUrl, { method: 'HEAD', signal: controller.signal })
      .then(res => {
        if (controller.signal.aborted || activeIncomingKeyRef.current !== key) return
        const refined = previewReasonForStatus(res.status, res.headers.get('X-Crow-Preview-Reason'))
        setIncomingSlot(prev => applyPreviewOutcome(prev, key, activeIncomingKeyRef.current, 'error', refined))
      })
      .catch(() => {
        // Ignore aborts and network probes; fallback error state is already set.
      })
  }

  async function run(work: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setProblem('')
    setMessage('')
    try { await work() }
    catch (error) { setProblem(explain(error)) }
    finally { setBusy(false) }
  }

  function changeRule(value: DuplicateRule) {
    if (!current() || snapshot.readOnly) return
    void run(async () => {
      const saved = await api.setDuplicateRule(snapshot.sessionId, value)
      if (current()) setRule(saved)
    })
  }

  async function download() {
    const result = await api.importUrl(url.trim(), snapshot.sessionId)
    if (!current()) return
    if (result.outcome === 'attention') {
      setTab('duplicates')
      setUrl('')
    } else if (result.outcome === 'imported') onClose()
    else setProblem('mediaUi.capture.importError')
  }

  async function resolve(action: DuplicateChoice['action']) {
    if (!item) return
    // Keep the displayed branch and the submitted operation together until the next refresh.
    listRequest.current++
    const choice = { opId: item.opId, action }
    const result = await api.resolveDuplicate(action === 'open' || action === 'add_source'
      ? { ...choice, assetId: target?.id } : choice)
    await finish(result)
  }

  async function finish(result: ClipStatus, merged = false) {
    if (!current()) return
    setEditing(undefined)
    if (result.outcome === 'attention' || result.outcome === 'failed') {
      await update()
      setProblem('mediaUi.capture.changed')
      return
    }
    clearDuplicateNotice()
    await Promise.all([store().refreshCurrentQuery(), store().refreshTaxonomy(), store().refreshSnapshotStatus()])
    if (!current()) return
    if (merged && store().activeId === result.assetId) await store().loadActiveDetail()
    if (!current()) return
    if (!merged && result.outcome === 'opened' && result.assetId) {
      const id = result.assetId
      await store().resetFilters()
      while (current() && !store().assets.some(a => a.id === id) && store().nextCursor) {
        const before = store().assets.length
        await store().loadMore()
        if (store().assets.length === before) break
      }
      if (!current()) return
      if (!store().assets.some(a => a.id === id)) throw new Error('FILE_UNAVAILABLE')
      store().selectAsset(id, 'single')
      onClose()
      onOpen(id)
      return
    }
    await update()
    if (!current()) return
    setMessage(merged ? 'mediaUi.capture.merged' :
      result.outcome === 'source_added' ? 'mediaUi.capture.sourceAdded' :
      result.outcome === 'imported' ? 'mediaUi.capture.copied' : 'mediaUi.capture.skipped')
  }

  function close() {
    if (busy && tab === 'url') void api.cancelDownload()
    onClose()
  }

  const incomingView = incomingDesc ? readPreviewStatus(incomingSlot, incomingDesc.key) : { status: 'loading' as const }
  const existingView = existingDesc ? readPreviewStatus(existingSlot, existingDesc.key) : { status: 'loading' as const }
  const actionGuides = item ? getDuplicateActionGuides(item, target) : []

  const existingStatus = target
    ? target.isTrashed
      ? { label: t('capture.statusInTrash'), tone: 'err' as const }
      : (!target.available || target.status === 'missing')
        ? { label: t('capture.statusUnavailable'), tone: 'err' as const }
        : { label: t('capture.statusInLibrary'), tone: 'ok' as const }
    : null

  return (
    <ModalFrame title={t('capture.title')} titleId="capture-title" testId="capture" onClose={close}
      locked={busy && tab !== 'url'} wide>
      <div className="capture-nav" role="group" aria-label={t('capture.title')}>
        {tabIds.map(id => <button key={id} type="button" disabled={busy || !!editing} aria-pressed={tab === id}
          onClick={() => { setTab(id); setProblem(''); setMessage('') }}>
          {t(tabLabels[id])}{id === 'duplicates' && items.length > 0 ? ' · ' + items.length : ''}
        </button>)}
      </div>
      {tab === 'url' && <form className="capture-body" onSubmit={e => { e.preventDefault(); void run(download) }}>
        <label htmlFor="capture-url">{t('capture.urlLabel')}</label>
        <input className="modal-input" id="capture-url" type="url" autoFocus autoComplete="off" required
          value={url} disabled={busy} maxLength={4096} placeholder="https://…" onChange={e => setUrl(e.target.value)} />
        <p className="modal-text">{t('capture.urlHint', { vault: snapshot.vaultName })}</p>
        <div className="modal-actions">
          {!snapshot.readOnly && <button type="button" className="btn" data-testid="btn-import-eagle"
            disabled={busy || libraryBusy} onClick={() => void startEagle()}>{t('eagle.title')}</button>}
          <button
            type="button"
            className="btn"
            data-testid="btn-capture-open-clipper-settings"
            disabled={busy}
            title={t('capture.clipperLinkTitle')}
            onClick={() => store().setDialog({ type: 'settings', tab: 'clipper' })}
          >
            {t('capture.openClipperSettings')}
          </button>
          {busy ? <button type="button" className="btn" onClick={() => void api.cancelDownload()}>{t('capture.cancelDownload')}</button> :
            <button type="submit" className="btn btn-primary" disabled={!url.trim() || snapshot.readOnly}>{t('capture.saveToInbox')}</button>}
        </div>
      </form>}
      {tab !== 'url' && snapshot.readOnly && <p className="modal-text">{t('mediaUi.capture.snapshot')}</p>}
      {!snapshot.readOnly && <MediaImport key={snapshot.sessionId} active={tab === 'media'}
        initialUrl={url} sessionId={snapshot.sessionId} vaultName={snapshot.vaultName}
        busy={busy} run={run} explain={explain} onSettings={() => store().setDialog({ type: 'settings', tab: 'clipper' })} />}
      {tab === 'duplicates' && !snapshot.readOnly && editing && <ExactMerge
        sessionId={snapshot.sessionId} target={editing} busy={busy} run={run}
        onCancel={() => { setEditing(undefined); void update(true).catch(error => setProblem(explain(error))) }}
        onDone={result => finish(result, true)} />}
      {tab === 'duplicates' && !snapshot.readOnly && !editing && <div className="capture-body">
        {item && incomingDesc && existingDesc ? <>
          <div className="compare-counter-row">
            <span className="compare-counter" data-testid="duplicate-counter" aria-live="polite">
              {t('mediaUi.capture.counter', { index: activeIndex + 1, total: items.length })}
            </span>
          </div>
          {items.length > 1 && (
            <div className="capture-queue" data-testid="duplicate-queue" role="group" aria-label={t('mediaUi.capture.queue')}>
              {items.map((entry, idx) => (
                <button
                  key={entry.opId}
                  type="button"
                  className="capture-queue-item"
                  disabled={busy}
                  aria-pressed={idx === activeIndex}
                  onClick={() => {
                    setSelected('')
                    setPosition(idx)
                    setProblem('')
                    setMessage('')
                  }}
                >
                  {formatDuplicateQueueLabel(entry, idx)}
                </button>
              ))}
            </div>
          )}
          <div className="capture-compare">
            <section className="compare-card" data-testid="duplicate-incoming" aria-labelledby="dup-incoming-heading">
              <div className="compare-card-head">
                <h2 id="dup-incoming-heading">{t('capture.incoming')}</h2>
              </div>
              <div
                className="compare-preview"
                data-testid="duplicate-incoming-preview"
                data-status={incomingDesc.url ? incomingView.status : 'fallback'}
              >
                {incomingDesc.url && incomingView.status !== 'error' ? (
                  <img
                    key={incomingDesc.key}
                    data-testid="duplicate-incoming-img"
                    data-op-id={item.opId}
                    src={incomingDesc.url}
                    alt={item.fileName}
                    draggable={false}
                    onLoad={() => {
                      const key = incomingDesc.key
                      setIncomingSlot(prev => applyPreviewOutcome(prev, key, activeIncomingKeyRef.current, 'loaded'))
                    }}
                    onError={() => handleIncomingError(incomingDesc.key, incomingDesc.url!)}
                  />
                ) : (
                  <div className="compare-fallback" data-testid="duplicate-incoming-fallback">
                    <span className="compare-fallback-reason">
                      {incomingDesc.url ? (incomingView.reason ?? explainDuplicatePreviewReason()) : incomingDesc.reason}
                    </span>
                    <strong className="mono-break">{item.fileName}</strong>
                  </div>
                )}
              </div>
              <div className="compare-meta">
                <strong className="compare-title mono-break">{item.fileName}</strong>
                <span className="mono-break" data-testid="duplicate-incoming-id">{t('mediaUi.capture.operationId')} {item.opId}</span>
                <span>
                  {formatDimensions(item.width, item.height)} · {formatDuplicateBytes(item.fileSize)} · {item.mimeType}
                </span>
                <span className="mono-break">SHA-256: {item.sha256.slice(0, 12)}…</span>
                {item.treePath && item.treePath.length > 0 && (
                  <span className="modal-text mono-break" data-testid="duplicate-branch" aria-live="polite">
                    {t('mediaUi.capture.copyFolder')} <bdi>{item.treePath.join(' / ')}</bdi>
                  </span>
                )}
                {item.missingTarget && (
                  <span className="modal-text mono-break" data-testid="duplicate-branch" aria-live="polite">
                    {t('mediaUi.capture.fallback')}
                    {item.missingTarget.sourceBranch.length > 0 && (
                      <> {t('mediaUi.capture.branch')} <bdi>{item.missingTarget.sourceBranch.join(' / ')}</bdi></>
                    )}
                  </span>
                )}
                {item.sourceUrl && <span className="modal-text mono-break">{item.sourceUrl}</span>}
              </div>
            </section>

            <section className="compare-card" data-testid="duplicate-existing" aria-labelledby="dup-existing-heading">
              <div className="compare-card-head">
                <h2 id="dup-existing-heading">{t('capture.existing')}</h2>
                {existingStatus && (
                  <span className={`compare-status-badge is-${existingStatus.tone}`}>
                    {existingStatus.label}
                  </span>
                )}
              </div>
              <div
                className="compare-preview"
                data-testid="duplicate-existing-preview"
                data-status={existingDesc.url ? existingView.status : 'fallback'}
              >
                {target && existingDesc.url && existingView.status !== 'error' ? (
                  <img
                    key={existingDesc.key}
                    data-testid="duplicate-existing-img"
                    data-asset-id={target.id}
                    src={existingDesc.url}
                    alt={target.title || target.fileName}
                    draggable={false}
                    onLoad={() => {
                      const key = existingDesc.key
                      setExistingSlot(prev => applyPreviewOutcome(prev, key, activeExistingKeyRef.current, 'loaded'))
                    }}
                    onError={() => {
                      const key = existingDesc.key
                      setExistingSlot(prev => applyPreviewOutcome(prev, key, activeExistingKeyRef.current, 'error', explainDuplicatePreviewReason()))
                    }}
                  />
                ) : (
                  <div className="compare-fallback" data-testid="duplicate-existing-fallback">
                    <span className="compare-fallback-reason">
                      {existingDesc.url ? (existingView.reason ?? explainDuplicatePreviewReason()) : existingDesc.reason}
                    </span>
                    {target?.fileName && <strong className="mono-break">{target.fileName}</strong>}
                  </div>
                )}
              </div>
              <div className="compare-meta">
                {target ? (
                  <>
                    <strong className="compare-title mono-break">{target.title || target.fileName}</strong>
                    <span className="mono-break" data-testid="duplicate-existing-path">{target.relPath}</span>
                    <span className="mono-break" data-testid="duplicate-existing-id">{t('mediaUi.capture.assetId')} {target.id}</span>
                    <span>
                      {formatDimensions(target.width, target.height)} · {formatDuplicateBytes(target.fileSize)}
                    </span>
                  </>
                ) : (
                  <span className="modal-text">
                    {t('mediaUi.capture.matches', { count: matches.length })}
                  </span>
                )}
              </div>
            </section>
          </div>
          <p className="modal-text">{t('mediaUi.capture.existing')}</p>
          <div className="capture-matches">
            {matches.map(match => <label key={match.id}>
              <input type="radio" name="match" disabled={busy || !match.available} checked={target?.id === match.id}
                onChange={() => setSelected(match.id)} />
              <span>
                <strong>{match.title || match.fileName}</strong>
                <br />
                {match.relPath}
                <br />
                <span className="capture-match-id">ID: {match.id.slice(0, 8)}…</span>
                {!match.available && (match.isTrashed ? t('mediaUi.capture.trashed') : t('mediaUi.capture.unavailable'))}
              </span>
            </label>)}
          </div>
          <div className="compare-consequences" data-testid="duplicate-consequences">
            {actionGuides.map(guide => (
              <div key={guide.action} id={guide.id} data-action-guide={guide.action} className="compare-guide-item">
                <strong>{guide.label}:</strong>{' '}
                <span>{guide.description}</span>
                {guide.disabledReason && <span className="compare-guide-disabled"> ({guide.disabledReason})</span>}
              </div>
            ))}
            <div id="dup-guide-merge" data-action-guide="merge" className="compare-guide-item">
              <strong>{t('capture.mergeMeta')}</strong> {t('mediaUi.capture.mergeHint')}
            </div>
          </div>
          <div className="modal-actions">
            {items.length > 1 && <button className="btn" disabled={busy} onClick={() => {
              setSelected(''); setPosition((activeIndex + 1) % items.length)
            }}>{t('mediaUi.capture.next', { index: activeIndex + 1, total: items.length })}</button>}
            <button className="btn" disabled={busy} aria-describedby="dup-guide-skip"
              onClick={() => void run(() => resolve('skip'))}>{t('capture.skip')}</button>
            <button className="btn" disabled={busy || !target?.available} aria-describedby="dup-guide-open"
              onClick={() => void run(() => resolve('open'))}>{t('capture.open')}</button>
            <button className="btn" disabled={busy} aria-describedby="dup-guide-copy"
              onClick={() => void run(() => resolve('copy'))}>{t('capture.saveCopy')}</button>
            {item.sourceUrl && <button className="btn btn-primary" disabled={busy || !target?.available} aria-describedby="dup-guide-add_source"
              onClick={() => void run(() => resolve('add_source'))}>{t('capture.addSource')}</button>}
            <button className="btn" disabled={busy || !target?.available} aria-describedby="dup-guide-merge"
              onClick={() => {
                if (!target?.available) return
                setProblem('')
                setMessage('')
                setEditing({ opId: item.opId, assetId: target.id, fileName: item.fileName, relPath: target.relPath })
              }}>{t('capture.mergeMeta')}</button>
          </div>
        </> : <p className="modal-text">{t('capture.noMatches')}</p>}
        <section className="exact-rule">
          <label htmlFor="duplicate-rule">{t('mediaUi.capture.rule')}</label>
          <select id="duplicate-rule" className="modal-input" value={rule ?? ''} disabled={busy || !rule}
            onChange={e => changeRule(e.target.value === 'copy' ? 'copy' : 'ask')}>
            {!rule && <option value="">—</option>}
            <option value="ask">{t('mediaUi.capture.ask')}</option>
            <option value="copy">{t('mediaUi.capture.copy')}</option>
          </select>
          <button className="btn" disabled={busy || rule !== 'copy'} onClick={() => changeRule('ask')}>{t('mediaUi.capture.reset')}</button>
          <p className="modal-text">{t('mediaUi.capture.ruleHint', { vaultName: snapshot.vaultName })}</p>
        </section>
        <details className="capture-bulk"><summary>{t('mediaUi.capture.ignore')}</summary>
          <p className="modal-text">{t('mediaUi.capture.ignoreHint')}</p>
          <div className="modal-actions">
            <button className="btn" disabled={busy || snapshot.readOnly} onClick={() => { onClose(); void store().importFiles(true) }}>{t('mediaUi.capture.chooseFiles')}</button>
            <button className="btn" disabled={busy || snapshot.readOnly} onClick={() => { onClose(); void store().importFolder(true) }}>{t('mediaUi.capture.chooseFolder')}</button>
          </div>
        </details>
      </div>}
      {problem && <p role="alert" className="status-err">{t(problem)}</p>}
      {message && <p role="status" className="status-ok">{t(message)}</p>}
    </ModalFrame>
  )
}
