import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useI18n, usePreferencesStore } from './preferences-store'
import { createPortal } from 'react-dom'
import { formatShortcutCombo, matchesShortcutEvent, mediaCapabilities, resolveShortcut, type AssetItem } from '@photo-crow/shared-types'
import { useAppStore } from './store'
import { useCompactViewer } from './useCompactViewer'
import { ACTUAL, shouldCloseOnMouseBack, constrainView, doubleClickView, zoomAt, type Frame, type Point, type Size, type View } from './viewer'
import { comparisonPage, FIT, paneView, relativeView, type ComparisonView } from './comparison'
import './lightbox.css'
import './compare.css'

const tools = { H: 'mediaUi.viewer.flipH', V: 'mediaUi.viewer.flipV', G: 'mediaUi.viewer.grayscale' } as const
type Effects = Record<keyof typeof tools, boolean>

export function Compare({ items, sessionId, onClose: finishClose }: {
  items: AssetItem[]; sessionId: string; onClose: () => void
}) {
  const { t } = useI18n()
  const mouseBackClosesViewer = usePreferencesStore(s => s.preferences.mouseBackClosesViewer)
  const panel = useRef<HTMLDivElement>(null)
  const { compact, compactError, compactPending, pinned, changeCompact } = useCompactViewer()
  const closing = useRef(false)
  async function onClose() {
    if (closing.current) return
    closing.current = true
    if (compactPending.current || pinned.current) {
      if (compactPending.current) await compactPending.current
      if (!panel.current) return
      if (pinned.current && !await changeCompact(false)) {
        closing.current = false
        return
      }
      // Let the grid measure its restored width before it repositions the anchor.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    }
    if (panel.current) finishClose()
  }
  const [requested, setPage] = useState(0)
  const { page, pages, visible } = comparisonPage(items, requested)
  const [selected, select] = useState(items[0].id)
  const active = visible.some(item => item.id === selected) ? selected : visible[0].id
  const [linked, setLinked] = useState(false)
  const [shared, setShared] = useState(FIT)
  const [views, setViews] = useState<Record<string, ComparisonView>>({})
  const [sharedEffects, setSharedEffects] = useState<Effects>({ H: false, V: false, G: false })
  const [individual, setIndividual] = useState<Record<string, Effects>>({})
  const effectsFor = (id: string) => linked ? sharedEffects : individual[id] ?? sharedEffects
  const effects = effectsFor(active)
  function update(id: string, view: ComparisonView) {
    select(id)
    if (linked) setShared(view)
    else setViews(prev => ({ ...prev, [id]: view }))
  }
  function toggleLink() {
    if (linked) setViews({})
    else setShared(views[active] ?? shared)
    setSharedEffects(effects)
    setIndividual({})
    setLinked(!linked)
  }
  function toggle(key: keyof Effects) {
    const next = { ...effects, [key]: !effects[key] }
    if (linked) setSharedEffects(next)
    else setIndividual(prev => ({ ...prev, [active]: next }))
  }
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const keydown = useEffectEvent((e: KeyboardEvent) => {
    const custom = usePreferencesStore.getState().preferences.customShortcuts
    const noMod = !e.altKey && !e.metaKey && !e.ctrlKey
    const fitCombo = resolveShortcut('fitZoom', custom)
    if (noMod && e.code === 'Escape') onClose()
    else if (matchesShortcutEvent(e, fitCombo) || (fitCombo === 'Digit0' && noMod && !e.shiftKey && e.code === 'Numpad0')) update(active, FIT)
    else if (matchesShortcutEvent(e, resolveShortcut('flipH', custom))) {
      if (!e.repeat) toggle('H')
    } else if (matchesShortcutEvent(e, resolveShortcut('flipV', custom))) {
      if (!e.repeat) toggle('V')
    } else if (matchesShortcutEvent(e, resolveShortcut('grayscale', custom))) {
      if (!e.repeat) toggle('G')
    } else return
    e.preventDefault()
    e.stopPropagation()
  })
  const back = useEffectEvent((e: MouseEvent) => {
    if (e.button !== 3 && e.button !== 4) return
    e.preventDefault()
    e.stopPropagation()
    if (shouldCloseOnMouseBack(e, mouseBackClosesViewer)) onClose()
  })
  useLayoutEffect(() => {
    const root = document.getElementById('root')!
    const inert = root.inert
    const previous = document.activeElement
    root.inert = true
    panel.current!.focus({ preventScroll: true })
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('mousedown', back, true)
    window.addEventListener('mouseup', back, true)
    window.addEventListener('auxclick', back, true)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('mousedown', back, true)
      window.removeEventListener('mouseup', back, true)
      window.removeEventListener('auxclick', back, true)
      root.inert = inert
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  return createPortal(
    <div ref={panel} className="lightbox comparison" data-compact={compact} role="dialog" aria-modal="true" tabIndex={-1}
      aria-label={t('mediaUi.compare.dialog')} data-testid="compare">
      <header className="viewer-bar">
        <h1>{t('mediaUi.compare.title')} {items.length}</h1>
        <div className="viewer-controls">
          <button type="button" data-testid="compare-sync" aria-pressed={linked} onClick={toggleLink}
            title={linked ? t('mediaUi.compare.unlink') : t('mediaUi.compare.link')}>
            {linked ? t('mediaUi.compare.linked') : t('mediaUi.compare.separate')}
          </button>
          <button type="button" data-testid="compare-fit" title={`${t('mediaUi.viewer.fit')} (${formatShortcutCombo(resolveShortcut('fitZoom', customShortcuts), t('shell.command.space'))})`}
            onClick={() => update(active, FIT)}>{t('mediaUi.viewer.fit')}</button>
          <span className="viewer-separator" />
          {(Object.keys(tools) as (keyof Effects)[]).map(key => {
            const actionId = { H: 'flipH', V: 'flipV', G: 'grayscale' }[key] as 'flipH' | 'flipV' | 'grayscale'
            return (
              <button key={key} type="button" title={`${t(tools[key])} (${formatShortcutCombo(resolveShortcut(actionId, customShortcuts), t('shell.command.space'))})`} aria-label={t(tools[key])}
                aria-pressed={effects[key]} onClick={() => toggle(key)}>{key}</button>
            )
          })}
        </div>
        <div className="viewer-controls">
          <button type="button" data-testid="compare-compact" aria-pressed={compact}
            title={compact ? t('mediaUi.viewer.restore') : t('mediaUi.viewer.compact')}
            onClick={() => { if (!closing.current) void changeCompact(!compact) }}>
            {compact ? t('mediaUi.viewer.expand') : t('mediaUi.viewer.onTop')}
          </button>
          <button type="button" data-testid="compare-close" title={t('mediaUi.compare.close')} onClick={onClose}>{t('common.close')}</button>
        </div>
      </header>
      <div className="comparison-grid" style={{ gridTemplateColumns: 'repeat(' +
        (visible.length === 4 ? 2 : Math.min(visible.length, 3)) + ', minmax(0, 1fr))' }}>
        {visible.map(item => (
          <Pane key={item.id + ':' + item.contentRev} item={item} sessionId={sessionId} effects={effectsFor(item.id)}
            active={!linked && active === item.id} select={() => select(item.id)}
            view={linked ? shared : views[item.id] ?? shared} update={view => update(item.id, view)} />
        ))}
      </div>
      <footer className="viewer-bar">
        <span>{t('mediaUi.compare.controls')}</span>
        {pages > 1 && <div className="viewer-controls">
          <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>{t('filter.back')}</button>
          <span>{page + 1} / {pages} {t('mediaUi.compare.anchor')}</span>
          <button type="button" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>{t('mediaUi.compare.next')}</button>
        </div>}
      </footer>
      {compactError && <p className="viewer-notice" role="alert">{t('mediaUi.viewer.windowFailed')}</p>}
    </div>, document.body,
  )
}

function Pane({ item, sessionId, effects, active, select, view, update }: {
  item: AssetItem; sessionId: string; effects: Effects; active: boolean; select: () => void
  view: ComparisonView; update: (next: ComparisonView) => void
}) {
  const { t } = useI18n()
  const stage = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointer: number; x: number; y: number; origin: View } | null>(null)
  const [frame, setFrame] = useState<Frame>({ width: 1, height: 1, dpr: 1 })
  const [image, setImage] = useState<Size>()
  const [failed, setFailed] = useState('')
  const recipe = useAppStore(s => s.snapshot?.thumbRecipe)
  const gen = useAppStore(s => s.thumbGen)
  const readOnly = useAppStore(s => s.snapshot?.readOnly)
  const caps = mediaCapabilities(item)
  const video = item.mediaKind === 'video'
  const oversized = !video && (item.fileSize > 256 * 1024 * 1024 || (item.width ?? 0) * (item.height ?? 0) > 134_217_728)
  const preview = !caps.original || oversized
  const src = preview
    ? `crow-media://thumb/md/${item.id}?rev=${item.contentRev}&recipe=${recipe}&session=${sessionId}&g=${gen}`
    : `crow-media://asset/${item.id}?rev=${item.contentRev}&session=${sessionId}`
  const unavailable = item.status !== 'ok' || item.isTrashed || (video && readOnly) || (preview && !caps.thumbnail)
  const error = unavailable || failed === src
  const title = item.title || item.fileName
  const current = image ? paneView(frame, image, view) : ACTUAL
  const style = {
    opacity: image ? 1 : 0,
    filter: effects.G ? 'grayscale(1)' : undefined,
    transform: `translate(-50%, -50%) translate(${current.x}px, ${current.y}px) scale(${current.zoom / frame.dpr}) scale(${effects.H ? -1 : 1}, ${effects.V ? -1 : 1})`,
  }
  function anchor(x: number, y: number) {
    const bounds = stage.current!.getBoundingClientRect()
    return { x: x - bounds.left - bounds.width / 2, y: y - bounds.top - bounds.height / 2 }
  }
  function zoom(factor: number, point: Point = { x: 0, y: 0 }) {
    if (!image) return
    drag.current = null
    update(relativeView(frame, image, zoomAt(frame, image, current, point, factor)))
  }
  const wheel = useEffectEvent((e: WheelEvent) => {
    e.preventDefault()
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? frame.height : 1
    zoom(Math.exp(-e.deltaY * unit * 0.002), anchor(e.clientX, e.clientY))
  })
  useLayoutEffect(() => {
    const el = stage.current!
    const measure = () => setFrame({
      width: Math.max(1, el.clientWidth), height: Math.max(1, el.clientHeight), dpr: window.devicePixelRatio || 1,
    })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    window.addEventListener('resize', measure)
    el.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      el.removeEventListener('wheel', wheel)
    }
  }, [])

  return (
    <section className="comparison-pane" data-active={active} onFocus={select} aria-label={title}>
      <div ref={stage} className="viewer-stage" data-testid="compare-stage" data-asset-id={item.id}
        data-ready={!!image && !error}
        onPointerDown={e => {
          if (!image || e.button !== 0 || !e.isPrimary) return
          e.preventDefault()
          select()
          drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, origin: current }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={e => {
          const start = drag.current
          if (!image || !start || start.pointer !== e.pointerId) return
          update(relativeView(frame, image, constrainView(frame, image, {
            zoom: start.origin.zoom,
            x: start.origin.x + e.clientX - start.x,
            y: start.origin.y + e.clientY - start.y,
          })))
        }}
        onLostPointerCapture={() => { drag.current = null }}
        onDoubleClick={e => {
          if (!image) return
          const next = doubleClickView(frame, image, current, view !== FIT, anchor(e.clientX, e.clientY))
          update(next ? relativeView(frame, image, next) : FIT)
        }}>
        {error ? <p className="viewer-message" role="alert">{t('mediaUi.compare.unavailable')}</p> :
          video ? <video muted playsInline preload="auto" style={style} src={src} aria-label={title}
            onError={() => setFailed(src)} onLoadedData={({ currentTarget: el }) =>
              el.videoWidth && el.videoHeight ? setImage({ width: el.videoWidth, height: el.videoHeight }) : setFailed(src)} /> :
          <img data-testid="compare-image" src={src} style={style} alt={title} draggable={false} decoding="async"
            onError={() => setFailed(src)} onLoad={({ currentTarget: el }) =>
              el.naturalWidth && el.naturalHeight ? setImage({ width: el.naturalWidth, height: el.naturalHeight }) : setFailed(src)} />}
        {!image && !error && <span role="status">{t('common.loading')}</span>}
      </div>
      <div className="viewer-controls">
        <span title={title}>{preview ? t('mediaUi.viewer.preview') : video ? t('mediaUi.viewer.poster') : ''}{title}</span>
        <button type="button" disabled={!image || error} aria-label={t('mediaUi.viewer.zoomOut')} onClick={() => zoom(0.8)}>−</button>
        <span className="viewer-zoom">{image && !error ? Math.round(current.zoom * 100) + '%' : '—'}</span>
        <button type="button" disabled={!image || error} aria-label={t('mediaUi.viewer.zoomIn')} onClick={() => zoom(1.25)}>+</button>
      </div>
    </section>
  )
}
