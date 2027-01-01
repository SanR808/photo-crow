import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useI18n, usePreferencesStore } from './preferences-store'
import type { MessageKey } from './i18n'
import { stepVideo } from './video-step'
import { isEditableTarget } from './keyboard'
import { formatShortcutCombo, matchesShortcutEvent, PROXY_RECIPE, resolveShortcut } from '@photo-crow/shared-types'

export function formatTimecode(ms: number): string {
  const totalSeconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const minutes = totalMinutes % 60
  const hours = Math.floor(totalMinutes / 60)
  const secStr = String(seconds).padStart(2, '0')
  const minStr = String(minutes).padStart(2, '0')
  return hours > 0 ? `${hours}:${minStr}:${secStr}` : `${minStr}:${secStr}`
}

export type VideoKey = { session: string; assetId: string; contentRev: number }
const updated = 'video-cover-updated'

export function refreshCover(assetId: string) {
  window.dispatchEvent(new CustomEvent(updated, { detail: assetId }))
}

function fit(width: number, height: number, limit: number) {
  const ratio = Math.min(1, limit / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) }
}

// Keep a bounded number of transient decoders even when the grid is zoomed out.
const decoders = [Promise.resolve(), Promise.resolve()]
function poster(src: string, signal: AbortSignal, canvas: HTMLCanvasElement) {
  return new Promise<boolean>(resolve => {
    if (signal.aborted) return resolve(false)
    const video = document.createElement('video')
    const timer = window.setTimeout(cancel, 5000)
    function finish(ok: boolean) {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      video.onloadeddata = video.onerror = null
      video.removeAttribute('src')
      video.load()
      resolve(ok)
    }
    function cancel() { finish(false) }
    signal.addEventListener('abort', cancel)
    video.muted = true
    video.crossOrigin = 'anonymous'
    video.preload = 'auto'
    video.onerror = cancel
    video.onloadeddata = () => {
      if (!video.videoWidth || !video.videoHeight) return cancel()
      const { width, height } = fit(video.videoWidth, video.videoHeight, 512)
      try {
        canvas.width = width
        canvas.height = height
        canvas.getContext('2d')!.drawImage(video, 0, 0, width, height)
        finish(true)
      } catch { cancel() }
    }
    video.src = src
  })
}

async function drawPoster({ session, assetId, contentRev }: VideoKey, signal: AbortSignal, canvas: HTMLCanvasElement) {
  const url = 'crow-media://asset/' + assetId + '?rev=' + contentRev + '&session=' + session
  if (await poster(url, signal, canvas)) return true
  if (signal.aborted) return false
  // Reuse an existing proxy. Scrolling must never start a conversion.
  const status = await window.photoCrow.videoProxy(session, { assetId, contentRev, action: 'status' })
  if (status.state !== 'ready' || status.sessionId !== session || status.assetId !== assetId ||
      status.contentRev !== contentRev || status.algorithmVersion !== PROXY_RECIPE) return false
  return poster('crow-media://proxy/' + assetId + '?rev=' + contentRev + '&recipe=' +
    encodeURIComponent(status.algorithmVersion) + '&session=' + session + '&g=' + status.generation, signal, canvas)
}

export function VideoCover({ session, assetId, contentRev, gif = false }: VideoKey & { gif?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    let pending: AbortController | undefined
    async function refresh() {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      try {
        const bytes = await window.photoCrow.videoFrame(session, { action: 'read', assetId, contentRev })
        if (signal.aborted) return
        if (!bytes) {
          if (gif) return
          const next = decoders.shift()!.then(async () => {
            if (signal.aborted || !canvas.current) return
            const ok = await drawPoster({ session, assetId, contentRev }, signal, canvas.current)
            if (ok && !signal.aborted) setVisible(true)
          })
          decoders.push(next.catch(() => {}))
          return
        }
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }))
        try {
          const el = canvas.current
          if (!el || signal.aborted) return
          el.width = bitmap.width
          el.height = bitmap.height
          el.getContext('2d')!.drawImage(bitmap, 0, 0)
          setVisible(true)
        } finally { bitmap.close() }
      } catch { /* Missing or inaccessible covers keep the format placeholder. */ }
    }
    function change(e: Event) {
      if ((e as CustomEvent).detail === assetId) void refresh()
    }
    void refresh()
    window.addEventListener(updated, change)
    return () => {
      pending?.abort()
      window.removeEventListener(updated, change)
    }
  }, [session, assetId, contentRev, gif])
  return <canvas hidden={!visible} ref={canvas} className={gif ? 'gif-cover' : undefined}
    data-testid={gif ? 'card-gif-cover' : 'card-video-cover'} />
}

