import { useEffect, useState } from 'react'
import { parseAdvanced, type AdvancedGroup, type AssetQuery, type SavedQuery } from '@photo-crow/shared-types'
import { queryErrorMessage } from './i18n'
import { useI18n } from './preferences-store'
import { AdvancedFilters, advancedSummary, replaceAdvancedTags } from './AdvancedFilters'
import './advanced.css'
import { ModalFrame } from './Dialogs'
import { ORIENTATION_LABELS } from './FilterBar'
import { buildFolderMap, getFolderPath } from './navigation'
import { DEFAULT_COLOR_TOLERANCE, compileSavedQuery, normalizeColorFilter, inspectAssetQueryReferences, toSavedQuery } from './query-model'
import { useAppStore } from './store'

export function MoreFiltersDialog({ onClose }: { onClose: () => void }) {
  const { locale, t } = useI18n()
  const query = useAppStore(s => s.query)
  const { folders, tags } = useAppStore(s => s.taxonomy)
  const [orientation, setOrientation] = useState(query.orientation ?? '')
  const [domain, setDomain] = useState(query.domain ?? '')
  const [format, setFormat] = useState(query.format ?? '')
  const [group, setGroup] = useState<AdvancedGroup>(query.advanced ?? { match: 'all', children: [] })
  const [hex, setHex] = useState(query.color?.hex ?? '')
  const [tolerance, setTolerance] = useState(query.color?.tolerance ?? DEFAULT_COLOR_TOLERANCE)
  const color = normalizeColorFilter({ hex: hex.trim(), tolerance })
  const [replacements, setReplacements] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const missing = inspectAssetQueryReferences({ ...query, advanced: group }, folders, tags)
  const folderMap = buildFolderMap(folders)

  function submit() {
    const tagIds = query.tagIds?.map(id => replacements[`tag:${id}`] || id)
    if (tagIds && new Set(tagIds).size !== tagIds.length) {
      return setError(t('catalog.search.duplicateTag'))
    }
    if (hex.trim() && !color) return setError(t('catalog.search.hexError'))
    const advanced = group.children.length ? parseAdvanced(replaceAdvancedTags(group, replacements)) : null
    if (advanced && !advanced.ok) return setError(queryErrorMessage(locale, advanced.error))
    const saved = toSavedQuery({
      ...query,
      advanced: advanced?.group,
      orientation: (orientation || null) as AssetQuery['orientation'],
      domain: domain.trim() || undefined,
      format: format.trim() || undefined,
      color: color ?? undefined,
      sort: color && !query.color ? 'relevance'
        : !color && !query.search?.trim() && query.sort === 'relevance' ? 'added_desc' : query.sort,
      folderId: query.folderId && (replacements[`folder:${query.folderId}`] || query.folderId),
      tagIds,
    })
    const result = compileSavedQuery(saved)
    if (!result.ok) return setError(queryErrorMessage(locale, result.error))
    const state = useAppStore.getState()
    onClose()
    void state.applySavedQuery(result.savedQuery, state.fromSavedQuery, query.discovery)
  }

  return (
    <ModalFrame wide title={t('catalog.search.title')} titleId="more-filters-title" onClose={onClose}>
      <form className="more-filters" onSubmit={e => { e.preventDefault(); submit() }}>
        {missing.length > 0 && (
          <p className="modal-text">{t('catalog.search.replaceHint')}</p>
        )}
        {missing.map(({ kind, id }) => {
          const key = `${kind}:${id}`
          return (
            <label key={key} title={id}>
              {kind === 'folder' ? t('catalog.search.deletedFolder') : t('catalog.search.deletedTag')} · {id.slice(0, 8)}
              <select className="modal-input" data-testid={`replace-${kind}`} value={replacements[key] ?? ''}
                onChange={e => setReplacements({ ...replacements, [key]: e.target.value })}>
                <option value="">{t('catalog.search.keep')}</option>
                {kind === 'folder'
                  ? folders.map(f => <option key={f.id} value={f.id}>{getFolderPath(f, folderMap)}</option>)
                  : tags.map(t => <option key={t.id} value={t.id}>#{t.name}</option>)}
              </select>
            </label>
          )
        })}
        <div className="filter-basics">
          <label>{t('catalog.search.orientation')}
            <select className="modal-input" data-testid="filter-orientation" value={orientation}
              onChange={e => setOrientation(e.target.value)}>
              <option value="">{t('catalog.search.any')}</option>
              {Object.entries(ORIENTATION_LABELS).map(([id, title]) => <option key={id} value={id}>{t(title)}</option>)}
            </select>
          </label>
          <label>{t('catalog.search.domain')}
            <input className="modal-input" data-testid="filter-domain" type="text" value={domain}
              maxLength={253} placeholder="example.org" onChange={e => setDomain(e.target.value)} />
          </label>
          <label>{t('catalog.search.format')}
            <input className="modal-input" data-testid="filter-format" type="text" value={format}
              maxLength={17} placeholder="png" onChange={e => setFormat(e.target.value)} />
          </label>
        </div>
        <div className="color-fields">
          <label htmlFor="color-hex">{t('catalog.search.color')}</label>
          <div className="color-inputs">
            <input type="color" aria-label={t('catalog.search.pickColor')} value={color?.hex ?? '#808080'}
              onChange={e => { setHex(e.target.value.toUpperCase()); setError('') }} />
            <input id="color-hex" className="modal-input" data-testid="color-filter" value={hex}
              maxLength={7} placeholder="#RRGGBB" spellCheck={false} onChange={e => { setHex(e.target.value); setError('') }} />
            <button className="btn-mini" type="button" disabled={!hex}
              onClick={() => { setHex(''); setTolerance(DEFAULT_COLOR_TOLERANCE); setError('') }}>{t('catalog.search.anyColor')}</button>
          </div>
          <label>{t('catalog.search.tolerance', { tolerance })}
            <input type="range" min="0" max="0.3" step="0.005" value={tolerance}
              disabled={!hex} data-testid="color-tolerance" onChange={e => setTolerance(e.target.valueAsNumber)} />
          </label>
        </div>
        <h2 className="modal-title">{t('catalog.search.advanced')}</h2>
        <AdvancedFilters group={group} tags={tags} change={next => { setGroup(next); setError('') }} />
        <div className="modal-actions">
          {error && <p className="modal-text" role="alert">{error}</p>}
          <button type="button" className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn btn-primary" data-testid="filters-apply">{t('catalog.search.apply')}</button>
        </div>
      </form>
    </ModalFrame>
  )
}

export function SearchHistoryDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { t } = useI18n()
  const [entries, setEntries] = useState<SavedQuery[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const taxonomy = useAppStore(s => s.taxonomy)
  const readOnly = useAppStore(s => s.snapshot?.readOnly)

  function isCurrent() {
    const state = useAppStore.getState()
    return state.session === 'ready' && state.snapshot?.sessionId === sessionId
  }

  useEffect(() => {
    let mounted = true
    window.photoCrow.listSearchHistory().then(rows => {
      if (mounted && isCurrent()) setEntries(rows)
    }).catch(() => {
      if (mounted && isCurrent()) setError(t('catalog.history.loadError'))
    }).finally(() => {
      if (mounted && isCurrent()) setBusy(false)
    })
    return () => { mounted = false }
  }, [sessionId, t])

  async function clear() {
    if (busy || readOnly || !isCurrent()) return
    setBusy(true)
    try {
      await window.photoCrow.clearSearchHistory()
      if (!isCurrent()) return
      setEntries([])
      setError('')
    } catch {
      if (isCurrent()) setError(t('catalog.history.clearError'))
    } finally {
      if (isCurrent()) setBusy(false)
    }
  }

  return (
    <ModalFrame title={t('header.searchHistory')} titleId="search-history-title" onClose={onClose}>
      <p className="modal-text">{t('catalog.history.hint')}</p>
      {!busy && !error && !entries.length && <p data-testid="history-empty">{t('catalog.history.empty')}</p>}
      <div className="picker-list">
        {entries.map((entry, index) => {
          const result = compileSavedQuery(entry, taxonomy)
          if (!result.ok) return null
          const q = result.assetQuery
          const details = [
            q.scope === 'folder' ? taxonomy.folders.find(f => f.id === q.folderId)?.name : t(`filter.scope.${q.scope}`),
            ...(q.tagIds ?? []).map(id => taxonomy.tags.find(t => t.id === id)).map(t => t && `#${t.name}`),
            q.ratingFilter === 'unrated' ? t('filter.ratingUnrated') : q.ratingFilter && `${q.ratingFilter} ★`,
            q.orientation && t(ORIENTATION_LABELS[q.orientation]), q.domain, q.format?.toUpperCase(),
            q.color && `${q.color.hex} · ΔE ≤ ${q.color.tolerance}`,
            q.advanced && advancedSummary(q.advanced, taxonomy.tags, t),
            result.missingReferences.length > 0 && t('catalog.history.missing'),
          ].filter(Boolean).join(' · ')
          return (
            <button type="button" key={index} className="picker-item history-row" data-testid="history-repeat" disabled={busy}
              onClick={() => {
                if (!isCurrent()) return
                onClose()
                void useAppStore.getState().applySavedQuery(entry)
              }}>
              <span>{q.search}</span>
              <span className="inspector-muted">{details}</span>
            </button>
          )
        })}
      </div>
      {error && <p className="modal-text" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="btn" data-testid="history-clear" disabled={busy || readOnly} onClick={clear}>{t('catalog.history.clear')}</button>
        <button type="button" className="btn btn-primary" onClick={onClose}>{t('common.close')}</button>
      </div>
    </ModalFrame>
  )
}
