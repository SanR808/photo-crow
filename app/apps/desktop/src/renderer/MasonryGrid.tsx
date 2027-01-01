import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useI18n, usePreferencesStore } from './preferences-store'
import { mediaFormat, type AssetItem, type AssetQueryCursor, type ThumbSize } from '@photo-crow/shared-types'
import type { useDragOut } from './useDragOut'
import { useAppStore } from './store'
import { VideoCover } from './VideoTools'
import { HoverPreview } from './HoverPreview'
import './grid-modes.css'
import {
  adjacentRow,
  DEFAULT_GAP,
  DEFAULT_OVERSCAN_PX,
  chooseThumbSize,
  findAnchorItem,
  getVisibleItems,
  layoutMasonry,
  rememberPosition,
  restoredTop,
  scrollTopAfterPrepend,
  scrollTopForAnchor,
  type MasonryLayout,
  type GridMode,
} from './masonry'

type MasonryGridProps = {
  mode?: GridMode
  items: AssetItem[]
  total: number
  nextCursor: AssetQueryCursor | null
  queryKey: string
  loadingMore: boolean
  cardWidth: number
  sessionId: string
  thumbRecipe: string
  thumbGen: number | null
  selectedIds: string[]
  activeId: string | null
  viewing: boolean
  isTrashView?: boolean
  isBatchView?: boolean
  readOnly?: boolean
  hoverPreview?: boolean
  drag: ReturnType<typeof useDragOut>
  onView: (id: string) => void
  scrollElRef?: React.RefObject<HTMLDivElement | null>
  onSelectCard: (assetId: string, mode: 'single' | 'toggle' | 'range') => void
  onFocusActive?: (assetId: string) => void
  onClearSelection: () => void
  onLoadMore: () => void
  onPrioritize: (assetIds: string[], size: ThumbSize) => void
  onRestoreIds?: (ids: string[]) => void
  onPurgeIds?: (ids?: string[]) => void
  onShowAllFromBatch?: () => void
  onStartFolderDrag?: (event: React.DragEvent, anchorAssetId: string) => void
  onEndFolderDrag?: () => void
  onCopyImage?: (assetId: string) => void
  draggingAssetIds?: readonly string[]
}

type CardProps = {
  item: AssetItem
  x: number
  y: number
  width: number
  height: number
  size: ThumbSize
  sessionId: string
  thumbRecipe: string
  thumbGen: number | null
  highPriority: boolean
  selected: boolean
  active: boolean
  isTrashView: boolean
  readOnly: boolean
  canDragOut: boolean
  canDragToFolder: boolean
  isDragging: boolean
  onView: (id: string) => void
  onDrag: (id: string) => void
  onStartFolderDrag?: (event: React.DragEvent, anchorAssetId: string) => void
  onEndFolderDrag?: () => void
  onSelect: (assetId: string, mode: 'single' | 'toggle' | 'range') => void
  onFocusActive?: (assetId: string) => void
  onRestore?: (id: string) => void
  onPurge?: (id: string) => void
  onContextMenuCard?: (event: React.MouseEvent, item: AssetItem) => void
}

