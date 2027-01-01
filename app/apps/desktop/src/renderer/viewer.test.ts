import { describe, expect, it } from 'vitest'
import { ACTUAL, constrainView, doubleClickView, fitImage, fitWidthView, imagePoint, scrollFitWidth, shouldCloseOnMouseBack, zoomAt } from './viewer'

it('ERR-092 · Compare and Lightbox only close on an enabled Mouse4 release', () => {
  for (const enabled of [true, false]) {
    for (const type of ['mousedown', 'mouseup', 'auxclick']) {
      expect(shouldCloseOnMouseBack({ type, button: 3 }, enabled)).toBe(enabled && type === 'mouseup')
      expect(shouldCloseOnMouseBack({ type, button: 4 }, enabled)).toBe(false)
    }
  }
})

const frame = { width: 960, height: 600, dpr: 1.5 }
const image = { width: 2400, height: 1200 }

describe('lightbox geometry', () => {
  it('ART-02 · maps the rendered original after fractional scaling and pan without clamping the backdrop', () => {
    const bounds = { left: -385.5, top: 30.125, width: 1201.5, height: 600.75 }
    expect(imagePoint(bounds, { x: 515.625, y: 180.3125 })).toEqual({ x: 0.75, y: 0.25 })
    expect(imagePoint(bounds, { x: bounds.left, y: bounds.top })).toEqual({ x: 0, y: 0 })
    expect(imagePoint(bounds, { x: 30, y: 30 })).toBeNull()
    expect(imagePoint(bounds, { x: 816, y: 50 })).toBeNull()
    expect(imagePoint(bounds, { x: 0, y: 630.875 })).toBeNull()
    expect(imagePoint({ ...bounds, width: 0 }, { x: 0, y: 32 })).toBeNull()
  })

  it('ART-02 · mirrors the oriented pixel, including exact boundaries', () => {
    const bounds = { left: -10, top: 15, width: 80, height: 60 }
    for (const h of [false, true]) for (const v of [false, true]) {
      for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) {
        const p = imagePoint(bounds, { x: -10 + i * 20, y: 15 + j * 20 }, { width: 4, height: 3, h, v })!
        expect([Math.floor(p.x * 4), Math.floor(p.y * 3)]).toEqual([h ? 3 - i : i, v ? 2 - j : j])
      }
    }
    expect(imagePoint(bounds, { x: 70, y: 15 }, { ...image, h: true, v: true })).toBeNull()
  })

  it('fits both orientations using the already oriented dimensions', () => {
    expect(fitImage(frame, image).zoom).toBeCloseTo(0.6)
    expect(fitImage(frame, { width: 1200, height: 2400 }).zoom).toBeCloseTo(0.375)
    expect(ACTUAL.zoom).toBe(1)
    expect(constrainView(frame, image, ACTUAL)).toEqual({ zoom: 1, x: 0, y: 0 })
  })

  it('preserves the original point under the cursor after a pan, including at the zoom cap', () => {
    const view = { zoom: 1.6, x: -70, y: 30 }
    const cursor = { x: 240, y: -91 }
    const result = zoomAt(frame, image, view, cursor, 50)
    expect(result.zoom).toBe(32)
    for (const axis of ['x', 'y'] as const) {
      const pixel = (cursor[axis] - view[axis]) * frame.dpr / view.zoom
      expect((cursor[axis] - result[axis]) * frame.dpr / result.zoom).toBeCloseTo(pixel)
    }
    const back = zoomAt(frame, image, result, cursor, view.zoom / result.zoom)
    expect(back.x).toBeCloseTo(view.x)
    expect(back.y).toBeCloseTo(view.y)
  })

  it('keeps the image reachable after an extreme pan and a resize', () => {
    const distant = { ...ACTUAL, x: 1e6, y: -1e6 }
    expect(constrainView(frame, image, distant)).toEqual({ zoom: 1, x: 1248, y: -668 })
    expect(constrainView({ ...frame, width: 500 }, { width: 1, height: 1 }, distant).x).toBe(250)
  })

  it('zooms a large image (fit < 0.8) to 100% anchored at the double-click point', () => {
    const fit = fitImage(frame, image)
    expect(fit.zoom).toBeLessThan(0.8)
    const anchor = { x: 180, y: -90 }
    const next = doubleClickView(frame, image, fit, false, anchor)
    expect(next).not.toBeNull()
    expect(next!.zoom).toBeCloseTo(1)
    for (const axis of ['x', 'y'] as const) {
      const before = (anchor[axis] - fit[axis]) * frame.dpr / fit.zoom
      expect((anchor[axis] - next![axis]) * frame.dpr / next!.zoom).toBeCloseTo(before)
    }
  })

  it('zooms images with fit >= 0.8 by 2x instead of becoming a no-op', () => {
    const small = { width: 1440, height: 900 }
    const fit = fitImage(frame, small)
    expect(fit.zoom).toBeCloseTo(1)
    const anchor = { x: 100, y: -50 }
    const next = doubleClickView(frame, small, fit, false, anchor)
    expect(next).not.toBeNull()
    expect(next!.zoom).toBeCloseTo(2)
    for (const axis of ['x', 'y'] as const) {
      const before = (anchor[axis] - fit[axis]) * frame.dpr / fit.zoom
      expect((anchor[axis] - next![axis]) * frame.dpr / next!.zoom).toBeCloseTo(before)
    }

    const tiny = { width: 32, height: 32 }
    const tinyFit = fitImage(frame, tiny)
    const tinyNext = doubleClickView(frame, tiny, tinyFit, false, { x: 0, y: 0 })
    expect(tinyNext!.zoom).toBe(32)
  })

  it('resets to fit (null) when already manually zoomed or panned', () => {
    const fit = fitImage(frame, image)
    expect(doubleClickView(frame, image, { ...fit, zoom: fit.zoom * 1.1 }, true, { x: 0, y: 0 })).toBeNull()
    expect(doubleClickView(frame, image, { ...fit, x: 5, y: 0 }, true, { x: 0, y: 0 })).toBeNull()
  })

  it('still zooms on micro-jitter within 5% zoom and 4px pan', () => {
    const fit = fitImage(frame, image)
    const jittered = { zoom: fit.zoom * 1.03, x: 3, y: 2 }
    expect(Math.hypot(jittered.x, jittered.y)).toBeLessThanOrEqual(4)
    const next = doubleClickView(frame, image, jittered, true, { x: 0, y: 0 })
    expect(next).not.toBeNull()
    expect(next!.zoom).toBeCloseTo(1)
  })

  it('fits tall strips by width aligned to top and scrolls vertically within bounds', () => {
    const strip = { width: 800, height: 4000 }
    const start = fitWidthView(frame, strip)
    expect(start.zoom).toBeCloseTo((frame.width / strip.width) * frame.dpr)
    expect(start.x).toBe(0)
    expect(start.y).toBeCloseTo((4800 - 600) / 2)

    const down = scrollFitWidth(frame, strip, start, 500)
    expect(down.y).toBeCloseTo(start.y - 500)
    expect(down.x).toBe(0)

    const bottom = scrollFitWidth(frame, strip, start, 100_000)
    expect(bottom.y).toBeCloseTo(-(4800 - 600) / 2)

    const backTop = scrollFitWidth(frame, strip, bottom, -100_000)
    expect(backTop.y).toBeCloseTo((4800 - 600) / 2)

    const shortImg = { width: 2400, height: 600 }
    const shortStart = fitWidthView(frame, shortImg)
    expect(shortStart.y).toBe(0)
    expect(scrollFitWidth(frame, shortImg, shortStart, 300).y).toBe(0)
  })
})
