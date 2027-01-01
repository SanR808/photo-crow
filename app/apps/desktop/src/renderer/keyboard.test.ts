import { describe, expect, it, vi } from 'vitest'
import {
  executeCommand,
  filterCommands,
  foldCommandText,
  getAvailableCommands,
  isCommandAvailable,
  type CommandHandlers,
  type CommandId,
  type CommandPaletteContext,
} from './command-palette'
import {
  applyShortcutOverride,
  comboFromKeyboardEvent,
  findShortcutConflict,
  formatShortcutCombo,
  matchesShortcutEvent,
  normalizeShortcutCombo,
  parseCustomShortcuts,
  parseCustomShortcutsStrict,
  resolveShortcut,
} from '@photo-crow/shared-types'
import { isEditableTarget, mapGridShortcut, shouldCopyAssetOnCtrlC } from './keyboard'

const base = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }

describe('keyboard shortcuts (EN & RU layouts)', () => {
  it('selects the full result on physical Ctrl+A / Cmd+A only', () => {
    for (const key of ['a', 'ф']) {
      const event = { ...base, code: 'KeyA', key }
      expect(mapGridShortcut({ ...event, ctrlKey: true })).toEqual({ type: 'select-all' })
      expect(mapGridShortcut({ ...event, metaKey: true })).toEqual({ type: 'select-all' })
      expect(mapGridShortcut({ ...event, ctrlKey: true, altKey: true })).toBeNull()
      expect(mapGridShortcut({ ...event, ctrlKey: true, shiftKey: true })).toBeNull()
      expect(mapGridShortcut(event)).toBeNull()
    }
  })

  it('maps physical F/T/R and 0-5 regardless of layout key character', () => {
    expect(mapGridShortcut({ ...base, code: 'KeyF' })).toEqual({ type: 'open-folder-picker' })
    expect(mapGridShortcut({ ...base, code: 'KeyT' })).toEqual({ type: 'open-tag-picker' })
    expect(mapGridShortcut({ ...base, code: 'KeyR' })).toEqual({ type: 'mark-reviewed' })
    expect(mapGridShortcut({ ...base, code: 'Digit0' })).toEqual({ type: 'set-rating', rating: 0 })
    expect(mapGridShortcut({ ...base, code: 'Digit4' })).toEqual({ type: 'set-rating', rating: 4 })
    expect(mapGridShortcut({ ...base, code: 'Numpad5' })).toEqual({ type: 'set-rating', rating: 5 })
  })

  it('maps Mod+F to search focus and arrow keys to grid stepping', () => {
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'KeyF' })).toEqual({ type: 'focus-search' })
    expect(mapGridShortcut({ ...base, metaKey: true, code: 'KeyF' })).toEqual({ type: 'focus-search' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'Comma' })).toEqual({ type: 'open-settings' })
    expect(mapGridShortcut({ ...base, metaKey: true, code: 'Comma' })).toEqual({ type: 'open-settings' })
    expect(mapGridShortcut({ ...base, code: 'Comma' })).toBeNull()
    expect(mapGridShortcut({ ...base, code: 'ArrowRight' })).toEqual({ type: 'step', direction: 'right' })
    expect(mapGridShortcut({ ...base, code: 'ArrowUp' })).toEqual({ type: 'step', direction: 'up' })
    expect(mapGridShortcut({ ...base, code: 'Escape' })).toEqual({ type: 'clear-selection' })
  })

  it('maps Delete to trash and Mod+Z / Mod+Shift+Z to undo / redo', () => {
    expect(mapGridShortcut({ ...base, code: 'Delete' })).toEqual({ type: 'trash' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'KeyZ' })).toEqual({ type: 'undo' })
    expect(mapGridShortcut({ ...base, metaKey: true, code: 'KeyZ' })).toEqual({ type: 'undo' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, shiftKey: true, code: 'KeyZ' })).toEqual({ type: 'redo' })
    expect(mapGridShortcut({ ...base, metaKey: true, shiftKey: true, code: 'KeyZ' })).toEqual({ type: 'redo' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'Delete' })).toBeNull()
    expect(mapGridShortcut({ ...base, shiftKey: true, code: 'Delete' })).toBeNull()
  })

  it('opens the viewer or fullscreen by physical key and allows Shift+arrows', () => {
    expect(mapGridShortcut({ ...base, shiftKey: true, code: 'KeyF' })).toEqual({ type: 'view', fullscreen: true })
    expect(mapGridShortcut({ ...base, code: 'F11' })).toEqual({ type: 'window-fullscreen' })
    expect(mapGridShortcut({ ...base, code: 'Space' })).toEqual({ type: 'view', fullscreen: false })
    expect(mapGridShortcut({ ...base, shiftKey: true, code: 'ArrowDown' })).toEqual({ type: 'step', direction: 'down' })
  })

  it('ignores modified F/T/R and unrelated keys', () => {
    expect(mapGridShortcut({ ...base, altKey: true, code: 'KeyR' })).toBeNull()
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'KeyT' })).toBeNull()
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'Space' })).toBeNull()
  })

  it('detects editable input targets so text input keeps priority', () => {
    expect(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true)
    expect(isEditableTarget({ tagName: 'textarea' } as unknown as EventTarget)).toBe(true)
    expect(isEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
  })

  it('allows Space/F/T/R/Delete on range sliders while blocking ArrowLeft/ArrowRight', () => {
    const range = { tagName: 'INPUT', type: 'range' } as unknown as EventTarget
    expect(isEditableTarget(range, 'Space')).toBe(false)
    expect(isEditableTarget(range, 'KeyF')).toBe(false)
    expect(isEditableTarget(range, 'KeyT')).toBe(false)
    expect(isEditableTarget(range, 'KeyR')).toBe(false)
    expect(isEditableTarget(range, 'Delete')).toBe(false)
    expect(isEditableTarget(range, 'ArrowLeft')).toBe(true)
    expect(isEditableTarget(range, 'ArrowRight')).toBe(true)
  })

  it('opens the command palette on physical Mod+K in EN and RU layouts only', () => {
    for (const key of ['k', 'л', 'K', 'Л']) {
      const event = { ...base, code: 'KeyK', key }
      expect(mapGridShortcut({ ...event, ctrlKey: true })).toEqual({ type: 'open-command-palette' })
      expect(mapGridShortcut({ ...event, metaKey: true })).toEqual({ type: 'open-command-palette' })
      expect(mapGridShortcut({ ...event, ctrlKey: true, shiftKey: true })).toBeNull()
      expect(mapGridShortcut({ ...event, ctrlKey: true, altKey: true })).toBeNull()
      expect(mapGridShortcut({ ...event, altKey: true })).toBeNull()
      expect(mapGridShortcut(event)).toBeNull()
    }
  })

  it('keeps editable targets blocking Mod+K text inputs while allowing range sliders', () => {
    expect(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget, 'KeyK')).toBe(true)
    expect(isEditableTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget, 'KeyK')).toBe(true)
    expect(isEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget, 'KeyK')).toBe(true)
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget, 'KeyK')).toBe(true)
    expect(isEditableTarget({ tagName: 'INPUT', type: 'range' } as unknown as EventTarget, 'KeyK')).toBe(false)
  })

  it('opens folder jump on physical Mod+J in EN and RU layouts only', () => {
    for (const key of ['j', 'о', 'J', 'О']) {
      const event = { ...base, code: 'KeyJ', key }
      expect(mapGridShortcut({ ...event, ctrlKey: true })).toEqual({ type: 'open-folder-jump' })
      expect(mapGridShortcut({ ...event, metaKey: true })).toEqual({ type: 'open-folder-jump' })
      expect(mapGridShortcut({ ...event, ctrlKey: true, shiftKey: true })).toBeNull()
      expect(mapGridShortcut({ ...event, ctrlKey: true, altKey: true })).toBeNull()
      expect(mapGridShortcut({ ...event, altKey: true })).toBeNull()
      expect(mapGridShortcut(event)).toBeNull()
    }
  })

  it('maps Alt+ArrowLeft and Alt+ArrowRight to nav-back/nav-forward only', () => {
    expect(mapGridShortcut({ ...base, altKey: true, code: 'ArrowLeft' })).toEqual({ type: 'nav-back' })
    expect(mapGridShortcut({ ...base, altKey: true, code: 'ArrowRight' })).toEqual({ type: 'nav-forward' })
    expect(mapGridShortcut({ ...base, altKey: true, ctrlKey: true, code: 'ArrowLeft' })).toBeNull()
    expect(mapGridShortcut({ ...base, altKey: true, metaKey: true, code: 'ArrowRight' })).toBeNull()
    expect(mapGridShortcut({ ...base, altKey: true, shiftKey: true, code: 'ArrowLeft' })).toBeNull()
    expect(mapGridShortcut({ ...base, altKey: true, shiftKey: true, code: 'ArrowRight' })).toBeNull()
    expect(mapGridShortcut({ ...base, code: 'ArrowLeft' })).toEqual({ type: 'step', direction: 'left' })
    expect(mapGridShortcut({ ...base, code: 'ArrowRight' })).toEqual({ type: 'step', direction: 'right' })
  })

  it('blocks navigation shortcuts in editable controls and range arrows', () => {
    for (const code of ['KeyJ', 'ArrowLeft', 'ArrowRight']) {
      expect(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget, code)).toBe(true)
      expect(isEditableTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget, code)).toBe(true)
      expect(isEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget, code)).toBe(true)
      expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget, code)).toBe(true)
    }
    const range = { tagName: 'INPUT', type: 'range' } as unknown as EventTarget
    expect(isEditableTarget(range, 'KeyJ')).toBe(false)
    expect(isEditableTarget(range, 'ArrowLeft')).toBe(true)
    expect(isEditableTarget(range, 'ArrowRight')).toBe(true)
  })
})