const MasonryCard = memo(function MasonryCard({
  item,
  x,
  y,
  width,
  height,
  size,
  sessionId,
  thumbRecipe,
  thumbGen,
  highPriority,
  selected,
  active,
  isTrashView,
  readOnly,
  canDragOut,
  canDragToFolder,
  isDragging,
  onView,
  onDrag,
  onStartFolderDrag,
  onEndFolderDrag,
  onSelect,
  onFocusActive,
  onRestore,
  onPurge,
  onContextMenuCard,
}: CardProps) {
  const wholeCard = usePreferencesStore(s => s.preferences.wholeCardDrag)
  const { t, formatBytes } = useI18n()
  function shortSize() {
    return item.fileSize < 1024 * 1024 ? formatBytes(item.fileSize)
      : t('mediaUi.unit.megabytes', { size: (item.fileSize / (1024 * 1024)).toFixed(2) })
  }
  const isMissing = item.status === 'missing'
  const isTrashed = isTrashView || Boolean(item.isTrashed)
  const thumbnail = mediaFormat(item.mediaKind, item.mimeType, item.ext)?.thumbnail
  // EXP-010: never issue crow-media:// requests for trashed cards.
  const src = isTrashed || !thumbnail || thumbGen === null
    ? ''
    : `crow-media://thumb/${size}/${item.id}?rev=${item.contentRev}&recipe=${thumbRecipe}&session=${sessionId}&g=${thumbGen}`
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [retryCount, setRetryCount] = useState(0)

  const handleLoad = useCallback(() => {
    setStatus('loaded')
  }, [])

  const handleError = useCallback(() => {
    setStatus('error')
  }, [])

  const handleRetry = useCallback((e: React.MouseEvent) => {
    e.stopPropagation()
    setStatus('loading')
    setRetryCount(count => count + 1)
  }, [])

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('button')) return
      const mode = e.shiftKey ? 'range' : (e.ctrlKey || e.metaKey) ? 'toggle' : 'single'
      // Single-click on an already-selected member updates active focus without clearing multi-selection.
      // This preserves both multi-select drag-out and dblclick on multi-selection.
      if (mode === 'single' && selected) {
        if (e.detail === 1 && !active && onFocusActive) {
          onFocusActive(item.id)
        }
        return
      }
      onSelect(item.id, mode)
    },
    [active, item.id, onFocusActive, onSelect, selected],
  )

  const intWidth = Math.max(1, Math.round(width))
  const intHeight = Math.max(1, Math.round(height))
  const displayName = item.title || item.fileName
  const cardClass = [
    'masonry-card',
    selected ? 'masonry-card-selected' : '',
    active ? 'masonry-card-active' : '',
    isTrashed ? 'masonry-card-trashed' : '',
    isDragging ? 'masonry-card-dragging' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <article
      className={cardClass}
      data-testid="asset-card"
      data-asset-id={item.id}
      aria-selected={selected}
      draggable={canDragOut || canDragToFolder}
      onMouseDown={e => {
        if (e.button === 0 && !selected && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
          !(e.target instanceof Element && e.target.closest('button'))) {
          // Selecting on mouse down enables dragging immediately, but it can
          // unmount the inspector before the browser delivers its native blur.
          const editor = e.currentTarget.ownerDocument.activeElement
          if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) editor.blur()
          onSelect(item.id, 'single')
        }
      }}
      onDragStart={e => {
        if (isTrashed) {
          e.preventDefault()
          return
        }
        if ((e.altKey || !canDragToFolder) && canDragOut && selected) {
          e.preventDefault()
          onDrag(item.id)
          return
        }
        if (!e.altKey && wholeCard && canDragToFolder) {
          onStartFolderDrag!(e, item.id)
          return
        }
        e.preventDefault()
      }}
      onDragEnd={() => onEndFolderDrag?.()}
      onDoubleClick={e => {
        if (!isTrashed && !(e.target instanceof Element && e.target.closest('button')) && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          onView(item.id)
        }
      }}
      onClick={handleClick}
      onContextMenu={e => {
        if (!isTrashed && onContextMenuCard) {
          onContextMenuCard(e, item)
        }
      }}
      style={{
        width: `${intWidth}px`,
        height: `${intHeight}px`,
        transform: `translate3d(${x}px, ${y}px, 0)`,
      }}
    >
      {isTrashed ? (
        <div className="card-trashed" role="group" aria-label={t('mediaUi.grid.trashed', { fileName: item.fileName })}>
          <span className="card-trashed-badge">{t('capture.statusInTrash')}</span>
          <span className="card-missing-name" title={item.fileName}>{item.fileName}</span>
          <span className="card-trashed-meta">
            {isMissing ? t('mediaUi.grid.missing') : t('mediaUi.grid.available')} · {shortSize()}
          </span>
          <div className="card-trashed-actions">
            {onRestore && (
              <button
                type="button"
                className="btn-mini btn-mini-accent"
                disabled={readOnly}
                onClick={e => {
                  e.stopPropagation()
                  onRestore(item.id)
                }}
              >
                {t('mediaUi.grid.restore')}
              </button>
            )}
            {onPurge && (
              <button
                type="button"
                className="btn-mini btn-mini-danger"
                disabled={readOnly}
                onClick={e => {
                  e.stopPropagation()
                  onPurge(item.id)
                }}
              >
                {t('mediaUi.grid.purge')}
              </button>
            )}
          </div>
        </div>
      ) : isMissing ? (
        <div className="card-missing" role="status">
          <span className="card-missing-badge">{t('mediaUi.grid.missing')}</span>
          <span className="card-missing-name" title={item.fileName}>{item.fileName}</span>
        </div>
      ) : item.mediaKind === 'video' ? (
        <div className="card-video">
          {!readOnly && <VideoCover session={sessionId} assetId={item.id} contentRev={item.contentRev} />}
          <svg viewBox="0 0 48 48" width="44" height="44" fill="none" aria-hidden="true">
            <circle cx="24" cy="24" r="21" stroke="currentColor" strokeWidth="1.5" />
            <path d="M19 15 34 24 19 33Z" fill="currentColor" />
          </svg>
          {item.ext.toUpperCase()} · {shortSize()}
        </div>
      ) : !thumbnail ? (
        <div className="card-missing" role="status">{t('mediaUi.grid.noThumbnail')}</div>
      ) : thumbGen === null ? (
        <div className="card-placeholder" aria-hidden="true">
          <span className="card-placeholder-label">{t('header.regenThumbsBusy')}</span>
        </div>
      ) : (
        <>
          {status === 'loading' && (
            <div className="card-placeholder" aria-hidden="true">
              <span className="card-placeholder-label">{t('common.loading')}</span>
            </div>
          )}

          {status === 'error' ? (
            <div className="card-error" role="alert">
              <span className="card-error-text">{t('mediaUi.grid.previewError')}</span>
              <button
                type="button"
                className="card-retry-btn"
                onClick={handleRetry}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : (
            <img
              key={`${src}:${retryCount}`}
              draggable={false}
              src={src}
              alt={displayName}
              width={intWidth}
              height={intHeight}
              decoding="async"
              {...(highPriority ? { fetchPriority: 'high' as const } : {})}
              className={status === 'loaded' ? 'card-img card-img-loaded' : 'card-img'}
              onLoad={handleLoad}
              onError={handleError}
            />
          )}
        </>
      )}

      {!readOnly && !isMissing && !isTrashed && item.mediaKind === 'animation' && item.ext === 'gif' &&
        <VideoCover gif session={sessionId} assetId={item.id} contentRev={item.contentRev} />}
      <div className="card-badges">
        <button
          type="button"
          className={selected ? 'card-badge card-badge-selected card-select-btn' : 'card-badge card-select-btn'}
          data-testid="card-select-toggle"
          aria-pressed={selected}
          aria-label={selected ? t('mediaUi.grid.deselect') : t('mediaUi.grid.select')}
          title={selected ? t('mediaUi.grid.clear') : t('mediaUi.grid.select')}
          onMouseDown={e => e.stopPropagation()}
          onDoubleClick={e => e.stopPropagation()}
          onClick={e => {
            e.stopPropagation()
            onSelect(item.id, 'toggle')
          }}
        >
          ✓
        </button>
        {!isTrashed && item.mediaKind === 'animation' && <span className="card-badge" aria-hidden="true">{item.ext.toUpperCase()} ↻</span>}
        {!isTrashed && item.rating > 0 && <span className="card-badge card-badge-rating" aria-hidden="true">★ {item.rating}</span>}
        {!isTrashed && item.reviewedAt === null && <span className="card-badge card-badge-inbox" aria-hidden="true">{t('sidebar.scope.inbox')}</span>}
      </div>

      {selected && canDragOut && (
        <span className="card-folder-drag card-out" draggable data-testid="card-drag-out"
          title={t('footer.dragReady')} aria-label={t('footer.dragReady')}
          onDragStart={e => {
            e.stopPropagation()
            e.preventDefault()
            onDrag(item.id)
          }}>↗</span>
      )}
      {canDragToFolder && (
        <div
          role="button"
          tabIndex={-1}
          aria-label={t('filter.dragToFolder')}
          title={t('filter.dragToFolder')}
          className="card-folder-drag"
          data-testid="card-folder-drag"
          draggable={true}
          onMouseDown={e => {
            e.stopPropagation()
            if (e.button === 0) {
              const editor = e.currentTarget.ownerDocument.activeElement
              if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) editor.blur()
            }
          }}
          onClick={e => e.stopPropagation()}
          onDoubleClick={e => e.stopPropagation()}
          onDragStart={e => {
            e.stopPropagation()
            onStartFolderDrag?.(e, item.id)
          }}
          onDragEnd={e => {
            e.stopPropagation()
            onEndFolderDrag?.()
          }}
        >
          ⋮⋮
        </div>
      )}

      {!isTrashed && (status === 'loaded' || isMissing || item.mediaKind === 'video') && (
        <div className="card-caption" title={displayName}>
          <span className="card-filename">{displayName}</span>
          {item.width && item.height ? (
            <span className="card-dims">{item.width}×{item.height}</span>
          ) : null}
        </div>
      )}
    </article>
  )
})

