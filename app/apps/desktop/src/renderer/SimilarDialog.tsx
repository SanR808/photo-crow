import { useEffect, useRef, useState } from 'react'
import { useI18n } from './preferences-store'
import type { MessageKey } from './i18n'
import type { AssetDetail, MergeChoice, MergePreview, MergeResult, SimilarComparison, SimilarPage, SimilarPair, VaultSnapshot } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { useAppStore } from './store'
import './similar.css'

export function SimilarDialog({ snapshot, onClose }: { snapshot: VaultSnapshot; onClose: () => void }) {
  const { t } = useI18n()
  const [locked, setLocked] = useState(false)
  const [threshold, setThreshold] = useState(8)
  const [run, setRun] = useState(0)
  return (
    <ModalFrame wide locked={locked} title={t('sidebar.similar')} titleId="similar-title" testId="similar" onClose={onClose}>
      <div className="similar-bar">
        <label>{t('mediaUi.similar.limit')} <select disabled={locked} aria-label={t('mediaUi.similar.threshold')} value={threshold}
          onChange={e => setThreshold(Number(e.target.value))}>
          {Array.from({ length: 10 }, (_, i) => <option key={i}>{i}</option>)}
        </select> {t('mediaUi.similar.outOf')}</label>
        <span className="modal-text">{t('mediaUi.similar.thresholdHint')}</span>
        <button className="btn" disabled={locked} onClick={() => setRun(run + 1)}>{t('common.refresh')}</button>
      </div>
      {snapshot.readOnly && <p className="modal-text">{t('mediaUi.similar.snapshot')}</p>}
      <Results lock={setLocked} locked={locked} key={threshold + '-' + run} snapshot={snapshot} threshold={threshold} />
    </ModalFrame>
  )
}

type Lock = { locked: boolean; lock: (value: boolean) => void }

function Results({ snapshot, threshold, locked, lock }: Lock & { snapshot: VaultSnapshot; threshold: number }) {
  const { t } = useI18n()
  const { sessionId } = snapshot
  const [page, setPage] = useState<SimilarPage>()
  const [index, setIndex] = useState(0)
  const [offset, setOffset] = useState(0)
  const [message, setMessage] = useState<MessageKey | ''>('')
  const cursor = useRef<string | null>(null)
  const generation = useRef(0)

  function cancel() {
    generation.current++
    if (cursor.current) void window.photoCrow.cancelSimilar(sessionId, cursor.current).catch(() => {})
    cursor.current = null
  }

  useEffect(() => {
    const current = ++generation.current
    let timer: ReturnType<typeof setTimeout>
    async function advance() {
      if (generation.current !== current) return
      try {
        const result = await window.photoCrow.similarPage(sessionId, threshold, cursor.current)
        if (current !== generation.current) {
          if (result.cursor) void window.photoCrow.cancelSimilar(sessionId, result.cursor).catch(() => {})
          return
        }
        cursor.current = result.cursor
        setPage(result)
        if (!result.pairs.length && (result.cursor || result.pending)) {
          timer = setTimeout(advance, result.pending ? 250 : 0)
        }
      } catch {
        if (current === generation.current) setMessage('mediaUi.similar.interrupted')
      }
    }
    void advance()
    return () => clearTimeout(timer)
  }, [offset, sessionId, threshold])
  useEffect(() => cancel, [sessionId])

  if (message) return <p role="status" className="modal-text">{t(message)}</p>
  const pair = page?.pairs[index]
  const busy = !page || !!page.pending || (!pair && page.cursor !== null)
  if (busy) return (
    <div className="similar-bar">
      <span role="status">{page?.pending ? t('mediaUi.similar.processing', { pending: page.pending }) :
        t('mediaUi.similar.scanning', { scanned: page?.scanned ?? 0, total: page?.total ?? snapshot.assetCount })}</span>
      <button className="btn" onClick={() => { cancel(); setMessage('mediaUi.similar.stopped') }}>{t('mediaUi.similar.stop')}</button>
    </div>
  )
  const status = t('mediaUi.similar.progress', { scanned: page.scanned, total: page.total }) +
    (page.skipped ? t('mediaUi.similar.skipped', { skipped: page.skipped }) : '')
  if (!pair) return <p role="status" className="modal-text">
    {offset ? t('mediaUi.similar.end') : t('mediaUi.similar.empty')} {status}
  </p>

  function next() {
    if (index + 1 < page!.pairs.length) setIndex(index + 1)
    else {
      setIndex(0)
      setPage(undefined)
      setOffset(offset + page!.pairs.length)
    }
  }
  return <>
    <div className="similar-bar">
      <strong>{t('mediaUi.similar.pair')} {offset + index + 1}</strong>
      <span className="similar-distance">{t('mediaUi.similar.distance')} {pair.distance}</span>
      <span className="modal-text">{status}</span>
      <button className="btn" disabled={locked || !index} onClick={() => setIndex(index - 1)}>{t('filter.back')}</button>
      <button className="btn" disabled={locked || index + 1 === page.pairs.length && !page.cursor}
        onClick={next}>{t('mediaUi.similar.next')}</button>
    </div>
    <Comparison lock={lock} locked={locked} key={offset + index} snapshot={snapshot} pair={pair} />
  </>
}

