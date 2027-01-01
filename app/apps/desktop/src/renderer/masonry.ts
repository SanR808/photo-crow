import type { AssetItem, ThumbSize } from '@photo-crow/shared-types'

export const DEFAULT_GAP = 12
export const DEFAULT_OVERSCAN_PX = 400
const MIN_ASPECT = 0.35
const MAX_ASPECT = 3.0
const DEFAULT_ASPECT = 1.0
export type GridMode = 'masonry' | 'grid' | 'justified'

export type LayoutItem = {
  item: AssetItem
  index: number
  column: number
  x: number
  y: number
  width: number
  height: number
}

export type MasonryLayout = {
  columns: number
  colWidth: number
  gap: number
  totalHeight: number
  positions: LayoutItem[]
  byColumn: LayoutItem[][]
  byId: Map<string, LayoutItem>
}

export type ScrollAnchor = {
  id: string
  offsetRatio: number
}

export function samePreviewTarget(before: MasonryLayout, after: MasonryLayout, id: string): boolean {
  const a = before.byId.get(id)
  const b = after.byId.get(id)
  return !!a && !!b && a.item.contentRev === b.item.contentRev && a.item.status === b.item.status &&
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function chooseThumbSize(
  renderedWidthCss: number,
  renderedHeightCss: number,
  dpr: number,
  original?: Pick<AssetItem, 'width' | 'height'>,
): ThumbSize {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  const width = Number.isFinite(renderedWidthCss) ? Math.round(renderedWidthCss) : 0
  const height = Number.isFinite(renderedHeightCss) ? Math.round(renderedHeightCss) : 0
  // object-fit: cover crops the image when layout clamps an extreme aspect ratio.
  // Size the whole image before clipping to the card.
  const w = original?.width ?? 0
  const h = original?.height ?? 0
  const longestCss = w > 0 && h > 0
    ? Math.max(width / w, height / h) * Math.max(w, h)
    : Math.max(width, height)
  return longestCss * safeDpr > 320 ? 'md' : 'sm'
}

export function layoutMasonry(
  items: AssetItem[],
  containerWidth: number,
  targetCardWidth: number,
  gap: number = DEFAULT_GAP,
  mode: GridMode = 'masonry',
): MasonryLayout {
  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : DEFAULT_GAP)
  const safeTarget = Math.max(1, Number.isFinite(targetCardWidth) ? targetCardWidth : 220)
  const safeContainer = Math.max(0, Number.isFinite(containerWidth) ? containerWidth : 0)
  if (mode === 'justified') {
    return layoutJustified(items, safeContainer || safeTarget, safeTarget, safeGap)
  }

  const columns =
    safeContainer > 0
      ? Math.max(1, Math.floor((safeContainer + safeGap) / (safeTarget + safeGap)))
      : 1
  const colWidth =
    safeContainer > 0
      ? Math.max(1, (safeContainer - safeGap * (columns - 1)) / columns)
      : safeTarget

  const columnHeights = new Array<number>(columns).fill(0)
  const byColumn: LayoutItem[][] = Array.from({ length: columns }, () => [])
  const positions: LayoutItem[] = []
  const byId = new Map<string, LayoutItem>()

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]

    // Place each item into the shortest column (ties break leftmost).
    let bestCol = mode === 'grid' ? index % columns : 0
    let bestHeight = columnHeights[bestCol]
    for (let c = 1; mode === 'masonry' && c < columns; c += 1) {
      if (columnHeights[c] < bestHeight) {
        bestHeight = columnHeights[c]
        bestCol = c
      }
    }

    const rawAspect =
      item.width !== null &&
      item.height !== null &&
      item.width > 0 &&
      item.height > 0
        ? item.height / item.width
        : DEFAULT_ASPECT
    const aspect = mode === 'grid' ? 1 : Math.min(MAX_ASPECT, Math.max(MIN_ASPECT, rawAspect))
    const height = Math.max(1, Math.round(colWidth * aspect))
    const x = Math.round(bestCol * (colWidth + safeGap))
    const y = bestHeight

    const entry: LayoutItem = {
      item,
      index,
      column: bestCol,
      x,
      y,
      width: colWidth,
      height,
    }

    positions.push(entry)
    byColumn[bestCol].push(entry)
    byId.set(item.id, entry)
    columnHeights[bestCol] = y + height + safeGap
  }

  const maxColHeight = positions.length === 0 ? 0 : Math.max(...columnHeights) - safeGap

  return {
    columns,
    colWidth,
    gap: safeGap,
    totalHeight: Math.max(0, maxColHeight),
    positions,
    byColumn,
    byId,
  }
}

