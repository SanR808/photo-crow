import { useEffect, useRef, useState } from 'react'
import { useI18n } from './preferences-store'
import { translate } from './i18n'
import { mediaRu } from './i18n/media'
import type { AssetDetail, ClipStatus, ExactPreview } from '@photo-crow/shared-types'
import { useAppStore } from './store'

export type ExactTarget = { opId: string; assetId: string; fileName: string; relPath: string }

function fields(asset: AssetDetail, folders: Record<string, string>, t: ReturnType<typeof useI18n>['t']) {
  return {
    'mediaUi.field.title': asset.title,
    'mediaUi.field.author': asset.author,
    'mediaUi.field.notes': asset.notes,
    'filter.rating': asset.rating ? asset.rating + ' / 5' : t('filter.ratingUnrated'),
    'mediaUi.field.sources': asset.sources.map(s =>
      [s.url, s.author, s.isPrimary && t('mediaUi.field.primary')].filter(Boolean).join(' · ')).join('\n'),
    'sidebar.folders': asset.folderIds.map(id => folders[id] ?? id).join('\n'),
    'sidebar.tags': asset.tags.map(tag => tag.name).join(', '),
  }
}

// The storage contract supplies complete Russian warnings. Match only known
// templates, preserving the exact incoming clip fields and any unknown warnings.
function warningText(warning: string, plan: ExactPreview, t: ReturnType<typeof useI18n>['t']) {
  for (const key of ['mediaUi.exact.keepNotes', 'mediaUi.exact.keepRating', 'mediaUi.exact.skipTag',
    'mediaUi.exact.skipFolder', 'mediaUi.exact.skipBranch'] as const) {
    if (warning === mediaRu[key]) return t(key)
  }
  const rating = { from: plan.before.rating, to: plan.after.rating }
  if (warning === translate('ru', 'mediaUi.exact.ratingChange', rating)) return t('mediaUi.exact.ratingChange', rating)
  for (const key of ['mediaUi.exact.keepTitle', 'mediaUi.exact.keepAuthor', 'mediaUi.exact.keepSource'] as const) {
    const [prefix, suffix] = mediaRu[key].split('{value}')
    if (warning.startsWith(prefix) && warning.endsWith(suffix)) {
      return t(key, { value: warning.slice(prefix.length, -suffix.length) })
    }
  }
  return warning
}

function Comparison({ plan }: { plan: ExactPreview }) {
  const { t } = useI18n()
  const before = fields(plan.before, plan.folderPaths, t)
  const after = fields(plan.after, plan.folderPaths, t)
  return <div data-testid="exact-preview" className="exact-preview">
    <table>
      <caption>{t('mediaUi.exact.preview')}</caption>
      <thead><tr><th scope="col">{t('mediaUi.exact.field')}</th><th scope="col">{t('mediaUi.exact.before')}</th><th scope="col">{t('mediaUi.exact.after')}</th></tr></thead>
      <tbody>{(Object.keys(before) as Array<keyof typeof before>).map(key => {
        const changed = before[key] !== after[key]
        return <tr key={key}>
          <th scope="row">{t(key)}</th>
          <td>{before[key] || '—'}</td>
          <td className={changed ? 'exact-changed' : undefined}>{after[key] || '—'}</td>
        </tr>
      })}</tbody>
    </table>
    {plan.warnings.length > 0 && <ul className="exact-warnings">
      {plan.warnings.map((warning, index) => <li key={index}>{warningText(warning, plan, t)}</li>)}
    </ul>}
    <p className="modal-text">{t('mediaUi.exact.warning')}</p>
  </div>
}

export function ExactMerge({ sessionId, target, busy, run, onCancel, onDone }: {
  sessionId: string
  target: ExactTarget
  busy: boolean
  run: (work: () => Promise<void>) => Promise<void>
  onCancel: () => void
  onDone: (result: ClipStatus) => Promise<void>
}) {
  const { t } = useI18n()
  const [notes, setNotes] = useState('')
  const [rating, setRating] = useState('')
  const [plan, setPlan] = useState<ExactPreview>()
  const token = useRef<string | null>(null)
  const panel = useRef<HTMLHeadingElement>(null)
  const api = window.photoCrow
  const { opId, assetId } = target

  useEffect(() => {
    panel.current?.focus()
  }, [plan])

  useEffect(() => () => {
    if (token.current) void api.cancelExact(sessionId, token.current).catch(() => {})
  }, [sessionId])

  async function discard() {
    if (!token.current) return
    await api.cancelExact(sessionId, token.current)
    token.current = null
    setPlan(undefined)
  }

  async function preview() {
    const next = await api.previewExact(sessionId, {
      opId, assetId, notes, rating: rating === '' ? null : Number(rating), useRating: rating !== '',
    })
    if (!panel.current || next.before.id !== assetId || next.after.id !== assetId) {
      await api.cancelExact(sessionId, next.token)
      throw new Error('CONFLICT_STALE')
    }
    token.current = next.token
    setPlan(next)
  }

  async function confirm() {
    if (!plan || plan.token !== token.current) return
    try {
      const result = await useAppStore.getState().confirmExact(sessionId, plan.token)
      token.current = null
      await onDone(result)
    } catch (error) {
      await discard().catch(() => setPlan(undefined))
      throw error
    }
  }

  return <section className="capture-body exact-merge" aria-busy={busy}>
    <h2 ref={panel} tabIndex={-1}>{t('mediaUi.exact.title')}</h2>
    <p className="modal-text">{t('mediaUi.exact.target', { fileName: target.fileName })} <strong>{target.relPath}</strong></p>
    {plan ? <Comparison plan={plan} /> : <>
      <p className="modal-text">{t('mediaUi.exact.explain')}</p>
      <label>{t('mediaUi.exact.append')}
        <textarea className="modal-input" rows={3} maxLength={50_000} value={notes}
          placeholder={t('mediaUi.exact.placeholder')}
          disabled={busy} onChange={e => setNotes(e.target.value)} />
      </label>
      <label>{t('filter.rating')}
        <select className="modal-input" value={rating} disabled={busy} onChange={e => setRating(e.target.value)}>
          <option value="">{t('mediaUi.exact.keep')}</option>
          {[1, 2, 3, 4, 5].map(n => <option value={n} key={n}>{t('mediaUi.exact.replace', { n })}</option>)}
          <option value="0">{t('mediaUi.exact.remove')}</option>
        </select>
      </label>
    </>}
    <div className="modal-actions">
      <button className="btn" disabled={busy} onClick={() => void run(async () => {
        await discard()
        onCancel()
      })}>{t('common.cancel')}</button>
      {plan && <button className="btn" disabled={busy} onClick={() => void run(discard)}>{t('mediaUi.exact.edit')}</button>}
      <button className="btn btn-primary" disabled={busy} onClick={() => void run(plan ? confirm : preview)}>
        {plan ? t('mediaUi.exact.confirm') : t('mediaUi.exact.preview')}
      </button>
    </div>
  </section>
}
