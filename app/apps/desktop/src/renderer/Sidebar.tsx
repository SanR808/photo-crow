import { useEffect, useMemo, useRef, useState } from 'react'
import type { AssetScope, FolderItem, TagItem, TaxonomySnapshot } from '@photo-crow/shared-types'
import {
  CARD_DRAG_MIME,
  canAcceptCardDrop,
  isInternalCardDragTransfer,
  type CardDragPayload,
} from './card-drag'
import {
  FOLDER_DRAG_MIME,
  evaluateFolderDrop,
  isInternalFolderDragTransfer,
  type FolderDragPayload,
} from './folder-drag'
import { isExternalFileDropTransfer } from './external-drop'
import { SidebarTagGroups } from './TagGroups'
import { buildFolderMap, getFolderAncestorIds, getFolderParentPath, getFolderPath } from './navigation'
import { useI18n } from './preferences-store'
import { useFolderStyles } from './FolderStyles'

type SidebarProps = {
  smartFolders?: React.ReactNode
  taxonomy: TaxonomySnapshot
  scope: AssetScope
  activeFolderId: string | null
  activeTagIds: string[]
  recentFolderIds?: string[]
  ready: boolean
  onSelectScope: (scope: AssetScope) => void
  onSelectFolder: (folderId: string) => void
  onOpenFolderJump?: () => void
  onToggleTagFilter: (tagId: string) => void
  onCreateFolder: (parentId: string | null) => void
  onRenameFolder: (folder: FolderItem) => void
  onMoveFolder: (folder: FolderItem) => void
  onDeleteFolder: (folderId: string) => void
  onCreateTag: () => void
  onRenameTag: (tag: TagItem) => void
  onDeleteTag: (tag: TagItem) => void
  onOpenSimilar?: () => void
  onOpenImportHistory?: () => void
  onExportFolder?: (folderId: string) => void
  readOnly?: boolean
  activeCardDrag?: CardDragPayload | null
  activeFolderDrag?: FolderDragPayload | null
  vaultId?: string | null
  sessionId?: string | null
  purging?: boolean
  onDropCardsOnFolder?: (folderId: string, token: string) => Promise<void>
  onStartFolderTreeDrag?: (event: React.DragEvent, folderId: string) => void
  onEndFolderTreeDrag?: () => void
  onDropFolderOnTarget?: (newParentId: string | null, token: string) => Promise<boolean>
  externalDropAllowed?: boolean
  onExternalDropOnFolder?: (folderId: string) => void
  onExternalHoverFolder?: (folderId: string | null) => void
}

type FolderNode = {
  folder: FolderItem
  children: FolderNode[]
}

function buildFolderTree(folders: FolderItem[]): FolderNode[] {
  const map = new Map<string, FolderNode>()
  for (const folder of folders) {
    map.set(folder.id, { folder, children: [] })
  }
  const roots: FolderNode[] = []
  for (const folder of folders) {
    const node = map.get(folder.id)!
    if (folder.parentId && map.has(folder.parentId)) {
      map.get(folder.parentId)!.children.push(node)
    } else {
      roots.push(node)
    }
  }
  return roots
}

const SCOPE_ITEMS: Array<{ id: AssetScope; labelKey: 'sidebar.scope.all' | 'sidebar.scope.inbox' | 'sidebar.scope.untagged' | 'sidebar.scope.unfoldered' | 'sidebar.scope.missing' | 'sidebar.scope.trash'; countKey: keyof TaxonomySnapshot['counts'] }> = [
  { id: 'all', labelKey: 'sidebar.scope.all', countKey: 'all' },
  { id: 'inbox', labelKey: 'sidebar.scope.inbox', countKey: 'inbox' },
  { id: 'untagged', labelKey: 'sidebar.scope.untagged', countKey: 'untagged' },
  { id: 'unfoldered', labelKey: 'sidebar.scope.unfoldered', countKey: 'unfoldered' },
  { id: 'missing', labelKey: 'sidebar.scope.missing', countKey: 'missing' },
  { id: 'trash', labelKey: 'sidebar.scope.trash', countKey: 'trash' },
]

