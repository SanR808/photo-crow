import { useEffect, useMemo, useRef, useState } from 'react'
import type { AssetDetail, AssetScope, FolderItem, TagItem } from '@photo-crow/shared-types'
import { buildFolderMap, filterFolderTargets, foldFolderText, getFolderPath } from './navigation'
import { useI18n } from './preferences-store'
import { useAppStore, type ActiveDialog } from './store'

type DialogsProps = {
  dialog: ActiveDialog
  folders: FolderItem[]
  tags: TagItem[]
  activeDetail: AssetDetail | null
  selectedCount: number
  activeScope?: AssetScope
  activeFolderId?: string | null
  onJumpToFolder?: (folderId: string) => void
  onClose: (returnFocusToGrid?: boolean) => void
  onCreateFolder: (name: string, parentId: string | null) => Promise<FolderItem | null>
  onRenameFolder: (folderId: string, name: string) => Promise<FolderItem | null>
  onMoveFolder: (folderId: string, newParentId: string | null) => Promise<FolderItem | null>
  onConfirmDeleteFolder: (folderId: string) => Promise<void>
  onSetFolderForSelection: (folderId: string, assign: boolean) => Promise<void>
  onCreateTag: (name: string) => Promise<TagItem | null>
  onRenameTag: (tagId: string, name: string) => Promise<TagItem | null>
  onDeleteTag: (tagId: string) => Promise<void>
  onSetTagForSelection: (tagId: string, assign: boolean) => Promise<void>
  onAddTagByNameForSelection: (name: string) => Promise<TagItem | null>
  onConfirmPurge?: (okIds: string[]) => Promise<void>
  onConfirmPurgeMissing?: (missingIds: string[]) => Promise<void>
  onOpenPurgeMissingConfirm?: (preview: import('@photo-crow/shared-types').PurgePreview) => void
}

export function ModalFrame({
  title,
  titleId,
  onClose,
  wide = false,
  locked = false,
  preventCancel = false,
  testId,
  children,
}: {
  title: string
  titleId: string
  onClose: () => void
  wide?: boolean
  locked?: boolean
  preventCancel?: boolean
  testId?: string
  children: React.ReactNode
}) {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement | null>(null)
  const lockedRef = useRef(locked)
  lockedRef.current = locked
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (!dialog.open) {
      dialog.showModal()
    }

    const handleClose = () => {
      dialog.returnValue = ''
      onCloseRef.current()
    }
    dialog.addEventListener('close', handleClose)

    // Fallback for engines without native <dialog closedby="any">.
    let cleanupFallback: (() => void) | undefined
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect()
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
      }
      let pressedOutside = false
      const onDown = (e: PointerEvent) => {
        pressedOutside = outside(e)
      }
      const onUp = (e: PointerEvent) => {
        if (!lockedRef.current && pressedOutside && outside(e)) dialog.close()
      }
      dialog.addEventListener('pointerdown', onDown)
      dialog.addEventListener('pointerup', onUp)
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onDown)
        dialog.removeEventListener('pointerup', onUp)
      }
    }

    return () => {
      dialog.removeEventListener('close', handleClose)
      cleanupFallback?.()
      if (dialog.open) dialog.close()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      className={wide ? 'modal-dialog modal-dialog-wide' : 'modal-dialog'}
      aria-labelledby={titleId}
      data-testid={testId}
      onCancel={e => { if (locked || preventCancel) e.preventDefault() }}
      {...({ closedby: locked || preventCancel ? 'none' : 'any' } as Record<string, string>)}
    >
      <div className="modal-header">
        <h1 id={titleId} className="modal-title">{title}</h1>
        <button type="button" className="icon-btn" aria-label={t('common.closeWindow')} disabled={locked} onClick={() => ref.current?.close()}>
          ×
        </button>
      </div>
      <div className="modal-content">{children}</div>
    </dialog>
  )
}

function getDescendantIds(rootId: string, folders: FolderItem[]): Set<string> {
  const set = new Set<string>([rootId])
  let grew = true
  while (grew) {
    grew = false
    for (const f of folders) {
      if (f.parentId && set.has(f.parentId) && !set.has(f.id)) {
        set.add(f.id)
        grew = true
      }
    }
  }
  return set
}

