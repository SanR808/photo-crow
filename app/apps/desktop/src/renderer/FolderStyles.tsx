import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  FOLDER_COLORS, FOLDER_ICONS, surfacePalette, themeDefaults,
  type FolderItem, type FolderStyle, type FolderStyles,
} from '@photo-crow/shared-types'
import { FolderGlyph } from './FolderGlyph'
import { useI18n, usePreferencesStore } from './preferences-store'
import './folder-styles.css'

const standard: FolderStyle = { iconId: 'default', colorHex: null }
const colors = Object.keys(FOLDER_COLORS) as Array<keyof typeof FOLDER_COLORS>

function Popup({ anchor, close, children, label }: {
  anchor: HTMLElement
  close: () => void
  children: React.ReactNode
  label: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    const place = () => {
      const box = anchor.getBoundingClientRect()
      el.style.left = Math.max(8, Math.min(box.right + 6, innerWidth - el.offsetWidth - 8)) + 'px'
      el.style.top = Math.max(8, Math.min(box.top - 10, innerHeight - el.offsetHeight - 8)) + 'px'
    }
    el.showModal()
    el.querySelector<HTMLButtonElement>('button[aria-pressed=true]')?.focus()
    place()
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('resize', place)
      el.close()
    }
  }, [anchor])
  return <dialog className="folder-style-popup" ref={ref} aria-label={label}
    onCancel={close} onClick={event => {
      if (event.target !== event.currentTarget) return
      const box = event.currentTarget.getBoundingClientRect()
      if (event.clientX < box.left || event.clientX > box.right ||
          event.clientY < box.top || event.clientY > box.bottom) close()
    }}>{children}</dialog>
}

// Sidebar is keyed by session so late replies cannot populate another vault.
export function useFolderStyles(session: string | null, locked: boolean, folders: Map<string, FolderItem>) {
  const { t } = useI18n()
  const base = usePreferencesStore(({ preferences: p }) => p.panelHex ?? themeDefaults(p.theme).panel)
  const inks = useMemo(() => new Map(colors.map(key => {
    const hex = FOLDER_COLORS[key]
    return [hex, hex ? surfacePalette(base, hex).accent : undefined] as const
  })), [base])
  const [styles, setStyles] = useState<FolderStyles | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  useEffect(() => {
    if (!session) return
    let live = true
    window.photoCrow.getFolderStyles(session).then(
      value => { if (live) setStyles(value) },
      () => { if (live) setFailed(true) },
    )
    return () => { live = false }
  }, [session])

  const close = () => setTarget(null)
  const folder = target && folders.get(target.id)
  const selected = (folder && styles?.[folder.id]) || standard
  async function save(next: FolderStyle) {
    if (!session || !folder || locked || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await window.photoCrow.setFolderStyle(session, folder.id, next)
      setStyles(prev => ({ ...prev, [folder.id]: next }))
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  function trigger({ id, name }: FolderItem) {
    const { iconId, colorHex } = styles?.[id] ?? standard
    const label = t('folderStyle.open') + ' · ' + name
    return <button type="button" className="folder-style-trigger"
      style={{ color: inks.get(colorHex) }} data-icon={iconId} data-color={colorHex ?? ''}
      disabled={locked || !styles} aria-haspopup="dialog" aria-expanded={target?.id === id}
      aria-label={label} title={locked ? t(`folderStyle.icon.${iconId}`) : label}
      onClick={event => setTarget({ id, anchor: event.currentTarget })}>
      <FolderGlyph iconId={iconId} />
    </button>
  }

  const error = failed && <div className="folder-style-error" role="alert">{t('folderStyle.error')}</div>
  const popup = target && folder && !locked ? (
    <Popup anchor={target.anchor} close={close} label={t('folderStyle.open')}>
      <header><strong>{folder.name}</strong>
        <button type="button" disabled={busy} data-testid="folder-style-reset"
          onClick={() => void save(standard)}>{t('folderStyle.reset')}</button>
      </header>
      <div className="folder-icon-grid" role="group" aria-label={t('folderStyle.icons')}>
        {FOLDER_ICONS.map(iconId => (
          <button type="button" key={iconId} data-testid={'folder-icon-' + iconId}
            title={t(`folderStyle.icon.${iconId}`)} aria-label={t(`folderStyle.icon.${iconId}`)}
            aria-pressed={selected.iconId === iconId}
            style={{ color: selected.iconId === iconId ? inks.get(selected.colorHex) : undefined }}
            onClick={() => void save({ ...selected, iconId })}><FolderGlyph iconId={iconId} /></button>
        ))}
      </div>
      <div className="folder-color-grid" role="group" aria-label={t('folderStyle.colors')}>
        {colors.map(key => {
          const colorHex = FOLDER_COLORS[key]
          const title = t(`folderStyle.color.${key}`)
          return <button type="button" key={key} data-testid={'folder-color-' + key}
            title={title} aria-label={title} aria-pressed={selected.colorHex === colorHex}
            onClick={() => void save({ ...selected, colorHex })}>
            <span style={{ backgroundColor: inks.get(colorHex) }} />
          </button>
        })}
      </div>
      {error}
    </Popup>
  ) : error
  return { trigger, popup }
}
