import type {
  AssetQuery,
  AssetSort,
  FolderItem,
  MediaKind,
  RatingFilter,
  TagItem,
} from '@photo-crow/shared-types'
import { buildFolderMap, getFolderPath } from './navigation'
import { inspectAssetQueryReferences } from './query-model'
import { hasQueryFilters } from './store'
import { advancedSummary } from './AdvancedFilters'
import { useI18n } from './preferences-store'

type FilterBarProps = {
  query: AssetQuery
  effectiveSort: AssetSort
  folders: FolderItem[]
  tags: TagItem[]
  selectedCount: number
  readOnly?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  backTitle?: string
  forwardTitle?: string
  onGoBack?: () => void
  onGoForward?: () => void
  onClearSelection: () => void
  onRandom: () => void
  onOld: () => void
  onClearColor: () => void
  onCompare: () => void
  onView: () => void
  onToggleIncludeSubfolders: () => void
  onToggleTagFilter: (tagId: string) => void
  onSetRatingFilter: (rating: RatingFilter) => void
  onSetMediaKindFilter: (kind: MediaKind | null) => void
  onDiscovery?: () => void
  onMoreFilters?: () => void
  onSetSort: (sort: AssetSort) => void
  onResetFilters: () => void
  onOpenFolderPicker: () => void
  onOpenTagPicker: () => void
  onMarkReviewed: () => void
  onStartSelectionFolderDrag?: (event: React.DragEvent) => void
  onEndSelectionFolderDrag?: () => void
}

export const ORIENTATION_LABELS = {
  portrait: 'filter.orientationPortrait',
  landscape: 'filter.orientationLandscape',
  square: 'filter.orientationSquare',
} as const