export function Dialogs(props: DialogsProps) {
  const { t, formatBytes } = useI18n()
  const { dialog, folders, tags, activeDetail, selectedCount } = props
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [inputValue, setInputValue] = useState('')
  const pickerInput = useRef<HTMLInputElement>(null)
  const activeRow = useRef<HTMLButtonElement>(null)
  const [feedback, setFeedback] = useState('')
  const [saving, setSaving] = useState(false)
  const multiple = selectedCount > 1

  useEffect(() => {
    setQuery('')
    setActiveIndex(0)
    setFeedback('')
    pickerInput.current?.focus()
    if (dialog?.type === 'rename-folder') setInputValue(dialog.folder.name)
    else if (dialog?.type === 'rename-tag') setInputValue(dialog.tag.name)
    else setInputValue('')
  }, [dialog])

  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, query])

  async function apply(work: () => Promise<unknown>, message: string, close = false) {
    if (saving) return
    setSaving(true)
    try {
      const result = await work()
      const state = useAppStore.getState()
      if (state.activeDialog !== dialog) return
      if (result === null || state.errorMessage) {
        setFeedback(state.errorMessage ?? t('catalog.applyError'))
      } else if (close) {
        props.onClose(true)
      } else {
        setFeedback(message)
        setQuery('')
        setActiveIndex(0)
        pickerInput.current?.focus()
      }
    } finally {
      setSaving(false)
    }
  }

  const folderMap = useMemo(() => buildFolderMap(folders), [folders])

  const filteredFolders = useMemo(() => filterFolderTargets(folders, query), [folders, query])

  const filteredTags = useMemo(() => {
    const needle = foldFolderText(query.trim())
    if (!needle) return tags
    return tags.filter(t => foldFolderText(t.name).includes(needle))
  }, [tags, query])

  if (!dialog) return null

  if (dialog.type === 'folder-jump') {
    const jumpMatches = filteredFolders
    const safeIndex = jumpMatches.length > 0 ? Math.min(Math.max(0, activeIndex), jumpMatches.length - 1) : -1
    const activeJump = safeIndex >= 0 ? jumpMatches[safeIndex] : null

    const handleJumpKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyJ') {
        e.preventDefault()
        if (!e.repeat) (e.currentTarget.closest('dialog') as HTMLDialogElement | null)?.close()
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (jumpMatches.length > 0) setActiveIndex(i => (i + 1) % jumpMatches.length)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (jumpMatches.length > 0) setActiveIndex(i => (i - 1 + jumpMatches.length) % jumpMatches.length)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (!activeJump) return
        props.onClose(true)
        props.onJumpToFolder?.(activeJump.folder.id)
      }
    }

    return (
      <ModalFrame
        title={t('sidebar.findFolderLabel')}
        titleId="folder-jump-title"
        testId="folder-jump-modal"
        onClose={() => props.onClose(true)}
      >
        <input
          ref={pickerInput}
          type="text"
          autoFocus
          className="modal-input"
          data-testid="folder-jump-input"
          aria-label={t('catalog.folders.jumpSearch')}
          role="combobox"
          aria-expanded={jumpMatches.length > 0}
          aria-controls="folder-jump-list"
          aria-autocomplete="list"
          aria-activedescendant={activeJump ? `folder-jump-opt-${activeJump.folder.id}` : undefined}
          placeholder={t('catalog.folders.jumpHint')}
          value={query}
          onChange={e => {
            setQuery(e.target.value)
            setActiveIndex(0)
          }}
          onKeyDown={handleJumpKeyDown}
        />
        <div
          id="folder-jump-list"
          role="listbox"
          aria-label={t('catalog.folders.results')}
          className="picker-list"
          hidden={jumpMatches.length === 0}
        >
          {jumpMatches.map(({ folder, path }, idx) => {
            const isCurrent = props.activeScope === 'folder' && props.activeFolderId === folder.id
            return (
              <button
                key={folder.id}
                type="button"
                role="option"
                id={`folder-jump-opt-${folder.id}`}
                aria-selected={idx === safeIndex}
                ref={idx === safeIndex ? activeRow : undefined}
                data-testid={`folder-jump-item-${folder.id}`}
                data-folder-id={folder.id}
                data-folder-path={path}
                className={idx === safeIndex ? 'picker-item picker-item-active' : 'picker-item'}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  props.onClose(true)
                  props.onJumpToFolder?.(folder.id)
                }}
              >
                <span className="folder-jump-path">{path}</span>
                <span className="picker-mark">{isCurrent ? t('catalog.folders.current') : folder.assetCount}</span>
              </button>
            )
          })}
        </div>
        {jumpMatches.length === 0 && (
          <p className="modal-text" data-testid="folder-jump-empty" role="status">
            {folders.length === 0 ? t('catalog.folders.empty') : t('catalog.folders.missing')}
          </p>
        )}
        <div className="folder-jump-footer">
          <span className="inspector-muted">{t('catalog.folders.keys')}</span>
          <button type="button" className="btn" onClick={() => props.onClose(true)}>
            {t('common.cancel')}
          </button>
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'folder-picker') {
    const assignedIds = new Set(activeDetail && selectedCount === 1 ? activeDetail.folderIds : [])
    const exactMatch = folders.find(f => foldFolderText(f.name) === foldFolderText(query.trim()))
    const setFolder = (id: string, assign: boolean, close = false) =>
      apply(() => props.onSetFolderForSelection(id, assign),
        assign ? t('catalog.folders.added') : t('catalog.folders.removed'), close)

    const handleKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || saving) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIndex(i => Math.min(Math.max(0, filteredFolders.length - 1), i + 1))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex(i => Math.max(0, i - 1))
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const trimmed = query.trim()
        if (filteredFolders[activeIndex]) {
          const target = filteredFolders[activeIndex].folder
          await setFolder(target.id, multiple ? !(e.ctrlKey || e.metaKey) : !assignedIds.has(target.id), true)
        } else if (trimmed && !exactMatch && !e.ctrlKey && !e.metaKey) {
          const created = await props.onCreateFolder(trimmed, null)
          if (created && useAppStore.getState().activeDialog === dialog) {
            await setFolder(created.id, true, true)
          }
        }
      }
    }

    return (
      <ModalFrame
        title={t('catalog.folders.assign', { count: selectedCount || 1 })}
        titleId="folder-picker-title"
        onClose={() => props.onClose(true)}
      >
        <input
          type="search"
          ref={pickerInput}
          readOnly={saving}
          className="modal-input"
          aria-label={t('catalog.folders.search')}
          placeholder={t('catalog.folders.searchHint')}
          maxLength={120}
          autoFocus
          value={query}
          onChange={e => {
            setQuery(e.target.value)
            setActiveIndex(0)
          }}
          onKeyDown={e => void handleKeyDown(e)}
        />
        {multiple && <span className="inspector-muted">{t('catalog.folders.assignKeys')}</span>}
        {feedback && <span role="status">{feedback}</span>}
        <ul className="picker-list">
          {filteredFolders.map(({ folder, path }, idx) => {
            const assigned = assignedIds.has(folder.id)
            return (
              <li key={folder.id} className="picker-row">
                <button
                  type="button"
                  ref={idx === activeIndex ? activeRow : undefined}
                  disabled={saving}
                  className={idx === activeIndex ? 'picker-item picker-item-active' : 'picker-item'}
                  onClick={() => {
                    void setFolder(folder.id, !assigned)
                  }}
                >
                  <span>{path}</span>
                  <span className="picker-mark">{assigned ? t('catalog.folders.assigned') : t('catalog.add')}</span>
                </button>
                {multiple && <button type="button" className="btn-mini" disabled={saving}
                  aria-label={t('catalog.folders.removeSelected', { path })}
                  onClick={() => void setFolder(folder.id, false)}>{t('catalog.folders.remove')}</button>}
              </li>
            )
          })}
          {query.trim() && !exactMatch && (
            <li>
              <button
                type="button"
                className="picker-item picker-item-create"
                onClick={() => {
                  void props.onCreateFolder(query.trim(), null).then(created => {
                    if (created && useAppStore.getState().activeDialog === dialog) {
                      void setFolder(created.id, true, true)
                    }
                  })
                }}
              >
                <span>{t('catalog.folders.createNamed', { name: query.trim() })}</span>
              </button>
            </li>
          )}
        </ul>
        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={() => props.onClose(true)}>
            {t('common.done')}
          </button>
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'tag-picker') {
    const assigned = activeDetail && selectedCount === 1 ? activeDetail.tags : []
    const assignedIds = new Set(assigned.map(t => t.id))

    const handleSubmit = async (e: React.FormEvent) => {
      e.preventDefault()
      const trimmed = query.trim()
      if (!trimmed) return
      await apply(() => props.onAddTagByNameForSelection(trimmed), t('catalog.tags.added', { name: trimmed }))
    }

    const remove = (tag: TagItem) =>
      apply(() => props.onSetTagForSelection(tag.id, false), t('catalog.tags.removed', { name: tag.name }))

    return (
      <ModalFrame
        title={t('catalog.tags.assign', { count: selectedCount || 1 })}
        titleId="tag-picker-title"
        onClose={() => props.onClose(true)}
      >
        <form className="inline-form" onSubmit={e => void handleSubmit(e)}>
          <input
            type="text"
            className="modal-input"
            aria-label={t('catalog.tags.search')}
            ref={pickerInput}
            readOnly={saving}
            placeholder={t('catalog.tags.searchHint')}
            maxLength={100}
            autoFocus
            value={query}
            onChange={e => { setQuery(e.target.value); setActiveIndex(0) }}
            onKeyDown={e => {
              if (!multiple || e.nativeEvent.isComposing || saving) return
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const delta = e.key === 'ArrowDown' ? 1 : -1
                setActiveIndex(i => Math.max(0, Math.min(filteredTags.length - 1, i + delta)))
              } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                if (filteredTags[activeIndex]) void remove(filteredTags[activeIndex])
              }
            }}
          />
          <button type="submit" className="btn btn-primary" disabled={saving || !query.trim()}>
            {t('catalog.add')}
          </button>
        </form>
        {multiple && <span className="inspector-muted">{t('catalog.tags.assignKeys')}</span>}
        {feedback && <span role="status">{feedback}</span>}

        {assigned.length > 0 && (
          <div className="chip-row">
            {assigned.map(tag => (
              <button
                key={tag.id}
                type="button"
                className="chip chip-active"
                onClick={() => void props.onSetTagForSelection(tag.id, false)}
              >
                <span>#{tag.name}</span>
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}

        <ul className="picker-list">
          {filteredTags.map((tag, idx) => {
            const isOn = assignedIds.has(tag.id)
            return (
              <li key={tag.id} className="picker-row">
                <button
                  type="button"
                  disabled={saving}
                  ref={multiple && idx === activeIndex ? activeRow : undefined}
                  className={multiple && idx === activeIndex ? 'picker-item picker-item-active' : 'picker-item'}
                  onClick={() => void apply(() => props.onSetTagForSelection(tag.id, !isOn),
                    isOn ? t('catalog.tags.removed', { name: tag.name }) : t('catalog.tags.added', { name: tag.name }))}
                >
                  <span>#{tag.name}</span>
                  <span className="picker-mark">{multiple ? t('catalog.add') : isOn ? t('catalog.tags.assigned') : `${tag.assetCount}`}</span>
                </button>
                {multiple && <button type="button" className="btn-mini" disabled={saving}
                  aria-label={t('catalog.tags.removeSelected', { name: tag.name })}
                  onClick={() => void remove(tag)}>{t('catalog.tags.remove')}</button>}
              </li>
            )
          })}
        </ul>
        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={() => props.onClose(true)}>
            {t('common.done')}
          </button>
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'create-folder') {
    return (
      <ModalFrame title={t('catalog.folders.new')} titleId="create-folder-title" onClose={() => props.onClose(false)}>
        <form
          onSubmit={e => {
            e.preventDefault()
            if (!inputValue.trim()) return
            void props.onCreateFolder(inputValue.trim(), dialog.parentId).then(res => {
              if (res) props.onClose(false)
            })
          }}
        >
          <input
            type="text"
            className="modal-input"
            aria-label={t('catalog.folders.newName')}
            placeholder={t('catalog.folders.name')}
            maxLength={120}
            autoFocus
            value={inputValue}
            onChange={e => setInputValue(e.target.value)}
          />
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => props.onClose(false)}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary">
              {t('catalog.create')}
            </button>
          </div>
        </form>
      </ModalFrame>
    )
  }

  if (dialog.type === 'rename-folder') {
    return (
      <ModalFrame title={t('catalog.folders.rename')} titleId="rename-folder-title" onClose={() => props.onClose(false)}>
        <form
          onSubmit={e => {
            e.preventDefault()
            if (!inputValue.trim()) return
            void props.onRenameFolder(dialog.folder.id, inputValue.trim()).then(res => {
              if (res) props.onClose(false)
            })
          }}
        >
          <input
            type="text"
            className="modal-input"
            aria-label={t('catalog.folders.renameTo')}
            maxLength={120}
            autoFocus
            value={inputValue}
            onChange={e => setInputValue(e.target.value)}
          />
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => props.onClose(false)}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary">
              {t('common.save')}
            </button>
          </div>
        </form>
      </ModalFrame>
    )
  }

  if (dialog.type === 'move-folder') {
    const blocked = getDescendantIds(dialog.folder.id, folders)
    const targets = folders.filter(f => !blocked.has(f.id))

    return (
      <ModalFrame
        title={t('catalog.folders.move', { name: dialog.folder.name })}
        titleId="move-folder-title"
        onClose={() => props.onClose(false)}
      >
        <ul className="picker-list">
          <li>
            <button
              type="button"
              className="picker-item"
              onClick={() => {
                void props.onMoveFolder(dialog.folder.id, null).then(res => {
                  if (res) props.onClose(false)
                })
              }}
            >
              <span>{t('catalog.folders.root')}</span>
              {dialog.folder.parentId === null && <span className="picker-mark">{t('catalog.folders.current')}</span>}
            </button>
          </li>
          {targets.map(f => (
            <li key={f.id}>
              <button
                type="button"
                className="picker-item"
                onClick={() => {
                  void props.onMoveFolder(dialog.folder.id, f.id).then(res => {
                    if (res) props.onClose(false)
                  })
                }}
              >
                <span>{getFolderPath(f, folderMap)}</span>
                {dialog.folder.parentId === f.id && <span className="picker-mark">{t('catalog.folders.current')}</span>}
              </button>
            </li>
          ))}
        </ul>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => props.onClose(false)}>
            {t('common.cancel')}
          </button>
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'delete-folder') {
    const { preview } = dialog
    return (
      <ModalFrame
        title={t('catalog.folders.delete', { name: preview.folderName })}
        titleId="delete-folder-title"
        onClose={() => props.onClose(false)}
      >
        <p className="modal-text">
          {t('catalog.folders.children')}<strong>{preview.descendantFolderCount}</strong>{t('catalog.folders.links')}<strong>{preview.membershipCount}</strong>{t('catalog.folders.affected')}<strong>{preview.affectedAssetCount}</strong>.
        </p>
        <p className="modal-text">
          {t('catalog.folders.deleteHint')}
        </p>
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus onClick={() => props.onClose(false)}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => void props.onConfirmDeleteFolder(preview.folderId)}
          >
            {t('sidebar.deleteFolder')}
          </button>
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'create-tag') {
    return (
      <ModalFrame title={t('catalog.tags.new')} titleId="create-tag-title" onClose={() => props.onClose(false)}>
        <form
          onSubmit={e => {
            e.preventDefault()
            if (!inputValue.trim()) return
            void props.onCreateTag(inputValue.trim()).then(res => {
              if (res) props.onClose(false)
            })
          }}
        >
          <input
            type="text"
            className="modal-input"
            aria-label={t('catalog.tags.newName')}
            placeholder={t('catalog.tags.example')}
            maxLength={100}
            autoFocus
            value={inputValue}
            onChange={e => setInputValue(e.target.value)}
          />
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => props.onClose(false)}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary">
              {t('catalog.create')}
            </button>
          </div>
        </form>
      </ModalFrame>
    )
  }

  if (dialog.type === 'rename-tag') {
    return (
      <ModalFrame title={t('sidebar.renameTag')} titleId="rename-tag-title" onClose={() => props.onClose(false)}>
        <p className="modal-text">
          {t('catalog.tags.renameHint', { count: dialog.tag.assetCount })}
        </p>
        <form
          onSubmit={e => {
            e.preventDefault()
            if (!inputValue.trim()) return
            void props.onRenameTag(dialog.tag.id, inputValue.trim()).then(res => {
              if (res) props.onClose(false)
            })
          }}
        >
          <input
            type="text"
            className="modal-input"
            aria-label={t('catalog.tags.renameTo')}
            maxLength={100}
            autoFocus
            value={inputValue}
            onChange={e => setInputValue(e.target.value)}
          />
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => props.onClose(false)}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary">
              {t('common.save')}
            </button>
          </div>
        </form>
      </ModalFrame>
    )
  }

  if (dialog.type === 'delete-tag') {
    return (
      <ModalFrame
        title={t('catalog.tags.delete', { name: dialog.tag.name })}
        titleId="delete-tag-title"
        onClose={() => props.onClose(false)}
      >
        <p className="modal-text">
          {t('catalog.tags.deleteHint', { count: dialog.tag.assetCount })}
        </p>
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus onClick={() => props.onClose(false)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void props.onDeleteTag(dialog.tag.id)}>
            {t('sidebar.deleteTag')}
          </button>
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'purge-confirm') {
    const { preview } = dialog
    return (
      <ModalFrame
        title={t('catalog.trash.confirm')}
        titleId="purge-confirm-title"
        testId="purge-confirm-modal"
        onClose={() => props.onClose(false)}
      >
        <p className="modal-text">
          {t('catalog.trash.ready')}<strong>{preview.okCount}</strong> ({formatBytes(preview.totalBytes)}).
          {preview.blockedCount > 0 && (
            <>
              {' '}{t('catalog.trash.blocked')}<strong>{preview.blockedCount}</strong>.
            </>
          )}
        </p>
        <p className="modal-text">
          {t('catalog.trash.hint')}
        </p>
        {preview.missingItems.length > 0 && (
          <div className="purge-missing-box">
            <p className="modal-text">
              <strong>{t('catalog.trash.missingList', { count: preview.missingItems.length })}</strong>
            </p>
            <ul className="purge-missing-list">
              {preview.missingItems.slice(0, 8).map(item => (
                <li key={item.id} title={item.relPath}>
                  {item.fileName}
                </li>
              ))}
              {preview.missingItems.length > 8 && (
                <li>{t('catalog.trash.more', { count: preview.missingItems.length - 8 })}</li>
              )}
            </ul>
            {props.onOpenPurgeMissingConfirm && (
              <button
                type="button"
                className="btn-mini btn-mini-danger"
                onClick={() => props.onOpenPurgeMissingConfirm?.(preview)}
              >
                {t('catalog.trash.removeMissing', { count: preview.missingItems.length })}
              </button>
            )}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus onClick={() => props.onClose(false)}>
            {t('common.cancel')}
          </button>
          {preview.okCount > 0 && props.onConfirmPurge && (
            <button
              type="button"
              className="btn btn-danger"
              data-testid="confirm-purge-btn"
              onClick={() => void props.onConfirmPurge?.(preview.okIds)}
            >
              {t('catalog.trash.purge', { count: preview.okCount })}
            </button>
          )}
        </div>
      </ModalFrame>
    )
  }

  if (dialog.type === 'purge-missing-confirm') {
    const { preview } = dialog
    return (
      <ModalFrame
        title={t('catalog.trash.confirmMissing', { count: preview.missingItems.length })}
        titleId="purge-missing-confirm-title"
        testId="purge-missing-confirm-modal"
        onClose={() => props.onClose(false)}
      >
        <p className="modal-text">
          {t('catalog.trash.missingHint')}
          <strong>{t('catalog.trash.missingSafe')}</strong>
        </p>
        <ul className="purge-missing-list">
          {preview.missingItems.slice(0, 12).map(item => (
            <li key={item.id} title={item.relPath}>
              {item.fileName} <span className="inspector-muted">({item.relPath})</span>
            </li>
          ))}
          {preview.missingItems.length > 12 && (
            <li>{t('catalog.trash.more', { count: preview.missingItems.length - 12 })}</li>
          )}
        </ul>
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus onClick={() => props.onClose(false)}>
            {t('common.cancel')}
          </button>
          {props.onConfirmPurgeMissing && (
            <button
              type="button"
              className="btn btn-danger"
              data-testid="confirm-purge-missing-btn"
              onClick={() => void props.onConfirmPurgeMissing?.(preview.missingIds)}
            >
              {t('catalog.trash.removeMissing', { count: preview.missingItems.length })}
            </button>
          )}
        </div>
      </ModalFrame>
    )
  }

  return null
}
