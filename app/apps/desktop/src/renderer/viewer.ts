export type Size = { width: number; height: number }
export type Frame = Size & { dpr: number }
export type Point = { x: number; y: number }
// Offsets are CSS pixels from the frame centre. 100% maps one original pixel to one display pixel.
export type View = Point & { zoom: number }

export const ACTUAL: View = { x: 0, y: 0, zoom: 1 }
const MAX_ZOOM = 32

export function shouldCloseOnMouseBack(e: Pick<MouseEvent, 'type' | 'button'>, enabled: boolean): boolean {
  return enabled && e.type === 'mouseup' && e.button === 3
}

// Both pointer and rendered bounds use CSS pixels. The browser has already
// applied EXIF, pan, zoom and DPR to the image. Keep subpixels until decode.
export function imagePoint(bounds: Size & { left: number; top: number }, point: Point,
  mirror?: Size & { h: boolean; v: boolean }): Point | null {
  const x = (point.x - bounds.left) / bounds.width
  const y = (point.y - bounds.top) / bounds.height
  if (!(bounds.width > 0 && bounds.height > 0 && x >= 0 && x < 1 && y >= 0 && y < 1)) return null
  // Mirror the displayed pixel index, including the left/top edge and exact pixel boundaries.
  const reversed = (t: number, size: number) => (size - Math.floor(t * size) - 0.5) / size
  return {
    x: mirror?.h ? reversed(x, mirror.width) : x,
    y: mirror?.v ? reversed(y, mirror.height) : y,
  }
}

export function fitImage(frame: Frame, image: Size): View {
  const ratio = Math.min(frame.width / image.width, frame.height / image.height)
  return { x: 0, y: 0, zoom: Math.min(ratio * frame.dpr, MAX_ZOOM) }
}

export function fitWidthView(frame: Frame, image: Size): View {
  const zoom = Math.min((frame.width / image.width) * frame.dpr, MAX_ZOOM)
  const renderedHeight = (image.height * zoom) / frame.dpr
  const y = renderedHeight > frame.height ? (renderedHeight - frame.height) / 2 : 0
  return constrainView(frame, image, { x: 0, y, zoom })
}

export function scrollFitWidth(frame: Frame, image: Size, current: View, deltaY: number): View {
  const renderedHeight = (image.height * current.zoom) / frame.dpr
  if (renderedHeight <= frame.height) return { ...current, x: 0, y: 0 }
  const maxOffset = (renderedHeight - frame.height) / 2
  const nextY = Math.max(-maxOffset, Math.min(maxOffset, current.y - deltaY))
  return { ...current, x: 0, y: nextY }
}

// Leave a grabbable section in the viewport even after a large pan or resize.
export function constrainView(frame: Frame, image: Size, view: View): View {
  function limit(offset: number, viewport: number, pixels: number) {
    const span = pixels * view.zoom / frame.dpr
    const edge = (viewport + span) / 2 - Math.min(32, span / 2, viewport / 2)
    return Math.min(edge, Math.max(-edge, offset))
  }
  return {
    x: limit(view.x, frame.width, image.width),
    y: limit(view.y, frame.height, image.height),
    zoom: view.zoom,
  }
}

export function zoomAt(frame: Frame, image: Size, view: View, anchor: Point, factor: number): View {
  const min = Math.min(0.01, fitImage(frame, image).zoom)
  const zoom = Math.max(min, Math.min(MAX_ZOOM, view.zoom * factor))
  const ratio = zoom / view.zoom
  return constrainView(frame, image, {
    zoom,
    x: anchor.x + (view.x - anchor.x) * ratio,
    y: anchor.y + (view.y - anchor.y) * ratio,
  })
}

export function doubleClickView(frame: Frame, image: Size, current: View, isManual: boolean, anchor: Point): View | null {
  const fit = fitImage(frame, image)
  const zoomed = Math.abs(current.zoom - fit.zoom) / Math.max(fit.zoom, 1e-6) > 0.05
  const panned = Math.hypot(current.x, current.y) > 4
  if (isManual && (zoomed || panned)) return null
  const targetZoom = fit.zoom < 0.8 ? 1 : Math.min(MAX_ZOOM, fit.zoom * 2)
  return zoomAt(frame, image, fit, anchor, targetZoom / fit.zoom)
}
