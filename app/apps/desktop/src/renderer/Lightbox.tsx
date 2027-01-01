import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { getT, useI18n, usePreferencesStore, getLocale } from './preferences-store'
import type { MessageKey } from './i18n'
import { createPortal } from 'react-dom'
import { formatShortcutCombo, matchesShortcutEvent, mediaCapabilities, resolveShortcut, type AssetItem, type DecodeStatus, type PixelSample } from '@photo-crow/shared-types'
import { isEditableTarget, shouldCopyAssetOnCtrlC } from './keyboard'
import { ACTUAL, shouldCloseOnMouseBack, constrainView, doubleClickView, fitImage, fitWidthView, imagePoint, scrollFitWidth, zoomAt, type Frame, type Point, type Size, type View } from './viewer'
import { errorBanner, useAppStore } from './store'
import { useVideoProxy } from './useVideoProxy'
import { useGif } from './useGif'
import { useCompactViewer } from './useCompactViewer'
import { refreshCover, VideoTools } from './VideoTools'
import './lightbox.css'

type LightboxProps = {
  item: AssetItem
  sessionId: string
  index: number
  total: number
  startFullscreen: boolean
  onStep: (delta: number) => void
  onClose: (mouseBack?: boolean) => void
  onSettings: () => void
}

const thumbLabels = {
  ready: 'mediaUi.thumb.ready', failed: 'mediaUi.thumb.failed', unavailable: 'mediaUi.thumb.unavailable', loading: 'mediaUi.thumb.loading',
} as const
const originalLabels = {
  ready: 'mediaUi.original.ready', failed: 'mediaUi.original.failed', unavailable: 'mediaUi.original.unavailable',
  loading: 'mediaUi.original.loading',
} as const
const proxyLabels = {
  'not-applicable': 'mediaUi.proxy.notNeeded', disabled: 'mediaUi.proxy.disabled', absent: 'mediaUi.proxy.absent',
  ready: 'mediaUi.proxy.ready', failed: 'mediaUi.proxy.failed', building: 'mediaUi.proxy.building',
} as const

function cacheSize(bytes: number) {
  const t = getT()
  if (bytes < 1024) return bytes + t('mediaUi.unit.bytes')
  const mib = bytes >= 1024 * 1024
  return (bytes / (mib ? 1024 * 1024 : 1024)).toLocaleString(getLocale(), { maximumFractionDigits: 1 }) +
    (mib ? t('mediaUi.unit.mib') : t('mediaUi.unit.kib'))
}

const backgrounds = {
  dark: { color: '#101012', name: 'viewer.darkBg' },
  gray: { color: '#808080', name: 'viewer.grayBg' },
  light: { color: '#ffffff', name: 'viewer.lightBg' },
} as const

const paths = {
  prev: 'm15 6-6 6 6 6',
  next: 'm9 6 6 6-6 6',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  collapse: 'M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5',
  close: 'M5 5l14 14M19 5 5 19',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  picker: 'm14 7 4-4a2.1 2.1 0 0 1 3 3l-4 4M11 6l7 7m-2-2L7 20l-4 1 1-4 9-9',
}

function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  )
}

export function reportHistoryError(sessionId: string) {
  if (useAppStore.getState().snapshot?.sessionId === sessionId) {
    useAppStore.setState(errorBanner('mediaUi.viewer.historyError'))
  }
}

