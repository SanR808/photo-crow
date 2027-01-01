import { describe, expect, it, vi } from 'vitest'
import { createCompactViewer } from './compact-viewer'

function fixture() {
  const area = { x: -1600, y: 0, width: 1600, height: 900 }
  const state = {
    bounds: { x: -1500, y: 100, width: 900, height: 600 },
    minimum: [760, 540], pinned: false, maximized: true, focused: true, fullscreen: false,
  }
  const focus = vi.fn()
  const viewer = createCompactViewer({
    focus,
    isDestroyed: () => false,
    isFocused: () => state.focused,
    isFullScreen: () => state.fullscreen,
    isMaximized: () => state.maximized,
    maximize() { state.maximized = true },
    unmaximize() { state.maximized = false },
    getBounds: () => state.maximized ? area : state.bounds,
    getNormalBounds: () => state.bounds,
    setBounds(bounds) { state.bounds = { ...state.bounds, ...bounds } },
    getMinimumSize: () => state.minimum,
    setMinimumSize(w, h) { state.minimum = [w, h] },
    isAlwaysOnTop: () => state.pinned,
    setAlwaysOnTop(value) { state.pinned = value },
  }, () => area)
  return { state, focus, viewer }
}

describe('G2.3 compact viewer', () => {
  it('pins to the current display and restores normal bounds and maximization exactly once', () => {
    const { state, viewer } = fixture()
    const initial = structuredClone(state)
    expect(viewer(true)).toBe(true)
    expect(state).toMatchObject({
      bounds: { x: -536, y: 16, width: 520, height: 420 },
      minimum: [400, 300], pinned: true, maximized: false,
    })
    state.bounds.x = -800
    expect(viewer(true)).toBe(true)
    expect(viewer(false)).toBe(false)
    expect(state).toEqual(initial)
    state.bounds.x = -900
    expect(viewer(false)).toBe(false)
    expect(state.bounds.x).toBe(-900)
  })

  it('denies fullscreen and background entry but allows cleanup without stealing focus', () => {
    const { state, focus, viewer } = fixture()
    state.fullscreen = true
    expect(() => viewer(true)).toThrow('IPC_DENIED')
    state.fullscreen = false
    state.maximized = false
    viewer(true)
    state.focused = false
    focus.mockClear()
    viewer(false)
    expect(state.pinned).toBe(false)
    expect(focus).not.toHaveBeenCalled()
    expect(() => viewer(true)).toThrow('IPC_DENIED')
  })
})
