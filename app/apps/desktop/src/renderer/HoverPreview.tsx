import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { samePreviewTarget, type MasonryLayout } from './masonry'

type Props = {
  scrollRef: RefObject<HTMLDivElement | null>
  layout: MasonryLayout
  thumbGen: number | null
}

// Fetch only the medium thumbnail after dwell. Never request an original.
export function HoverPreview({ scrollRef, layout, thumbGen }: Props) {
  const preview = useRef<HTMLCanvasElement>(null)
  const previous = useRef(layout)
  const active = useRef<{ source: HTMLImageElement, cancel: () => void } | null>(null)
  // Quick reconcile replaces the layout even when the pointer and tile are stationary.
  // Preserve the pending dwell/decode or the drawn canvas only for the same live tile.
  useLayoutEffect(() => {
    const current = active.current
    if (current) {
      const card = current.source.closest<HTMLElement>('.masonry-card')
      const id = card?.dataset.assetId
      if (!id || !current.source.isConnected || !card?.matches(':hover') ||
          !samePreviewTarget(previous.current, layout, id)) current.cancel()
    }
    previous.current = layout
  }, [layout])

  // The parent grid ref is assigned after child layout effects on first mount.
  useEffect(() => {
    const grid = scrollRef.current
    const canvas = preview.current
    if (!grid || !canvas) return
    let timer: number | undefined
    let generation = 0

    const cancel = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      generation++
      active.current = null
      if (!canvas.hidden) {
        canvas.hidden = true
        canvas.width = 0
      }
    }

    const move = (event: PointerEvent) => {
      if (event.buttons || event.pointerType !== 'mouse') return
      const card = event.target instanceof Element ? event.target.closest('.masonry-card') : null
      const source = card?.querySelector<HTMLImageElement>('img.card-img') ?? null
      if (source === active.current?.source) return
      cancel()
      if (!card || !source) return
      active.current = { source, cancel }
      const request = generation
      timer = window.setTimeout(async () => {
        timer = undefined
        const image = new Image()
        const url = source.src
        image.src = url.replace('crow-media://thumb/sm/', 'crow-media://thumb/md/')
        try { await image.decode() } catch { return }
        if (request !== generation || source.src !== url) return
        if (!source.isConnected || !image.naturalWidth || !card.matches(':hover') || grid.closest('[inert]')) {
          cancel()
          return
        }
        const bounds = card.getBoundingClientRect()
        const gap = 16
        const right = window.innerWidth - bounds.right
        const available = Math.max(right, bounds.left) - gap * 2
        const scale = Math.min(available / image.naturalWidth,
          (window.innerHeight - gap * 2) / image.naturalHeight,
          520 / Math.max(image.naturalWidth, image.naturalHeight))
        if (scale <= 0) return
        const width = image.naturalWidth * scale
        const height = image.naturalHeight * scale
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        canvas.getContext('2d')?.drawImage(image, 0, 0)
        canvas.style.width = width + 'px'
        canvas.style.height = height + 'px'
        canvas.style.left = (right >= bounds.left ? bounds.right + gap : bounds.left - gap - width) + 'px'
        canvas.style.top = Math.max(gap, Math.min(window.innerHeight - height - gap, bounds.top + (bounds.height - height) / 2)) + 'px'
        canvas.hidden = false
      }, 420)
    }
    grid.addEventListener('pointermove', move)
    grid.addEventListener('pointerleave', cancel)
    grid.addEventListener('scroll', cancel)
    window.addEventListener('pointerdown', cancel, true)
    window.addEventListener('keydown', cancel, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    return () => {
      cancel()
      grid.removeEventListener('pointermove', move)
      grid.removeEventListener('pointerleave', cancel)
      grid.removeEventListener('scroll', cancel)
      window.removeEventListener('pointerdown', cancel, true)
      window.removeEventListener('keydown', cancel, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
    }
  }, [scrollRef, thumbGen])

  return createPortal(
    <canvas ref={preview} hidden aria-hidden="true" className="hover-preview" data-testid="hover-preview" />,
    document.body,
  )
}
