import { useLayoutEffect, useMemo, useState } from 'react'
import { MAX_DRAG_ITEMS, type AssetItem, type DragItem } from '@photo-crow/shared-types'

// Prepare only the ordered selection. Changing a rating or appending a page
// doesn't invalidate a grant for unchanged original files.
export function useDragOut(
  items: AssetItem[], ids: string[], sessionId: string, change: number,
) {
  const key = useMemo(() => {
    if (!ids.length || ids.length > MAX_DRAG_ITEMS) return '[]'
    const wanted = new Set(ids)
    const selected = items.filter(item => wanted.has(item.id) && item.status === 'ok')
    if (selected.length !== ids.length) return '[]'
    return JSON.stringify(selected.map(({ id, contentRev, relPath, sha256 }) => ({ id, contentRev, relPath, sha256 })))
  }, [items, ids])

  const request = useMemo(() => ({
    items: (JSON.parse(key) as DragItem[]).map(({ id, contentRev }) => ({ id, contentRev })), sessionId, change,
  }), [key, sessionId, change])
  const [result, setResult] = useState<{ request: typeof request; ready: boolean } | null>(null)
  useLayoutEffect(() => {
    if (!request.sessionId) return
    let active = true
    void window.photoCrow.prepareDrag(request.items).then(
      ready => { if (active) setResult({ request, ready }) },
      () => { if (active) setResult({ request, ready: false }) },
    )
    return () => { active = false }
  }, [request])

  const status = !ids.length ? 'idle' : !request.items.length ? 'unavailable' :
    result?.request !== request ? 'preparing' : result.ready ? 'ready' : 'unavailable'
  return { status, items: request.items }
}
