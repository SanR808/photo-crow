import { describe, expect, it } from 'vitest'
import type { AssetItem } from '@photo-crow/shared-types'
import {
  adjacentRow,
  chooseThumbSize,
  findAnchorItem,
  getVisibleItems,
  layoutMasonry,
  rememberPosition,
  restoredTop,
  samePreviewTarget,
  scrollTopAfterPrepend,
  scrollTopForAnchor,
} from './masonry'

function makeItem(
  index: number,
  width: number | null = 800,
  height: number | null = 600,
): AssetItem {
  return {
    id: `0194b12c-0000-7000-8000-${String(index).padStart(12, '0')}`,
    docid: index + 1,
    fileName: `img-${index}.jpg`,
    ext: 'jpg',
    mediaKind: 'image',
    mimeType: 'image/jpeg',
    width,
    height,
    fileSize: 1024,
    sha256: '0'.repeat(64),
    contentRev: 1,
    addedAt: 1700000000000 - index,
    relPath: `2026/12/img-${index}.jpg`,
    status: 'ok',
    title: '',
    author: '',
    rating: 0,
    reviewedAt: null,
  }
}

describe('T1.1 · grid modes', () => {
  it('ERR-098 keeps the hovered tile after reconcile, rejecting moved, replaced or missing content', () => {
    const item = makeItem(1)
    const grid = (...items: AssetItem[]) => layoutMasonry(items, 640, 120)
    const original = grid(item)
    expect(samePreviewTarget(original, grid({ ...item }), item.id)).toBe(true)
    expect(samePreviewTarget(original, grid(makeItem(2), item), item.id)).toBe(false)
    expect(samePreviewTarget(original, grid({ ...item, contentRev: 2 }), item.id)).toBe(false)
    expect(samePreviewTarget(original, grid(makeItem(2)), item.id)).toBe(false)
  })

  it('justifies complete rows at their original proportions and leaves the final row unexpanded', () => {
    const items = [makeItem(0, 4, 3), makeItem(1, 2, 3), makeItem(2, 3, 3), makeItem(3, 1, 1)]
    const layout = layoutMasonry(items, 624, 220, 12, 'justified')
    expect(layout.positions.map(({ x, y, width, height }) => [x, y, width, height])).toEqual([
      [0, 0, 267, 200], [279, 0, 133, 200], [424, 0, 200, 200], [0, 212, 220, 220],
    ])
    expect(adjacentRow(layout, layout.positions[2], 1)?.index).toBe(3)
    expect(adjacentRow(layout, layout.positions[3], -1)?.index).toBe(0)
    expect(adjacentRow(layout, layout.positions[0], -1)).toBeUndefined()
  })

  it('keeps selected IDs, squares and a virtual window across a 5000-card reflow', () => {
    const items = Array.from({ length: 5000 }, (_, i) => makeItem(i, 1 + i % 5, 3))
    const grid = layoutMasonry(items, 684, 220, 12, 'grid')
    const rows = layoutMasonry(items, 684, 220, 12, 'justified')
    expect(grid.positions[4]).toMatchObject({ x: 232, y: 232, width: 220, height: 220 })
    const id = items[4200].id
    for (const layout of [grid, rows]) {
      const card = layout.byId.get(id)!
      const visible = getVisibleItems(layout, card.y, 600, 400)
      expect(visible).toContain(card)
      expect(visible.length).toBeLessThan(100)
      expect(visible).toEqual(layout.positions.filter(e => e.y + e.height > card.y - 400 && e.y < card.y + 1000))
    }
  })
})

