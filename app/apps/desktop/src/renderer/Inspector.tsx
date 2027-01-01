import { useEffect, useMemo, useRef, useState } from 'react'
import { buildFolderMap, getFolderPath } from './navigation'
import { useI18n, usePreferencesStore } from './preferences-store'
import { useAppStore } from './store'
import './bulk.css'
import {
  formatShortcutCombo,
  resolveShortcut,
  type AddSourceResult,
  type AssetDetail,
  type AssetMetaPatch,
  type AssetSource,
  type FolderItem,
  type PaletteColor,
  type ShortcutActionId,
  type SourceInput,
  type SourceUpdateInput,
  type TagItem,
} from '@photo-crow/shared-types'

function Palette({ detail }: { detail: AssetDetail }) {
  const { t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const kbd = (id: ShortcutActionId) =>
    formatShortcutCombo(resolveShortcut(id, customShortcuts), t('shell.command.space'))
  const session = useAppStore(s => s.snapshot?.sessionId)
  const search = useAppStore(s => s.searchColor)
  const [colors, setColors] = useState<PaletteColor[] | 'error' | null>(null)
  const [retry, setRetry] = useState(0)
  const { id, contentRev } = detail
  useEffect(() => {
    if (!session) return
    let current = true
    setColors(null)
    window.photoCrow.getPalette(session, id, contentRev).then(
      result => { if (current) setColors(result) },
      () => { if (current) setColors('error') },
    )
    return () => { current = false }
  }, [session, id, contentRev, retry])

  return (
    <section className="inspector-section" aria-label={t('catalog.details.palette')}>
      <div className="inspector-row-between">
        <span className="inspector-label">{t('catalog.details.palette')}</span>
        <span className="inspector-muted">{!colors ? t('catalog.details.computing') : colors === 'error'
          ? t('catalog.details.colorError') : colors.length ? t('catalog.details.colorSearch') : t('catalog.details.emptyPalette')}</span>
      </div>
      {colors === 'error' && <button type="button" className="btn-mini"
        onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button>}
      {Array.isArray(colors) && colors.length > 0 && (
        <div className="palette-swatches">
          {colors.map(({ hex, weight }) => {
            const label = t('catalog.details.findColor', { hex, percent: Math.round(weight * 100) })
            return <button key={hex} type="button" data-testid="palette-swatch" data-hex={hex}
              style={{ backgroundColor: hex }} aria-label={label} title={label}
              onClick={() => void search(hex)} />
          })}
        </div>
      )}
    </section>
  )
}

type InspectorProps = {
  selectedIds: string[]
  detail: AssetDetail | null
  loading: boolean
  folders: FolderItem[]
  tags: TagItem[]
  readOnly?: boolean
  isTrashView?: boolean
  onOpenFolderPicker: () => void
  onOpenTagPicker: () => void
  onUpdateMeta: (assetId: string, patch: AssetMetaPatch) => Promise<boolean>
  onSetRating: (rating: number) => void
  onAppendNote: (text: string) => Promise<boolean>
  onMarkReviewed: () => void
  onReturnToInbox: () => void
  onUnassignFolder: (folderId: string) => void
  onRemoveTag: (tagId: string) => void
  onAddTagByName: (name: string) => Promise<TagItem | null>
  onAddSource: (assetId: string, input: SourceInput) => Promise<AddSourceResult>
  onUpdateSource: (sourceId: string, patch: SourceUpdateInput) => Promise<boolean>
  onRemoveSource: (sourceId: string) => void
  onRevealAsset: (assetId: string) => void
  onRelinkAsset?: (assetId: string) => void
  onTrashSelection?: (assetIds?: string[]) => void
  onRestoreSelection?: (assetIds?: string[]) => void
  onPurgeSelection?: (assetIds: string[]) => void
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

function useMetadataField(
  detail: AssetDetail,
  field: 'title' | 'author' | 'notes',
  update: InspectorProps['onUpdateMeta'],
) {
  // Undo/Redo can replace detail without changing the selected card. Only
  // actual input overrides the latest saved value, including an empty draft.
  const [draft, setDraft] = useState<{ text: string } | null>(null)
  const saving = useRef<typeof draft>(null)
  return {
    value: draft?.text ?? detail[field],
    onChange(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) {
      setDraft({ text: event.currentTarget.value })
    },
    async onBlur() {
      if (!draft || saving.current === draft) return
      // A prior write may still be queued. Even a return to the currently
      // displayed saved value then needs an explicit write after that edit.
      const needsWrite = !!saving.current || draft.text !== detail[field]
      saving.current = draft
      try {
        if (needsWrite && !(await update(detail.id, { [field]: draft.text }))) return
        setDraft(current => current === draft ? null : current)
      } finally {
        if (saving.current === draft) saving.current = null
      }
    },
  }
}

function RepeatAssignments() {
  const { t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const kbd = (id: ShortcutActionId) =>
    formatShortcutCombo(resolveShortcut(id, customShortcuts), t('shell.command.space'))
  const tagId = useAppStore(s => s.lastTagId)
  const folderId = useAppStore(s => s.lastFolderId)
  const { tags, folders } = useAppStore(s => s.taxonomy)
  const busy = useAppStore(s => s.purging || s.queryLoading || s.selectingAll || s.session !== 'ready')
  const repeat = useAppStore(s => s.repeatAssignment)
  const tag = tags.find(t => t.id === tagId)
  const folder = folders.find(f => f.id === folderId)
  const path = folder && getFolderPath(folder, buildFolderMap(folders))

  return (
    <section className="inspector-section repeat-actions" aria-label={t('inspector.repeatAssign')}>
      <span className="inspector-label">{t('inspector.repeatAssign')}</span>
      <button type="button" className="btn" data-testid="repeat-tag" disabled={busy || !tag}
        onClick={() => void repeat('tag')}>
        {tag ? t('catalog.repeat.tag', { name: tag.name }) : tagId ? t('catalog.repeat.tagMissing') : t('catalog.repeat.noTag')}
      </button>
      <button type="button" className="btn" data-testid="repeat-folder" disabled={busy || !folder}
        title={path} onClick={() => void repeat('folder')}>
        {path ? t('catalog.repeat.folder', { path }) : folderId ? t('catalog.repeat.folderMissing') : t('catalog.repeat.noFolder')}
      </button>
    </section>
  )
}

function SingleAssetInspector({
  detail,
  folders,
  tags,
  readOnly = false,
  onOpenFolderPicker,
  onOpenTagPicker,
  onUpdateMeta,
  onSetRating,
  onMarkReviewed,
  onReturnToInbox,
  onUnassignFolder,
  onRemoveTag,
  onAddTagByName,
  onAddSource,
  onUpdateSource,
  onRemoveSource,
  onRevealAsset,
  onRelinkAsset,
  onTrashSelection,
  onRestoreSelection,
  onPurgeSelection,
}: Omit<InspectorProps, 'selectedIds' | 'detail' | 'loading' | 'isTrashView' | 'onAppendNote'> & { detail: AssetDetail }) {
  const { t, locale, formatBytes } = useI18n()
  const title = useMetadataField(detail, 'title', onUpdateMeta)
  const author = useMetadataField(detail, 'author', onUpdateMeta)
  const notes = useMetadataField(detail, 'notes', onUpdateMeta)
  const [quickTag, setQuickTag] = useState('')

  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceAuthor, setSourceAuthor] = useState('')
  const [sourceKind, setSourceKind] = useState('page')
  const [sourcePrimary, setSourcePrimary] = useState(false)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [duplicateSource, setDuplicateSource] = useState<{
    existing: AssetSource
    pending: SourceInput
  } | null>(null)
  const [editingSourceId, setEditingSourceId] = useState<string | null>(null)
  const [editSourceAuthor, setEditSourceAuthor] = useState('')
  const [editSourceKind, setEditSourceKind] = useState('page')

  const assignedFolders = detail.folderIds
    .map(id => folders.find(f => f.id === id))
    .filter((f): f is FolderItem => Boolean(f))

  const tagSuggestions = quickTag.trim()
    ? tags
        .filter(
          t =>
            t.name.toLocaleLowerCase().includes(quickTag.trim().toLocaleLowerCase()) &&
            !detail.tags.some(dt => dt.id === t.id),
        )
        .slice(0, 6)
    : []

  const handleQuickTagSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const raw = quickTag.trim()
    if (!raw) return
    const created = await onAddTagByName(raw)
    if (created) setQuickTag('')
  }

  const handleAddSourceSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSourceError(null)
    setDuplicateSource(null)
    const input: SourceInput = {
      url: sourceUrl.trim(),
      author: sourceAuthor.trim(),
      kind: sourceKind,
      isPrimary: sourcePrimary || undefined,
    }
    try {
      const res = await onAddSource(detail.id, input)
      if (res.status === 'duplicate') {
        setDuplicateSource({ existing: res.existing, pending: input })
        return
      }
      setSourceUrl('')
      setSourceAuthor('')
      setSourcePrimary(false)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setSourceError(
        msg.includes('INVALID_URL') || msg.includes('IPC_INVALID_ARGS')
          ? t('catalog.details.invalidURL')
          : t('catalog.details.addSourceError'),
      )
    }
  }

  const resolveDuplicateUpdate = async () => {
    if (!duplicateSource) return
    const ok = await onUpdateSource(duplicateSource.existing.id, {
      author: duplicateSource.pending.author,
      kind: duplicateSource.pending.kind,
      ...(duplicateSource.pending.isPrimary ? { isPrimary: true } : {}),
    })
    if (ok) {
      setDuplicateSource(null)
      setSourceUrl('')
      setSourceAuthor('')
      setSourcePrimary(false)
    }
  }

  const startEditSource = (src: AssetSource) => {
    setEditingSourceId(src.id)
    setEditSourceAuthor(src.author)
    setEditSourceKind(src.kind)
  }

  const saveEditSource = async (sourceId: string) => {
    const ok = await onUpdateSource(sourceId, {
      author: editSourceAuthor,
      kind: editSourceKind,
    })
    if (ok) setEditingSourceId(null)
  }

  const isMissing = detail.status === 'missing'
  const isTrashed = Boolean(detail.isTrashed)

  if (isTrashed) {
    return (
      <div className="inspector-body" data-testid="inspector-detail" data-asset-id={detail.id}>
        <div className="inspector-header">
          <div className="inspector-filename" title={detail.fileName}>
            {detail.fileName}
          </div>
          <span className="status-badge status-badge-warn">{t('capture.statusInTrash')}</span>
        </div>

        <section className="inspector-section" aria-label={t('catalog.details.trashActions')}>
          <p className="inspector-muted">
            {t('catalog.details.trashStatus', { status: isMissing ? t('catalog.details.unavailable') : t('catalog.details.original') })}
          </p>
          <div className="inspector-multi-actions">
            {onRestoreSelection && (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="inspector-restore"
                disabled={readOnly}
                onClick={() => onRestoreSelection([detail.id])}
              >
                {t('catalog.details.restore')}
              </button>
            )}
            {onPurgeSelection && (
              <button
                type="button"
                className="btn btn-danger"
                data-testid="inspector-purge"
                disabled={readOnly}
                onClick={() => onPurgeSelection([detail.id])}
              >
                {t('catalog.details.purge')}
              </button>
            )}
          </div>
        </section>

        <section className="inspector-section" aria-label={t('catalog.details.properties')}>
          <span className="inspector-label">{t('catalog.details.file')}</span>
          <dl className="meta-dl">
            <dt>{t('catalog.details.path')}</dt>
            <dd className="mono-break">{detail.relPath}</dd>
            <dt>{t('catalog.details.size')}</dt>
            <dd>{formatBytes(detail.fileSize)}</dd>
            {detail.width && detail.height ? (
              <>
                <dt>{t('catalog.details.resolution')}</dt>
                <dd>{detail.width} × {detail.height}</dd>
              </>
            ) : null}
            <dt>MIME</dt>
            <dd>{detail.mimeType}</dd>
            <dt>SHA-256</dt>
            <dd className="mono-break" title={detail.sha256}>{detail.sha256.slice(0, 16)}…</dd>
          </dl>
        </section>
      </div>
    )
  }

  return (
    <div className="inspector-body" data-testid="inspector-detail" data-asset-id={detail.id}>
      <div className="inspector-header">
        <div className="inspector-filename" title={detail.fileName}>
          {detail.fileName}
        </div>
        <span className={isMissing ? 'status-badge status-badge-err' : 'status-badge status-badge-ok'}>
          {isMissing ? t('catalog.details.unavailable') : t('catalog.details.available')}
        </span>
      </div>

      <section className="inspector-section" aria-label={t('catalog.details.reviewStatus')}>
        <div className="inspector-row-between">
          <span className="inspector-label">
            {detail.reviewedAt === null ? t('catalog.details.unreviewed') : t('catalog.details.reviewed', { date: formatDate(detail.reviewedAt, locale) })}
          </span>
          {detail.reviewedAt === null ? (
            <button type="button" className="btn-mini btn-mini-accent" onClick={onMarkReviewed}>
              {t('filter.markReviewed')}
            </button>
          ) : (
            <button type="button" className="btn-mini" onClick={onReturnToInbox}>
              {t('catalog.details.return')}
            </button>
          )}
        </div>
      </section>

      {!isMissing && detail.mediaKind !== 'video' && (
        <Palette key={detail.id + ':' + detail.contentRev} detail={detail} />
      )}

      <section className="inspector-section" aria-label={t('catalog.details.basic')}>
        <label className="inspector-field">
          <span className="inspector-label">{t('catalog.details.title')}</span>
          <input
            type="text"
            className="inspector-input"
            data-testid="inspector-title-input"
            aria-label={t('catalog.details.workTitle')}
            {...title}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.currentTarget.blur()
              }
            }}
          />
        </label>

        <label className="inspector-field">
          <span className="inspector-label">{t('catalog.details.author')}</span>
          <input
            type="text"
            className="inspector-input"
            aria-label={t('catalog.details.workAuthor')}
            {...author}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.currentTarget.blur()
              }
            }}
          />
        </label>

        <div className="inspector-field">
          <span className="inspector-label">{t('catalog.details.rating', { rating: detail.rating })}</span>
          <div className="rating-row" role="group" aria-label={t('catalog.details.workRating')}>
            {[1, 2, 3, 4, 5].map(star => (
              <button
                key={star}
                type="button"
                className={detail.rating >= star ? 'star-btn star-btn-active' : 'star-btn'}
                aria-label={t('catalog.details.rate', { rating: star })}
                aria-pressed={detail.rating === star}
                onClick={() => onSetRating(star)}
              >
                {detail.rating >= star ? '★' : '☆'}
              </button>
            ))}
            <button
              type="button"
              className="btn-mini"
              aria-label={t('catalog.details.resetRating')}
              onClick={() => onSetRating(0)}
            >
              0
            </button>
          </div>
        </div>

        <label className="inspector-field">
          <span className="inspector-label">{t('catalog.details.notes')}</span>
          <textarea
            className="inspector-textarea"
            aria-label={t('catalog.details.notes')}
            rows={4}
            {...notes}
            onKeyDown={e => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.currentTarget.blur()
              }
            }}
          />
        </label>
      </section>

      {!readOnly && <RepeatAssignments />}

      <section className="inspector-section" aria-label={t('sidebar.folders')}>
        <div className="inspector-row-between">
          <span className="inspector-label">{t('sidebar.folders')}</span>
          <button type="button" className="btn-mini" onClick={onOpenFolderPicker}>
            {t('catalog.details.choose')}
          </button>
        </div>
        {assignedFolders.length === 0 ? (
          <p className="inspector-muted">{t('filter.scope.unfoldered')}</p>
        ) : (
          <div className="chip-row">
            {assignedFolders.map(folder => (
              <button
                key={folder.id}
                type="button"
                className="chip"
                title={t('catalog.details.removeFolder')}
                onClick={() => onUnassignFolder(folder.id)}
              >
                <span>{folder.name}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="inspector-section" aria-label={t('sidebar.tags')}>
        <div className="inspector-row-between">
          <span className="inspector-label">{t('sidebar.tags')}</span>
          <button type="button" className="btn-mini" onClick={onOpenTagPicker}>
            {t('filter.assignTags')}
          </button>
        </div>

        {detail.tags.length > 0 && (
          <div className="chip-row">
            {detail.tags.map(tag => (
              <button
                key={tag.id}
                type="button"
                className="chip"
                title={t('catalog.details.removeTag')}
                onClick={() => onRemoveTag(tag.id)}
              >
                <span>#{tag.name}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}

        <form className="inline-form" onSubmit={e => void handleQuickTagSubmit(e)}>
          <input
            type="text"
            className="inspector-input"
            aria-label={t('catalog.details.addTag')}
            placeholder={t('catalog.details.newTag')}
            maxLength={100}
            value={quickTag}
            onChange={e => setQuickTag(e.target.value)}
          />
          <button type="submit" className="btn-mini">
            +
          </button>
        </form>
        {tagSuggestions.length > 0 && (
          <div className="chip-row">
            {tagSuggestions.map(s => (
              <button
                key={s.id}
                type="button"
                className="chip chip-suggestion"
                onClick={() => {
                  void onAddTagByName(s.name).then(res => {
                    if (res) setQuickTag('')
                  })
                }}
              >
                +{s.name}
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="inspector-section" aria-label={t('catalog.details.sources')}>
        <span className="inspector-label">{t('catalog.details.sourcesCount', { count: detail.sources.length })}</span>

        {detail.sources.length > 0 && (
          <ul className="source-list">
            {detail.sources.map(src => (
              <li key={src.id} className="source-item">
                <div className="source-top">
                  <span className="source-domain">{src.domain}</span>
                  {src.isPrimary && <span className="status-badge status-badge-accent">{t('catalog.details.primary')}</span>}
                </div>
                <div className="source-url" title={src.url}>
                  {src.url}
                </div>
                {editingSourceId === src.id ? (
                  <div className="source-edit">
                    <input
                      type="text"
                      className="inspector-input"
                      aria-label={t('catalog.details.sourceAuthor')}
                      placeholder={t('catalog.details.sourceAuthor')}
                      value={editSourceAuthor}
                      onChange={e => setEditSourceAuthor(e.target.value)}
                    />
                    <select
                      className="filter-select"
                      aria-label={t('catalog.details.sourceKind')}
                      value={editSourceKind}
                      onChange={e => setEditSourceKind(e.target.value)}
                    >
                      <option value="page">{t('catalog.details.page')}</option>
                      <option value="author">{t('catalog.details.author')}</option>
                      <option value="image">{t('catalog.details.image')}</option>
                    </select>
                    <div className="source-actions">
                      <button type="button" className="btn-mini btn-mini-accent" onClick={() => void saveEditSource(src.id)}>
                        {t('common.save')}
                      </button>
                      <button type="button" className="btn-mini" onClick={() => setEditingSourceId(null)}>
                        {t('common.cancel')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {src.author && <div className="inspector-muted">{t('catalog.details.sourceBy', { author: src.author })}</div>}
                    <div className="source-actions">
                      {!src.isPrimary && (
                        <button
                          type="button"
                          className="btn-mini"
                          onClick={() => void onUpdateSource(src.id, { isPrimary: true })}
                        >
                          {t('catalog.details.makePrimary')}
                        </button>
                      )}
                      <button type="button" className="btn-mini" onClick={() => startEditSource(src)}>
                        {t('catalog.details.edit')}
                      </button>
                      <button
                        type="button"
                        className="btn-mini"
                        onClick={() => {
                          void navigator.clipboard?.writeText(src.url).catch(() => {})
                        }}
                      >
                        {t('catalog.details.copy')}
                      </button>
                      <button
                        type="button"
                        className="btn-mini btn-mini-danger"
                        onClick={() => onRemoveSource(src.id)}
                      >
                        {t('common.delete')}
                      </button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}

        <form className="source-form" onSubmit={e => void handleAddSourceSubmit(e)}>
          <input
            type="url"
            className="inspector-input"
            aria-label={t('catalog.details.sourceURL')}
            placeholder="https://…"
            value={sourceUrl}
            onChange={e => setSourceUrl(e.target.value)}
          />
          <div className="source-form-row">
            <input
              type="text"
              className="inspector-input"
              aria-label={t('catalog.details.newSourceAuthor')}
              placeholder={t('inspector.authorSource')}
              value={sourceAuthor}
              onChange={e => setSourceAuthor(e.target.value)}
            />
            <select
              className="filter-select"
              aria-label={t('catalog.details.newSourceKind')}
              value={sourceKind}
              onChange={e => setSourceKind(e.target.value)}
            >
              <option value="page">{t('catalog.details.page')}</option>
              <option value="author">{t('catalog.details.author')}</option>
              <option value="image">{t('catalog.details.image')}</option>
            </select>
          </div>
          <div className="inspector-row-between">
            <label className="filter-checkbox">
              <input
                type="checkbox"
                checked={sourcePrimary}
                onChange={e => setSourcePrimary(e.target.checked)}
              />
              <span>{t('catalog.details.primary')}</span>
            </label>
            <button type="submit" className="btn-mini btn-mini-accent">
              {t('catalog.details.addURL')}
            </button>
          </div>
          {sourceError && <p className="inline-field-err" role="alert">{sourceError}</p>}
          {duplicateSource && (
            <div className="duplicate-prompt" role="alert">
              <p>{t('catalog.details.duplicateURL')}</p>
              <div className="source-actions">
                <button type="button" className="btn-mini btn-mini-accent" onClick={() => void resolveDuplicateUpdate()}>
                  {t('catalog.details.update')}
                </button>
                <button type="button" className="btn-mini" onClick={() => setDuplicateSource(null)}>
                  {t('catalog.details.keep')}
                </button>
              </div>
            </div>
          )}
        </form>
      </section>

      <section className="inspector-section" aria-label={t('catalog.details.properties')}>
        <span className="inspector-label">{t('catalog.details.file')}</span>
        <dl className="meta-dl">
          <dt>{t('catalog.details.path')}</dt>
          <dd className="mono-break">{detail.relPath}</dd>
          <dt>{t('catalog.details.size')}</dt>
          <dd>{formatBytes(detail.fileSize)}</dd>
          {detail.width && detail.height ? (
            <>
              <dt>{t('catalog.details.resolution')}</dt>
              <dd>{detail.width} × {detail.height}</dd>
            </>
          ) : null}
          <dt>MIME</dt>
          <dd>{detail.mimeType}</dd>
          <dt>SHA-256</dt>
          <dd className="mono-break" title={detail.sha256}>{detail.sha256.slice(0, 16)}…</dd>
        </dl>
        <button
          type="button"
          className="btn"
          disabled={isMissing}
          onClick={() => onRevealAsset(detail.id)}
        >
          {t('catalog.details.reveal')}
        </button>
        {isMissing && onRelinkAsset && (
          <button
            type="button"
            className="btn btn-mini-accent"
            data-testid="inspector-relink"
            disabled={readOnly}
            onClick={() => onRelinkAsset(detail.id)}
          >
            {t('catalog.details.relink')}
          </button>
        )}
        {onTrashSelection && (
          <button
            type="button"
            className="btn btn-subtle-danger"
            data-testid="inspector-trash"
            disabled={readOnly}
            onClick={() => onTrashSelection([detail.id])}
          >
            {t('catalog.details.moveToTrash')}
          </button>
        )}
      </section>
    </div>
  )
}

function GroupNote({ count, onAppend }: { count: number; onAppend: InspectorProps['onAppendNote'] }) {
  const { t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const kbd = (id: ShortcutActionId) =>
    formatShortcutCombo(resolveShortcut(id, customShortcuts), t('shell.command.space'))
  const queryLoading = useAppStore(s => s.queryLoading)
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  return (
    <form className="inspector-section" onSubmit={async event => {
      event.preventDefault()
      if (queryLoading || saving || !text.trim()) return
      setSaving(true)
      try {
        if (await onAppend(text)) {
          setText('')
          setSaved(true)
        }
      } finally {
        setSaving(false)
      }
    }}>
      <label className="inspector-label" htmlFor="group-note">{t('catalog.details.append')}</label>
      <textarea id="group-note" className="inspector-textarea" maxLength={1000}
        placeholder={t('catalog.details.appendHint')} disabled={saving}
        value={text} onChange={e => { setText(e.target.value); setSaved(false) }} />
      <button type="submit" className="btn" disabled={queryLoading || saving || !text.trim()}>
        {saving ? t('catalog.details.saving') : t('catalog.details.appendAll', { count })}
      </button>
      {saved && <span className="inspector-muted" role="status">{t('catalog.details.appended')}</span>}
    </form>
  )
}

export function Inspector(props: InspectorProps) {
  const { t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const kbd = (id: ShortcutActionId) =>
    formatShortcutCombo(resolveShortcut(id, customShortcuts), t('shell.command.space'))
  const { selectedIds, detail, loading, readOnly = false, isTrashView = false } = props
  const selectedCount = selectedIds.length
  const assets = useAppStore(s => s.assets)
  const selectingAll = useAppStore(s => s.selectingAll)
  const total = useAppStore(s => s.total)
  const group = useMemo(() => {
    if (selectedIds.length < 2) return null
    const ids = new Set(selectedIds)
    const selected = assets.filter(a => ids.has(a.id))
    const ratings = new Set(selected.map(a => a.rating))
    return {
      rating: ratings.size === 1 ? selected[0].rating : null,
      inbox: selected.filter(a => a.reviewedAt === null).length,
    }
  }, [assets, selectedIds])

  return (
    <aside className="app-inspector" aria-label={t('inspector.title')}>
      {selectingAll ? (
        <div className="inspector-empty" role="status">
          <h2 className="inspector-empty-title">{t('status.selectingAll')}</h2>
          <button className="btn" type="button" onClick={useAppStore.getState().clearSelection}>{t('common.cancel')} (Esc)</button>
        </div>
      ) : selectedCount === 0 ? (
        <div className="inspector-empty">
          <h2 className="inspector-empty-title">{t('inspector.emptyTitle')}</h2>
          <p className="inspector-muted">
            {t('inspector.emptyText')}
          </p>
          <dl className="shortcut-list">
            <dt><kbd>{kbd('commandPalette')}</kbd></dt>
            <dd>{t('settings.shortcuts.palette')}</dd>
            <dt><kbd>{kbd('openSettings')}</kbd></dt>
            <dd>{t('settings.shortcuts.settings')}</dd>
            <dt><kbd>{kbd('folderJump')}</kbd></dt>
            <dd>{t('settings.shortcuts.folderJump')}</dd>
            <dt><kbd>Alt+← / →</kbd></dt>
            <dd>{t('settings.shortcuts.history')}</dd>
            <dt><kbd>Ctrl+A</kbd></dt>
            <dd>{t('settings.shortcuts.selectAll')}</dd>
            <dt><kbd>Shift+→</kbd></dt>
            <dd>{t('settings.shortcuts.selectRange')}</dd>
            <dt><kbd>{kbd('openViewer')}</kbd></dt>
            <dd>{t('settings.shortcuts.openViewer')}</dd>
            <dt><kbd>{kbd('fullscreen')}</kbd></dt>
            <dd>{t('settings.shortcuts.fullscreen')}</dd>
            <dt><kbd>{kbd('assignFolder')}</kbd></dt>
            <dd>{t('settings.shortcuts.assignFolder')}</dd>
            <dt><kbd>{kbd('assignTags')}</kbd></dt>
            <dd>{t('settings.shortcuts.assignTags')}</dd>
            <dt><kbd>{kbd('markReviewed')}</kbd></dt>
            <dd>{t('settings.shortcuts.markReviewed')}</dd>
            <dt><kbd>1–5</kbd> / <kbd>0</kbd></dt>
            <dd>{t('settings.shortcuts.rating')}</dd>
          </dl>
        </div>
      ) : selectedCount > 1 ? (
        <div className="inspector-body" data-testid="inspector-multi">
          <h2 className="inspector-empty-title">{t('catalog.details.selected', { count: selectedCount })}</h2>
          {selectedCount < total && (
            <button type="button" className="btn-mini" onClick={() => void useAppStore.getState().selectAll()}>
              {t('catalog.details.selectAll', { total })}
            </button>
          )}
          {!isTrashView && <div className="inspector-section">
            <span className="inspector-muted">{t('catalog.details.inboxCount', { inbox: group?.inbox ?? 0, count: selectedCount })}</span>
            <span className="inspector-label">{t('filter.rating')} · {group?.rating === null ? t('catalog.details.mixed') : `${group?.rating}/5`}</span>
            <div className="rating-row">
              {[1, 2, 3, 4, 5].map(star => (
                <button
                  key={star}
                  type="button"
                  className="star-btn"
                  aria-label={t('catalog.details.rateSelected', { rating: star })}
                  aria-pressed={group?.rating === star}
                  disabled={readOnly}
                  onClick={() => props.onSetRating(star)}
                >
                  ★{star}
                </button>
              ))}
              <button type="button" className="btn-mini" disabled={readOnly} aria-label={t('catalog.details.clearSelected')}
                aria-pressed={group?.rating === 0} onClick={() => props.onSetRating(0)}>
                0
              </button>
            </div>
          </div>}
          <div className="inspector-multi-actions">
            {isTrashView ? (
              <>
                {props.onRestoreSelection && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={readOnly}
                    onClick={() => props.onRestoreSelection?.()}
                  >
                    {t('catalog.details.restore')}
                  </button>
                )}
                {props.onPurgeSelection && (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={readOnly}
                    onClick={() => props.onPurgeSelection?.(selectedIds)}
                  >
                    {t('catalog.details.purge')}
                  </button>
                )}
              </>
            ) : (
              <>
                <button type="button" className="btn" disabled={readOnly} onClick={props.onOpenFolderPicker}>
                  {t('catalog.details.chooseFolder')}
                </button>
                <button type="button" className="btn" disabled={readOnly} onClick={props.onOpenTagPicker}>
                  {t('catalog.details.assignTags')}
                </button>
                {!readOnly && <RepeatAssignments />}
                <button type="button" className="btn btn-primary" disabled={readOnly} onClick={props.onMarkReviewed}>
                  {t('filter.markReviewed')}
                </button>
                <button type="button" className="btn" disabled={readOnly || group?.inbox === selectedCount} onClick={props.onReturnToInbox}>
                  {t('catalog.details.return')}
                </button>
                {!readOnly && <GroupNote key={selectedIds.join(',')} count={selectedCount} onAppend={props.onAppendNote} />}
                {props.onTrashSelection && (
                  <button
                    type="button"
                    className="btn btn-subtle-danger"
                    data-testid="inspector-trash"
                    disabled={readOnly}
                    onClick={() => props.onTrashSelection?.()}
                  >
                    {t('catalog.details.moveToTrash')}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      ) : loading && !detail ? (
        <div className="inspector-empty">
          <p className="inspector-muted">{t('catalog.details.loading')}</p>
        </div>
      ) : detail ? (
        <SingleAssetInspector
          key={detail.id}
          detail={detail}
          folders={props.folders}
          tags={props.tags}
          readOnly={readOnly}
          onOpenFolderPicker={props.onOpenFolderPicker}
          onOpenTagPicker={props.onOpenTagPicker}
          onUpdateMeta={props.onUpdateMeta}
          onSetRating={props.onSetRating}
          onMarkReviewed={props.onMarkReviewed}
          onReturnToInbox={props.onReturnToInbox}
          onUnassignFolder={props.onUnassignFolder}
          onRemoveTag={props.onRemoveTag}
          onAddTagByName={props.onAddTagByName}
          onAddSource={props.onAddSource}
          onUpdateSource={props.onUpdateSource}
          onRemoveSource={props.onRemoveSource}
          onRevealAsset={props.onRevealAsset}
          onRelinkAsset={props.onRelinkAsset}
          onTrashSelection={props.onTrashSelection}
          onRestoreSelection={props.onRestoreSelection}
          onPurgeSelection={props.onPurgeSelection}
        />
      ) : null}
    </aside>
  )
}
