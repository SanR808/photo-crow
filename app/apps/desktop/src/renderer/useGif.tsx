import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useI18n } from './preferences-store'
import type { Size } from './viewer'
import { saveCover, useFrameFeedback, type VideoKey } from './VideoTools'

type Range = { a: number; b: number }

export function gifStep(frame: number, delta: number, { a, b }: Range) {
  if (frame < a || frame > b) return delta > 0 ? a : b
  if (frame + delta > b) return a
  if (frame + delta < a) return b
  return frame + delta
}

export function gifDelay(microseconds: number | null, speed: number) {
  return (microseconds && microseconds > 0 ? microseconds / 1000 : 100) / speed
}

// Photo is keyed by the original URL, including session and revision.
export function useGif(src: string | null, onReady: (size: Size) => void, onError: () => void, cover?: VideoKey) {
  const { t, locale } = useI18n()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [decoder, setDecoder] = useState<ImageDecoder>()
  const [frame, setFrame] = useState(1)
  const [shown, setShown] = useState<{ frame: number; duration: number | null }>()
  const [playing, setPlaying] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useFrameFeedback()
  const [speed, setSpeed] = useState(1)
  const [range, setRange] = useState<Range>({ a: 1, b: 1 })
  const count = decoder?.tracks.selectedTrack?.frameCount ?? 0
  const ready = useEffectEvent(onReady)
  const fail = useEffectEvent(() => {
    setDecoder(undefined)
    setShown(undefined)
    setFrame(1)
    onError()
  })

  useEffect(() => {
    if (!src) return
    const abort = new AbortController()
    const { signal } = abort
    let reader: ImageDecoder | undefined
    async function open(url: string) {
      const response = await fetch(url, { signal })
      if (!response.ok) throw new Error('GIF unavailable')
      const data = await response.arrayBuffer()
      signal.throwIfAborted()
      reader = new ImageDecoder({ data, type: 'image/gif', preferAnimation: true })
      await reader.tracks.ready
      if (signal.aborted) return
      const total = reader.tracks.selectedTrack?.frameCount
      if (!total || total < 2 || total > 2000) throw new Error('Invalid GIF tracks')
      setRange({ a: 1, b: total })
      setDecoder(reader)
    }
    void open(src).catch(() => { if (!signal.aborted) fail() })
    return () => {
      abort.abort()
      reader?.close()
    }
  }, [src])

  useEffect(() => {
    if (!src || !decoder) return
    let active = true
    let pending = true
    async function draw(reader: ImageDecoder) {
      const { image, complete } = await reader.decode({ frameIndex: frame - 1 })
      pending = false
      try {
        if (!active) return
        const el = canvas.current
        const ctx = el?.getContext('2d')
        if (!complete || !el || !ctx) throw new Error('Incomplete GIF frame')
        if (el.width !== image.displayWidth) el.width = image.displayWidth
        if (el.height !== image.displayHeight) el.height = image.displayHeight
        ctx.globalCompositeOperation = 'copy'
        ctx.drawImage(image, 0, 0)
        if (frame === 1) ready({ width: el.width, height: el.height })
        setShown({ frame, duration: image.duration })
      } finally {
        image.close()
      }
    }
    void draw(decoder).catch(() => { if (active) fail() })
    return () => {
      active = false
      if (pending && decoder.tracks.selectedTrack) decoder.reset()
    }
  }, [src, decoder, frame])

  useEffect(() => {
    if (!src || !playing || !shown || shown.frame !== frame) return
    const timer = window.setTimeout(() => setFrame(gifStep(frame, 1, range)), gifDelay(shown.duration, speed))
    return () => window.clearTimeout(timer)
  }, [src, playing, shown, frame, range, speed])

  function seek(value: number) {
    setPlaying(false)
    setFrame(value)
  }
  function step(delta: number) {
    seek(gifStep(frame, delta, range))
  }
  function toggle() {
    if (!playing && (frame < range.a || frame > range.b)) setFrame(range.a)
    setPlaying(!playing)
  }

  async function capture() {
    if (!canvas.current || !cover || saving || !shown) return
    seek(shown.frame)
    setSaving(true)
    setMessage('')
    try {
      await saveCover(cover, canvas.current)
      setMessage('mediaUi.video.coverSaved')
    } catch {
      setMessage('mediaUi.video.coverError')
    } finally {
      setSaving(false)
    }
  }

  const controls = src && shown && count > 1 && (
    <div className="viewer-gif" role="group" aria-label={t('mediaUi.gif.playback')}>
      <button type="button" data-testid="gif-prev" title={t('mediaUi.frame.previous')} onClick={() => step(-1)}>◀</button>
      <button type="button" data-testid="gif-play" title={t('mediaUi.gif.space')} onClick={toggle}>{playing ? t('mediaUi.gif.pause') : t('mediaUi.gif.play')}</button>
      <button type="button" data-testid="gif-next" title={t('mediaUi.frame.next')} onClick={() => step(1)}>▶</button>
      <input type="range" data-testid="gif-frame" aria-label={t('mediaUi.gif.frame')} min={1} max={count} value={frame}
        onPointerDown={() => setPlaying(false)} onChange={e => seek(e.currentTarget.valueAsNumber)} />
      <span>{t('mediaUi.frame.label')} {frame} / {count}</span>
      <button type="button" data-testid="gif-a" title={t('mediaUi.gif.start')}
        onClick={() => setRange({ a: frame, b: Math.max(range.b, frame) })}>A · {range.a}</button>
      <button type="button" data-testid="gif-b" title={t('mediaUi.gif.end')}
        onClick={() => setRange({ a: Math.min(range.a, frame), b: frame })}>B · {range.b}</button>
      <button type="button" data-testid="gif-reset" onClick={() => setRange({ a: 1, b: count })}>{t('mediaUi.frame.reset')}</button>
      <select aria-label={t('mediaUi.gif.speed')} data-testid="gif-speed" value={speed} onChange={e => setSpeed(Number(e.target.value))}>
        {[0.25, 0.5, 1, 1.5, 2, 4, 8].map(x => <option key={x} value={x}>{x.toLocaleString(locale)}×</option>)}
      </select>
      <button type="button" data-testid="gif-normal" title={t('mediaUi.gif.normal')} onClick={() => setSpeed(1)}>1×</button>
      {cover && <button type="button" data-testid="gif-cover" disabled={saving}
        onClick={capture}>{t('mediaUi.gif.cover')}</button>}
      <span role="status" className="frame-feedback" data-testid="gif-feedback">{message && t(message)}</span>
    </div>
  )
  return { canvas, controls, step, toggle }
}