describe('masonry layout and virtualization', () => {
  it('never anchors to a short column that has ended above the viewport', () => {
    const mixed = layoutMasonry([makeItem(0, 220, 77), makeItem(1, 220, 660)], 452, 220)
    expect(restoredTop(mixed, rememberPosition(mixed, 360))).toBe(360)
  })
  it('returns from the viewer by id, falls back to the closest position and keeps signed offsets', () => {
    const items = Array.from({ length: 30 }, (_, index) => makeItem(index))
    const layout = layoutMasonry(items, 240, 220)
    const top = layout.positions[12].y - 4
    const saved = rememberPosition(layout, top)!
    expect(saved).toEqual({ id: items[12].id, index: 12, offset: -4 })
    const next = layoutMasonry([makeItem(33), ...items], 240, 220)
    expect(restoredTop(next, saved)).toBe(next.positions[13].y - 4)
    expect(restoredTop(layoutMasonry(items.filter(i => i.id !== saved.id), 240, 220), saved)).toBe(top)
    expect(restoredTop(layoutMasonry([], 240, 220), saved)).toBe(0)
  })
  it('chooses thumb size by longest CSS side * devicePixelRatio against 320px threshold', () => {
    expect(chooseThumbSize(200, 200, 1)).toBe('sm')
    expect(chooseThumbSize(320, 200, 1)).toBe('sm')
    expect(chooseThumbSize(321, 200, 1)).toBe('md')
    expect(chooseThumbSize(200, 200, 1.5)).toBe('sm')
    // ARCHITECTURE.md 2.3 example: portrait 200x400 at 150% => 600px => md
    expect(chooseThumbSize(200, 400, 1.5)).toBe('md')
    expect(chooseThumbSize(160, 160, 2)).toBe('sm')
    expect(chooseThumbSize(161, 160, 2)).toBe('md')
    expect(chooseThumbSize(180, 220, 2)).toBe('md')
  })

  it('computes column count, clamps extreme aspect ratios, and falls back to square for null dims', () => {
    const items = [
      makeItem(0, 10000, 100), // raw aspect 0.01 -> clamped to 0.35
      makeItem(1, 100, 10000), // raw aspect 100 -> clamped to 3.0
      makeItem(2, null, null), // fallback aspect 1.0
      makeItem(3, 0, 500), // invalid width -> fallback aspect 1.0
    ]

    const layout = layoutMasonry(items, 924, 220, 12)
    // floor((924 + 12) / (220 + 12)) = floor(936 / 232) = 4 columns
    expect(layout.columns).toBe(4)
    expect(layout.colWidth).toBeCloseTo((924 - 36) / 4, 5)
    expect(layout.positions).toHaveLength(4)

    expect(layout.byId.get(items[0].id)!.height).toBe(Math.round(layout.colWidth * 0.35))
    expect(layout.byId.get(items[1].id)!.height).toBe(Math.round(layout.colWidth * 3.0))
    expect(layout.byId.get(items[2].id)!.height).toBe(Math.round(layout.colWidth * 1.0))
    expect(layout.byId.get(items[3].id)!.height).toBe(Math.round(layout.colWidth * 1.0))

    // MED-01: a panorama at 125% exceeds 320 even though the clipped card does not.
    const { width, height, item } = layout.positions[0]
    expect(chooseThumbSize(width, height, 1.25)).toBe('sm')
    expect(chooseThumbSize(width, height, 1.25, item)).toBe('md')
    expect(chooseThumbSize(90, 270, 1, makeItem(4, 800, 3200))).toBe('md')
    expect(chooseThumbSize(160, 160, 2, items[2])).toBe('sm')
    expect(chooseThumbSize(160, 160, 2, items[3])).toBe('sm')

    // Each column must be strictly sorted by y ascending and non-overlapping.
    for (const col of layout.byColumn) {
      for (let i = 1; i < col.length; i += 1) {
        expect(col[i].y).toBeGreaterThanOrEqual(col[i - 1].y + col[i - 1].height)
      }
    }
  })

  it('returns only intersecting items + overscan using binary search on a 100-item grid', () => {
    const items = Array.from({ length: 100 }, (_, i) => {
      const h = i % 3 === 0 ? 1200 : i % 3 === 1 ? 800 : 600
      return makeItem(i, 800, h)
    })

    const layout = layoutMasonry(items, 1000, 220, 12)
    const scrollTop = 1200
    const viewportHeight = 600
    const overscan = 200
    const visible = getVisibleItems(layout, scrollTop, viewportHeight, overscan)

    expect(visible.length).toBeGreaterThan(0)
    expect(visible.length).toBeLessThan(100)

    const minY = scrollTop - overscan
    const maxY = scrollTop + viewportHeight + overscan
    const expectedIds = layout.positions
      .filter(p => p.y + p.height > minY && p.y < maxY)
      .sort((a, b) => a.index - b.index)
      .map(p => p.item.id)

    expect(visible.map(v => v.item.id)).toEqual(expectedIds)
  })

  it('keeps the same vertical offset after a prepend beyond the fifth page', () => {
    const items = Array.from({ length: 600 }, (_, i) => makeItem(i))
    const before = layoutMasonry(items, 1000, 220)
    const newRow = Array.from({ length: before.columns }, (_, i) => makeItem(700 + i))
    const after = layoutMasonry([...newRow, ...items], 1000, 220)
    const scrollTop = before.positions[560].y + 35
    const anchor = findAnchorItem(before, scrollTop)!
    const restored = scrollTopAfterPrepend(before, after, scrollTop)!
    expect(restored).toBeGreaterThan(scrollTop)
    expect(restored - after.byId.get(anchor.id)!.y).toBe(35)
    expect(scrollTopAfterPrepend(before, after, 0)).toBeNull()
    expect(scrollTopAfterPrepend(before, layoutMasonry([...items, makeItem(700)], 1000, 220), scrollTop)).toBeNull()
  })

  it('preserves scroll anchor item position across card-size changes', () => {
    const items = Array.from({ length: 80 }, (_, i) =>
      makeItem(i, 800, 500 + (i % 5) * 200),
    )

    const layoutA = layoutMasonry(items, 1000, 220, 12)
    const scrollTopA = Math.round(layoutA.totalHeight * 0.45)
    const anchor = findAnchorItem(layoutA, scrollTopA)
    expect(anchor).not.toBeNull()

    // Resize cards larger (fewer columns).
    const layoutB = layoutMasonry(items, 1000, 340, 12)
    const scrollTopB = scrollTopForAnchor(layoutB, anchor)
    expect(scrollTopB).not.toBeNull()

    const anchorItemB = layoutB.byId.get(anchor!.id)!
    expect(scrollTopB!).toBeGreaterThanOrEqual(anchorItemB.y)
    expect(scrollTopB!).toBeLessThanOrEqual(anchorItemB.y + anchorItemB.height)

    // Missing anchor returns null gracefully.
    expect(scrollTopForAnchor(layoutB, { id: 'missing-id', offsetRatio: 0.5 })).toBeNull()
    expect(findAnchorItem(layoutMasonry([], 1000, 220), 0)).toBeNull()
  })

  it('restores multi-column scroll position safely when anchor card disappears or layout shrinks', () => {
    const items = Array.from({ length: 12 }, (_, i) => makeItem(i, 400, 300 + (i % 3) * 180))
    const layout = layoutMasonry(items, 924, 220, 12)
    expect(layout.columns).toBeGreaterThan(1)

    // Middle card deleted: falls back to saved.index within remaining layout
    const midCard = layout.positions[5]
    const midSaved = { id: midCard.item.id, index: midCard.index, offset: 25 }
    const withoutMid = layoutMasonry(items.filter(i => i.id !== midCard.item.id), 924, 220, 12)
    const midFallback = withoutMid.positions[Math.min(midSaved.index, withoutMid.positions.length - 1)]
    expect(restoredTop(withoutMid, midSaved)).toBe(Math.max(0, midFallback.y + Math.min(midFallback.height - 1, midSaved.offset)))

    // Last card deleted: clamps fallbackIndex to length - 1
    const lastCard = layout.positions[layout.positions.length - 1]
    const lastSaved = { id: lastCard.item.id, index: lastCard.index, offset: 10 }
    const withoutLast = layoutMasonry(items.slice(0, -1), 924, 220, 12)
    const lastFallback = withoutLast.positions[withoutLast.positions.length - 1]
    expect(restoredTop(withoutLast, lastSaved)).toBe(Math.max(0, lastFallback.y + Math.min(lastFallback.height - 1, lastSaved.offset)))

    // Shorter replacement card clamps offset to card.height - 1
    const shortLayout = layoutMasonry([makeItem(99, 1000, 350)], 220, 220, 12)
    const shortCard = shortLayout.positions[0]
    expect(restoredTop(shortLayout, { id: 'gone', index: 4, offset: 999 })).toBe(shortCard.y + shortCard.height - 1)

    // Empty layout and null saved return 0
    expect(restoredTop(layoutMasonry([], 924, 220, 12), midSaved)).toBe(0)
    expect(restoredTop(layout, null)).toBe(0)

    // Negative saved index clamps cleanly to 0 instead of throwing/returning undefined
    expect(restoredTop(layout, { id: 'gone', index: -5, offset: 12 })).toBe(layout.positions[0].y + 12)
  })
})
