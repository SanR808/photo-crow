import { useMemo, useState } from 'react'
import type { TagGroup, TagItem, TaxonomySnapshot } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { foldFolderText } from './navigation'
import { useI18n } from './preferences-store'
import { useAppStore, type TagGroupEditor } from './store'
import { readCollapsedTags, rememberCollapsedTags, toggleTagSection, UNGROUPED } from './tag-sections'

function matchingTags(tags: TagItem[], text: string) {
  const needle = foldFolderText(text.trim())
  return needle ? tags.filter(t => foldFolderText(t.name).includes(needle)) : tags
}

function splitTags(tags: TagItem[], groups: TagGroup[] = []) {
  const sections = groups.map(group => ({ group, tags: [] as TagItem[] }))
  const byId = new Map(sections.map(section => [section.group.id, section.tags]))
  const ungrouped: TagItem[] = []
  for (const tag of tags) {
    const list = (tag.groupId ? byId.get(tag.groupId) : undefined) ?? ungrouped
    list.push(tag)
  }
  return { sections, ungrouped }
}

export function SidebarTagGroups({ taxonomy, readOnly, onCreateTag, renderTags }: {
  taxonomy: TaxonomySnapshot
  readOnly: boolean
  onCreateTag: () => void
  renderTags: (tags: TagItem[]) => React.ReactNode
}) {
  const { t } = useI18n()
  const dialog = useAppStore(s => s.activeDialog)
  const setDialog = useAppStore(s => s.setDialog)
  const vaultId = useAppStore(s => s.snapshot?.vaultId)
  const [saved, setSaved] = useState(() => readCollapsedTags(vaultId))
  const [filtered, setFiltered] = useState(new Set<string>())
  const [filter, setFilter] = useState('')
  const { sections, ungrouped } = useMemo(
    () => splitTags(matchingTags(taxonomy.tags, filter), taxonomy.tagGroups),
    [taxonomy.tags, taxonomy.tagGroups, filter],
  )
  const searching = !!filter.trim()
  const visible = searching ? sections.filter(section => section.tags.length) : sections
  const collapsed = searching ? filtered : saved

  function heading(id: string, name: string) {
    const closed = collapsed.has(id)
    const label = t(closed ? 'sidebar.expandFolder' : 'sidebar.collapseFolder', { name })
    function toggle() {
      const next = toggleTagSection(collapsed, id)
      if (searching) return setFiltered(next)
      setSaved(next)
      rememberCollapsedTags(vaultId, next)
    }
    return (
      <h3>
        <button type="button" className="tag-group-toggle" data-testid="tag-group-toggle"
          aria-label={label} title={label} aria-expanded={!closed} onClick={toggle}>
          <span aria-hidden="true">{closed ? '▸' : '▾'}</span>
          <span className="sidebar-item-label" data-testid={id === UNGROUPED ? undefined : 'tag-group-name-label'}>{name}</span>
        </button>
      </h3>
    )
  }

  return (
    <section className="sidebar-section sidebar-section-card" data-testid="sidebar-tags-card" aria-label={t('sidebar.tags')}>
      <div className="sidebar-section-header">
        <h2 className="sidebar-section-title">{t('sidebar.tags')}</h2>
        <div className="sidebar-section-actions">
          <button type="button" className="btn-mini" disabled={readOnly} data-testid="btn-create-tag-group"
            onClick={() => { setFilter(''); setDialog({ type: 'tag-group', mode: 'create' }) }}>{t('sidebar.addTagGroup')}</button>
          <button type="button" className="btn-mini" disabled={readOnly} onClick={onCreateTag}>{t('sidebar.addTag')}</button>
        </div>
      </div>
      {taxonomy.tags.length > 0 && (
        <input type="search" className="sidebar-filter-input" aria-label={t('sidebar.tagFilterLabel')}
          placeholder={t('sidebar.tagFilterPlaceholder')} value={filter}
          onChange={e => { setFilter(e.target.value); setFiltered(new Set()) }} />
      )}
      {visible.map(({ group, tags }) => (
        <section key={group.id} data-tag-group-id={group.id} aria-label={group.name}>
          <div className="tag-group-header">
            {heading(group.id, group.name)}
            <button type="button" className="btn-mini" data-testid="tag-group-members"
              aria-label={t('sidebar.tagGroupMembersLabel', { name: group.name })} disabled={readOnly}
              onClick={() => setDialog({ type: 'tag-group', mode: 'members', group })}>{t('sidebar.tagGroupMembers')}</button>
            <button type="button" className="icon-btn" data-testid="tag-group-rename"
              title={t('sidebar.tagGroupRename')} aria-label={`${t('sidebar.tagGroupRename')} ${group.name}`} disabled={readOnly}
              onClick={() => setDialog({ type: 'tag-group', mode: 'rename', group })}>✎</button>
            <button type="button" className="icon-btn icon-btn-danger" data-testid="tag-group-delete"
              title={t('sidebar.tagGroupDelete')} aria-label={`${t('sidebar.tagGroupDelete')} ${group.name}`} disabled={readOnly}
              onClick={() => setDialog({ type: 'tag-group', mode: 'delete', group })}>×</button>
          </div>
          {!collapsed.has(group.id) && (tags.length ? renderTags(tags) : <p className="sidebar-empty">{t('sidebar.tagGroupEmpty')}</p>)}
        </section>
      ))}
      {ungrouped.length > 0 && (
        <div data-testid="ungrouped-tags">
          <div className="tag-group-header">{heading(UNGROUPED, t('sidebar.ungroupedTags'))}</div>
          {!collapsed.has(UNGROUPED) && renderTags(ungrouped)}
        </div>
      )}
      {!visible.length && !ungrouped.length && (
        <p className="sidebar-empty">{taxonomy.tags.length ? t('sidebar.noMatches') : t('sidebar.noTags')}</p>
      )}
      {dialog?.type === 'tag-group' && (
        <TagGroupDialog dialog={dialog} taxonomy={taxonomy} readOnly={readOnly} />
      )}
    </section>
  )
}

