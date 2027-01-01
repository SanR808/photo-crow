import { describe, expect, it } from 'vitest'
import { comparisonPage, paneView, relativeView } from './comparison'

describe('G2.1', () => {
  it('matches details across resolutions and DPR, then recovers the original view', () => {
    const frame = { width: 300, height: 300, dpr: 2 }
    const image = { width: 600, height: 300 }
    const view = { zoom: 2, x: 150, y: -75 }
    const shared = relativeView(frame, image, view)
    expect(shared).toEqual({ factor: 2, dx: 0.25, dy: -0.25 })
    expect(paneView({ width: 600, height: 500, dpr: 1 }, { width: 2400, height: 1200 }, shared))
      .toEqual({ zoom: 0.5, x: 300, y: -150 })
    expect(paneView(frame, image, shared)).toEqual(view)
  })

  it('keeps the reference visible on the last page, even after a selection shrinks', () => {
    const items = Array.from({ length: 12 }, (_, i) => i)
    expect(comparisonPage(items, 0).visible).toEqual([0, 1, 2, 3, 4, 5])
    expect(comparisonPage(items, 1).visible).toEqual([0, 6, 7, 8, 9, 10])
    expect(comparisonPage(items, 2).visible).toEqual([0, 11])
    expect(comparisonPage(items.slice(0, 2), 2)).toEqual({ pages: 1, page: 0, visible: [0, 1] })
  })
})