function makePaletteCtx(overrides: Partial<CommandPaletteContext> = {}): CommandPaletteContext {
  return {
    ready: true,
    readOnly: false,
    viewing: false,
    importing: false,
    reconciling: false,
    regenerating: false,
    purging: false,
    selectingAll: false,
    queryLoading: false,
    scope: 'all',
    hasFilters: false,
    includeSubfolders: false,
    total: 10,
    firstAssetId: 'a1',
    selectedCount: 0,
    activeAssetId: null,
    activeAssetStatus: null,
    activeAssetReviewed: null,
    activeAssetTrashed: false,
    selectedInboxCount: 0,
    selectedReviewedCount: 0,
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    attentionCount: 0,
    ...overrides,
  }
}

function commandIds(ctx: CommandPaletteContext): CommandId[] {
  return getAvailableCommands(ctx).map((cmd) => cmd.id)
}

function createMockHandlers(): CommandHandlers {
  const ids: CommandId[] = [
    'view-asset',
    'view-fullscreen',
    'assign-folder',
    'assign-tags',
    'mark-reviewed',
    'return-to-inbox',
    'set-rating-1',
    'set-rating-2',
    'set-rating-3',
    'set-rating-4',
    'set-rating-5',
    'set-rating-0',
    'reveal-asset',
    'relink-asset',
    'trash-selection',
    'restore-selection',
    'purge-selection',
    'empty-trash',
    'select-all',
    'clear-selection',
    'undo',
    'redo',
    'focus-search',
    'scope-all',
    'scope-inbox',
    'scope-untagged',
    'scope-unfoldered',
    'scope-missing',
    'scope-trash',
    'toggle-subfolders',
    'reset-filters',
    'import-files',
    'import-folder',
    'import-eagle',
    'open-capture',
    'create-folder',
    'create-tag',
    'create-vault',
    'open-vault',
    'reconcile-quick',
    'open-diagnostics',
    'open-import-history',
    'export-json',
    'regenerate-thumbs',
    'create-snapshot',
  ]
  const handlers = {} as CommandHandlers
  for (const id of ids) {
    handlers[id] = vi.fn()
  }
  return handlers
}

