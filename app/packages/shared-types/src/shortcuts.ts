export type ShortcutScope = 'global' | 'grid' | 'viewer'
export type ShortcutGroup = 'grid' | 'nav' | 'viewer'

export type ShortcutActionId =
  | 'assignFolder'
  | 'assignTags'
  | 'markReviewed'
  | 'renameItem'
  | 'compare'
  | 'trash'
  | 'clearSelection'
  | 'openViewer'
  | 'windowFullscreen'
  | 'focusSearch'
  | 'commandPalette'
  | 'folderJump'
  | 'createFolder'
  | 'openSettings'
  | 'fullscreen'
  | 'flipH'
  | 'flipV'
  | 'grayscale'
  | 'eyedropper'
  | 'actualZoom'
  | 'fitZoom'
  | 'prevFrame'
  | 'nextFrame'
  | 'copyFrame'

export type ShortcutActionDef = {
  id: ShortcutActionId
  group: ShortcutGroup
  scope: ShortcutScope
  defaultCombo: string
  labelKey: string
}

export type CustomShortcuts = Record<string, string>

export const MAX_CUSTOM_SHORTCUTS = 64

export const SHORTCUT_ACTIONS: readonly ShortcutActionDef[] = [
  // Grid & triage
  { id: 'assignFolder', group: 'grid', scope: 'grid', defaultCombo: 'KeyF', labelKey: 'settings.shortcuts.assignFolder' },
  { id: 'assignTags', group: 'grid', scope: 'grid', defaultCombo: 'KeyT', labelKey: 'settings.shortcuts.assignTags' },
  { id: 'markReviewed', group: 'grid', scope: 'grid', defaultCombo: 'KeyR', labelKey: 'settings.shortcuts.markReviewed' },
  { id: 'renameItem', group: 'grid', scope: 'grid', defaultCombo: 'F2', labelKey: 'settings.shortcuts.renameItem' },
  { id: 'compare', group: 'grid', scope: 'grid', defaultCombo: 'KeyC', labelKey: 'filter.compare' },
  { id: 'trash', group: 'grid', scope: 'grid', defaultCombo: 'Delete', labelKey: 'settings.shortcuts.trash' },
  { id: 'clearSelection', group: 'grid', scope: 'grid', defaultCombo: 'Ctrl+KeyD', labelKey: 'settings.shortcuts.clearSel' },
  { id: 'openViewer', group: 'grid', scope: 'grid', defaultCombo: 'Space', labelKey: 'settings.shortcuts.openViewer' },
  { id: 'windowFullscreen', group: 'grid', scope: 'grid', defaultCombo: 'F11', labelKey: 'ux.window' },

  // Navigation & commands
  { id: 'focusSearch', group: 'nav', scope: 'global', defaultCombo: 'Ctrl+KeyF', labelKey: 'settings.shortcuts.search' },
  { id: 'commandPalette', group: 'nav', scope: 'global', defaultCombo: 'Ctrl+KeyK', labelKey: 'settings.shortcuts.palette' },
  { id: 'folderJump', group: 'nav', scope: 'global', defaultCombo: 'Ctrl+KeyJ', labelKey: 'settings.shortcuts.folderJump' },
  { id: 'createFolder', group: 'nav', scope: 'global', defaultCombo: 'Ctrl+Shift+KeyN', labelKey: 'shell.command.create-folder' },
  { id: 'openSettings', group: 'nav', scope: 'global', defaultCombo: 'Ctrl+Comma', labelKey: 'settings.shortcuts.settings' },

  // Viewer
  { id: 'fullscreen', group: 'viewer', scope: 'global', defaultCombo: 'Shift+KeyF', labelKey: 'settings.shortcuts.fullscreen' },
  { id: 'flipH', group: 'viewer', scope: 'viewer', defaultCombo: 'KeyH', labelKey: 'mediaUi.viewer.flipH' },
  { id: 'flipV', group: 'viewer', scope: 'viewer', defaultCombo: 'KeyV', labelKey: 'mediaUi.viewer.flipV' },
  { id: 'grayscale', group: 'viewer', scope: 'viewer', defaultCombo: 'KeyG', labelKey: 'mediaUi.viewer.grayscale' },
  { id: 'eyedropper', group: 'viewer', scope: 'viewer', defaultCombo: 'KeyI', labelKey: 'settings.shortcuts.eyedropper' },
  { id: 'actualZoom', group: 'viewer', scope: 'viewer', defaultCombo: 'Digit1', labelKey: 'settings.shortcuts.actualZoom' },
  { id: 'fitZoom', group: 'viewer', scope: 'viewer', defaultCombo: 'Digit0', labelKey: 'settings.shortcuts.fitZoom' },
  { id: 'prevFrame', group: 'viewer', scope: 'viewer', defaultCombo: 'BracketLeft', labelKey: 'mediaUi.video.prevFrame' },
  { id: 'nextFrame', group: 'viewer', scope: 'viewer', defaultCombo: 'BracketRight', labelKey: 'mediaUi.video.nextFrame' },
  { id: 'copyFrame', group: 'viewer', scope: 'viewer', defaultCombo: 'Shift+KeyC', labelKey: 'settings.shortcuts.copyFrame' },
]

