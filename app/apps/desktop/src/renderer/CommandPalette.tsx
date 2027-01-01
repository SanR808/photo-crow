import { useEffect, useMemo, useRef, useState } from 'react'
import {
  filterCommands,
  getAvailableCommands,
  type CommandId,
  type CommandPaletteContext,
} from './command-palette'
import { matchesShortcutEvent, resolveShortcut } from '@photo-crow/shared-types'
import { ModalFrame } from './Dialogs'
import { useI18n, usePreferencesStore } from './preferences-store'

type CommandPaletteProps = {
  context: CommandPaletteContext
  onDismiss: () => void
  onRunCommand: (id: CommandId) => void
}

export function CommandPalette({ context, onDismiss, onRunCommand }: CommandPaletteProps) {
  const { locale, t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<CommandId | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const itemRefs = useRef(new Map<CommandId, HTMLButtonElement | null>())

  const available = useMemo(() => getAvailableCommands(context, locale, customShortcuts), [context, locale, customShortcuts])
  const filtered = useMemo(() => filterCommands(available, query), [available, query])

  const activeIndex = Math.max(0, filtered.findIndex(cmd => cmd.id === selectedId))
  const activeCmdId = filtered[activeIndex]?.id ?? null

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!activeCmdId) return
    itemRefs.current.get(activeCmdId)?.scrollIntoView({ block: 'nearest' })
  }, [activeCmdId])

  // Keep typing in the search field. After Tab, native Enter activates the focused button.
  const selectCommand = (id: CommandId) => {
    if (document.activeElement === inputRef.current) setSelectedId(id)
    else itemRefs.current.get(id)?.focus({ preventScroll: true })
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return

    if (matchesShortcutEvent(e.nativeEvent, resolveShortcut('commandPalette', customShortcuts))) {
      e.preventDefault()
      e.stopPropagation()
      ;(e.currentTarget.closest('dialog') as HTMLDialogElement | null)?.close()
      return
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length > 0) {
        const step = e.key === 'ArrowDown' ? 1 : -1
        selectCommand(filtered[(activeIndex + step + filtered.length) % filtered.length].id)
      }
      return
    }

    if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault()
      if (activeCmdId) onRunCommand(activeCmdId)
    }
  }

  return (
    <ModalFrame
      title={t('palette.title')}
      titleId="command-palette-title"
      testId="command-palette"
      onClose={onDismiss}
    >
      <div className="command-palette-body" onKeyDown={handleKeyDown}>
        <input
          ref={inputRef}
          type="search"
          autoFocus
          className="modal-input"
          aria-label={t('palette.title')}
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-list"
          aria-autocomplete="list"
          aria-activedescendant={activeCmdId ? `cmd-opt-${activeCmdId}` : undefined}
          maxLength={120}
          placeholder={t('palette.placeholder')}
          data-testid="command-palette-input"
          value={query}
          onChange={e => {
            setQuery(e.target.value)
            setSelectedId(null)
          }}
        />

        <div
          id="command-palette-list"
          role="listbox"
          aria-label={t('palette.title')}
          className="picker-list command-palette-list"
          hidden={filtered.length === 0}
        >
          {filtered.map(cmd => (
            <button
              key={cmd.id}
              ref={el => {
                if (el) itemRefs.current.set(cmd.id, el)
                else itemRefs.current.delete(cmd.id)
              }}
              id={`cmd-opt-${cmd.id}`}
              type="button"
              role="option"
              aria-selected={cmd.id === activeCmdId}
              data-testid={`cmd-${cmd.id}`}
              data-command-id={cmd.id}
              className={
                cmd.id === activeCmdId
                  ? 'picker-item command-palette-item picker-item-active'
                  : 'picker-item command-palette-item'
              }
              onMouseMove={e => {
                if (cmd.id !== activeCmdId && (e.movementX || e.movementY)) selectCommand(cmd.id)
              }}
              onFocus={() => setSelectedId(cmd.id)}
              onClick={() => onRunCommand(cmd.id)}
            >
              <span className="command-item-main">
                <span className="command-item-label">{cmd.label}</span>
                <span className="command-item-category">{cmd.category}</span>
              </span>
              {cmd.shortcut && <kbd className="command-item-shortcut">{cmd.shortcut}</kbd>}
            </button>
          ))}
        </div>

        {filtered.length === 0 && (
          <p className="modal-text command-palette-empty" role="status" data-testid="command-palette-empty">
            {t('palette.empty')}
          </p>
        )}

        <div className="command-palette-footer">
          <span className="inspector-muted">{t('shell.command.count', { count: filtered.length })}</span>
          <span className="inspector-muted">{t('shell.command.footer')}</span>
        </div>
      </div>
    </ModalFrame>
  )
}