function hasTransferType(
  types: readonly string[] | DOMStringList | null | undefined,
  target: string,
): boolean {
  if (!types) return false
  if ('contains' in types && typeof types.contains === 'function') {
    return types.contains(target)
  }
  if ('includes' in types && typeof types.includes === 'function') {
    return types.includes(target)
  }
  return Array.from(types).includes(target)
}

export function Sidebar({
  smartFolders,
  taxonomy,
  scope,
  activeFolderId,
  activeTagIds,
  recentFolderIds,
  ready,
  onSelectScope,
  onSelectFolder,
  onOpenFolderJump,
  onToggleTagFilter,
  onCreateFolder,
  onRenameFolder,
  onMoveFolder,
  onDeleteFolder,
  onCreateTag,
  onRenameTag,
  onDeleteTag,
  onOpenSimilar,
  onOpenImportHistory,
  onExportFolder,
  readOnly = false,
  activeCardDrag = null,
  activeFolderDrag = null,
  vaultId = null,
  sessionId = null,
  purging = false,
  onDropCardsOnFolder,
  onStartFolderTreeDrag,
  onEndFolderTreeDrag,
  onDropFolderOnTarget,
  externalDropAllowed = false,
  onExternalDropOnFolder,
  onExternalHoverFolder,
}: SidebarProps) {
  const { t } = useI18n()
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [dropTargetFolderId, setDropTargetFolderId] = useState<string | null>(null)
  const [externalDropTargetId, setExternalDropTargetId] = useState<string | null>(null)
  const [folderDropHover, setFolderDropHover] = useState<{
    targetParentId: string | null
    valid: boolean
  } | null>(null)
  const dragOriginRef = useRef<{ folderId: string; allowed: boolean } | null>(null)

  useEffect(() => {
    const clearDragOrigin = () => {
      dragOriginRef.current = null
    }
    window.addEventListener('pointerup', clearDragOrigin)
    window.addEventListener('mouseup', clearDragOrigin)
    window.addEventListener('blur', clearDragOrigin)
    window.addEventListener('dragend', clearDragOrigin)
    return () => {
      window.removeEventListener('pointerup', clearDragOrigin)
      window.removeEventListener('mouseup', clearDragOrigin)
      window.removeEventListener('blur', clearDragOrigin)
      window.removeEventListener('dragend', clearDragOrigin)
    }
  }, [])

  const recordFolderDragOrigin = (
    event: React.PointerEvent | React.MouseEvent,
    folderId: string,
    checkControls: boolean,
  ) => {
    const blocked =
      checkControls &&
      event.target instanceof Element &&
      Boolean(event.target.closest('.tree-toggle, .sidebar-row-actions, .folder-style-trigger'))
    dragOriginRef.current = { folderId, allowed: !blocked }
  }

  const handleFolderDragStart = (event: React.DragEvent, folderId: string) => {
    const origin = dragOriginRef.current
    dragOriginRef.current = null
    if (event.target instanceof Element && event.target.closest('.tree-toggle, .sidebar-row-actions, .folder-style-trigger')) {
      event.preventDefault()
      return
    }
    if (event.nativeEvent.isTrusted && (!origin || origin.folderId !== folderId || !origin.allowed)) {
      event.preventDefault()
      return
    }
    onStartFolderTreeDrag?.(event, folderId)
  }

  const folderMap = useMemo(() => buildFolderMap(taxonomy.folders), [taxonomy.folders])
  const appearance = useFolderStyles(sessionId, !ready || readOnly || purging, folderMap)
  const validFolderIds = useMemo(() => new Set(taxonomy.folders.map(f => f.id)), [taxonomy.folders])
  const recentFolders = useMemo(
    () =>
      (recentFolderIds ?? [])
        .map(id => folderMap.get(id))
        .filter((f): f is FolderItem => Boolean(f)),
    [recentFolderIds, folderMap],
  )
  const tree = useMemo(() => buildFolderTree(taxonomy.folders), [taxonomy.folders])

  useEffect(() => {
    if (!activeCardDrag || (dropTargetFolderId && !folderMap.has(dropTargetFolderId))) {
      setDropTargetFolderId(null)
    }
  }, [activeCardDrag, dropTargetFolderId, folderMap])

  useEffect(() => {
    if (
      !activeFolderDrag ||
      (folderDropHover !== null &&
        folderDropHover.targetParentId !== null &&
        !folderMap.has(folderDropHover.targetParentId))
    ) {
      setFolderDropHover(null)
    }
  }, [activeFolderDrag, folderDropHover, folderMap])

  useEffect(() => {
    if (!externalDropAllowed || (externalDropTargetId && !folderMap.has(externalDropTargetId))) {
      setExternalDropTargetId(null)
    }
  }, [externalDropAllowed, externalDropTargetId, folderMap])

  useEffect(() => {
    onExternalHoverFolder?.(externalDropTargetId)
  }, [externalDropTargetId, onExternalHoverFolder])

  const folderDropProps = (folderId: string) => {
    const canExternalDrop = (e: React.DragEvent) =>
      Boolean(
        externalDropAllowed &&
          !activeCardDrag &&
          !activeFolderDrag &&
          e.nativeEvent.isTrusted &&
          isExternalFileDropTransfer(e.dataTransfer?.types),
      )

    const canCardOver = (e: React.DragEvent) =>
      canAcceptCardDrop(activeCardDrag ?? null, {
        ready,
        readOnly,
        purging,
        scope,
        vaultId: vaultId ?? null,
        sessionId: sessionId ?? null,
        targetFolderId: folderId,
        validFolderIds,
        transferTypes: e.dataTransfer?.types,
      })

    const handleFolderDragOver = (e: React.DragEvent) => {
      const verdict = evaluateFolderDrop(activeFolderDrag ?? null, {
        ready,
        readOnly,
        purging,
        vaultId: vaultId ?? null,
        sessionId: sessionId ?? null,
        targetParentId: folderId,
        folders: taxonomy.folders,
        transferTypes: e.dataTransfer?.types,
      })
      if (verdict.allowed) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setFolderDropHover(cur =>
          cur?.targetParentId === folderId && cur.valid ? cur : { targetParentId: folderId, valid: true },
        )
      } else if (verdict.reason === 'self' || verdict.reason === 'descendant') {
        setFolderDropHover(cur =>
          cur?.targetParentId === folderId && !cur.valid ? cur : { targetParentId: folderId, valid: false },
        )
      } else {
        setFolderDropHover(cur => (cur?.targetParentId === folderId ? null : cur))
      }
    }

    return {
      onDragEnter: (e: React.DragEvent) => {
        if (activeCardDrag && isInternalCardDragTransfer(e.dataTransfer?.types)) {
          if (!canCardOver(e)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDropTargetFolderId(folderId)
          return
        }
        if (activeFolderDrag && isInternalFolderDragTransfer(e.dataTransfer?.types)) {
          handleFolderDragOver(e)
          return
        }
        if (canExternalDrop(e)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setExternalDropTargetId(folderId)
        }
      },
      onDragOver: (e: React.DragEvent) => {
        if (activeCardDrag && isInternalCardDragTransfer(e.dataTransfer?.types)) {
          if (!canCardOver(e)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          if (dropTargetFolderId !== folderId) setDropTargetFolderId(folderId)
          return
        }
        if (activeFolderDrag && isInternalFolderDragTransfer(e.dataTransfer?.types)) {
          handleFolderDragOver(e)
          return
        }
        if (canExternalDrop(e)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setExternalDropTargetId(cur => (cur === folderId ? cur : folderId))
        }
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDropTargetFolderId(cur => (cur === folderId ? null : cur))
          setFolderDropHover(cur => (cur?.targetParentId === folderId ? null : cur))
          setExternalDropTargetId(cur => (cur === folderId ? null : cur))
        }
      },
      onDrop: (e: React.DragEvent) => {
        if (activeFolderDrag && isInternalFolderDragTransfer(e.dataTransfer?.types)) {
          setFolderDropHover(cur => (cur?.targetParentId === folderId ? null : cur))
          const token = e.dataTransfer?.getData(FOLDER_DRAG_MIME) || ''
          e.preventDefault()
          e.stopPropagation()
          if (onDropFolderOnTarget) {
            void onDropFolderOnTarget(folderId, token).then(moved => {
              if (moved) {
                setCollapsed(prev => {
                  if (!prev.has(folderId)) return prev
                  const next = new Set(prev)
                  next.delete(folderId)
                  return next
                })
              }
            })
          }
          return
        }
        if (hasTransferType(e.dataTransfer?.types, CARD_DRAG_MIME)) {
          const token = e.dataTransfer?.getData(CARD_DRAG_MIME) || null
          if (
            !canAcceptCardDrop(activeCardDrag ?? null, {
              ready,
              readOnly,
              purging,
              scope,
              vaultId: vaultId ?? null,
              sessionId: sessionId ?? null,
              targetFolderId: folderId,
              validFolderIds,
              transferTypes: e.dataTransfer?.types,
              transferToken: token,
              requireTokenMatch: true,
            })
          ) {
            setDropTargetFolderId(cur => (cur === folderId ? null : cur))
            return
          }
          e.preventDefault()
          e.stopPropagation()
          setDropTargetFolderId(null)
          if (token && onDropCardsOnFolder) void onDropCardsOnFolder(folderId, token)
          return
        }
        if (canExternalDrop(e)) {
          e.preventDefault()
          e.stopPropagation()
          setExternalDropTargetId(null)
          onExternalHoverFolder?.(null)
          onExternalDropOnFolder?.(folderId)
        }
      },
    }
  }

  const rootDropProps = () => {
    const handleRootDragOver = (e: React.DragEvent) => {
      const verdict = evaluateFolderDrop(activeFolderDrag ?? null, {
        ready,
        readOnly,
        purging,
        vaultId: vaultId ?? null,
        sessionId: sessionId ?? null,
        targetParentId: null,
        folders: taxonomy.folders,
        transferTypes: e.dataTransfer?.types,
      })
      if (verdict.allowed) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setFolderDropHover(cur =>
          cur?.targetParentId === null && cur.valid ? cur : { targetParentId: null, valid: true },
        )
      } else {
        setFolderDropHover(cur => (cur?.targetParentId === null ? null : cur))
      }
    }

    return {
      onDragEnter: (e: React.DragEvent) => {
        if (activeFolderDrag && isInternalFolderDragTransfer(e.dataTransfer?.types)) {
          handleRootDragOver(e)
        }
      },
      onDragOver: (e: React.DragEvent) => {
        if (activeFolderDrag && isInternalFolderDragTransfer(e.dataTransfer?.types)) {
          handleRootDragOver(e)
        }
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFolderDropHover(cur => (cur?.targetParentId === null ? null : cur))
        }
      },
      onDrop: (e: React.DragEvent) => {
        if (!activeFolderDrag || !isInternalFolderDragTransfer(e.dataTransfer?.types)) return
        e.preventDefault()
        e.stopPropagation()
        setFolderDropHover(cur => (cur?.targetParentId === null ? null : cur))
        const token = e.dataTransfer?.getData(FOLDER_DRAG_MIME) || ''
        if (onDropFolderOnTarget) void onDropFolderOnTarget(null, token)
      },
    }
  }

  useEffect(() => {
    if (scope !== 'folder' || !activeFolderId) return
    const ancestors = getFolderAncestorIds(activeFolderId, folderMap)
    setCollapsed(prev => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set(prev)
      for (const id of ancestors) {
        if (next.delete(id)) changed = true
      }
      return changed ? next : prev
    })
  }, [scope, activeFolderId, folderMap])

  const toggleCollapse = (id: string) => {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const renderFolderNode = (node: FolderNode, depth: number) => {
    const { folder, children } = node
    const isActive = scope === 'folder' && activeFolderId === folder.id
    const isCollapsed = collapsed.has(folder.id)
    const isDropTarget = dropTargetFolderId === folder.id
    const isExternalDropTarget = externalDropTargetId === folder.id
    const isFolderDragging = activeFolderDrag?.folderId === folder.id
    const folderDropAttr =
      folderDropHover?.targetParentId === folder.id
        ? folderDropHover.valid
          ? 'valid'
          : 'invalid'
        : undefined
    const rowClass = [
      'sidebar-row',
      isActive ? 'sidebar-row-active' : '',
      isDropTarget || isExternalDropTarget || folderDropAttr === 'valid' ? 'sidebar-row-drop-target' : '',
      folderDropAttr === 'invalid' ? 'sidebar-row-drop-invalid' : '',
      isFolderDragging ? 'sidebar-row-dragging' : '',
    ]
      .filter(Boolean)
      .join(' ')

    return (
      <li key={folder.id} className="sidebar-tree-item">
        <div
          className={rowClass}
          draggable={ready && !readOnly && !purging}
          data-folder-id={folder.id}
          data-testid={`folder-row-${folder.id}`}
          data-drop-target={isDropTarget ? 'true' : undefined}
          data-external-drop-target={isExternalDropTarget ? 'true' : undefined}
          data-folder-dragging={isFolderDragging ? 'true' : undefined}
          data-folder-drop-target={folderDropAttr}
          style={{ paddingLeft: `min(${8 + depth * 14}px, 25%)` }}
          onPointerDown={e => recordFolderDragOrigin(e, folder.id, true)}
          onMouseDown={e => recordFolderDragOrigin(e, folder.id, true)}
          onDragStart={e => handleFolderDragStart(e, folder.id)}
          onDragEnd={() => onEndFolderTreeDrag?.()}
          {...folderDropProps(folder.id)}
        >
          {children.length > 0 ? (
            <button
              type="button"
              className="tree-toggle"
              aria-label={isCollapsed ? t('sidebar.expandFolder', { name: folder.name }) : t('sidebar.collapseFolder', { name: folder.name })}
              aria-expanded={!isCollapsed}
              onClick={() => toggleCollapse(folder.id)}
            >
              {isCollapsed ? '▸' : '▾'}
            </button>
          ) : (
            <span className="tree-spacer" aria-hidden="true" />
          )}
          {appearance.trigger(folder)}

          <button
            type="button"
            className="sidebar-item-btn"
            aria-current={isActive ? 'page' : undefined}
            disabled={!ready}
            onClick={() => onSelectFolder(folder.id)}
            title={folder.name}
          >
            <span className="sidebar-item-label">{folder.name}</span>
            <span className="sidebar-count">{folder.assetCount}</span>
          </button>

          <div className="sidebar-row-actions">
            {onExportFolder && (
              <button
                type="button"
                className="icon-btn"
                title={t('sidebar.exportFolder')}
                aria-label={t('sidebar.exportFolderLabel', { name: folder.name })}
                onClick={() => onExportFolder(folder.id)}
              >
                ⤓
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title={t('sidebar.newSubfolder')}
              aria-label={t('sidebar.newSubfolderLabel', { name: folder.name })}
              disabled={readOnly}
              onClick={() => onCreateFolder(folder.id)}
            >
              +
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('sidebar.renameFolder')}
              aria-label={t('sidebar.renameFolderLabel', { name: folder.name })}
              disabled={readOnly}
              onClick={() => onRenameFolder(folder)}
            >
              ✎
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('sidebar.moveFolder')}
              aria-label={t('sidebar.moveFolderLabel', { name: folder.name })}
              disabled={readOnly}
              onClick={() => onMoveFolder(folder)}
            >
              ⇄
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-danger"
              title={t('sidebar.deleteFolder')}
              aria-label={t('sidebar.deleteFolderLabel', { name: folder.name })}
              disabled={readOnly}
              onClick={() => onDeleteFolder(folder.id)}
            >
              ×
            </button>
          </div>
        </div>

        {children.length > 0 && !isCollapsed && (
          <ul className="sidebar-tree-list">
            {children.map(child => renderFolderNode(child, depth + 1))}
          </ul>
        )}
      </li>
    )
  }

  return (
    <aside
      className="app-sidebar"
      aria-label={t('sidebar.navLabel')}
      onPointerDownCapture={() => {
        dragOriginRef.current = null
      }}
      onMouseDownCapture={() => {
        dragOriginRef.current = null
      }}
    >
      <nav aria-label={t('sidebar.sectionsLabel')}>
        <ul className="sidebar-nav-list">
          {SCOPE_ITEMS.map(item => {
            const isActive = scope === item.id
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={isActive ? 'sidebar-nav-btn sidebar-nav-btn-active' : 'sidebar-nav-btn'}
                  aria-current={isActive ? 'page' : undefined}
                  disabled={!ready}
                  data-testid={`nav-${item.id}`}
                  onClick={() => onSelectScope(item.id)}
                >
                  <span className="sidebar-item-label">{t(item.labelKey)}</span>
                  <span className="sidebar-count" data-testid={`count-${item.id}`}>
                    {taxonomy.counts[item.countKey]}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </nav>

      {recentFolders.length > 0 && (
        <section className="sidebar-section sidebar-section-card" aria-label={t('sidebar.recentLabel')} data-testid="sidebar-recent-folders">
          <div className="sidebar-section-header">
            <h2 className="sidebar-section-title">{t('sidebar.recent')}</h2>
          </div>
          <ul className="sidebar-recent-list">
            {recentFolders.map(folder => {
              const isActive = scope === 'folder' && activeFolderId === folder.id
              const isRecentDropTarget = dropTargetFolderId === folder.id
              const isRecentExternalDropTarget = externalDropTargetId === folder.id
              const recentFolderDropAttr =
                folderDropHover?.targetParentId === folder.id
                  ? folderDropHover.valid
                    ? 'valid'
                    : 'invalid'
                  : undefined
              const isFolderDragging = activeFolderDrag?.folderId === folder.id
              const recentRowClass = [
                'sidebar-recent-row',
                isActive ? 'sidebar-recent-row-active' : '',
                isRecentDropTarget || isRecentExternalDropTarget || recentFolderDropAttr === 'valid'
                  ? 'sidebar-row-drop-target'
                  : '',
                recentFolderDropAttr === 'invalid' ? 'sidebar-row-drop-invalid' : '',
                isFolderDragging ? 'sidebar-row-dragging' : '',
              ]
                .filter(Boolean)
                .join(' ')
              const path = getFolderPath(folder, folderMap)
              const parentPath = getFolderParentPath(folder, folderMap)
              return (
                <li key={folder.id}>
                  <div
                    className={recentRowClass}
                    draggable={ready && !readOnly && !purging}
                    data-folder-id={folder.id}
                    data-testid={`recent-folder-row-${folder.id}`}
                    data-drop-target={isRecentDropTarget ? 'true' : undefined}
                    data-external-drop-target={isRecentExternalDropTarget ? 'true' : undefined}
                    data-folder-dragging={isFolderDragging ? 'true' : undefined}
                    data-folder-drop-target={recentFolderDropAttr}
                    onPointerDown={e => recordFolderDragOrigin(e, folder.id, false)}
                    onMouseDown={e => recordFolderDragOrigin(e, folder.id, false)}
                    onDragStart={e => handleFolderDragStart(e, folder.id)}
                    onDragEnd={() => onEndFolderTreeDrag?.()}
                    {...folderDropProps(folder.id)}
                  >
                    <button
                      type="button"
                      className="sidebar-recent-btn"
                      data-testid={`recent-folder-${folder.id}`}
                      data-folder-id={folder.id}
                      data-folder-path={path}
                      aria-current={isActive ? 'page' : undefined}
                      title={t('sidebar.recentTitle', { path })}
                      disabled={!ready}
                      onClick={() => onSelectFolder(folder.id)}
                    >
                      <span className="sidebar-recent-main">
                        <span className="sidebar-item-label">{folder.name}</span>
                        {parentPath && <span className="sidebar-recent-path">{parentPath}</span>}
                      </span>
                      <span className="sidebar-count">{folder.assetCount}</span>
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {smartFolders}
      <section className="sidebar-section sidebar-section-card" data-testid="sidebar-folders-card" aria-label={t('sidebar.foldersLabel')}>
        {(() => {
          const isRootDropReady = Boolean(activeFolderDrag && activeFolderDrag.currentParentId !== null)
          const isRootDropValidHover =
            folderDropHover?.targetParentId === null && folderDropHover.valid
          const rootHeaderClass = [
            'sidebar-section-header',
            'sidebar-root-dropzone',
            isRootDropReady ? 'sidebar-root-dropzone-ready' : '',
            isRootDropValidHover ? 'sidebar-row-drop-target' : '',
          ]
            .filter(Boolean)
            .join(' ')
          return (
            <div
              className={rootHeaderClass}
              data-testid="folder-root-dropzone"
              data-folder-drop-target={isRootDropValidHover ? 'valid' : undefined}
              {...rootDropProps()}
            >
              <h2 className="sidebar-section-title">{t('sidebar.folders')}</h2>
              {isRootDropReady && (
                <span className="sidebar-root-drop-hint" aria-hidden="true">
                  {t('sidebar.toRoot')}
                </span>
              )}
              <div className="sidebar-section-actions">
                {onOpenFolderJump && (
                  <button
                    type="button"
                    className="btn-mini"
                    data-testid="btn-folder-jump"
                    aria-label={t('sidebar.findFolderLabel')}
                    title={t('sidebar.findFolderTitle')}
                    disabled={!ready}
                    onClick={onOpenFolderJump}
                  >
                    {t('sidebar.findFolder')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-mini"
                  disabled={!ready || readOnly}
                  onClick={() => onCreateFolder(null)}
                >
                  {t('sidebar.addFolder')}
                </button>
              </div>
            </div>
          )
        })()}

        {appearance.popup}
        {tree.length === 0 ? (
          <p className="sidebar-empty">{t('sidebar.noFolders')}</p>
        ) : (
          <ul className="sidebar-tree-list">
            {tree.map(node => renderFolderNode(node, 0))}
          </ul>
        )}
      </section>

      <SidebarTagGroups key={`tag-groups:${sessionId}`} taxonomy={taxonomy} readOnly={!ready || readOnly || purging}
        onCreateTag={onCreateTag} renderTags={tags => (
          <ul className="sidebar-tag-list">
            {tags.map(tag => {
              const selected = activeTagIds.includes(tag.id)
              return (
                <li key={tag.id} className="sidebar-tree-item">
                  <div className={selected ? 'sidebar-row sidebar-row-active' : 'sidebar-row'} data-tag-id={tag.id}>
                    <button
                      type="button"
                      className="sidebar-item-btn"
                      aria-pressed={selected}
                      data-testid={`sidebar-tag-${tag.name}`}
                      disabled={!ready}
                      onClick={() => onToggleTagFilter(tag.id)}
                      title={tag.name}
                    >
                      <span className="sidebar-item-label">#{tag.name}</span>
                      <span className="sidebar-count">{tag.assetCount}</span>
                    </button>
                    <div className="sidebar-row-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        title={t('sidebar.renameTag')}
                        aria-label={t('sidebar.renameTagLabel', { name: tag.name })}
                        disabled={readOnly}
                        onClick={() => onRenameTag(tag)}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-danger"
                        title={t('sidebar.deleteTag')}
                        aria-label={t('sidebar.deleteTagLabel', { name: tag.name })}
                        disabled={readOnly}
                        onClick={() => onDeleteTag(tag)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )} />

      {onOpenImportHistory && (
        <section className="sidebar-section" aria-label={t('sidebar.tools')}>
          {onOpenSimilar && <button type="button" className="sidebar-nav-btn" disabled={!ready || purging}
            onClick={onOpenSimilar}><span className="sidebar-item-label">{t('sidebar.similar')}</span></button>}
          <button
            type="button"
            className="sidebar-nav-btn"
            data-testid="nav-import-history"
            disabled={!ready}
            onClick={onOpenImportHistory}
          >
            <span className="sidebar-item-label">{t('sidebar.importHistory')}</span>
          </button>
        </section>
      )}
    </aside>
  )
}
