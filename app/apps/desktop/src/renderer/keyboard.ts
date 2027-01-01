import { matchesShortcutEvent, resolveShortcut } from '@photo-crow/shared-types'

export type GridShortcut =
  | { type: 'window-fullscreen' }
  | { type: 'compare' }
  | { type: 'view'; fullscreen: boolean }
  | { type: 'open-folder-picker' }
  | { type: 'open-tag-picker' }
  | { type: 'mark-reviewed' }
  | { type: 'rename-item' }
  | { type: 'create-folder' }
  | { type: 'trash' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'set-rating'; rating: number }
  | { type: 'step'; direction: 'left' | 'right' | 'up' | 'down' }
  | { type: 'focus-search' }
  | { type: 'select-all' }
  | { type: 'clear-selection' }
  | { type: 'open-command-palette' }
  | { type: 'open-folder-jump' }
  | { type: 'open-settings' }
  | { type: 'nav-back' }
  | { type: 'nav-forward' }

const RANGE_NAV_CODES = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

export function isEditableTarget(target: EventTarget | null, code?: string): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as { tagName?: unknown; type?: unknown; isContentEditable?: unknown }
  if (el.isContentEditable === true) return true
  if (typeof el.tagName === 'string') {
    const tag = el.tagName.toUpperCase()
    if (tag === 'INPUT') {
      if (typeof el.type === 'string' && el.type.toLowerCase() === 'range') {
        return code !== undefined && RANGE_NAV_CODES.has(code)
      }
      return true
    }
    return tag === 'TEXTAREA' || tag === 'SELECT'
  }
  return false
}

export function hasActiveTextSelection(
  win: Pick<Window, 'getSelection'> | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  return Boolean(win?.getSelection?.()?.toString())
}

export function shouldCopyAssetOnCtrlC(
  event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'>,
  win?: Pick<Window, 'getSelection'>,
): boolean {
  const mod = event.ctrlKey || event.metaKey
  if (!mod || event.altKey || event.shiftKey || event.code !== 'KeyC') return false
  if (isEditableTarget(event.target, event.code)) return false
  if (hasActiveTextSelection(win)) return false
  return true
}

export function mapGridShortcut(
  event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  customShortcuts?: Record<string, string>,
): GridShortcut | null {
  const mod = event.ctrlKey || event.metaKey

  // Rebindable global & grid actions first (physical e.code works identically in EN and RU layouts).
  if (matchesShortcutEvent(event, resolveShortcut('focusSearch', customShortcuts))) {
    return { type: 'focus-search' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('commandPalette', customShortcuts))) {
    return { type: 'open-command-palette' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('folderJump', customShortcuts))) {
    return { type: 'open-folder-jump' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('createFolder', customShortcuts))) {
    return { type: 'create-folder' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('openSettings', customShortcuts))) {
    return { type: 'open-settings' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('fullscreen', customShortcuts))) {
    return { type: 'view', fullscreen: true }
  }
  if (matchesShortcutEvent(event, resolveShortcut('windowFullscreen', customShortcuts))) {
    return { type: 'window-fullscreen' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('openViewer', customShortcuts))) {
    return { type: 'view', fullscreen: false }
  }
  if (matchesShortcutEvent(event, resolveShortcut('compare', customShortcuts))) {
    return { type: 'compare' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('assignFolder', customShortcuts))) {
    return { type: 'open-folder-picker' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('assignTags', customShortcuts))) {
    return { type: 'open-tag-picker' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('markReviewed', customShortcuts))) {
    return { type: 'mark-reviewed' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('renameItem', customShortcuts))) {
    return { type: 'rename-item' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('trash', customShortcuts))) {
    return { type: 'trash' }
  }
  if (matchesShortcutEvent(event, resolveShortcut('clearSelection', customShortcuts))) {
    return { type: 'clear-selection' }
  }

  // Non-rebindable system shortcuts.
  if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyA') {
    return { type: 'select-all' }
  }
  if (!mod && event.altKey && !event.shiftKey && event.code === 'ArrowLeft') {
    return { type: 'nav-back' }
  }
  if (!mod && event.altKey && !event.shiftKey && event.code === 'ArrowRight') {
    return { type: 'nav-forward' }
  }
  if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyZ') {
    return { type: 'undo' }
  }
  if (mod && !event.altKey && event.shiftKey && event.code === 'KeyZ') {
    return { type: 'redo' }
  }

  if (mod || event.altKey) {
    return null
  }
  if (event.shiftKey && !event.code.startsWith('Arrow')) return null

  switch (event.code) {
    case 'Enter':
    case 'NumpadEnter':
      return { type: 'view', fullscreen: false }
    case 'Digit0':
    case 'Numpad0':
      return { type: 'set-rating', rating: 0 }
    case 'Digit1':
    case 'Numpad1':
      return { type: 'set-rating', rating: 1 }
    case 'Digit2':
    case 'Numpad2':
      return { type: 'set-rating', rating: 2 }
    case 'Digit3':
    case 'Numpad3':
      return { type: 'set-rating', rating: 3 }
    case 'Digit4':
    case 'Numpad4':
      return { type: 'set-rating', rating: 4 }
    case 'Digit5':
    case 'Numpad5':
      return { type: 'set-rating', rating: 5 }
    case 'ArrowLeft':
      return { type: 'step', direction: 'left' }
    case 'ArrowRight':
      return { type: 'step', direction: 'right' }
    case 'ArrowUp':
      return { type: 'step', direction: 'up' }
    case 'ArrowDown':
      return { type: 'step', direction: 'down' }
    case 'Escape':
      return { type: 'clear-selection' }
    default:
      return null
  }
}