describe('command palette availability, search, and execution (D3)', () => {
  it('offers Eagle only for a writable library with no import or purge running', () => {
    const available = getAvailableCommands(makePaletteCtx())
    expect(filterCommands(available, 'Eagle').map(c => c.id)).toEqual(['import-eagle'])
    for (const patch of [{ readOnly: true }, { importing: true }, { purging: true }]) {
      expect(commandIds(makePaletteCtx(patch))).not.toContain('import-eagle')
    }
  })

  it('returns no commands when not ready or while viewing', () => {
    expect(getAvailableCommands(makePaletteCtx({ ready: false }))).toEqual([])
    expect(getAvailableCommands(makePaletteCtx({ viewing: true, selectedCount: 1, activeAssetId: 'a1' }))).toEqual([])
  })

  it('handles empty selection with a first asset in scope', () => {
    const ids = commandIds(makePaletteCtx({ total: 5, firstAssetId: 'a1', selectedCount: 0, activeAssetId: null }))
    expect(ids).toContain('view-asset')
    expect(ids).toContain('view-fullscreen')
    expect(ids).toContain('select-all')
    expect(ids).not.toContain('clear-selection')
    expect(ids).not.toContain('assign-folder')
    expect(ids).not.toContain('assign-tags')
    expect(ids).not.toContain('trash-selection')
    expect(ids).not.toContain('reveal-asset')
    expect(ids).not.toContain('relink-asset')
    expect(ids).not.toContain('scope-all')
    expect(ids).toContain('scope-inbox')
    expect(ids).toContain('scope-trash')
  })

  it('handles single unreviewed, single reviewed, and single missing assets', () => {
    const unreviewed = commandIds(
      makePaletteCtx({
        selectedCount: 1,
        activeAssetId: 'a1',
        activeAssetStatus: 'ok',
        activeAssetReviewed: false,
      }),
    )
    expect(unreviewed).toContain('mark-reviewed')
    expect(unreviewed).not.toContain('return-to-inbox')
    expect(unreviewed).toContain('reveal-asset')
    expect(unreviewed).not.toContain('relink-asset')
    expect(unreviewed).toContain('trash-selection')

    const reviewed = commandIds(
      makePaletteCtx({
        selectedCount: 1,
        activeAssetId: 'a1',
        activeAssetStatus: 'ok',
        activeAssetReviewed: true,
      }),
    )
    expect(reviewed).not.toContain('mark-reviewed')
    expect(reviewed).toContain('return-to-inbox')
    expect(reviewed).toContain('reveal-asset')

    const missing = commandIds(
      makePaletteCtx({
        selectedCount: 1,
        activeAssetId: 'a1',
        activeAssetStatus: 'missing',
        activeAssetReviewed: false,
      }),
    )
    expect(missing).not.toContain('reveal-asset')
    expect(missing).toContain('relink-asset')
  })

  it('handles multi-selection review state for mixed, all-inbox, and all-reviewed sets', () => {
    const mixed = commandIds(
      makePaletteCtx({
        selectedCount: 3,
        activeAssetId: 'a1',
        activeAssetStatus: 'ok',
        selectedInboxCount: 1,
        selectedReviewedCount: 2,
      }),
    )
    expect(mixed).toContain('mark-reviewed')
    expect(mixed).toContain('return-to-inbox')
    expect(mixed).not.toContain('reveal-asset')
    expect(mixed).not.toContain('relink-asset')

    const allInbox = commandIds(
      makePaletteCtx({
        selectedCount: 3,
        activeAssetId: 'a1',
        selectedInboxCount: 3,
        selectedReviewedCount: 0,
      }),
    )
    expect(allInbox).toContain('mark-reviewed')
    expect(allInbox).not.toContain('return-to-inbox')

    const allReviewed = commandIds(
      makePaletteCtx({
        selectedCount: 3,
        activeAssetId: 'a1',
        selectedInboxCount: 0,
        selectedReviewedCount: 3,
      }),
    )
    expect(allReviewed).not.toContain('mark-reviewed')
    expect(allReviewed).toContain('return-to-inbox')
  })

  it('switches commands cleanly for Trash scope (empty vs selected)', () => {
    const emptyTrash = commandIds(makePaletteCtx({ scope: 'trash', total: 0, firstAssetId: null, selectedCount: 0 }))
    expect(emptyTrash).not.toContain('view-asset')
    expect(emptyTrash).not.toContain('view-fullscreen')
    expect(emptyTrash).not.toContain('trash-selection')
    expect(emptyTrash).not.toContain('restore-selection')
    expect(emptyTrash).not.toContain('purge-selection')
    expect(emptyTrash).not.toContain('empty-trash')
    expect(emptyTrash).not.toContain('scope-trash')
    expect(emptyTrash).toContain('scope-all')

    const selectedTrash = commandIds(
      makePaletteCtx({
        scope: 'trash',
        total: 4,
        selectedCount: 2,
        activeAssetId: 'a1',
        activeAssetTrashed: true,
      }),
    )
    expect(selectedTrash).toContain('restore-selection')
    expect(selectedTrash).toContain('purge-selection')
    expect(selectedTrash).toContain('empty-trash')
    expect(selectedTrash).not.toContain('trash-selection')
    expect(selectedTrash).not.toContain('assign-folder')
    expect(selectedTrash).not.toContain('view-asset')
  })

  it('shows dynamic toggle-subfolders labels only in folder scope', () => {
    expect(isCommandAvailable('toggle-subfolders', makePaletteCtx({ scope: 'all' }))).toBe(false)

    const collapsed = getAvailableCommands(makePaletteCtx({ scope: 'folder', includeSubfolders: false })).find(
      (cmd) => cmd.id === 'toggle-subfolders',
    )
    const expanded = getAvailableCommands(makePaletteCtx({ scope: 'folder', includeSubfolders: true })).find(
      (cmd) => cmd.id === 'toggle-subfolders',
    )
    expect(collapsed?.label).toBe('Показать работы из подпапок')
    expect(expanded?.label).toBe('Скрыть работы из подпапок')
  })

  it('blocks mutating commands in read-only snapshot mode and preserves read actions', () => {
    const ids = commandIds(
      makePaletteCtx({
        readOnly: true,
        selectedCount: 1,
        activeAssetId: 'a1',
        activeAssetStatus: 'ok',
        canUndo: true,
        canRedo: true,
      }),
    )
    for (const blocked of [
      'assign-folder',
      'assign-tags',
      'mark-reviewed',
      'set-rating-3',
      'trash-selection',
      'relink-asset',
      'undo',
      'redo',
      'import-files',
      'import-folder',
      'create-folder',
      'create-tag',
      'reconcile-quick',
      'regenerate-thumbs',
      'create-snapshot',
    ] as CommandId[]) {
      expect(ids).not.toContain(blocked)
    }
    for (const allowed of [
      'view-asset',
      'reveal-asset',
      'focus-search',
      'open-diagnostics',
      'open-import-history',
      'export-json',
      'create-vault',
      'open-vault',
      'open-capture',
    ] as CommandId[]) {
      expect(ids).toContain(allowed)
    }
  })

  it('respects busy states, undo/redo labels, attentionCount, and hasFilters', () => {
    expect(isCommandAvailable('import-files', makePaletteCtx({ importing: true }))).toBe(false)
    expect(isCommandAvailable('open-capture', makePaletteCtx({ importing: true }))).toBe(false)
    expect(isCommandAvailable('reconcile-quick', makePaletteCtx({ reconciling: true }))).toBe(false)
    expect(isCommandAvailable('regenerate-thumbs', makePaletteCtx({ regenerating: true }))).toBe(false)
    expect(isCommandAvailable('create-vault', makePaletteCtx({ purging: true }))).toBe(false)
    expect(isCommandAvailable('open-vault', makePaletteCtx({ purging: true }))).toBe(false)
    expect(isCommandAvailable('create-snapshot', makePaletteCtx({ purging: true }))).toBe(false)
    expect(isCommandAvailable('clear-selection', makePaletteCtx({ selectingAll: true }))).toBe(true)
    expect(isCommandAvailable('select-all', makePaletteCtx({ selectingAll: true }))).toBe(false)
    expect(isCommandAvailable('assign-folder', makePaletteCtx({ selectingAll: true, selectedCount: 1, activeAssetId: 'a1' }))).toBe(false)
    expect(isCommandAvailable('view-asset', makePaletteCtx({ queryLoading: true, firstAssetId: 'a1' }))).toBe(false)
    expect(isCommandAvailable('reset-filters', makePaletteCtx({ hasFilters: false }))).toBe(false)
    expect(isCommandAvailable('reset-filters', makePaletteCtx({ hasFilters: true }))).toBe(true)

    const labeled = getAvailableCommands(
      makePaletteCtx({
        canUndo: true,
        canRedo: true,
        undoLabel: 'рейтинг',
        redoLabel: 'тег',
        attentionCount: 3,
      }),
    )
    expect(labeled.find((cmd) => cmd.id === 'undo')?.label).toBe('Отменить: рейтинг')
    expect(labeled.find((cmd) => cmd.id === 'redo')?.label).toBe('Повторить: тег')
    expect(labeled.find((cmd) => cmd.id === 'open-diagnostics')?.label).toBe('Открыть диагностику (3)')

    const unlabeled = getAvailableCommands(makePaletteCtx({ canUndo: true, canRedo: true, attentionCount: 0 }))
    expect(unlabeled.find((cmd) => cmd.id === 'undo')?.label).toBe('Отменить')
    expect(unlabeled.find((cmd) => cmd.id === 'redo')?.label).toBe('Повторить')
    expect(unlabeled.find((cmd) => cmd.id === 'open-diagnostics')?.label).toBe('Открыть диагностику')
  })

  it('filters commands with RU/EN keywords, yo/e folding, multi-token match, and prefix priority', () => {
    expect(foldCommandText('5 Звёзд')).toBe('5 звезд')

    const commands = getAvailableCommands(
      makePaletteCtx({
        selectedCount: 1,
        activeAssetId: 'a1',
        activeAssetStatus: 'ok',
        hasFilters: true,
        canUndo: true,
      }),
    )

    // ё/е folding
    expect(filterCommands(commands, 'звезды').some((cmd) => cmd.id === 'set-rating-5')).toBe(true)
    expect(filterCommands(commands, 'звёзд').some((cmd) => cmd.id === 'set-rating-5')).toBe(true)

    // EN keywords
    expect(filterCommands(commands, 'undo').map((cmd) => cmd.id)).toContain('undo')
    expect(filterCommands(commands, 'diagnostics').map((cmd) => cmd.id)).toContain('open-diagnostics')
    expect(filterCommands(commands, 'rating 4').map((cmd) => cmd.id)).toEqual(['set-rating-4'])

    // Multi-token match
    expect(filterCommands(commands, 'сброс рейтинг').map((cmd) => cmd.id)).toEqual(['set-rating-0'])

    // Label/prefix matches precede keyword-only matches even when listed later
    const resetMatches = filterCommands(commands, 'сброс')
    expect(resetMatches.map((cmd) => cmd.id)).toEqual(['set-rating-0', 'reset-filters', 'clear-selection'])

    const previewMatches = filterCommands(commands, 'превью')
    expect(previewMatches[0]?.id).toBe('regenerate-thumbs')
    expect(previewMatches.slice(1).map((cmd) => cmd.id)).toEqual(['view-asset', 'view-fullscreen'])

    // Empty match
    expect(filterCommands(commands, 'несуществующаякомандаxyz')).toEqual([])
  })

  it('refuses unavailable commands on executeCommand including live context flips', () => {
    const handlers = createMockHandlers()

    expect(executeCommand('trash-selection', () => makePaletteCtx({ scope: 'trash', selectedCount: 1 }), handlers)).toEqual({
      executed: false,
    })
    expect(executeCommand('trash-selection', () => makePaletteCtx({ readOnly: true, selectedCount: 1 }), handlers)).toEqual({
      executed: false,
    })
    expect(executeCommand('undo', () => makePaletteCtx({ canUndo: false }), handlers)).toEqual({ executed: false })
    expect(executeCommand('assign-folder', () => makePaletteCtx({ selectedCount: 0, activeAssetId: null }), handlers)).toEqual({
      executed: false,
    })
    expect(executeCommand('view-asset', () => makePaletteCtx({ scope: 'trash', firstAssetId: 'a1' }), handlers)).toEqual({
      executed: false,
    })

    // Live context flips to read-only between listing and execution
    let ctx = makePaletteCtx({ selectedCount: 1, activeAssetId: 'a1' })
    expect(getAvailableCommands(ctx).some((cmd) => cmd.id === 'assign-tags')).toBe(true)
    ctx = { ...ctx, readOnly: true }
    expect(executeCommand('assign-tags', () => ctx, handlers)).toEqual({ executed: false })

    for (const fn of Object.values(handlers)) {
      expect(fn).not.toHaveBeenCalled()
    }
  })

  it('executes available commands and returns their exact focusTarget', () => {
    const handlers = createMockHandlers()
    const ctx = makePaletteCtx({
      selectedCount: 1,
      activeAssetId: 'a1',
      activeAssetStatus: 'ok',
      canUndo: true,
    })

    expect(executeCommand('view-asset', () => ctx, handlers)).toEqual({ executed: true, focusTarget: 'viewer' })
    expect(executeCommand('assign-folder', () => ctx, handlers)).toEqual({ executed: true, focusTarget: 'dialog' })
    expect(executeCommand('focus-search', () => ctx, handlers)).toEqual({ executed: true, focusTarget: 'search' })
    expect(executeCommand('undo', () => ctx, handlers)).toEqual({ executed: true, focusTarget: 'grid' })

    expect(handlers['view-asset']).toHaveBeenCalledTimes(1)
    expect(handlers['assign-folder']).toHaveBeenCalledTimes(1)
    expect(handlers['focus-search']).toHaveBeenCalledTimes(1)
    expect(handlers['undo']).toHaveBeenCalledTimes(1)
  })
})

