import type { BrowserWindow, Rectangle } from 'electron'

type ViewerWindow = Pick<BrowserWindow,
  'isDestroyed' | 'isFocused' | 'focus' | 'isFullScreen' | 'isMaximized' | 'maximize' | 'unmaximize' |
  'getBounds' | 'getNormalBounds' | 'setBounds' | 'isAlwaysOnTop' | 'setAlwaysOnTop' |
  'getMinimumSize' | 'setMinimumSize'>

export function createCompactViewer(window: ViewerWindow, workArea: (bounds: Rectangle) => Rectangle) {
  let previous: { bounds: Rectangle; minimum: number[]; maximized: boolean; pinned: boolean } | null = null

  function restore() {
    if (!previous || window.isDestroyed()) return
    const { bounds, minimum, maximized, pinned } = previous
    const focused = window.isFocused()
    window.setAlwaysOnTop(pinned)
    if (window.isMaximized()) window.unmaximize()
    window.setMinimumSize(minimum[0], minimum[1])
    window.setBounds(bounds)
    if (maximized) window.maximize()
    previous = null
    // A reload or a renderer crash in the background must not steal focus.
    if (focused) window.focus()
  }

  return (enabled: boolean): boolean => {
    if (!enabled) {
      restore()
      return false
    }
    if (window.isDestroyed() || !window.isFocused() || window.isFullScreen()) throw new Error('IPC_DENIED')
    if (previous) return true
    const area = workArea(window.getBounds())
    const width = Math.min(520, area.width)
    const height = Math.min(420, area.height)
    previous = {
      bounds: window.getNormalBounds(), minimum: window.getMinimumSize(),
      maximized: window.isMaximized(), pinned: window.isAlwaysOnTop(),
    }
    try {
      if (previous.maximized) window.unmaximize()
      window.setMinimumSize(Math.min(400, width), Math.min(300, height))
      window.setBounds({
        x: area.x + Math.max(0, area.width - width - 16),
        y: area.y + Math.min(16, area.height - height), width, height,
      })
      window.setAlwaysOnTop(true)
      window.focus()
      if (window.isAlwaysOnTop()) return true
    } catch {
      // Roll back even if only part of the change was applied.
    }
    restore()
    return false
  }
}