// Row heights follow the original proportions. Keep pathological panoramas and strips
// usable by bounding only their slots. The image itself always fits without cropping.
function layoutJustified(items: AssetItem[], width: number, target: number, gap: number): MasonryLayout {
  const positions: LayoutItem[] = []
  const byId = new Map<string, LayoutItem>()
  const byColumn: LayoutItem[][] = []
  let y = 0
  for (let index = 0; index < items.length;) {
    let sum = 0
    const ratios: number[] = []
    while (index + ratios.length < items.length) {
      const item = items[index + ratios.length]
      const raw = item.width && item.height ? item.width / item.height : 1
      const ratio = Math.min(6, Math.max(1 / 6, raw))
      const space = width - gap * ratios.length
      // Avoid a tiny row when adding a landscape image would overshoot badly.
      if (ratios.length && (space <= ratios.length ||
          (space / (sum + ratio) < target * 0.6 && (space + gap) / sum < target * 1.4))) break
      sum += ratio
      ratios.push(ratio)
      if (sum * target >= space) break
    }
    const fit = (width - (ratios.length - 1) * gap) / sum
    const rowHeight = index + ratios.length === items.length ? Math.min(target, fit) : fit
    const height = Math.max(1, Math.round(rowHeight))
    let left = 0
    for (let column = 0; column < ratios.length; column++, index++) {
      const item = items[index]
      // Round cumulative edges to avoid drift along a row.
      const x = Math.round(left)
      left += rowHeight * ratios[column]
      const entry = { item, index, column, x, y, width: Math.max(1, Math.round(left) - x), height }
      positions.push(entry)
      byId.set(item.id, entry)
      if (!byColumn[column]) byColumn[column] = []
      byColumn[column].push(entry)
      left += gap
    }
    y += height + gap
  }
  return { columns: byColumn.length, colWidth: target, gap, totalHeight: Math.max(0, y - gap), positions, byId, byColumn }
}

// Rows vary in length, so moving vertically by column index could skip a whole row.
export function adjacentRow(layout: MasonryLayout, card: LayoutItem, direction: -1 | 1) {
  const center = card.x + card.width / 2
  let i = card.index
  while (layout.positions[i]?.y === card.y) i += direction
  let best = layout.positions[i]
  if (!best) return
  for (; layout.positions[i]?.y === best.y; i += direction) {
    const entry = layout.positions[i]
    if (Math.abs(center - entry.x - entry.width / 2) < Math.abs(center - best.x - best.width / 2)) best = entry
  }
  return best
}

function firstIntersectingIndex(col: LayoutItem[], minY: number): number {
  let lo = 0
  let hi = col.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (col[mid].y + col[mid].height <= minY) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

export function getVisibleItems(
  layout: MasonryLayout,
  scrollTop: number,
  viewportHeight: number,
  overscanPx: number = DEFAULT_OVERSCAN_PX,
): LayoutItem[] {
  if (layout.positions.length === 0 || viewportHeight < 0) return []
  const safeOverscan = Math.max(0, overscanPx)
  const minY = scrollTop - safeOverscan
  const maxY = scrollTop + viewportHeight + safeOverscan
  if (maxY <= 0) return []

  const visible: LayoutItem[] = []
  for (let c = 0; c < layout.byColumn.length; c += 1) {
    const col = layout.byColumn[c]
    let i = firstIntersectingIndex(col, minY)
    while (i < col.length && col[i].y < maxY) {
      visible.push(col[i])
      i += 1
    }
  }

  visible.sort((a, b) => a.index - b.index)
  return visible
}

export function findAnchorItem(
  layout: MasonryLayout,
  scrollTop: number,
): ScrollAnchor | null {
  if (layout.positions.length === 0) return null

  let best: LayoutItem | null = null
  let bestDist = Infinity

  for (let c = 0; c < layout.byColumn.length; c += 1) {
    const col = layout.byColumn[c]
    if (col.length === 0) continue
    const idx = firstIntersectingIndex(col, scrollTop)
    if (idx === col.length) continue
    const candidate = col[idx]
    const dist = Math.abs(candidate.y - scrollTop)
    if (dist < bestDist || (dist === bestDist && best && candidate.index < best.index)) {
      best = candidate
      bestDist = dist
    }
  }

  if (!best) return null
  const rawRatio = best.height > 0 ? (scrollTop - best.y) / best.height : 0
  const offsetRatio = Math.min(1, Math.max(0, rawRatio))
  return { id: best.item.id, offsetRatio }
}

export function scrollTopForAnchor(
  layout: MasonryLayout,
  anchor: ScrollAnchor | null,
): number | null {
  if (!anchor) return null
  const entry = layout.byId.get(anchor.id)
  if (!entry) return null
  return Math.max(0, Math.round(entry.y + entry.height * anchor.offsetRatio))
}

export function scrollTopAfterPrepend(
  previous: MasonryLayout,
  next: MasonryLayout,
  scrollTop: number,
): number | null {
  // At the top show the new arrivals. Appending another page never moves the viewport.
  if (scrollTop <= 0 || previous.positions[0]?.item.id === next.positions[0]?.item.id) return null
  const anchor = findAnchorItem(previous, scrollTop)
  if (!anchor) return null
  const before = previous.byId.get(anchor.id)
  const after = next.byId.get(anchor.id)
  if (!before || !after) return null
  return Math.max(0, scrollTop + after.y - before.y)
}

// Keep a signed offset, including the gap just above the anchor card.
export function rememberPosition(layout: MasonryLayout, top: number) {
  const anchor = findAnchorItem(layout, top)
  const card = anchor && layout.byId.get(anchor.id)
  return card ? { id: card.item.id, index: card.index, offset: top - card.y } : null
}

export type GridPosition = ReturnType<typeof rememberPosition>

export function restoredTop(layout: MasonryLayout, saved: GridPosition) {
  if (!saved || layout.positions.length === 0) return 0
  const fallbackIndex = Math.max(0, Math.min(saved.index, layout.positions.length - 1))
  const card = layout.byId.get(saved.id) ?? layout.positions[fallbackIndex]
  return card ? Math.max(0, card.y + Math.min(card.height - 1, saved.offset)) : 0
}