describe('custom shortcuts registry & remapping (CUSTOM-KEYS-01)', () => {
  it('normalizes modifiers and rejects bare modifiers, Escape, and unmodified Tab/Enter', () => {
    expect(normalizeShortcutCombo('shift+ctrl+KeyK')).toBe('Ctrl+Shift+KeyK')
    expect(normalizeShortcutCombo('meta+alt+KeyS')).toBe('Ctrl+Alt+KeyS')
    expect(normalizeShortcutCombo('KeyF')).toBe('KeyF')
    expect(normalizeShortcutCombo('Space')).toBe('Space')
    expect(normalizeShortcutCombo('Ctrl+Tab')).toBe('Ctrl+Tab')
    expect(normalizeShortcutCombo('Shift+Enter')).toBe('Shift+Enter')

    for (const bad of [
      '',
      'ControlLeft',
      'ShiftRight',
      'AltLeft',
      'MetaLeft',
      'Escape',
      'Ctrl+Escape',
      'Tab',
      'Enter',
      'UnknownKey',
      'Ctrl+Shift+Alt+Meta+KeyA',
      'NotAMod+KeyF',
    ]) {
      expect(normalizeShortcutCombo(bad)).toBeNull()
    }
    expect(comboFromKeyboardEvent({ ...base, ctrlKey: true, code: 'ControlLeft' })).toBeNull()
    expect(comboFromKeyboardEvent({ ...base, shiftKey: true, code: 'KeyB' })).toBe('Shift+KeyB')
  })

  it('formats combos cleanly for display', () => {
    expect(formatShortcutCombo('Ctrl+KeyK')).toBe('Ctrl+K')
    expect(formatShortcutCombo('Ctrl+Comma')).toBe('Ctrl+,')
    expect(formatShortcutCombo('Shift+KeyF')).toBe('Shift+F')
    expect(formatShortcutCombo('Delete')).toBe('Del')
    expect(formatShortcutCombo('BracketLeft')).toBe('[')
    expect(formatShortcutCombo('BracketRight')).toBe(']')
    expect(formatShortcutCombo('Digit0')).toBe('0')
    expect(formatShortcutCombo('Space', 'Пробел')).toBe('Пробел')
  })

  it('detects conflicts in overlapping scopes and allows identical keys in grid vs viewer', () => {
    // global + grid overlap
    expect(findShortcutConflict('assignFolder', 'Ctrl+KeyK')?.id).toBe('commandPalette')
    // global + viewer overlap
    expect(findShortcutConflict('flipH', 'Ctrl+Comma')?.id).toBe('openSettings')
    // grid + grid overlap
    expect(findShortcutConflict('assignFolder', 'KeyT')?.id).toBe('assignTags')
    // grid + viewer do NOT overlap
    expect(findShortcutConflict('assignFolder', 'KeyH')).toBeNull()
    expect(findShortcutConflict('flipH', 'KeyF')).toBeNull()
    // self does not conflict
    expect(findShortcutConflict('assignFolder', 'KeyF')).toBeNull()
  })

  it('swaps conflicting bindings cleanly and strips defaults', () => {
    const swapped = applyShortcutOverride('assignFolder', 'KeyT', {}, true)
    expect(swapped).toEqual({ assignFolder: 'KeyT', assignTags: 'KeyF' })

    const restored = applyShortcutOverride('assignFolder', 'KeyF', swapped, true)
    expect(restored).toEqual({})
  })

  it('matches physical e.code identically in EN and RU layouts and updates mapGridShortcut & palette labels', () => {
    const custom = { assignFolder: 'KeyB', openSettings: 'Ctrl+Shift+KeyS' }
    expect(resolveShortcut('assignFolder', custom)).toBe('KeyB')
    expect(resolveShortcut('assignTags', custom)).toBe('KeyT')

    // RU layout emits key: 'и' / 'ы' with physical e.code KeyB / KeyS
    expect(matchesShortcutEvent({ ...base, code: 'KeyB' }, 'KeyB')).toBe(true)
    expect(mapGridShortcut({ ...base, code: 'KeyB' }, custom)).toEqual({ type: 'open-folder-picker' })
    expect(mapGridShortcut({ ...base, code: 'KeyF' }, custom)).toBeNull()
    expect(mapGridShortcut({ ...base, ctrlKey: true, shiftKey: true, code: 'KeyS' }, custom)).toEqual({
      type: 'open-settings',
    })
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'Comma' }, custom)).toBeNull()

    const cmds = getAvailableCommands(
      makePaletteCtx({ selectedCount: 1, activeAssetId: 'a1' }),
      'en',
      custom,
    )
    expect(cmds.find(c => c.id === 'assign-folder')?.shortcut).toBe('B')
    expect(cmds.find(c => c.id === 'open-settings')?.shortcut).toBe('Ctrl+Shift+S')
  })

  it('recovers corrupted customShortcuts maps in normalize mode and rejects invalid input strictly', () => {
    expect(parseCustomShortcuts(null)).toEqual({})
    expect(parseCustomShortcuts(['KeyB'])).toEqual({})
    expect(parseCustomShortcuts({
      assignFolder: 'KeyB',
      assignTags: 'KeyT', // matches default -> stripped
      unknownAction: 'KeyQ', // unknown -> stripped
      markReviewed: 'Escape', // forbidden -> stripped
      compare: 'Ctrl+KeyK', // conflicts with global default -> stripped
      flipH: 'KeyB', // viewer scope does not overlap grid -> kept
    })).toEqual({
      assignFolder: 'KeyB',
      flipH: 'KeyB',
    })

    expect(parseCustomShortcutsStrict({ assignFolder: 'KeyB', assignTags: 'KeyT' })).toEqual({
      assignFolder: 'KeyB',
    })
    expect(parseCustomShortcutsStrict({ unknown: 'KeyB' })).toBeNull()
    expect(parseCustomShortcutsStrict({ assignFolder: 'Escape' })).toBeNull()
    expect(parseCustomShortcutsStrict('bad')).toBeNull()
  })
})