export async function saveCover(key: VideoKey, source: HTMLCanvasElement | HTMLVideoElement) {
  const { width, height } = source instanceof HTMLVideoElement
    ? fit(source.videoWidth, source.videoHeight, 1024) : fit(source.width, source.height, 1024)
  const ctx = new OffscreenCanvas(width, height).getContext('2d')!
  ctx.drawImage(source, 0, 0, width, height)
  const pixels = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer)
  const { session, assetId, contentRev } = key
  await window.photoCrow.videoFrame(session, { action: 'cover', assetId, contentRev, width, height, pixels })
  refreshCover(assetId)
}

export function useFrameFeedback() {
  const [message, setMessage] = useState<MessageKey | ''>('')
  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => setMessage(''), 4000)
    return () => window.clearTimeout(timer)
  }, [message])
  return [message, setMessage] as const
}

const messages = {
  first: 'mediaUi.video.first', last: 'mediaUi.video.last',
  uncertain: 'mediaUi.video.uncertain',
  ok: '',
} as const

export function VideoTools({
  player,
  session,
  assetId,
  contentRev,
  infoLabel,
  infoTitle,
  extraControls,
}: VideoKey & {
  player: RefObject<HTMLVideoElement | null>
  infoLabel?: string
  infoTitle?: string
  extraControls?: ReactNode
}) {
  const { t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const shortcutLabel = (id: 'prevFrame' | 'nextFrame' | 'copyFrame') =>
    formatShortcutCombo(resolveShortcut(id, customShortcuts), t('shell.command.space'))
  const [a, setA] = useState<number>()
  const [b, setB] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useFrameFeedback()
  const [currentTimeMs, setCurrentTimeMs] = useState(0)
  const [durationMs, setDurationMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [loop, setLoop] = useState(false)
  const scrubbing = useRef(false)
  const active = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => active.current?.abort(), [])

  useEffect(() => {
    const el = player.current
    if (!el) return
    const syncTime = () => {
      const ms = Number.isFinite(el.currentTime) ? Math.max(0, Math.round(el.currentTime * 1000)) : 0
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : 0
      setCurrentTimeMs(ms)
      setDurationMs(dur)
    }
    const syncPlay = () => setPlaying(!el.paused && !el.ended)
    const syncVolume = () => {
      setMuted(el.muted || el.volume === 0)
      setVolume(el.volume)
    }
    syncTime()
    syncPlay()
    syncVolume()
    el.addEventListener('timeupdate', syncTime)
    el.addEventListener('seeked', syncTime)
    el.addEventListener('loadedmetadata', syncTime)
    el.addEventListener('durationchange', syncTime)
    el.addEventListener('play', syncPlay)
    el.addEventListener('pause', syncPlay)
    el.addEventListener('ended', syncPlay)
    el.addEventListener('volumechange', syncVolume)
    return () => {
      el.removeEventListener('timeupdate', syncTime)
      el.removeEventListener('seeked', syncTime)
      el.removeEventListener('loadedmetadata', syncTime)
      el.removeEventListener('durationchange', syncTime)
      el.removeEventListener('play', syncPlay)
      el.removeEventListener('pause', syncPlay)
      el.removeEventListener('ended', syncPlay)
      el.removeEventListener('volumechange', syncVolume)
    }
  }, [player])

  useEffect(() => {
    const el = player.current
    if (!el) return
    el.loop = loop && (a === undefined || b === undefined)
  }, [loop, a, b, player])

  useEffect(() => {
    const el = player.current
    if (!el || a === undefined || b === undefined) return
    let raf = 0
    const monitor = () => {
      if (el.paused) return
      if (!el.seeking && (el.currentTime >= b || el.currentTime < a - 0.001)) el.currentTime = a
      raf = requestAnimationFrame(monitor)
    }
    function start() {
      cancelAnimationFrame(raf)
      monitor()
    }
    const restart = () => {
      el.currentTime = a
      void el.play().catch(() => setMessage('mediaUi.video.loopError'))
    }
    el.addEventListener('play', start)
    el.addEventListener('ended', restart)
    start()
    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('play', start)
      el.removeEventListener('ended', restart)
    }
  }, [a, b, player])

  async function run(action: 'copy' | 'cover' | number) {
    const video = player.current
    if (!video || active.current) return
    const op = new AbortController()
    active.current = op
    setBusy(true)
    setMessage('')
    try {
      if (typeof action === 'number') {
        const signal = AbortSignal.any([op.signal, AbortSignal.timeout(5000)])
        setMessage(messages[await stepVideo(video, action, signal)])
        return
      }
      video.pause()
      if (video.seeking || video.readyState < 2) throw new Error('No frame')
      if (action === 'cover') {
        await saveCover({ session, assetId, contentRev }, video)
        setMessage('mediaUi.video.coverSaved')
        return
      }
      const { videoWidth: width, videoHeight: height } = video
      if (width * height > 32 * 1024 * 1024 || Math.max(width, height) > 16384) {
        setMessage('mediaUi.video.oversized')
        return
      }
      const ctx = new OffscreenCanvas(width, height).getContext('2d')!
      ctx.drawImage(video, 0, 0, width, height)
      const pixels = new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer)
      await window.photoCrow.videoFrame(session, { action, assetId, contentRev, width, height, pixels })
      setMessage('mediaUi.video.copied')
    } catch {
      setMessage(typeof action === 'number' ? messages.uncertain :
        action === 'copy' ? 'mediaUi.video.copyError' : 'mediaUi.video.coverError')
    } finally {
      active.current = null
      setBusy(false)
    }
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.repeat) return
      if (isEditableTarget(e.target, e.code)) return
      const custom = usePreferencesStore.getState().preferences.customShortcuts
      if (matchesShortcutEvent(e, resolveShortcut('prevFrame', custom))) void run(-1)
      else if (matchesShortcutEvent(e, resolveShortcut('nextFrame', custom))) void run(1)
      else if (matchesShortcutEvent(e, resolveShortcut('copyFrame', custom))) void run('copy')
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [session, assetId, contentRev, player])

  function mark(start: boolean) {
    const video = player.current!
    video.pause()
    const time = video.currentTime
    if ((start && time >= (b ?? video.duration)) || (!start && time <= (a ?? 0))) {
      setMessage('mediaUi.video.rangeError')
      return
    }
    setMessage('')
    if (start) setA(time)
    else { setA(a ?? 0); setB(time) }
  }

  function togglePlay() {
    const video = player.current
    if (!video) return
    if (video.paused || video.ended) {
      void video.play().catch(() => setMessage('mediaUi.viewer.playFailed'))
    } else {
      video.pause()
    }
  }

  function toggleMute() {
    const video = player.current
    if (!video) return
    if (video.muted || video.volume === 0) {
      video.muted = false
      if (video.volume === 0) video.volume = 0.5
    } else {
      video.muted = true
    }
  }

  function changeVolume(next: number) {
    const video = player.current
    if (!video) return
    const clamped = Math.max(0, Math.min(1, next))
    video.volume = clamped
    video.muted = clamped === 0
  }

  function seekToMs(ms: number, pauseVideo = true) {
    const video = player.current
    if (!video) return
    if (pauseVideo) video.pause()
    const targetSec = Math.max(0, Math.min(video.duration || ms / 1000, ms / 1000))
    video.currentTime = targetSec
    setCurrentTimeMs(Math.round(targetSec * 1000))
  }

  function scrubAtClientX(el: HTMLElement, clientX: number) {
    if (durationMs <= 0) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    seekToMs(Math.round(ratio * durationMs), false)
  }

  const progressPct = durationMs > 0 ? Math.max(0, Math.min(100, (currentTimeMs / durationMs) * 100)) : 0

  return <div className="video-tools" role="group" aria-label={t('mediaUi.video.frames')}>
    <div className="video-transport-row">
      <button
        type="button"
        data-testid="video-play-pause"
        aria-label={playing ? t('mediaUi.gif.pause') : t('mediaUi.gif.play')}
        title={`${playing ? t('mediaUi.gif.pause') : t('mediaUi.gif.play')} (${t('mediaUi.gif.space')})`}
        onClick={togglePlay}
      >
        {playing ? '⏸' : '▶'}
      </button>
      <div className="video-timeline-row" data-testid="video-timeline">
        <span className="video-timeline-time">{formatTimecode(currentTimeMs)}</span>
        <div
          className="video-timeline-track"
          role="slider"
          aria-label={t('mediaUi.video.timeline')}
          aria-valuemin={0}
          aria-valuemax={durationMs}
          aria-valuenow={currentTimeMs}
          tabIndex={0}
          onPointerDown={e => {
            if (e.button !== 0) return
            scrubbing.current = true
            try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
            scrubAtClientX(e.currentTarget, e.clientX)
          }}
          onPointerMove={e => {
            if (!scrubbing.current) return
            scrubAtClientX(e.currentTarget, e.clientX)
          }}
          onPointerUp={e => {
            if (!scrubbing.current) return
            scrubbing.current = false
            try { e.currentTarget.releasePointerCapture(e.pointerId) } catch {}
          }}
          onPointerCancel={() => { scrubbing.current = false }}
        >
          <div className="video-timeline-bar">
            <div className="video-timeline-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
        <span className="video-timeline-time">{formatTimecode(durationMs)}</span>
      </div>
      <div className="video-volume-wrap">
        <button
          type="button"
          data-testid="video-mute"
          aria-label={muted ? t('mediaUi.video.unmute') : t('mediaUi.video.mute')}
          title={muted ? t('mediaUi.video.unmute') : t('mediaUi.video.mute')}
          onClick={toggleMute}
        >
          {muted ? '🔇' : '🔊'}
        </button>
        <input
          type="range"
          className="video-volume-slider"
          data-testid="video-volume"
          aria-label={t('mediaUi.video.volume')}
          min={0}
          max={1}
          step={0.05}
          value={muted ? 0 : volume}
          onChange={e => changeVolume(e.currentTarget.valueAsNumber)}
        />
      </div>
      <button
        type="button"
        data-testid="video-loop"
        aria-pressed={loop}
        aria-label={t('mediaUi.video.loop')}
        title={t('mediaUi.video.loopHint')}
        onClick={() => setLoop(prev => !prev)}
      >
        ⟳ {t('mediaUi.video.loop')}
      </button>
    </div>

    <div className="video-actions-row">
      <button type="button" disabled={busy} data-testid="video-prev-frame" onClick={() => run(-1)}
        title={`${t('mediaUi.video.prevFrame')} (${shortcutLabel('prevFrame')})`}>{t('mediaUi.video.prevFrame')}</button>
      <button type="button" disabled={busy} data-testid="video-next-frame" onClick={() => run(1)}
        title={`${t('mediaUi.video.nextFrame')} (${shortcutLabel('nextFrame')})`}>{t('mediaUi.video.nextFrame')}</button>
      <button type="button" disabled={busy} data-testid="video-a" onClick={() => mark(true)}
        title={t('mediaUi.video.start')}>A · {a?.toFixed(2) ?? '—'}</button>
      <button type="button" disabled={busy} data-testid="video-b" onClick={() => mark(false)}
        title={t('mediaUi.video.end')}>B · {b?.toFixed(2) ?? '—'}</button>
      <button type="button" data-testid="video-reset" onClick={() => {
        setA(undefined); setB(undefined); setMessage('')
      }}>{t('mediaUi.frame.reset')}</button>
      <button type="button" disabled={busy} data-testid="video-copy" title={shortcutLabel('copyFrame')}
        onClick={() => run('copy')}>{t('mediaUi.video.copy')}</button>
      <button type="button" disabled={busy} data-testid="video-cover"
        onClick={() => run('cover')}>{t('mediaUi.video.cover')}</button>
      {infoLabel && (
        <span className="video-info-chip" title={infoTitle}>{infoLabel}</span>
      )}
      {extraControls && (
        <div className="viewer-controls">{extraControls}</div>
      )}
    </div>
    <span role="status" className="frame-feedback" data-testid="video-feedback">{message && t(message)}</span>
  </div>
}