export function Lightbox(props: LightboxProps) {
  const { t } = useI18n()
  const panel = useRef<HTMLDivElement>(null)
  const pending = useRef(new Set<Promise<void>>())
  function onViewed(id: string) {
    const task = window.photoCrow.viewHistory(props.sessionId, 'record', id).then(() => {}, () => {
      reportHistoryError(props.sessionId)
    })
    pending.current.add(task)
    void task.finally(() => pending.current.delete(task))
  }
  useLayoutEffect(() => () => {
    // Keep the viewer cursor stable while stepping, refresh the unseen set only at exit.
    const query = useAppStore.getState().query
    if (query.discovery?.kind !== 'old') return
    void Promise.all(pending.current).then(() => {
      const state = useAppStore.getState()
      if (state.query === query && state.snapshot?.sessionId === props.sessionId) void state.refreshCurrentQuery()
    })
  }, [])
  const [fullscreen, setFullscreen] = useState(false)
  const [fullscreenError, setFullscreenError] = useState(false)
  const defaultBg = usePreferencesStore(s => s.preferences.viewerDefaultBg)
  const mouseBackClosesViewer = usePreferencesStore(s => s.preferences.mouseBackClosesViewer)
  const mouseBackClosesRef = useRef(mouseBackClosesViewer)
  mouseBackClosesRef.current = mouseBackClosesViewer
  const [background, setBackground] = useState<keyof typeof backgrounds>(defaultBg)
  const { compact, compactError, compactPending, pinned, changeCompact } = useCompactViewer()
  const mouseBack = useRef(false)
  const settings = useRef(false)
  function finishClose() {
    if (settings.current) props.onSettings()
    else props.onClose(mouseBack.current)
  }
  const manualExit = useRef(false)
  const closeRaf = useRef<[number | null, number | null]>([null, null])
  const closeOnEscape = useEffectEvent(() => {
    // Restore the grid anchor only once the window has its normal dimensions.
    if (closeRaf.current[0] !== null) cancelAnimationFrame(closeRaf.current[0])
    if (closeRaf.current[1] !== null) cancelAnimationFrame(closeRaf.current[1])
    closeRaf.current[0] = requestAnimationFrame(() => {
      closeRaf.current[0] = null
      closeRaf.current[1] = requestAnimationFrame(() => {
        closeRaf.current[1] = null
        finishClose()
      })
    })
  })

  function onClose() {
    if (compactPending.current) return
    if (pinned.current) {
      void changeCompact(false).then(restored => {
        if (restored && panel.current) closeOnEscape()
        else settings.current = false
      })
      return
    }
    if (document.fullscreenElement === panel.current) {
      void document.exitFullscreen().catch(finishClose)
    } else finishClose()
  }
  function openSettings() {
    if (compactPending.current) return
    settings.current = true
    onClose()
  }
  const settingsKey = useEffectEvent((event: KeyboardEvent) => {
    const settingsCombo = resolveShortcut('openSettings', usePreferencesStore.getState().preferences.customShortcuts)
    if (!matchesShortcutEvent(event, settingsCombo)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (!event.repeat) openSettings()
  })
  const onMouseBack = useEffectEvent(() => {
    if (compactPending.current) return
    mouseBack.current = true
    onClose()
  })

  async function toggleFullscreen() {
    const el = panel.current
    if (!el || pinned.current || compactPending.current) return
    setFullscreenError(false)
    try {
      if (document.fullscreenElement === el) {
        manualExit.current = true
        await document.exitFullscreen()
      } else {
        await el.requestFullscreen()
      }
    } catch {
      manualExit.current = false
      setFullscreenError(true)
    }
  }

  useLayoutEffect(() => {
    const el = panel.current!
    const root = document.getElementById('root')!
    const previous = document.activeElement
    const wasInert = root.inert
    root.inert = true
    el.focus({ preventScroll: true })
    const sync = () => {
      const active = document.fullscreenElement === el
      setFullscreen(active)
      // Chromium can consume Escape before dispatching a keydown to the page.
      if (!active) {
        if (!manualExit.current) closeOnEscape()
        manualExit.current = false
      }
    }
    const onMouseDown = (e: MouseEvent) => {
      if (!mouseBackClosesRef.current) return
      if (e.button === 3 || e.button === 4) {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    const onMouseUp = (e: MouseEvent) => {
      if (shouldCloseOnMouseBack(e, mouseBackClosesRef.current)) {
        e.preventDefault()
        e.stopPropagation()
        onMouseBack()
      } else if (mouseBackClosesRef.current && e.button === 4) {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    const onAuxClick = (e: MouseEvent) => {
      if (!mouseBackClosesRef.current) return
      if (e.button === 3 || e.button === 4) {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    document.addEventListener('fullscreenchange', sync)
    window.addEventListener('keydown', settingsKey, true)
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', onMouseUp, true)
    window.addEventListener('auxclick', onAuxClick, true)
    if (props.startFullscreen) void toggleFullscreen()
    return () => {
      if (closeRaf.current[0] !== null) cancelAnimationFrame(closeRaf.current[0])
      if (closeRaf.current[1] !== null) cancelAnimationFrame(closeRaf.current[1])
      closeRaf.current = [null, null]
      document.removeEventListener('fullscreenchange', sync)
      window.removeEventListener('keydown', settingsKey, true)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', onMouseUp, true)
      window.removeEventListener('auxclick', onAuxClick, true)
      if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {})
      root.inert = wasInert
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  const { item, sessionId, index, total, onStep } = props
  const thumbRecipe = useAppStore(state => state.snapshot?.thumbRecipe)
  const thumbGen = useAppStore(state => state.thumbGen)
  const caps = mediaCapabilities(item)
  const thumbSrc = `crow-media://thumb/${caps.original ? 'sm' : 'md'}/${item.id}?rev=${item.contentRev}&recipe=${thumbRecipe}&session=${sessionId}&g=${thumbGen}`
  const src = caps.original ? `crow-media://asset/${item.id}?rev=${item.contentRev}&session=${sessionId}` : thumbSrc
  const compactLabel = compact ? t('mediaUi.viewer.restore') : t('mediaUi.viewer.compact')
  const fullscreenLabel = fullscreen ? t('mediaUi.viewer.exitFullscreen') : t('mediaUi.viewer.fullscreen')
  return createPortal(
    <div ref={panel} className="lightbox" data-compact={compact} role="dialog" aria-modal="true" aria-label={t('mediaUi.viewer.title')}
      tabIndex={-1} data-testid="lightbox" data-asset-id={item.id}>
      <header className="viewer-bar">
        <h1 title={item.fileName} aria-live="polite">{item.title || item.fileName}</h1>
        <div className="viewer-controls">
          <button type="button" data-testid="viewer-prev" disabled={index === 0} aria-label={t('mediaUi.viewer.prev')}
            title={t('mediaUi.viewer.prevHint')} onClick={() => onStep(-1)}><Icon name="prev" /></button>
          <span className="viewer-count">{index + 1} / {total}</span>
          <button type="button" data-testid="viewer-next" disabled={index + 1 >= total} aria-label={t('mediaUi.viewer.next')}
            title={t('mediaUi.viewer.nextHint')} onClick={() => onStep(1)}><Icon name="next" /></button>
        </div>
        <div className="viewer-controls">
          <button type="button" data-testid="viewer-settings" aria-label={t('titlebar.settings')}
            title={t('titlebar.settingsTitle')} onClick={openSettings}>⚙</button>
          <button type="button" data-testid="viewer-compact" disabled={fullscreen} aria-pressed={compact}
            title={compactLabel} aria-label={compactLabel} onClick={() => void changeCompact(!compact)}>
            {compact ? t('mediaUi.viewer.expand') : t('mediaUi.viewer.onTop')}
          </button>
          <button type="button" disabled={compact} data-testid="viewer-fullscreen" title={fullscreenLabel + ' (F11)'}
            aria-label={fullscreenLabel} onClick={toggleFullscreen}><Icon name={fullscreen ? 'collapse' : 'expand'} /></button>
          <button type="button" data-testid="viewer-close" title={t('mediaUi.viewer.closeHint')} aria-label={t('mediaUi.viewer.close')}
            onClick={() => onClose()}><Icon name="close" /></button>
        </div>
      </header>
      <Photo key={src + item.status + Boolean(item.isTrashed)} {...props} onClose={onClose} src={src}
        thumbSrc={thumbSrc} caps={caps}
        onViewed={onViewed} onFullscreen={toggleFullscreen} background={background} setBackground={setBackground} />
      {compactError && <p className="viewer-notice" role="alert">{t('mediaUi.viewer.windowFailed')}</p>}
      {fullscreenError && <p className="viewer-notice" role="alert">{t('mediaUi.viewer.fullscreenFailed')}</p>}
    </div>,
    document.body,
  )
}

type PhotoProps = Pick<LightboxProps, 'item' | 'sessionId' | 'index' | 'total' | 'onStep' | 'onClose'> & {
  src: string
  thumbSrc: string
  caps: ReturnType<typeof mediaCapabilities>
  onViewed: (id: string) => void
  onFullscreen: () => void
  background: keyof typeof backgrounds
  setBackground: (key: keyof typeof backgrounds) => void
}

const pickerHints = {
  ready: 'mediaUi.picker.ready',
  outside: 'mediaUi.picker.outside',
  reading: 'mediaUi.picker.reading',
  failed: 'mediaUi.picker.failed',
} as const

function PixelReadout({ sample, onClose }: { sample: PixelSample; onClose: () => void }) {
  const { t } = useI18n()
  const [copyLabel, setCopyLabel] = useState<MessageKey>('mediaUi.picker.copy')
  if (!sample.alpha) return t('mediaUi.picker.transparent')
  return (
    <>
      <span className="viewer-pixel-chip" style={{ backgroundColor: sample.hex }} />
      <strong data-testid="viewer-hex">{sample.hex}</strong>
      <span>sRGB ({sample.r}, {sample.g}, {sample.b})</span>
      <span>{t('mediaUi.picker.alpha')} {sample.alpha}/255</span>
      <button type="button" data-testid="viewer-copy-hex" onClick={async () => {
        try {
          await window.photoCrow.copyHex(sample.hex)
          setCopyLabel('mediaUi.picker.copied')
        } catch {
          setCopyLabel('mediaUi.picker.copyError')
        }
      }}>{t(copyLabel)}</button>
      <button type="button" data-testid="viewer-search-color" onClick={() => {
        onClose()
        void useAppStore.getState().searchColor(sample.hex)
      }}>{t('mediaUi.picker.search')}</button>
    </>
  )
}

function Photo({ item, sessionId, index, total, onStep, onClose, src, thumbSrc, caps, onViewed, onFullscreen, background, setBackground }: PhotoProps) {
  const { t } = useI18n()
  const stage = useRef<HTMLDivElement>(null)
  const originalImage = useRef<HTMLImageElement>(null)
  const [effects, setEffects] = useState({ h: false, v: false, g: false })
  function toggle(key: keyof typeof effects) {
    setEffects(previous => ({ ...previous, [key]: !previous[key] }))
  }
  const sampleRequest = useRef(0)
  const [sample, setSample] = useState<PixelSample | keyof typeof pickerHints | null>(null)
  const readOnly = useAppStore(state => state.snapshot?.readOnly)
  const [frame, setFrame] = useState<Frame>({ width: 1, height: 1, dpr: 1 })
  const [image, setImage] = useState<Size | null>(null)
  const [manual, setManual] = useState<View | null>(null)
  const [fitWidthMode, setFitWidthMode] = useState(false)
  const [failed, setFailed] = useState(false)
  const drag = useRef<{ pointer: number; point: Point; view: View; moved: boolean } | null>(null)
  const title = item.title || item.fileName
  const view = image ? (manual ? constrainView(frame, image, manual) : fitImage(frame, image)) : ACTUAL
  const video = item.mediaKind === 'video'
  const preview = !caps.original && caps.thumbnail
  const animatedGif = caps.original && item.mediaKind === 'animation' && item.ext === 'gif'
  const [thumb, setThumb] = useState<{ src: string; status: DecodeStatus }>()
  const [revealError, setRevealError] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [copyingImage, setCopyingImage] = useState(false)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'unsupported' | 'unavailable' | 'failed'>('idle')
  const copyTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [])
  function showCopyStatus(next: 'copied' | 'unsupported' | 'unavailable' | 'failed') {
    setCopyStatus(next)
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null
      setCopyStatus('idle')
    }, 2200)
  }
  async function copyCurrentImage() {
    if (copyingImage) return
    if (video) return showCopyStatus('unsupported')
    if (!present) return showCopyStatus('unavailable')
    setCopyingImage(true)
    try {
      const result = await window.photoCrow.copyAssetImage(sessionId, item.id)
      if (result.ok) showCopyStatus('copied')
      else showCopyStatus(result.reason === 'UNSUPPORTED_MEDIA' ? 'unsupported' : result.reason === 'FILE_UNAVAILABLE' ? 'unavailable' : 'failed')
    } catch {
      showCopyStatus('failed')
    } finally {
      setCopyingImage(false)
    }
  }
  const [videoError, setVideoError] = useState<MessageKey | ''>('')
  const [externalError, setExternalError] = useState(false)
  const [videoSize, setVideoSize] = useState('')
  const [proxySize, setProxySize] = useState('')
  const player = useRef<HTMLVideoElement>(null)
  const present = item.status === 'ok' && !item.isTrashed
  const unavailable = !present ? t('mediaUi.viewer.unavailable') :
    video && readOnly ? t('mediaUi.viewer.snapshot') :
    !caps.original && !caps.thumbnail ? t('mediaUi.viewer.unsupported') :
    !video && (item.fileSize > 256 * 1024 * 1024 || (item.width ?? 0) * (item.height ?? 0) > 134_217_728)
      ? t('mediaUi.viewer.oversized')
      : null
  const canSample = image && !unavailable && !readOnly && caps.original && item.mediaKind === 'image'
  const gif = useGif(animatedGif && !unavailable && !failed ? src : null, setImage, () => {
    setImage(null)
    setManual(null)
    setFailed(true)
  }, readOnly === false ? { session: sessionId, assetId: item.id, contentRev: item.contentRev } : undefined)
  const picking = !!canSample && sample !== null
  const canProxy = video && !unavailable && readOnly === false && caps.proxy !== 'not-applicable'
  const proxy = useVideoProxy(sessionId, item, canProxy)
  const proxyState = proxy.state ?? caps.proxy
  const fallback = !!unavailable || (!proxy.src && !!(videoError || proxy.busy || proxy.state))
  const [videoAllowed, setVideoAllowed] = useState(false)
  const directVideo = video && !fallback && !proxy.src

  // Chromium can reuse the poster decoder's bytes without another media request.
  // Check the current grant before mounting the original, including on retry.
  useEffect(() => {
    if (!directVideo) return
    const controller = new AbortController()
    const { signal } = controller
    void fetch(src, { method: 'HEAD', cache: 'no-store', signal })
      .then(response => response.status === 200, () => false)
      .then(allowed => {
        if (signal.aborted) return
        if (allowed) setVideoAllowed(true)
        else setVideoError('mediaUi.video.readError')
      })
    return () => controller.abort()
  }, [directVideo, src])

  function videoFailure(message: MessageKey) {
    if (proxy.src) return proxy.playbackFailed()
    setVideoError(message)
    if (canProxy) void proxy.send('status')
  }

  function retryOriginal() {
    setVideoAllowed(false)
    proxy.reset()
    setProxySize('')
    setVideoSize('')
    setVideoError('')
    setRevealError(false)
  }

  function togglePicker() {
    if (!canSample) return
    sampleRequest.current++
    drag.current = null
    setSample(picking ? null : 'ready')
  }

  async function pick(point: Point) {
    if (!originalImage.current || !image) return
    const request = ++sampleRequest.current
    const location = imagePoint(originalImage.current.getBoundingClientRect(), point, { ...image, ...effects })
    if (!location) return setSample('outside')
    setSample('reading')
    try {
      const pixel = await window.photoCrow.samplePixel(sessionId, item.id, item.contentRev, location.x, location.y)
      if (request === sampleRequest.current) setSample(pixel ?? 'failed')
    } catch {
      if (request === sampleRequest.current) setSample('failed')
    }
  }

  function scale(factor: number, anchor: Point = { x: 0, y: 0 }) {
    if (!image) return
    drag.current = null
    setFitWidthMode(false)
    setManual(prev => zoomAt(frame, image, prev ? constrainView(frame, image, prev) : fitImage(frame, image), anchor, factor))
  }

  function applyFitWidth(next: boolean) {
    if (!image) return
    drag.current = null
    if (!next) {
      setFitWidthMode(false)
      setManual(null)
    } else {
      setFitWidthMode(true)
      setManual(fitWidthView(frame, image))
    }
  }

  useLayoutEffect(() => {
    if (!fitWidthMode || !image) return
    setManual(prev => {
      const nextBase = fitWidthView(frame, image)
      if (!prev) return nextBase
      const prevHeight = (image.height * prev.zoom) / frame.dpr
      const nextHeight = (image.height * nextBase.zoom) / frame.dpr
      if (prevHeight <= frame.height || nextHeight <= frame.height) return nextBase
      const prevMax = (prevHeight - frame.height) / 2
      const ratio = prevMax > 0 ? Math.max(0, Math.min(1, (prevMax - prev.y) / (2 * prevMax))) : 0
      const nextMax = (nextHeight - frame.height) / 2
      return constrainView(frame, image, { x: 0, y: nextMax - ratio * 2 * nextMax, zoom: nextBase.zoom })
    })
  }, [fitWidthMode, frame.width, frame.height, frame.dpr, image])

  const handleWheel = useEffectEvent((e: WheelEvent) => {
    e.preventDefault()
    if (fitWidthMode && image && !e.ctrlKey && !e.metaKey) {
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? frame.height * 0.85 : 1
      const deltaY = e.deltaY * unit
      setManual(prev => {
        const base = prev ? constrainView(frame, image, prev) : fitWidthView(frame, image)
        return scrollFitWidth(frame, image, base, deltaY)
      })
      return
    }
    const bounds = stage.current!.getBoundingClientRect()
    const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? frame.height : 1
    scale(Math.exp(-e.deltaY * unit * 0.002), {
      x: e.clientX - bounds.left - bounds.width / 2,
      y: e.clientY - bounds.top - bounds.height / 2,
    })
  })

  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const shortcutLabel = (id: 'fullscreen' | 'flipH' | 'flipV' | 'grayscale' | 'eyedropper' | 'actualZoom' | 'fitZoom') =>
    formatShortcutCombo(resolveShortcut(id, customShortcuts), t('shell.command.space'))

  const handleKey = useEffectEvent((e: KeyboardEvent) => {
    const custom = usePreferencesStore.getState().preferences.customShortcuts
    const noMod = !e.altKey && !e.metaKey && !e.ctrlKey
    if (gif.controls) {
      if (e.target instanceof HTMLSelectElement && e.code !== 'Escape') return
      if (e.target instanceof HTMLInputElement && e.code.startsWith('Arrow')) return
      const isPrevFrame = matchesShortcutEvent(e, resolveShortcut('prevFrame', custom))
      const isNextFrame = matchesShortcutEvent(e, resolveShortcut('nextFrame', custom))
      if (isPrevFrame || isNextFrame) {
        gif.step(isPrevFrame ? -1 : 1)
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (noMod && !e.shiftKey && e.code === 'Space' && !(e.target instanceof HTMLButtonElement)) {
        if (!e.repeat) gif.toggle()
        e.preventDefault()
        e.stopPropagation()
        return
      }
    }
    if (noMod && e.code === 'Space' && e.target instanceof HTMLButtonElement) return
    if (video && noMod && !e.shiftKey && e.code === 'Space' && player.current) {
      if (!e.repeat) {
        const el = player.current
        if (el.paused) void el.play().catch(() => {
          if (player.current === el) videoFailure('mediaUi.viewer.playFailed')
        })
        else el.pause()
      }
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (video && e.target instanceof HTMLVideoElement && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) return
    if (isEditableTarget(e.target, e.code) && e.code !== 'Escape') return

    if (!video && shouldCopyAssetOnCtrlC(e)) {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) void copyCurrentImage()
      return
    }

    const fitCombo = resolveShortcut('fitZoom', custom)
    const actualCombo = resolveShortcut('actualZoom', custom)
    const fsCombo = resolveShortcut('fullscreen', custom)

    if (noMod && e.code === 'Escape') {
      if (!e.repeat) onClose()
    } else if (matchesShortcutEvent(e, fsCombo) || (noMod && !e.shiftKey && e.code === 'F11')) {
      if (!e.repeat) onFullscreen()
    } else if (noMod && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) {
      const delta = e.code === 'ArrowLeft' ? -1 : 1
      if (index + delta >= 0 && index + delta < total) onStep(delta)
    } else if (video) {
      if (noMod && !e.shiftKey && e.code === 'Space') {
        if (!e.repeat) onClose()
      } else return
    } else if (image && matchesShortcutEvent(e, resolveShortcut('flipH', custom))) {
      if (!e.repeat) toggle('h')
    } else if (image && matchesShortcutEvent(e, resolveShortcut('flipV', custom))) {
      if (!e.repeat) toggle('v')
    } else if (image && matchesShortcutEvent(e, resolveShortcut('grayscale', custom))) {
      if (!e.repeat) toggle('g')
    } else if (canSample && matchesShortcutEvent(e, resolveShortcut('eyedropper', custom))) {
      if (!e.repeat) togglePicker()
    } else if (fitWidthMode && image && noMod && !e.shiftKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown' || e.code === 'PageUp' || e.code === 'PageDown')) {
      const step = e.code === 'ArrowUp' ? -80 : e.code === 'ArrowDown' ? 80 : e.code === 'PageUp' ? -frame.height * 0.85 : frame.height * 0.85
      setManual(prev => scrollFitWidth(frame, image, prev ? constrainView(frame, image, prev) : fitWidthView(frame, image), step))
    } else if (matchesShortcutEvent(e, fitCombo) || (fitCombo === 'Digit0' && noMod && !e.shiftKey && e.code === 'Numpad0')) {
      setFitWidthMode(false)
      setManual(null)
    } else if (matchesShortcutEvent(e, actualCombo) || (actualCombo === 'Digit1' && noMod && !e.shiftKey && e.code === 'Numpad1')) {
      setFitWidthMode(false)
      setManual(ACTUAL)
    } else if (noMod && !e.shiftKey && e.code === 'Space') {
      if (!e.repeat) onClose()
    } else if (noMod && (e.code === 'Equal' || e.code === 'NumpadAdd')) scale(1.25)
    else if (noMod && (e.code === 'Minus' || e.code === 'NumpadSubtract')) scale(0.8)
    else return
    e.preventDefault()
    e.stopPropagation()
  })

  useLayoutEffect(() => {
    const el = stage.current!
    const readDpr = () => {
      const raw = window.devicePixelRatio
      return Number.isFinite(raw) && raw > 0 ? raw : 1
    }
    const measure = () => setFrame({ width: Math.max(1, el.clientWidth), height: Math.max(1, el.clientHeight), dpr: readDpr() })
    let dprQuery: MediaQueryList | null = null
    const bindDpr = () => {
      dprQuery?.removeEventListener('change', onDprChange)
      dprQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia(`(resolution: ${readDpr()}dppx)`)
        : null
      dprQuery?.addEventListener('change', onDprChange)
    }
    const onDprChange = () => {
      measure()
      bindDpr()
    }
    measure()
    bindDpr()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    window.addEventListener('resize', measure)
    if (!video) el.addEventListener('wheel', handleWheel, { passive: false })
    window.addEventListener('keydown', handleKey, true)
    return () => {
      sampleRequest.current++
      dprQuery?.removeEventListener('change', onDprChange)
      observer.disconnect()
      window.removeEventListener('resize', measure)
      el.removeEventListener('wheel', handleWheel)
      window.removeEventListener('keydown', handleKey, true)
    }
  }, [])

  const display = {
    opacity: image ? 1 : 0,
    filter: effects.g ? 'grayscale(1)' : undefined,
    transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.zoom / frame.dpr})` +
      ` scale(${effects.h ? -1 : 1}, ${effects.v ? -1 : 1})`,
  }
  const decoded: DecodeStatus = unavailable ? 'unavailable' : failed || videoError ? 'failed' :
    image || videoSize ? 'ready' : 'loading'
  const recorded = useRef(false)
  useLayoutEffect(() => {
    if (readOnly !== false || (decoded !== 'ready' && !proxySize) || recorded.current) return
    recorded.current = true
    onViewed(item.id)
  }, [decoded, proxySize, readOnly, item.id, onViewed])
  const thumbnail: DecodeStatus = !caps.thumbnail || !!unavailable ? 'unavailable' :
    preview ? decoded : thumb?.src === thumbSrc ? thumb.status : 'loading'
  const original = caps.original ? decoded : 'unavailable'
  const status = (
    <div className="viewer-media-status" data-testid="viewer-media-status" aria-live="polite"
      data-thumb={thumbnail} data-original={original} data-proxy={proxyState}>
      {present && caps.thumbnail && !preview && !unavailable && (
        <img hidden key={thumbSrc} src={thumbSrc} alt="" decoding="async"
          onLoad={e => setThumb({ src: thumbSrc, status: e.currentTarget.naturalWidth ? 'ready' : 'failed' })}
          onError={() => setThumb({ src: thumbSrc, status: 'failed' })} />
      )}
      <span>{t(thumbLabels[thumbnail])}</span>
      <span>{t(originalLabels[original])}</span>
      <span>{canProxy && !proxy.state ? proxy.busy ? t('mediaUi.proxy.checking') : t('mediaUi.proxy.idle') : t(proxyLabels[proxyState])}</span>
      {proxy.src && proxy.status && <span>{t('mediaUi.proxy.cache')} {cacheSize(proxy.status.bytes)} {t('mediaUi.proxy.hdr')}</span>}
    </div>
  )
  const reveal = present && !(video && readOnly) && (
    <button type="button" data-testid="viewer-reveal" disabled={revealing} onClick={async () => {
      setRevealing(true)
      setRevealError(false)
      try {
        const result = await window.photoCrow.revealAssetInFolder(item.id)
        setRevealError(!result.ok)
      } catch {
        setRevealError(true)
      } finally {
        setRevealing(false)
      }
    }}>{t('mediaUi.viewer.reveal')}</button>
  )
  const revealNotice = revealError && <p>{t('mediaUi.viewer.missing')}</p>
  if (video) return (
    <>
      <div ref={stage} className="viewer-stage viewer-video" data-testid="viewer-stage">
        {fallback ? (
          <div className="viewer-message viewer-proxy" data-testid="viewer-video-error">
            {(unavailable || videoError) && <p role="alert">{unavailable ?? (videoError && t(videoError, { format: item.ext.toUpperCase() }))}</p>}
            {proxy.busy && !proxy.state && <p>{t('mediaUi.proxy.checking')}</p>}
            {proxy.error && <p role="alert">{proxy.error}</p>}
            {proxy.state === 'absent' && <>
              <strong>{t('mediaUi.proxy.view')}</strong>
              <p className="modal-text">{t('mediaUi.proxy.explain')}</p>
            </>}
            {proxy.state === 'building' && proxy.status && <>
              <strong>{t('mediaUi.proxy.progress')} {proxy.status.progress}%</strong>
              <progress data-testid="proxy-progress" aria-label={t('mediaUi.proxy.creating')} max={100} value={proxy.status.progress} />
              {proxy.status.bytes > 0 && <span>{t('mediaUi.proxy.cached')} {cacheSize(proxy.status.bytes)}</span>}
            </>}
            <div className="viewer-controls">
              {proxy.state === 'absent' && <button type="button" data-testid="proxy-start" disabled={proxy.busy}
                onClick={() => void proxy.send('start')}>{t('mediaUi.proxy.create')}</button>}
              {proxy.state === 'building' && <button type="button" data-testid="proxy-cancel" disabled={proxy.busy}
                onClick={() => void proxy.send('cancel')}>{t('mediaUi.proxy.cancel')}</button>}
              {proxy.state === 'failed' && <button type="button" data-testid="proxy-retry" disabled={proxy.busy}
                onClick={() => {
                  setProxySize('')
                  void proxy.send(proxy.status ? 'retry' : 'status')
                }}>{proxy.status ? t('mediaUi.proxy.retry') : t('mediaUi.proxy.recheck')}</button>}
              {!unavailable && proxy.state !== 'building' &&
                <button type="button" disabled={proxy.busy} onClick={retryOriginal}>
                  {videoError ? t('mediaUi.proxy.retryOriginal') : t('mediaUi.proxy.original')}
                </button>}
              {reveal}
            </div>
            {revealNotice}
          </div>
        ) : !proxy.src && !videoAllowed ? (
          <div className="viewer-message" role="status">{t('mediaUi.original.loading')}</div>
        ) : (
          <video ref={player} key={proxy.src ?? src} data-testid="viewer-video" crossOrigin="anonymous"
            disablePictureInPicture disableRemotePlayback playsInline preload="auto" src={proxy.src ?? src} aria-label={title}
            onClick={() => {
              const el = player.current
              if (!el) return
              if (el.paused || el.ended) void el.play().catch(() => {
                if (player.current === el) videoFailure('mediaUi.viewer.playFailed')
              })
              else el.pause()
            }}
            onLoadedData={e => {
              if (player.current !== e.currentTarget) return
              const { videoWidth, videoHeight } = e.currentTarget
              if (!videoWidth || !videoHeight) return videoFailure('mediaUi.video.trackUnavailable')
              const size = `${videoWidth} × ${videoHeight} px`
              if (proxy.src) {
                setProxySize(size)
                refreshCover(item.id)
              } else setVideoSize(size)
            }}
            onError={e => {
              if (player.current !== e.currentTarget) return
              const code = e.currentTarget.error?.code
              videoFailure(code === 2 ? 'mediaUi.video.readError' :
                code === 3 ? 'mediaUi.video.decodeError' :
                'mediaUi.video.codecError')
            }} />
        )}
      </div>
      <footer className="viewer-bar viewer-video-bar">
        {!fallback && !readOnly && (proxy.src ? proxySize : videoSize) ? (
          <VideoTools
            key={proxy.src ?? src}
            player={player}
            session={sessionId}
            assetId={item.id}
            contentRev={item.contentRev}
            infoLabel={proxy.src ? t('mediaUi.proxy.mp4') + proxySize : item.ext.toUpperCase() + ' ' + videoSize}
            infoTitle={[
              t(thumbLabels[thumbnail]),
              t(originalLabels[original]),
              canProxy && !proxy.state ? (proxy.busy ? t('mediaUi.proxy.checking') : t('mediaUi.proxy.idle')) : t(proxyLabels[proxyState]),
              proxy.src && proxy.status ? `${t('mediaUi.proxy.cache')} ${cacheSize(proxy.status.bytes)} ${t('mediaUi.proxy.hdr')}` : '',
            ].filter(Boolean).join(' · ')}
            extraControls={
              <>
                {externalError && <span role="alert">{t('mediaUi.video.externalError')}</span>}
                {canProxy && !proxy.src && !!videoSize &&
                  <button type="button" data-testid="proxy-check" onClick={() => void proxy.send('status')}>{t('mediaUi.proxy.check')}</button>}
                {proxy.src && !videoError && <button type="button" onClick={retryOriginal}>{t('mediaUi.proxy.original')}</button>}
                {caps.external && <button type="button" data-testid="viewer-open-external" disabled={!!unavailable}
                  onClick={async () => {
                    setExternalError(false)
                    try { await window.photoCrow.openVideoExternally(item.id, item.contentRev) }
                    catch { setExternalError(true) }
                  }}>{t('mediaUi.video.external')}</button>}
                {(externalError || !caps.external || proxy.src) && reveal}
                {revealNotice}
              </>
            }
          />
        ) : (
          <div className="video-actions-row">
            <span className="video-info-chip">{proxy.src ? t('mediaUi.proxy.mp4') + proxySize : item.ext.toUpperCase() + ' ' + videoSize}</span>
            {externalError && <span role="alert">{t('mediaUi.video.externalError')}</span>}
            <div className="viewer-controls">
              {canProxy && !fallback && !proxy.src && !!videoSize &&
                <button type="button" data-testid="proxy-check" onClick={() => void proxy.send('status')}>{t('mediaUi.proxy.check')}</button>}
              {proxy.src && !videoError && <button type="button" onClick={retryOriginal}>{t('mediaUi.proxy.original')}</button>}
              {caps.external && <button type="button" data-testid="viewer-open-external" disabled={!!unavailable}
                onClick={async () => {
                  setExternalError(false)
                  try { await window.photoCrow.openVideoExternally(item.id, item.contentRev) }
                  catch { setExternalError(true) }
                }}>{t('mediaUi.video.external')}</button>}
              {!fallback && (externalError || !caps.external || proxy.src) && reveal}
              {!fallback && revealNotice}
            </div>
          </div>
        )}
        {status}
      </footer>
    </>
  )

  return (
    <>
      <div ref={stage} className="viewer-stage" data-testid="viewer-stage" data-ready={Boolean(image)}
        data-picking={picking}
        style={{ backgroundColor: backgrounds[background].color }}
        onDoubleClick={e => {
          if (!image || picking) return
          drag.current = null
          setFitWidthMode(false)
          const bounds = stage.current!.getBoundingClientRect()
          const anchor = {
            x: e.clientX - bounds.left - bounds.width / 2,
            y: e.clientY - bounds.top - bounds.height / 2,
          }
          setManual(doubleClickView(frame, image, view, manual !== null, anchor))
        }}
        onPointerDown={e => {
          if (!image || !e.isPrimary || e.button !== 0 || e.detail >= 2) return
          e.preventDefault()
          drag.current = { pointer: e.pointerId, point: { x: e.clientX, y: e.clientY }, view, moved: false }
        }}
        onPointerMove={e => {
          const from = drag.current
          if (!image || !from || from.pointer !== e.pointerId) return
          const dx = e.clientX - from.point.x
          const dy = e.clientY - from.point.y
          if (!from.moved) {
            if (Math.hypot(dx, dy) < 6) return
            from.moved = true
            try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
          }
          setManual(constrainView(frame, image, { zoom: from.view.zoom, x: from.view.x + dx, y: from.view.y + dy }))
        }}
        onPointerUp={e => {
          const from = drag.current
          drag.current = null
          if (from?.pointer !== e.pointerId || from.moved) return
          if (picking) void pick({ x: e.clientX, y: e.clientY })
          else if (gif.controls) gif.toggle()
        }}
        onPointerCancel={() => { drag.current = null }}
        onLostPointerCapture={() => { drag.current = null }}
      >
        {unavailable || failed ? (
          <div className="viewer-message" role="alert" data-testid="viewer-image-error">
            <p>{unavailable ?? (animatedGif ? t('mediaUi.viewer.gifError') :
              preview ? t('mediaUi.viewer.previewError') :
              t('mediaUi.viewer.originalError'))}</p>
            {failed && <button type="button" onClick={() => {
              setFailed(false)
              setRevealError(false)
            }}>{t('common.retry')}</button>}
            {reveal}
            {revealNotice}
          </div>
        ) : (
          <>
            {!image && <div className="viewer-message" role="status">{preview ? t('mediaUi.viewer.previewLoading') : t('mediaUi.original.loading')}</div>}
            {animatedGif ? <canvas ref={gif.canvas} data-testid="viewer-image" data-src={src} role="img" aria-label={title}
              style={display} /> :
            <img ref={originalImage} data-testid="viewer-image" src={src} alt={title} draggable={false} decoding="async"
              onLoad={e => {
                const w = e.currentTarget.naturalWidth
                const h = e.currentTarget.naturalHeight
                if (w > 0 && h > 0) setImage({ width: w, height: h })
                else setFailed(true)
              }}
              onError={() => {
                sampleRequest.current++
                setSample(null)
                setImage(null)
                setManual(null)
                setFailed(true)
              }}
              style={{
                ...display,
                imageRendering: picking && view.zoom > 1 ? 'pixelated' : 'auto',
              }} />}
          </>
        )}
      </div>

      <footer className="viewer-bar">
        {gif.controls}
        {picking && sample && (
          <div className="viewer-pixel" role="status" data-testid="viewer-pixel">
            {typeof sample === 'string' ? t(pickerHints[sample]) : <PixelReadout sample={sample} onClose={onClose} />}
          </div>
        )}
        <span className="viewer-dimensions">{preview && t('mediaUi.viewer.preview')}{image && `${image.width} × ${image.height} px`}</span>
        <div className="viewer-controls">
          <button type="button" data-testid="viewer-fit" title={`${t('mediaUi.viewer.fit')} (${shortcutLabel('fitZoom')})`} aria-pressed={!manual}
            onClick={() => applyFitWidth(false)} disabled={!image}>{t('mediaUi.viewer.fit')}</button>
          <button type="button" data-testid="viewer-fit-width" title={t('mediaUi.viewer.fitWidth')} aria-pressed={fitWidthMode}
            onClick={() => applyFitWidth(!fitWidthMode)} disabled={!image}>{t('mediaUi.viewer.fitWidth')}</button>
          <button type="button" data-testid="viewer-actual" title={`${t('mediaUi.viewer.actual')} (${shortcutLabel('actualZoom')})`} aria-pressed={!fitWidthMode && manual?.zoom === 1}
            onClick={() => { setFitWidthMode(false); setManual(ACTUAL) }} disabled={!image}>100%</button>
          <span className="viewer-separator" />
          <button type="button" onClick={() => scale(0.8)} disabled={!image} title={t('mediaUi.viewer.zoomOutHint')} aria-label={t('mediaUi.viewer.zoomOut')}><Icon name="minus" /></button>
          <span className="viewer-zoom" data-testid="viewer-zoom">{image ? `${Math.round(view.zoom * 100)}%` : '—'}</span>
          <button type="button" onClick={() => scale(1.25)} disabled={!image} title={t('mediaUi.viewer.zoomInHint')} aria-label={t('mediaUi.viewer.zoomIn')}><Icon name="plus" /></button>
          <span className="viewer-separator" />
          {(['h', 'v', 'g'] as const).map(key => {
            const label = { h: t('mediaUi.viewer.flipH'), v: t('mediaUi.viewer.flipV'), g: t('mediaUi.viewer.grayscale') }[key]
            const actionId = { h: 'flipH', v: 'flipV', g: 'grayscale' }[key] as 'flipH' | 'flipV' | 'grayscale'
            return <button type="button" key={key} data-testid={`viewer-${key}`} aria-label={label}
              title={`${label} (${shortcutLabel(actionId)})`} disabled={!image} aria-pressed={effects[key]}
              onClick={() => toggle(key)}>{key.toUpperCase()}</button>
          })}
          <button type="button" data-testid="viewer-picker" disabled={!canSample} aria-pressed={picking}
            title={canSample ? `${t('mediaUi.picker.title')} (${shortcutLabel('eyedropper')})` : t('mediaUi.picker.requirements')}
            aria-label={t('mediaUi.picker.title')} onClick={togglePicker}><Icon name="picker" /></button>
          <button type="button" data-testid="viewer-copy-image" disabled={!image || copyingImage}
            title={`${t('mediaUi.copyImage.action')} (Ctrl+C)`}
            aria-label={t('mediaUi.copyImage.action')} onClick={() => void copyCurrentImage()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="11" height="11" rx="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          </button>
          {copyStatus !== 'idle' && (
            <span className="viewer-copy-status" data-testid="viewer-copy-status" role="status">
              {t(copyStatus === 'copied'
                ? 'mediaUi.copyImage.copied'
                : copyStatus === 'unsupported'
                  ? 'mediaUi.copyImage.unsupported'
                  : copyStatus === 'unavailable'
                    ? 'mediaUi.copyImage.unavailable'
                    : 'mediaUi.copyImage.failed')}
            </span>
          )}
        </div>
        <div className="viewer-controls viewer-backgrounds" role="group" aria-label={t('mediaUi.viewer.background')}>
          {(Object.keys(backgrounds) as (keyof typeof backgrounds)[]).map(key => (
            <button key={key} type="button" className="viewer-swatch" data-testid={`viewer-background-${key}`}
              title={t(backgrounds[key].name)} aria-label={t(backgrounds[key].name)} aria-pressed={background === key}
              onClick={() => setBackground(key)}>
              <span style={{ backgroundColor: backgrounds[key].color }} />
            </button>
          ))}
        </div>
        {status}
      </footer>
    </>
  )
}