describe('shouldCopyAssetOnCtrlC (COPY-IMG-01)', () => {
  const noSel = { getSelection: () => ({ toString: () => '' }) as Selection }
  const withSel = { getSelection: () => ({ toString: () => 'selected text' }) as Selection }

  it('triggers on Mod+KeyC without selection outside editable fields', () => {
    expect(shouldCopyAssetOnCtrlC({ ...base, ctrlKey: true, code: 'KeyC', target: null }, noSel)).toBe(true)
    expect(shouldCopyAssetOnCtrlC({ ...base, metaKey: true, code: 'KeyC', target: null }, noSel)).toBe(true)
  })

  it('does not intercept Ctrl+C inside inputs, textareas, selects, or contenteditable', () => {
    for (const target of [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
    ]) {
      expect(
        shouldCopyAssetOnCtrlC({ ...base, ctrlKey: true, code: 'KeyC', target: target as unknown as EventTarget }, noSel),
      ).toBe(false)
    }
  })

  it('does not intercept Ctrl+C when text is selected or extra modifiers are held', () => {
    expect(shouldCopyAssetOnCtrlC({ ...base, ctrlKey: true, code: 'KeyC', target: null }, withSel)).toBe(false)
    expect(shouldCopyAssetOnCtrlC({ ...base, ctrlKey: true, shiftKey: true, code: 'KeyC', target: null }, noSel)).toBe(false)
    expect(shouldCopyAssetOnCtrlC({ ...base, ctrlKey: true, altKey: true, code: 'KeyC', target: null }, noSel)).toBe(false)
    expect(shouldCopyAssetOnCtrlC({ ...base, code: 'KeyC', target: null }, noSel)).toBe(false)
  })
})

