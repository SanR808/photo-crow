import { useEffect, useRef, useState } from 'react'
import type { SmartFolder } from '@photo-crow/shared-types'
import { queryErrorMessage } from './i18n'
import { ModalFrame } from './Dialogs'
import { compileSavedQuery } from './query-model'
import { useI18n } from './preferences-store'
import { useAppStore, type ActiveDialog } from './store'

type SmartDialog = Extract<ActiveDialog, { type: 'create-smart' | 'rename-smart' | 'delete-smart' }>

export function SmartFolders({ onFlushSearch }: { onFlushSearch: () => void }) {
  const { t } = useI18n()
  const snapshot = useAppStore(s => s.snapshot)
  const purging = useAppStore(s => s.purging)
  const dialog = useAppStore(s => s.activeDialog)
  const setDialog = useAppStore(s => s.setDialog)
  const discovery = useAppStore(s => s.query.discovery)
  const queryKey = useAppStore(s => s.queryKey)
  const fromSavedQuery = useAppStore(s => s.fromSavedQuery)
  const [opened, setOpened] = useState<{ id: string; key: string } | null>(null)
  const [folders, setFolders] = useState<SmartFolder[]>([])
  const [error, setError] = useState<'sidebar.smartLoadError' | 'sidebar.smartOpenError' | null>(null)
  const [revision, setRevision] = useState(0)
  const request = useRef(0)
  const enabled = snapshot?.schema === 2
  const readOnly = !enabled || snapshot.readOnly || purging

  useEffect(() => {
    if (!enabled) return
    let current = true
    window.photoCrow.listSmartFolders().then(list => {
      if (current) {
        setFolders(list)
        setError(null)
      }
    }).catch(() => {
      if (current) setError('sidebar.smartLoadError')
    })
    return () => { current = false }
  }, [enabled, revision])

  if (!enabled) return null

  async function open(id: string) {
    onFlushSearch()
    const serial = ++request.current
    const token = useAppStore.getState().queryToken
    const active = () => {
      const state = useAppStore.getState()
      return serial === request.current && state.snapshot?.sessionId === snapshot?.sessionId &&
        state.queryToken === token && !state.activeDialog && !state.purging
    }
    try {
      const folder = await window.photoCrow.getSmartFolder(id)
      if (!active()) return
      if (folder.id !== id) throw new Error('ID_MISMATCH')
      setError(null)
      const result = await useAppStore.getState().applySavedQuery(folder.query)
      const state = useAppStore.getState()
      if (serial === request.current && result.ok && state.query === result.assetQuery) {
        setOpened({ id, key: state.queryKey })
      }
    } catch {
      if (active()) setError('sidebar.smartOpenError')
    }
  }

  return (
    <section className="sidebar-section sidebar-section-card" aria-label={t('sidebar.smartFolders')}>
      <div className="sidebar-section-header">
        <h2 className="sidebar-section-title">{t('sidebar.smartFolders')}</h2>
        <button type="button" className="btn-mini" data-testid="btn-save-smart" disabled={readOnly || !!discovery}
          title={discovery ? t('sidebar.smartSaveDisabled') : t('sidebar.smartSaveTitle')} aria-label={t('sidebar.smartSaveLabel')}
          onClick={() => {
            onFlushSearch()
            setDialog({ type: 'create-smart', query: useAppStore.getState().getSavedQuery() })
          }}>{t('sidebar.smartSave')}</button>
      </div>
      {error && <p className="sidebar-empty" role="alert">{t(error)}{' '}
        <button className="btn-mini" onClick={() => setRevision(r => r + 1)}>{t('common.refresh')}</button>
      </p>}
      {folders.length > 0 && (
        <ul className="sidebar-tree-list">
          {folders.map(folder => {
            const selected = fromSavedQuery && opened?.id === folder.id && queryKey === opened.key
            return (
              <li key={folder.id} data-smart-id={folder.id}
                className={selected ? 'sidebar-row sidebar-row-active' : 'sidebar-row'}>
                <button type="button" className="sidebar-item-btn" data-testid="smart-open"
                  title={folder.name} aria-pressed={selected} disabled={purging} onClick={() => void open(folder.id)}>
                  <span className="sidebar-item-label">{folder.name}</span>
                </button>
                <div className="sidebar-row-actions">
                  <button type="button" className="icon-btn" data-testid="smart-rename" disabled={readOnly}
                    title={t('catalog.smart.rename')} aria-label={t('catalog.smart.renameNamed', { name: folder.name })}
                    onClick={() => setDialog({ type: 'rename-smart', folder })}>✎</button>
                  <button type="button" className="icon-btn icon-btn-danger" data-testid="smart-delete" disabled={readOnly}
                    title={t('catalog.smart.delete')} aria-label={t('catalog.smart.deleteNamed', { name: folder.name })}
                    onClick={() => setDialog({ type: 'delete-smart', folder })}>×</button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {(dialog?.type === 'create-smart' || dialog?.type === 'rename-smart' || dialog?.type === 'delete-smart') && (
        <SmartFolderDialog dialog={dialog} readOnly={readOnly} onSaved={created => {
          setRevision(r => r + 1)
          if (created && useAppStore.getState().queryKey === queryKey) {
            setOpened({ id: created.id, key: queryKey })
            useAppStore.setState({ fromSavedQuery: true })
          }
          if (useAppStore.getState().activeDialog === dialog) setDialog(null)
        }} />
      )}
    </section>
  )
}

function SmartFolderDialog({ dialog, readOnly, onSaved }: {
  dialog: SmartDialog
  readOnly: boolean
  onSaved: (created?: SmartFolder) => void
}) {
  const { locale, t } = useI18n()
  const [name, setName] = useState(dialog.type === 'create-smart' ? '' : dialog.folder.name)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const close = () => useAppStore.getState().setDialog(null)
  const deleting = dialog.type === 'delete-smart'
  const title = deleting ? t('catalog.smart.confirm')
    : dialog.type === 'create-smart' ? t('sidebar.smartSaveLabel') : t('catalog.smart.rename')

  async function submit() {
    if (busy || readOnly || !name.trim()) return
    const { snapshot, taxonomy } = useAppStore.getState()
    setBusy(true)
    try {
      let created: SmartFolder | undefined
      if (dialog.type === 'create-smart') {
        const parsed = compileSavedQuery(dialog.query, taxonomy)
        if (!parsed.ok) return setError(queryErrorMessage(locale, parsed.error))
        if (parsed.missingReferences.length) return setError(t('catalog.smart.replace'))
        created = await window.photoCrow.createSmartFolder(name.trim(), parsed.savedQuery)
      } else if (dialog.type === 'rename-smart') {
        await window.photoCrow.renameSmartFolder(dialog.folder.id, name.trim())
      } else {
        await window.photoCrow.deleteSmartFolder(dialog.folder.id)
      }
      if (useAppStore.getState().snapshot?.sessionId === snapshot?.sessionId) onSaved(created)
    } catch {
      setError(deleting ? t('catalog.smart.deleteError') : t('catalog.smart.saveError'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalFrame title={title} titleId="smart-title" onClose={close}>
      <p className="modal-text">
        {deleting ? t('catalog.smart.deleteHint', { name })
          : dialog.type === 'create-smart' ? t('catalog.smart.createHint')
            : t('catalog.smart.renameHint')}
      </p>
      <form onSubmit={e => { e.preventDefault(); void submit() }}>
        {!deleting && (
          <input className="modal-input" data-testid="smart-name" aria-label={t('catalog.smart.name')}
            placeholder={t('catalog.smart.name')} autoFocus maxLength={120} value={name}
            onChange={e => setName(e.target.value)} />
        )}
        {error && <p role="alert" className="modal-text">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus={deleting} onClick={close}>{t('common.cancel')}</button>
          <button type="submit" className={deleting ? 'btn btn-danger' : 'btn btn-primary'} data-testid="smart-confirm"
            disabled={busy || readOnly || !name.trim()}>{deleting ? t('common.delete') : t('common.save')}</button>
        </div>
      </form>
    </ModalFrame>
  )
}