export function FilterBar({
  query,
  effectiveSort,
  folders,
  tags,
  selectedCount,
  readOnly = false,
  canGoBack = false,
  canGoForward = false,
  backTitle,
  forwardTitle,
  onGoBack,
  onGoForward,
  onClearSelection,
  onRandom, onOld, onClearColor,
  onCompare,
  onView,
  onToggleIncludeSubfolders,
  onToggleTagFilter,
  onSetRatingFilter,
  onSetMediaKindFilter,
  onDiscovery,
  onMoreFilters,
  onSetSort,
  onResetFilters,
  onOpenFolderPicker,
  onOpenTagPicker,
  onMarkReviewed,
  onStartSelectionFolderDrag,
  onEndSelectionFolderDrag,
}: FilterBarProps) {
  const { t } = useI18n()
  const activeFolder =
    query.scope === 'folder' && query.folderId
      ? folders.find(f => f.id === query.folderId) ?? null
      : null
  const activeFolderPath = activeFolder ? getFolderPath(activeFolder, buildFolderMap(folders)) : null

  const missingRefs = inspectAssetQueryReferences(query, folders, tags)
  const missingFolderRef = missingRefs.find(r => r.kind === 'folder') ?? null
  const missingTagIds = missingRefs.filter(r => r.kind === 'tag').map(r => r.id)
  const missingSummaryParts: string[] = []
  if (missingFolderRef) missingSummaryParts.push(t('catalog.filter.folder'))
  if (missingTagIds.length === 1) missingSummaryParts.push(t('catalog.filter.tag'))
  else if (missingTagIds.length > 1) missingSummaryParts.push(t('catalog.filter.tags', { count: missingTagIds.length }))

  const activeTags = (query.tagIds ?? [])
    .map(id => tags.find(t => t.id === id))
    .filter((t): t is TagItem => Boolean(t))

  const hasFilters = hasQueryFilters(query)
  const summary = query.advanced && advancedSummary(query.advanced, tags, t)
  const extraFilters = [
    query.orientation && t(ORIENTATION_LABELS[query.orientation]),
    query.domain,
    query.format?.toUpperCase(),
    query.color && `${query.color.hex} · ΔE ≤ ${query.color.tolerance}`,
    summary,
  ].filter(Boolean)

  const scopeLabel = (s: AssetQuery['scope']) => t(`filter.scope.${s}`)
  const title = missingFolderRef
    ? t('filter.folderMissing')
    : activeFolderPath
      ? t('filter.folderPrefix', { path: activeFolderPath })
      : scopeLabel(query.scope)

  return (
    <>
    <div className="filter-bar">
      <div className="filter-bar-top">
        <div className="filter-heading-group">
          <div className="nav-history-group" role="group" aria-label={t('filter.historyGroup')}>
            <button
              type="button"
              className="btn-mini nav-history-btn"
              data-testid="btn-nav-back"
              aria-label={t('filter.back')}
              title={backTitle ?? t('filter.backTitle')}
              disabled={!canGoBack}
              onClick={onGoBack}
            >
              ←
            </button>
            <button
              type="button"
              className="btn-mini nav-history-btn"
              data-testid="btn-nav-forward"
              aria-label={t('filter.forward')}
              title={forwardTitle ?? t('filter.forwardTitle')}
              disabled={!canGoForward}
              onClick={onGoForward}
            >
              →
            </button>
          </div>
          <h1 className="filter-heading" title={title}>{title}</h1>
          {query.scope === 'folder' && (
            <label className="filter-checkbox">
              <input
                type="checkbox"
                checked={query.includeSubfolders !== false}
                onChange={onToggleIncludeSubfolders}
              />
              <span>{t('filter.includeSubfolders')}</span>
            </label>
          )}
        </div>

        <div className="filter-controls">
          <label className="filter-select-wrap">
            <span className="filter-label">{t('filter.rating')}</span>
            <select
              className="filter-select"
              aria-label={t('filter.ratingLabel')}
              value={query.ratingFilter ?? 'any'}
              onChange={e => onSetRatingFilter(e.target.value as RatingFilter)}
            >
              <option value="any">{t('filter.ratingAny')}</option>
              <option value="unrated">{t('filter.ratingUnrated')}</option>
              <option value="1+">1+ ★</option>
              <option value="2+">2+ ★</option>
              <option value="3+">3+ ★</option>
              <option value="4+">4+ ★</option>
              <option value="5">{t('filter.rating5Only')}</option>
            </select>
          </label>

          <label className="filter-select-wrap">
            <span className="filter-label">{t('filter.type')}</span>
            <select
              className="filter-select"
              aria-label={t('filter.typeLabel')}
              value={query.mediaKind ?? ''}
              onChange={e => onSetMediaKindFilter((e.target.value || null) as MediaKind | null)}
            >
              <option value="">{t('filter.typeAll')}</option>
              <option value="image">{t('filter.typeImage')}</option>
              <option value="animation">{t('filter.typeAnimation')}</option>
              <option value="video">{t('filter.typeVideo')}</option>
            </select>
          </label>

          <label className="filter-select-wrap">
            <span className="filter-label">{t('filter.sort')}</span>
            <select
              className="filter-select"
              aria-label={t('filter.sort')}
              value={query.discovery?.kind === 'random' ? 'random' : query.sort ?? effectiveSort}
              onChange={e => onSetSort(e.target.value as AssetSort)}
            >
              {query.discovery?.kind === 'random' && <option disabled value="random">{t('filter.sortRandom', { seed: query.discovery.seed })}</option>}
              {(query.color || query.search?.trim()) && <option value="relevance">{query.color && !query.search?.trim() ? t('filter.sortColor') : t('filter.sortRelevance')}</option>}
              <option value="added_desc">{t('filter.sortNewest')}</option>
              <option value="added_asc">{t('filter.sortOldest')}</option>
              <option value="rating_desc">{t('filter.sortRating')}</option>
              <option value="name_asc">{t('filter.sortName')}</option>
            </select>
          </label>

          <button type="button" aria-pressed={query.discovery?.kind === 'random'} className={query.discovery?.kind === 'random' ? 'btn-mini btn-mini-accent' : 'btn-mini'} onClick={onRandom} data-testid="quick-random">{t('catalog.picks.random')}</button>
          <button type="button" aria-pressed={query.discovery?.kind === 'old'} className={query.discovery?.kind === 'old' ? 'btn-mini btn-mini-accent' : 'btn-mini'} onClick={onOld} data-testid="quick-old">{t('filter.discoveryOld')}</button>
          {onDiscovery && <button type="button" className={query.discovery ? 'btn-mini btn-mini-accent' : 'btn-mini'}
            onClick={onDiscovery} data-testid="btn-discovery" title={t('filter.discoveryTitle')}>
            {t('filter.discovery')}
          </button>}
          <button type="button" className={extraFilters.length ? 'btn-mini btn-mini-accent' : 'btn-mini'}
            data-testid="btn-more-filters" onClick={onMoreFilters} title={t('filter.moreTitle')}>
            {extraFilters.length ? t('filter.moreCount', { count: extraFilters.length }) : t('filter.more')}
          </button>

          {hasFilters && (
            <button type="button" className="btn-mini" onClick={onResetFilters}>
              {t('common.reset')}
            </button>
          )}
        </div>
      </div>

      {missingRefs.length > 0 && (
        <div className="query-missing-banner" data-testid="query-missing-ref" role="status">
          {t('filter.missingRefs', { parts: missingSummaryParts.join(' / ') })}
          {' '}<button type="button" className="btn-mini" onClick={onMoreFilters}>{t('filter.replaceCondition')}</button>
        </div>
      )}

      {(activeTags.length > 0 || missingTagIds.length > 0 || extraFilters.length > 0) && (
        <div className="filter-bar-bottom">
          <div className="chip-row">
            {extraFilters.map((label, i) => query.color && String(label).startsWith('#') ? (
              <button key={i} type="button" className="chip chip-active chip-extra" data-testid="clear-color"
                onClick={onClearColor} title={t('ux.clear')} aria-label={t('ux.clear') + ' ' + label}>
                <span className="filter-color-dot" style={{ backgroundColor: query.color.hex }} />
                <span>{label}</span> ×
              </button>
            ) : (
              <button key={i} type="button" className={'chip chip-active chip-extra' + (label === summary ? ' advanced-chip' : '')}
                onClick={onMoreFilters} data-testid={label === summary ? 'advanced-chip' : undefined}
                title={String(label)}>
                <span>{label}</span></button>
            ))}
            {activeTags.map(tag => (
              <button
                key={tag.id}
                type="button"
                className="chip chip-active"
                onClick={() => onToggleTagFilter(tag.id)}
                title={t('catalog.filter.removeTag')}
              >
                <span>#{tag.name}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
            {missingTagIds.filter(id => query.tagIds?.includes(id)).map(id => (
              <button
                key={id}
                type="button"
                className="chip chip-missing"
                data-testid="chip-missing-tag"
                onClick={() => onToggleTagFilter(id)}
                title={t('catalog.filter.missingTagHint')}
              >
                <span>{t('catalog.search.deletedTag')}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>

    {selectedCount > 0 && (
      <div
        className="selection-actions selection-actions-floating"
        role="toolbar"
        aria-label={t('catalog.filter.actions')}
      >
        <button type="button" className="btn-mini" onClick={onClearSelection}
          title="Esc" aria-label={t('settings.shortcuts.clearSel')}>
          {t('filter.selectedCount', { count: selectedCount })} <span aria-hidden="true">×</span>
        </button>
        {query.scope !== 'trash' && (
          <>
            {selectedCount >= 2 && (
              <button type="button" className="btn-mini" title={t('filter.compare') + ' (C)'} aria-keyshortcuts="C" data-testid="compare-selected" onClick={onCompare}>
                {t('filter.compare')}
              </button>
            )}
            {!readOnly && onStartSelectionFolderDrag && (
              <span
                role="button"
                tabIndex={0}
                className="btn-mini selection-drag-chip"
                data-testid="selection-folder-drag"
                draggable={true}
                aria-label={`${t('filter.dragToFolder')} (${selectedCount})`}
                title={t('filter.dragToFolder')}
                onDragStart={e => onStartSelectionFolderDrag(e)}
                onDragEnd={() => onEndSelectionFolderDrag?.()}
              >
                ⋮⋮ {t('filter.dragToFolder')} ({selectedCount})
              </span>
            )}
            <button type="button" className="btn-mini" title="Space" onClick={onView}>
              {t('filter.view')}
            </button>
            <button type="button" className="btn-mini" onClick={onOpenFolderPicker}>
              {t('filter.assignFolder')}
            </button>
            <button type="button" className="btn-mini" onClick={onOpenTagPicker}>
              {t('filter.assignTags')}
            </button>
            <button type="button" className="btn-mini btn-mini-accent" onClick={onMarkReviewed}>
              {t('filter.markReviewed')}
            </button>
          </>
        )}
      </div>
    )}
    </>
  )
}