function Comparison({ snapshot, pair, locked, lock }: Lock & { snapshot: VaultSnapshot; pair: SimilarPair }) {
  const { t } = useI18n()
  const [comparison, setComparison] = useState<SimilarComparison>()
  const [stale, setStale] = useState(false)
  useEffect(() => {
    let active = true
    void window.photoCrow.inspectSimilar(snapshot.sessionId, pair)
      .then(result => { if (active) setComparison(result) })
      .catch(() => { if (active) setStale(true) })
    return () => { active = false }
  }, [snapshot.sessionId, pair])
  if (stale) return <p role="alert">{t('mediaUi.similar.stale')}</p>
  if (!comparison) return <p role="status">{t('mediaUi.similar.loading')}</p>
  return <MergeEditor comparison={comparison} snapshot={snapshot} locked={locked} lock={lock} />
}

type Links = 'sourceIds' | 'tagIds' | 'folderIds'

function MergeEditor({ snapshot, comparison, locked, lock }: Lock & {
  snapshot: VaultSnapshot; comparison: SimilarComparison
}) {
  const { t } = useI18n()
  const { sessionId } = snapshot
  const { left, right, comparisonId, folderPaths } = comparison
  const [choice, setChoice] = useState<MergeChoice>()
  const [preview, setPreview] = useState<MergePreview>()
  const [result, setResult] = useState<MergeResult>()
  const [error, setError] = useState<MessageKey | ''>('')
  const token = useRef<string | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  function discard() {
    if (token.current) void window.photoCrow.cancelMerge(sessionId, token.current).catch(() => {})
    token.current = null
  }
  useEffect(() => discard, [sessionId])
  const output = result ?? preview
  const primary = choice?.primaryId === left.id ? left : right
  const other = primary === left ? right : left
  const count = choice ? choice.sourceIds.length + choice.tagIds.length + choice.folderIds.length : 0
  const tooLong = choice?.appendNotes && primary.notes.length + (primary.notes ? 1 : 0) + other.notes.length > 50_000
  const tooMany = count > 500

  function choose(primaryId: string) {
    if (!comparisonId || locked || output) return
    setError('')
    setChoice({ comparisonId, primaryId, sourceIds: [], tagIds: [], folderIds: [], appendNotes: false, useRating: false })
  }

  function toggle(kind: Links, id: string) {
    if (!choice) return
    const ids = choice[kind]
    setChoice({ ...choice, [kind]: ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id] })
  }

  async function submit() {
    if (!choice || locked || result) return
    lock(true)
    setError('')
    try {
      if (preview) {
        const saved = await useAppStore.getState().confirmMerge(sessionId, preview.token)
        token.current = null
        setResult(saved)
        setPreview(undefined)
      } else {
        const plan = await window.photoCrow.previewMerge(sessionId, choice)
        token.current = plan.token
        setPreview(plan)
      }
      requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest' }))
    } catch {
      discard()
      setPreview(undefined)
      setError(preview ? 'mediaUi.transfer.unconfirmed' :
        'mediaUi.transfer.unavailable')
    } finally { lock(false) }
  }

  function link(kind: Links, id: string, label: string, duplicate: boolean) {
    return <label key={id} className="similar-option" title={id}>
      <input type="checkbox" disabled={locked || duplicate} checked={!!choice?.[kind].includes(id)}
        onChange={() => toggle(kind, id)} />
      <span>{label}{duplicate && <small> {t('mediaUi.transfer.alreadyLinked')}</small>}</span>
    </label>
  }

  return <>
    {comparisonId && <div role="status" className="similar-step">
      {result ? t('mediaUi.transfer.complete') :
        preview ? t('mediaUi.transfer.preview') :
        choice ? t('mediaUi.transfer.select') :
        t('mediaUi.transfer.primaryHint')}
    </div>}
    <div className="similar-grid">
      {[left, right].map(initial => {
        const target = initial.id === choice?.primaryId
        const asset = output ? (target ? output.primary : output.secondary) : initial
        const edit = choice && !target && !output
        return <article key={asset.id} className="similar-card" data-id={asset.id}>
          <SimilarPreview asset={asset} snapshot={snapshot} />
          {comparisonId && <label className="similar-target">
            <input type="radio" name="primary" checked={target} disabled={locked || !!output}
              onChange={() => choose(asset.id)} aria-label={t('mediaUi.transfer.primaryName', { fileName: asset.fileName })} />
            {target ? t('mediaUi.transfer.primary') : output ? t('mediaUi.transfer.other') : t('mediaUi.transfer.setPrimary')}
          </label>}
          <dl>
            <dt>{t('mediaUi.field.sources')}</dt><dd>{asset.sources.map(s => {
              const text = [s.url, s.author, s.kind === 'page' ? t('mediaUi.field.page') :
                s.kind === 'image' ? t('mediaUi.field.image') : s.kind, s.isPrimary && t('mediaUi.field.primary')].filter(Boolean).join(' · ')
              return edit ? link('sourceIds', s.id, text, primary.sources.some(t => t.url === s.url)) :
                <div key={s.id} title={s.id}>{text}</div>
            })}{!asset.sources.length && '—'}</dd>
            <dt>{t('sidebar.tags')}</dt><dd>{edit && asset.tags.length ? asset.tags.map(t =>
              link('tagIds', t.id, t.name, primary.tags.some(a => a.id === t.id))) :
              asset.tags.map(t => t.name).join(', ') || '—'}</dd>
            <dt>{t('sidebar.folders')}</dt><dd>{asset.folderIds.map(id => edit ?
              link('folderIds', id, folderPaths[id], primary.folderIds.includes(id)) :
              <div key={id} title={id}>{folderPaths[id]}</div>)}{!asset.folderIds.length && '—'}</dd>
            <dt>{t('filter.rating')}</dt><dd>{asset.rating} / 5
              {edit && asset.rating !== primary.rating && <label className="similar-option">
                <input type="checkbox" disabled={locked} checked={choice.useRating}
                  onChange={() => setChoice({ ...choice, useRating: !choice.useRating })} />
                {t('mediaUi.transfer.replaceRating', { from: primary.rating, to: asset.rating })}
              </label>}
            </dd>
            <dt>{t('mediaUi.field.notes')}</dt><dd>
              {edit && !!asset.notes.trim() && asset.notes !== primary.notes && <label className="similar-option">
                <input type="checkbox" disabled={locked} checked={choice.appendNotes}
                  onChange={() => setChoice({ ...choice, appendNotes: !choice.appendNotes })} />
                {t('mediaUi.transfer.append')}
              </label>}
              {asset.notes || '—'}
            </dd>
          </dl>
        </article>
      })}
    </div>
    {choice && !result && <div ref={panel} className="similar-footer">
      <p>{other.fileName} → <strong>{primary.fileName}</strong> · {t('mediaUi.transfer.counts', { sources: choice.sourceIds.length, tags: choice.tagIds.length, folders: choice.folderIds.length })}
        {choice.appendNotes && t('mediaUi.transfer.addNotes')}
        {choice.useRating && t('mediaUi.transfer.rating', { from: primary.rating, to: other.rating })}</p>
      {preview && <p className="modal-text">{t('mediaUi.transfer.warning')}</p>}
      {tooLong && <p role="alert">{t('mediaUi.transfer.tooLong')}</p>}
      {tooMany && <p role="alert">{t('mediaUi.transfer.tooMany')}</p>}
      <div className="modal-actions">
        <button className="btn" disabled={locked} onClick={() => {
          discard()
          setError('')
          setPreview(undefined)
          setChoice(undefined)
        }}>{t('common.cancel')}</button>
        <button className="btn btn-primary" disabled={locked || tooLong || tooMany ||
          (!count && !choice.useRating && !choice.appendNotes)} onClick={() => void submit()}>
          {preview ? t('mediaUi.transfer.confirm') : t('mediaUi.transfer.plan')}
        </button>
      </div>
    </div>}
    {error && <p role="alert">{t(error)}</p>}
  </>
}

export function SimilarPreview({ asset, snapshot }: { asset: AssetDetail; snapshot: VaultSnapshot }) {
  const { t, locale } = useI18n()
  const gen = useAppStore(s => s.regenerating ? null : s.thumbGen)
  const [failed, setFailed] = useState('')
  const src = `crow-media://thumb/md/${asset.id}?rev=${asset.contentRev}&recipe=${snapshot.thumbRecipe}&session=${snapshot.sessionId}&g=${gen}`
  return <>
    {!snapshot.readOnly && <div className="similar-preview">
      {gen === null ? <span>{t('header.regenThumbsBusy')}</span> : failed === src ? <span>{t('mediaUi.similar.unavailable')}</span> :
        <img key={src} src={src} alt={asset.fileName} draggable={false} onError={() => setFailed(src)} />}
    </div>}
    <h2>{asset.fileName}</h2>
    <div className="modal-text">{asset.width} × {asset.height} · {asset.ext.toUpperCase()} · {asset.fileSize.toLocaleString(locale)} {t('mediaUi.unit.byte')}</div>
    <div className="modal-text">{asset.relPath}</div>
  </>
}