export const SHORTCUT_ACTION_BY_ID: Record<ShortcutActionId, ShortcutActionDef> = SHORTCUT_ACTIONS.reduce(
  (acc, def) => {
    acc[def.id] = def
    return acc
  },
  {} as Record<ShortcutActionId, ShortcutActionDef>,
)

export function isShortcutActionId(value: unknown): value is ShortcutActionId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SHORTCUT_ACTION_BY_ID, value)
}

const BARE_MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight', 'Control',
  'ShiftLeft', 'ShiftRight', 'Shift',
  'AltLeft', 'AltRight', 'Alt',
  'MetaLeft', 'MetaRight', 'Meta',
  'OSLeft', 'OSRight', 'CapsLock', 'NumLock', 'ScrollLock',
])

const ALLOWED_CODES = new Set<string>([
  ...Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`),
  ...Array.from({ length: 10 }, (_, i) => `Digit${i}`),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ...Array.from({ length: 10 }, (_, i) => `Numpad${i}`),
  'Space', 'Enter', 'Tab', 'Backspace', 'Delete', 'Insert',
  'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote',
  'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal',
])

export function isBareModifierCode(code: string): boolean {
  return BARE_MODIFIER_CODES.has(code)
}

type ParsedCombo = {
  ctrl: boolean
  alt: boolean
  shift: boolean
  code: string
}

function parseComboParts(raw: unknown): ParsedCombo | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return null
  const parts = trimmed.split('+').map(p => p.trim()).filter(Boolean)
  if (parts.length === 0 || parts.length > 4) return null

  let ctrl = false
  let alt = false
  let shift = false
  let code = ''

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    const lower = part.toLowerCase()
    if (i < parts.length - 1) {
      if (lower === 'ctrl' || lower === 'control' || lower === 'meta' || lower === 'cmd' || lower === 'mod') {
        ctrl = true
      } else if (lower === 'alt' || lower === 'option') {
        alt = true
      } else if (lower === 'shift') {
        shift = true
      } else {
        return null
      }
    } else {
      code = part
    }
  }

  if (!code || isBareModifierCode(code) || !ALLOWED_CODES.has(code)) return null
  if (code === 'Escape') return null
  if ((code === 'Tab' || code === 'Enter') && !ctrl && !alt && !shift) return null

  return { ctrl, alt, shift, code }
}

function buildComboString(parts: ParsedCombo): string {
  const tokens: string[] = []
  if (parts.ctrl) tokens.push('Ctrl')
  if (parts.alt) tokens.push('Alt')
  if (parts.shift) tokens.push('Shift')
  tokens.push(parts.code)
  return tokens.join('+')
}

export function normalizeShortcutCombo(raw: unknown): string | null {
  const parts = parseComboParts(raw)
  return parts ? buildComboString(parts) : null
}

export type ShortcutKeyEventLike = {
  code: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export function comboFromKeyboardEvent(event: ShortcutKeyEventLike): string | null {
  if (!event.code || isBareModifierCode(event.code)) return null
  return normalizeShortcutCombo(buildComboString({
    ctrl: Boolean(event.ctrlKey || event.metaKey),
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
    code: event.code,
  }))
}

export function matchesShortcutEvent(event: ShortcutKeyEventLike, combo: string): boolean {
  const parts = parseComboParts(combo)
  if (!parts) return false
  const hasCtrl = Boolean(event.ctrlKey || event.metaKey)
  return (
    event.code === parts.code &&
    hasCtrl === parts.ctrl &&
    Boolean(event.altKey) === parts.alt &&
    Boolean(event.shiftKey) === parts.shift
  )
}

export function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  return a === b || a === 'global' || b === 'global'
}

export function resolveShortcut(actionId: ShortcutActionId, custom?: Record<string, string>): string {
  const def = SHORTCUT_ACTION_BY_ID[actionId]
  const override = custom && Object.prototype.hasOwnProperty.call(custom, actionId) ? custom[actionId] : undefined
  if (override !== undefined) {
    const normalized = normalizeShortcutCombo(override)
    if (normalized) return normalized
  }
  return def.defaultCombo
}

export function findShortcutConflict(
  actionId: ShortcutActionId,
  combo: string,
  custom?: Record<string, string>,
): ShortcutActionDef | null {
  const normalized = normalizeShortcutCombo(combo)
  if (!normalized) return null
  const target = SHORTCUT_ACTION_BY_ID[actionId]
  for (const def of SHORTCUT_ACTIONS) {
    if (def.id === actionId) continue
    if (!scopesOverlap(target.scope, def.scope)) continue
    if (resolveShortcut(def.id, custom) === normalized) return def
  }
  return null
}

/**
 * Safely normalizes persisted customShortcuts, dropping unknown IDs, invalid/forbidden combos,
 * default-matching entries, and conflicting duplicates in overlapping scopes.
 */
export function parseCustomShortcuts(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length === 0) return {}

  const candidate: Record<string, string> = {}
  for (const [key, value] of entries.slice(0, MAX_CUSTOM_SHORTCUTS)) {
    if (!isShortcutActionId(key)) continue
    const normalized = normalizeShortcutCombo(value)
    if (!normalized) continue
    if (normalized === SHORTCUT_ACTION_BY_ID[key].defaultCombo) continue
    candidate[key] = normalized
  }

  // Drop conflicting overrides so overlapping scopes never carry silent duplicates.
  const accepted: Record<string, string> = {}
  for (const def of SHORTCUT_ACTIONS) {
    const override = candidate[def.id]
    if (!override) continue
    const clashesWithAccepted = SHORTCUT_ACTIONS.some(other => {
      if (other.id === def.id) return false
      if (!scopesOverlap(def.scope, other.scope)) return false
      const otherActive = accepted[other.id] ?? other.defaultCombo
      return otherActive === override && (Boolean(accepted[other.id]) || !candidate[other.id])
    })
    if (!clashesWithAccepted) {
      accepted[def.id] = override
    }
  }
  return accepted
}

/** Strict validator for IPC boundary. Returns null on malformed input. */
export function parseCustomShortcutsStrict(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_CUSTOM_SHORTCUTS) return null

  const cleaned: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!isShortcutActionId(key)) return null
    const normalized = normalizeShortcutCombo(value)
    if (!normalized) return null
    if (normalized !== SHORTCUT_ACTION_BY_ID[key].defaultCombo) {
      cleaned[key] = normalized
    }
  }
  return cleaned
}

export function applyShortcutOverride(
  actionId: ShortcutActionId,
  combo: string,
  custom?: Record<string, string>,
  swapOnConflict = false,
): Record<string, string> {
  const normalized = normalizeShortcutCombo(combo)
  if (!normalized) return { ...(custom ?? {}) }

  const next: Record<string, string> = {}
  for (const def of SHORTCUT_ACTIONS) {
    const existing = custom?.[def.id]
    if (existing) {
      const normExisting = normalizeShortcutCombo(existing)
      if (normExisting && normExisting !== def.defaultCombo) next[def.id] = normExisting
    }
  }

  const prevCombo = resolveShortcut(actionId, next)
  const conflict = findShortcutConflict(actionId, normalized, next)
  if (conflict && swapOnConflict) {
    if (prevCombo === conflict.defaultCombo) delete next[conflict.id]
    else next[conflict.id] = prevCombo
  }

  const def = SHORTCUT_ACTION_BY_ID[actionId]
  if (normalized === def.defaultCombo) delete next[actionId]
  else next[actionId] = normalized

  return next
}

const CODE_LABELS: Record<string, string> = {
  Delete: 'Del',
  Backspace: 'Backspace',
  Insert: 'Ins',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  NumpadMultiply: 'Num*',
  NumpadDivide: 'Num/',
  NumpadDecimal: 'Num.',
}

export function formatShortcutCombo(combo: string, spaceLabel = 'Space'): string {
  const parts = parseComboParts(combo)
  if (!parts) return combo
  const tokens: string[] = []
  if (parts.ctrl) tokens.push('Ctrl')
  if (parts.alt) tokens.push('Alt')
  if (parts.shift) tokens.push('Shift')

  let keyLabel = parts.code
  if (parts.code === 'Space') keyLabel = spaceLabel
  else if (parts.code.startsWith('Key') && parts.code.length === 4) keyLabel = parts.code.slice(3)
  else if (parts.code.startsWith('Digit') && parts.code.length === 6) keyLabel = parts.code.slice(5)
  else if (parts.code.startsWith('Numpad') && parts.code.length === 7) keyLabel = `Num${parts.code.slice(6)}`
  else if (CODE_LABELS[parts.code]) keyLabel = CODE_LABELS[parts.code]!

  tokens.push(keyLabel)
  return tokens.join('+')
}