function TagGroupDialog({ dialog, taxonomy, readOnly }: {
  dialog: TagGroupEditor
  taxonomy: TaxonomySnapshot
  readOnly: boolean
}) {
  const { t } = useI18n()
  const [name, setName] = useState(dialog.mode === 'create' ? '' : dialog.group.name)
  const [filter, setFilter] = useState('')
  const [hideOtherGroups, setHideOtherGroups] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const groupNames = useMemo(
    () => new Map(taxonomy.tagGroups?.map(g => [g.id, g.name])), [taxonomy.tagGroups],
  )
  const close = () => useAppStore.getState().setDialog(null)
  const deleting = dialog.mode === 'delete'
  const title = {
    create: t('catalog.groups.create'),
    rename: t('sidebar.tagGroupRename'),
    members: t('catalog.groups.members'),
    delete: t('catalog.groups.delete'),
  }[dialog.mode]

  async function submit(tag?: TagItem) {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    const { changeTagGroup } = useAppStore.getState()
    let message: string | null
    switch (dialog.mode) {
      case 'create':
        message = await changeTagGroup({ action: 'create', name: name.trim() })
        break
      case 'rename':
        message = await changeTagGroup({ action: 'rename', id: dialog.group.id, name: name.trim() })
        break
      case 'delete':
        message = await changeTagGroup({ action: 'delete', id: dialog.group.id })
        break
      case 'members':
        if (!tag) return setBusy(false)
        message = await changeTagGroup({
          action: 'assign', tagId: tag.id, groupId: tag.groupId === dialog.group.id ? null : dialog.group.id,
        })
    }
    if (useAppStore.getState().activeDialog !== dialog) return
    setBusy(false)
    if (message) setError(message)
    else if (dialog.mode !== 'members') close()
  }

  if (dialog.mode === 'members') {
    const baseTags = hideOtherGroups
      ? taxonomy.tags.filter(tag => !tag.groupId || tag.groupId === dialog.group.id)
      : taxonomy.tags
    const tags = matchingTags(baseTags, filter)
    return (
      <ModalFrame title={title} titleId="tag-group-title" onClose={close}>
        <p className="modal-text">{t('catalog.groups.hint', { name })}</p>
        <input type="search" className="modal-input" autoFocus data-testid="tag-group-filter"
          aria-label={t('catalog.groups.search')} placeholder={t('catalog.groups.searchHint')} value={filter}
          onChange={e => setFilter(e.target.value)} />
        <label className="picker-filter-toggle">
          <input type="checkbox" data-testid="tag-group-hide-other"
            checked={hideOtherGroups} onChange={e => setHideOtherGroups(e.target.checked)} />
          <span>{t('catalog.groups.hideOtherGroups')}</span>
        </label>
        {!tags.length && <p className="modal-text">{taxonomy.tags.length ? t('sidebar.noMatches') : t('catalog.groups.createTagFirst')}</p>}
        <div className="picker-list" aria-busy={busy}>
          {tags.map(tag => {
            const selected = tag.groupId === dialog.group.id
            const groupName = tag.groupId && groupNames.get(tag.groupId)
            return (
              <label key={tag.id} className="picker-item tag-group-member">
                <input type="checkbox" data-testid={`tag-group-member-${tag.id}`} aria-label={`#${tag.name}`}
                  checked={selected} disabled={readOnly} aria-disabled={busy || readOnly}
                  onChange={() => void submit(tag)} />
                <span>#{tag.name}</span>
                <span className="inspector-muted">{selected ? t('catalog.groups.inGroup') : groupName || t('sidebar.ungroupedTags')}</span>
              </label>
            )
          })}
        </div>
        {error && <p role="alert" className="status-err">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-primary" data-testid="tag-group-done"
            disabled={busy} onClick={close}>{t('common.done')}</button>
        </div>
      </ModalFrame>
    )
  }

  return (
    <ModalFrame title={title} titleId="tag-group-title" onClose={close}>
      <form onSubmit={e => { e.preventDefault(); void submit() }}>
        {deleting
          ? <p className="modal-text">{t('catalog.groups.deleteHint', { name })}</p>
          : <input className="modal-input" data-testid="tag-group-name" aria-label={t('catalog.groups.name')}
              placeholder={t('catalog.groups.nameHint')} maxLength={100} autoFocus value={name}
              onChange={e => { setError(''); setName(e.target.value) }} />}
        {error && <p role="alert" className="status-err" data-testid="tag-group-error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus={deleting} onClick={close}>{t('common.cancel')}</button>
          <button type="submit" className={deleting ? 'btn btn-danger' : 'btn btn-primary'} data-testid="tag-group-confirm"
            disabled={readOnly || busy || !name.trim()}>{deleting ? t('sidebar.tagGroupDelete') : t('common.save')}</button>
        </div>
      </form>
    </ModalFrame>
  )
}