describe('session 137 familiar shortcuts', () => {
  it('maps F2, Ctrl+Shift+N, Ctrl+D, Enter, and NumpadEnter to expected actions', () => {
    expect(mapGridShortcut({ ...base, code: 'F2' })).toEqual({ type: 'rename-item' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, shiftKey: true, code: 'KeyN' })).toEqual({ type: 'create-folder' })
    expect(mapGridShortcut({ ...base, metaKey: true, shiftKey: true, code: 'KeyN' })).toEqual({ type: 'create-folder' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'KeyD' })).toEqual({ type: 'clear-selection' })
    expect(mapGridShortcut({ ...base, code: 'Enter' })).toEqual({ type: 'view', fullscreen: false })
    expect(mapGridShortcut({ ...base, code: 'NumpadEnter' })).toEqual({ type: 'view', fullscreen: false })
  })

  it('supports rebinding renameItem, clearSelection, and createFolder via customShortcuts', () => {
    const custom = {
      renameItem: 'KeyE',
      clearSelection: 'Ctrl+Shift+KeyD',
      createFolder: 'Alt+KeyN',
    }
    expect(mapGridShortcut({ ...base, code: 'F2' }, custom)).toBeNull()
    expect(mapGridShortcut({ ...base, code: 'KeyE' }, custom)).toEqual({ type: 'rename-item' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, code: 'KeyD' }, custom)).toBeNull()
    expect(mapGridShortcut({ ...base, ctrlKey: true, shiftKey: true, code: 'KeyD' }, custom)).toEqual({ type: 'clear-selection' })
    expect(mapGridShortcut({ ...base, ctrlKey: true, shiftKey: true, code: 'KeyN' }, custom)).toBeNull()
    expect(mapGridShortcut({ ...base, altKey: true, code: 'KeyN' }, custom)).toEqual({ type: 'create-folder' })
  })

  it('keeps editable targets protected for F2, Ctrl+Shift+N, Ctrl+D, and Enter', () => {
    for (const target of [{ tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' }, { tagName: 'DIV', isContentEditable: true }]) {
      for (const code of ['F2', 'KeyN', 'KeyD', 'Enter']) {
        expect(isEditableTarget(target as unknown as EventTarget, code)).toBe(true)
      }
    }
  })
})