function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() =>
    typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
      ? window.devicePixelRatio
      : 1,
  )

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const refresh = () => {
      const current = window.devicePixelRatio
      if (Number.isFinite(current) && current > 0 && current !== dpr) setDpr(current)
    }
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`)
    mq.addEventListener('change', refresh)
    window.addEventListener('resize', refresh)
    // Chromium can change the scale without a media-query or CSS resize event.
    const timer = window.setInterval(refresh, 500)
    refresh()
    return () => {
      mq.removeEventListener('change', refresh)
      window.removeEventListener('resize', refresh)
      window.clearInterval(timer)
    }
  }, [dpr])

  return dpr
}

export function MasonryGrid({
  mode = 'masonry',
  items,
  total,
  nextCursor,
  queryKey,
  loadingMore,
  cardWidth,
  sessionId,
  thumbRecipe,
  thumbGen,
  selectedIds,
  activeId,
  viewing,
  isTrashView = false,
  isBatchView = false,
  readOnly = false,
  hoverPreview = true,
  drag,
  onView,
  scrollElRef,
  onSelectCard,
  onFocusActive,
  onClearSelection,
  onLoadMore,
  onPrioritize,
  onRestoreIds,
  onPurgeIds,
  onShowAllFromBatch,
  onStartFolderDrag,
  onEndFolderDrag,
  onCopyImage,
  draggingAssetIds,
}: MasonryGridProps) {
  const { t } = useI18n()
  const internalScrollRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = scrollElRef ?? internalScrollRef
  const measureRef = useRef<HTMLDivElement | null>(null)

  const [containerWidth, setContainerWidth] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(600)
  const [scrollTop, setScrollTop] = useState(0)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; item: AssetItem } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', close)
    }
  }, [contextMenu])

  useEffect(() => {
    if (isTrashView || viewing) setContextMenu(null)
  }, [isTrashView, viewing, sessionId, queryKey])

  const scrollTopRef = useRef(0)
  const rafRef = useRef<number | null>(null)
  const prevLayoutRef = useRef<MasonryLayout | null>(null)
  const prevSizingRef = useRef<{ cardWidth: number; containerWidth: number; mode: GridMode } | null>(null)
  const prevQueryKeyRef = useRef(queryKey)
  const lastPrioritizedKeyRef = useRef('')
  const returnPosition = useRef<ReturnType<typeof rememberPosition>>(null)
  const onDrag = useCallback((id: string) => {
    if (drag.status === 'ready' && drag.items.some(item => item.id === id)) {
      window.photoCrow.startDrag(drag.items)
    }
  }, [drag.items, drag.status])

  const dpr = useDevicePixelRatio()
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const handleContextMenuCard = useCallback((event: React.MouseEvent, item: AssetItem) => {
    event.preventDefault()
    event.stopPropagation()
    if (!selectedSet.has(item.id)) {
      onSelectCard(item.id, 'single')
    }
    const maxW = typeof window !== 'undefined' ? window.innerWidth : 1200
    const maxH = typeof window !== 'undefined' ? window.innerHeight : 800
    const x = Math.max(8, Math.min(event.clientX, maxW - 228))
    const y = Math.max(8, Math.min(event.clientY, maxH - 64))
    setContextMenu({ x, y, item })
  }, [onSelectCard, selectedSet])
  const dragReadySet = useMemo(
    () => (drag.status === 'ready' ? new Set(drag.items.map(d => d.id)) : new Set<string>()),
    [drag.items, drag.status],
  )
  const draggingSet = useMemo(() => new Set(draggingAssetIds ?? []), [draggingAssetIds])

  useEffect(() => {
    const scrollEl = scrollRef.current
    const measureEl = measureRef.current
    if (!scrollEl || !measureEl) return

    const updateSizes = () => {
      setViewportHeight(scrollEl.clientHeight)
      setContainerWidth(measureEl.clientWidth)
    }

    updateSizes()

    const observer = new ResizeObserver(() => {
      updateSizes()
    })
    observer.observe(scrollEl)
    observer.observe(measureEl)

    return () => {
      observer.disconnect()
    }
  }, [scrollRef])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    scrollTopRef.current = el.scrollTop

    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      const nextEl = scrollRef.current
      if (!nextEl) return
      const nextTop = nextEl.scrollTop
      scrollTopRef.current = nextTop
      setScrollTop(nextTop)
    })
  }, [scrollRef])

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [])

  const layout = useMemo(
    () => layoutMasonry(items, containerWidth, cardWidth, DEFAULT_GAP, mode),
    [items, containerWidth, cardWidth, mode],
  )
  const restorePosition = useAppStore(s => s.restorePosition)
  const lastActiveId = useRef<string | null>(null)
  useLayoutEffect(() => {
    // Read on command, without putting every scroll event in the store.
    const readPosition = () => {
      const element = scrollRef.current
      return element && prevLayoutRef.current
        ? rememberPosition(prevLayoutRef.current, element.scrollTop)
        : null
    }
    useAppStore.setState({ readPosition })
    return () => useAppStore.setState({ readPosition: () => null })
  }, [scrollRef])

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    const queryChanged = prevQueryKeyRef.current !== queryKey
    prevQueryKeyRef.current = queryKey

    if (queryChanged) {
      returnPosition.current = null
      if (scrollEl) {
        scrollEl.scrollTop = 0
      }
      scrollTopRef.current = 0
      setScrollTop(0)
      prevLayoutRef.current = layout
      prevSizingRef.current = { cardWidth, containerWidth, mode }
      return
    }

    const prevSizing = prevSizingRef.current
    const prevLayout = prevLayoutRef.current
    const sizingChanged =
      prevSizing !== null &&
      prevLayout !== null &&
      (prevSizing.cardWidth !== cardWidth || prevSizing.containerWidth !== containerWidth || prevSizing.mode !== mode) &&
      containerWidth > 0

    if (scrollEl && viewing) {
      returnPosition.current ??= rememberPosition(prevLayout ?? layout, scrollEl.scrollTop)
    } else if (scrollEl && returnPosition.current) {
      scrollEl.scrollTop = restoredTop(layout, returnPosition.current)
      scrollTopRef.current = scrollEl.scrollTop
      setScrollTop(scrollEl.scrollTop)
      returnPosition.current = null
    } else if (!restorePosition && scrollEl && prevLayout) {
      const selected = prevSizing && prevSizing.mode !== mode && activeId && layout.byId.get(activeId)
      const nextTop = selected
        ? Math.max(0, selected.y - Math.max(0, (scrollEl.clientHeight - selected.height) / 2))
        : sizingChanged
        ? scrollTopForAnchor(layout, findAnchorItem(prevLayout, scrollTopRef.current))
        : scrollTopAfterPrepend(prevLayout, layout, scrollTopRef.current)
      if (nextTop !== null && Math.abs(nextTop - scrollEl.scrollTop) > 1) {
        scrollEl.scrollTop = nextTop
        const clamped = scrollEl.scrollTop
        scrollTopRef.current = clamped
        setScrollTop(clamped)
      }
    }

    prevLayoutRef.current = layout
    prevSizingRef.current = { cardWidth, containerWidth, mode }
  }, [layout, cardWidth, containerWidth, mode, queryKey, scrollRef, viewing])

  // A command can empty a filter and unmount this grid. On remount wait
  // for its measured width before restoring the signed offset of the anchor.
  useLayoutEffect(() => {
    if (!restorePosition || !scrollRef.current || !containerWidth || viewing) return
    const element = scrollRef.current
    element.scrollTop = restoredTop(layout, restorePosition)
    scrollTopRef.current = element.scrollTop
    setScrollTop(element.scrollTop)
    lastActiveId.current = activeId
    useAppStore.setState({ restorePosition: null })
  }, [restorePosition, activeId, layout, scrollRef, containerWidth, viewing])

  // Appending a page must not pull the viewport back to an old selection.
  useEffect(() => {
    if (restorePosition || activeId === lastActiveId.current) return
    lastActiveId.current = activeId
    if (!activeId) return
    const scrollEl = scrollRef.current
    const entry = layout.byId.get(activeId)
    if (!scrollEl || !entry) return
    const pad = 24
    const top = scrollEl.scrollTop
    const bottom = top + scrollEl.clientHeight
    if (entry.y < top) {
      scrollEl.scrollTop = Math.max(0, entry.y - pad)
    } else if (entry.y + entry.height > bottom) {
      scrollEl.scrollTop = Math.max(0, entry.y + entry.height - scrollEl.clientHeight + pad)
    }
  }, [activeId, layout, scrollRef, restorePosition])

  const visible = useMemo(
    () => getVisibleItems(layout, scrollTop, viewportHeight, DEFAULT_OVERSCAN_PX),
    [layout, scrollTop, viewportHeight],
  )

  // Trigger infinite scroll when near the bottom.
  useEffect(() => {
    // A hidden grid can briefly grow wider in fullscreen. Its temporary
    // bottom edge must not consume the next cursor behind the viewer.
    if (viewing || !nextCursor || loadingMore || layout.totalHeight <= 0) return
    if (scrollTop + viewportHeight > layout.totalHeight - 800) {
      onLoadMore()
    }
  }, [scrollTop, viewportHeight, layout.totalHeight, nextCursor, loadingMore, onLoadMore, viewing])

  // Debounce thumbnail prioritization for the visible set.
  useEffect(() => {
    if (isTrashView || visible.length === 0) return
    let requestedSize: ThumbSize = 'sm'
    const ids: string[] = []
    for (const entry of visible) {
      if (entry.item.status === 'missing' || entry.item.isTrashed ||
          !mediaFormat(entry.item.mediaKind, entry.item.mimeType, entry.item.ext)?.thumbnail) continue
      ids.push(entry.item.id)
      if (chooseThumbSize(entry.width, entry.height, dpr, mode === 'masonry' ? entry.item : undefined) === 'md') {
        requestedSize = 'md'
      }
    }
    if (ids.length === 0) return
    const key = `${requestedSize}:${ids.join(',')}`
    if (key === lastPrioritizedKeyRef.current) return

    const timer = window.setTimeout(() => {
      lastPrioritizedKeyRef.current = key
      onPrioritize(ids, requestedSize)
    }, 120)

    return () => {
      window.clearTimeout(timer)
    }
  }, [isTrashView, visible, dpr, onPrioritize, mode])

  return (
    <div
      ref={scrollRef}
      className="grid-scroll"
      onKeyDown={e => {
        if (!activeId || e.ctrlKey || e.metaKey || e.altKey || (e.code !== 'ArrowUp' && e.code !== 'ArrowDown')) return
        const card = layout.byId.get(activeId)
        if (!card) return
        const column = layout.byColumn[card.column]
        const direction = e.code === 'ArrowUp' ? -1 : 1
        const next = mode === 'justified' ? adjacentRow(layout, card, direction) : column[column.indexOf(card) + direction]
        e.preventDefault()
        if (next) onSelectCard(next.item.id, e.shiftKey ? 'range' : 'single')
      }}
      onClick={event => {
        if (event.target === event.currentTarget || event.target === measureRef.current) {
          onClearSelection()
        }
      }}
      onContextMenu={event => {
        if (event.target === event.currentTarget || event.target === measureRef.current) {
          event.preventDefault()
          if (selectedIds.length > 0) onClearSelection()
        }
      }}
      onScroll={() => {
        if (contextMenu) setContextMenu(null)
        handleScroll()
      }}
      aria-label={t('mediaUi.grid.label')}
      tabIndex={0}
    >
      {isTrashView && (
        <div className="trash-toolbar" data-testid="trash-toolbar" role="toolbar" aria-label={t('mediaUi.grid.trashTools')}>
          <span className="trash-toolbar-note">
            {t('mediaUi.grid.trashInfo')}
          </span>
          <div className="trash-toolbar-actions">
            {onRestoreIds && (
              <button
                type="button"
                className="btn-mini btn-mini-accent"
                disabled={readOnly || selectedIds.length === 0}
                onClick={() => onRestoreIds(selectedIds)}
              >
                {t('mediaUi.grid.restoreSelected')}
              </button>
            )}
            {onPurgeIds && (
              <>
                <button
                  type="button"
                  className="btn-mini btn-mini-danger"
                  disabled={readOnly || selectedIds.length === 0}
                  onClick={() => onPurgeIds(selectedIds)}
                >
                  {t('mediaUi.grid.deleteSelected')}
                </button>
                <button
                  type="button"
                  className="btn-mini btn-mini-danger"
                  disabled={readOnly || total === 0}
                  onClick={() => onPurgeIds()}
                >
                  {t('mediaUi.grid.emptyTrash')}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {isBatchView && (
        <div className="grid-context-strip" data-testid="batch-context-strip" role="status">
          <span>{t('mediaUi.grid.batch')}</span>
          {onShowAllFromBatch && (
            <button type="button" className="btn-mini" onClick={onShowAllFromBatch}>
              {t('mediaUi.grid.showAll')}
            </button>
          )}
        </div>
      )}

      <div
        ref={measureRef}
        className="grid-canvas"
        data-testid="masonry-grid"
        data-layout={mode}
        data-total-items={total}
        data-loaded-items={items.length}
        data-mounted-items={visible.length}
        style={{ height: `${layout.totalHeight}px` }}
      >
        {visible.map((entry, idx) => {
          const size = chooseThumbSize(entry.width, entry.height, dpr, mode === 'masonry' ? entry.item : undefined)
          const isMissing = entry.item.status === 'missing'
          const isTrashed = isTrashView || Boolean(entry.item.isTrashed)
          // Reset loading only on a new image. A passive reset can race a cached load.
          const key = [entry.item.id, entry.item.contentRev, entry.item.status, size, sessionId, thumbRecipe, thumbGen].join(':')
          return <MasonryCard
            key={key}
            item={entry.item}
            x={entry.x}
            y={entry.y}
            width={entry.width}
            height={entry.height}
            size={size}
            sessionId={sessionId}
            thumbRecipe={thumbRecipe}
            thumbGen={thumbGen}
            highPriority={idx < 2}
            selected={selectedSet.has(entry.item.id)}
            active={entry.item.id === activeId}
            isTrashView={isTrashView}
            readOnly={readOnly}
            canDragOut={!isMissing && !isTrashed && dragReadySet.has(entry.item.id)}
            canDragToFolder={!isTrashed && !readOnly && Boolean(onStartFolderDrag)}
            isDragging={draggingSet.has(entry.item.id)}
            onView={onView}
            onDrag={onDrag}
            onStartFolderDrag={onStartFolderDrag}
            onEndFolderDrag={onEndFolderDrag}
            onSelect={onSelectCard}
            onFocusActive={onFocusActive}
            onRestore={onRestoreIds ? id => onRestoreIds([id]) : undefined}
            onPurge={onPurgeIds ? id => onPurgeIds([id]) : undefined}
            onContextMenuCard={!isTrashView && onCopyImage ? handleContextMenuCard : undefined}
          />
        })}
      </div>

      {!isTrashView && !viewing && hoverPreview !== false && (
        <HoverPreview key={sessionId} scrollRef={scrollRef} layout={layout} thumbGen={thumbGen} />
      )}
      {contextMenu && (
        <div
          ref={menuRef}
          className="card-context-menu"
          data-testid="card-context-menu"
          role="menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            className="card-context-item"
            data-testid="card-menu-copy-image"
            disabled={
              contextMenu.item.mediaKind === 'video' ||
              contextMenu.item.status === 'missing' ||
              Boolean(contextMenu.item.isTrashed)
            }
            onClick={() => {
              const id = contextMenu.item.id
              setContextMenu(null)
              onCopyImage?.(id)
            }}
          >
            <span>{t('mediaUi.copyImage.action')}</span>
            <kbd className="card-context-kbd">Ctrl+C</kbd>
          </button>
        </div>
      )}
      {loadingMore && (
        <div className="grid-loading-more" role="status">
          {t('mediaUi.grid.loadingMore')}
        </div>
      )}
    </div>
  )
}
