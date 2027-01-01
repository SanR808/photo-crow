import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppStore } from './store'

type ViewerPosition = {
  id: string
  index: number
  queryToken: number
  sessionId: string
  fullscreen: boolean
  compare: boolean
  selectionIndex: number
}

// Browsing has its own cursor. Never change the selection or filters behind the viewer.
export function useViewer() {
  const [position, setPosition] = useState<ViewerPosition | null>(null)
  const forward = useRef<ViewerPosition | null>(null)
  const assets = useAppStore(s => s.assets)
  const queryToken = useAppStore(s => s.queryToken)
  const sessionId = useAppStore(s => s.snapshot?.sessionId)
  useEffect(() => {
    if (forward.current && (forward.current.queryToken !== queryToken || forward.current.sessionId !== sessionId)) {
      forward.current = null
    }
    if (position && (position.queryToken !== queryToken || position.sessionId !== sessionId)) {
      setPosition(null)
    }
  }, [position, queryToken, sessionId])
  const open = useCallback((id: string, fullscreen = false, compare = false) => {
    const state = useAppStore.getState()
    const index = state.assets.findIndex(item => item.id === id)
    if (index < 0 || state.queryLoading || !state.snapshot || state.activeDialog) return
    const selectionIndex = state.assets.findIndex(item => item.id === state.activeId)
    forward.current = null
    setPosition({ id, index, fullscreen, compare, selectionIndex, sessionId: state.snapshot.sessionId, queryToken: state.queryToken })
  }, [])
  const reopen = useCallback(() => {
    const state = useAppStore.getState()
    if (state.query.scope === 'trash') return
    const last = forward.current
    const id = last && last.queryToken === state.queryToken && last.sessionId === state.snapshot?.sessionId &&
      state.assets.some(a => a.id === last.id) ? last.id : state.activeId
    if (id) open(id)
  }, [open])
  const close = useCallback((mouseBack = false) => {
    if (mouseBack) forward.current = position
    const state = useAppStore.getState()
    if (position && position.selectionIndex >= 0 && !state.activeId && state.assets.length &&
        state.queryToken === position.queryToken && state.snapshot?.sessionId === position.sessionId) {
      state.selectAsset(state.assets[Math.min(position.selectionIndex, state.assets.length - 1)].id)
    }
    setPosition(null)
  }, [position])

  const current = position && position.queryToken === queryToken && position.sessionId === sessionId
  const found = current ? assets.findIndex(a => a.id === position.id) : -1
  const index = found >= 0 ? found : current ? Math.min(position.index, assets.length - 1) : -1
  const step = useCallback(async (delta: number) => {
    if (!position) return
    const state = useAppStore.getState()
    if (index + delta >= state.assets.length && state.nextCursor) await state.loadMore()
    const items = useAppStore.getState().assets
    const at = items.findIndex(item => item.id === position.id)
    const next = (at < 0 ? index : at) + delta
    const item = items[next]
    if (item) setPosition(prev => prev === position ? { ...prev, index: next, id: item.id } : prev)
  }, [position, index])

  return { open, close, reopen, comparing: current && position.compare, step, index, item: assets[index], fullscreen: position?.fullscreen ?? false }
}
