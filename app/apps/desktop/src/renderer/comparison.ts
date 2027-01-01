import { constrainView, fitImage, zoomAt, type Frame, type Size, type View } from './viewer'

// Relative to fit, with offsets as fractions of the displayed image. This
// keeps the same detail centred across different resolutions of one work.
export type ComparisonView = { factor: number; dx: number; dy: number }
export const FIT: ComparisonView = { factor: 1, dx: 0, dy: 0 }

export function relativeView(frame: Frame, image: Size, view: View): ComparisonView {
  return {
    factor: view.zoom / fitImage(frame, image).zoom,
    dx: view.x * frame.dpr / (image.width * view.zoom),
    dy: view.y * frame.dpr / (image.height * view.zoom),
  }
}

export function paneView(frame: Frame, image: Size, relative: ComparisonView): View {
  const { zoom } = zoomAt(frame, image, fitImage(frame, image), { x: 0, y: 0 }, relative.factor)
  return constrainView(frame, image, {
    zoom, x: relative.dx * image.width * zoom / frame.dpr, y: relative.dy * image.height * zoom / frame.dpr,
  })
}

// Keep the first reference on screen and bound the number of live decoders.
export function comparisonPage<T>(items: T[], requested: number) {
  const pages = Math.max(1, Math.ceil((items.length - 1) / 5))
  const page = Math.min(requested, pages - 1)
  const from = 1 + page * 5
  return { page, pages, visible: [...items.slice(0, 1), ...items.slice(from, from + 5)] }
}
