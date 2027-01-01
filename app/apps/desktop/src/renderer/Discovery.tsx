import { useEffect, useState } from 'react'
import type { Discovery, ViewHistoryAction, ViewHistoryStatus } from '@photo-crow/shared-types'
import { useI18n } from './preferences-store'
import { useAppStore } from './store'
import type { GridMode } from './masonry'
import { ModalFrame } from './Dialogs'
import './discovery.css'

const layouts = ['masonry', 'justified', 'grid'] as const
export type LayoutMode = GridMode
const randomSeed = () => String(crypto.getRandomValues(new Uint32Array(1))[0])

export function DiscoveryDialog({ sessionId, readOnly, mode, setMode, close }: {
  sessionId: string; readOnly: boolean; mode: LayoutMode; setMode: (mode: LayoutMode) => void; close: () => void
}) {
  const { t } = useI18n()
  const current = useAppStore(s => s.query.discovery)
  const [seed, setSeed] = useState(() => current?.kind === 'random' ? String(current.seed) : randomSeed())
  const [status, setStatus] = useState<ViewHistoryStatus>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const valid = /^\d{1,10}$/.test(seed) && Number(seed) <= 0xffffffff

  async function history(action: Exclude<ViewHistoryAction, 'record'>) {
    setBusy(true)
    setError(false)
    try {
      const next = await window.photoCrow.viewHistory(sessionId, action)
      setStatus(next)
      setConfirm(false)
      const state = useAppStore.getState()
      if (action === 'clear' && state.snapshot?.sessionId === sessionId && state.query.discovery?.kind === 'old') {
        await state.refreshCurrentQuery()
      }
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => { void history('status') }, [sessionId])

  function apply(value?: Discovery) {
    close()
    void useAppStore.getState().setDiscovery(value)
  }
  return <ModalFrame title={t('discovery.title')} titleId="discovery-title" onClose={close} testId="discovery">
    <div className="discovery">
      <div role="group" aria-label={t('catalog.picks.layout')}>
        {layouts.map(key =>
          <button type="button" className="btn" key={key} data-testid={'layout-' + key}
            aria-pressed={mode === key} onClick={() => { setMode(key); close() }}>{t(`discovery.${key}`)}</button>)}
      </div>
      <p>{t('catalog.picks.layoutHint')}</p>
      <h3>{t('catalog.picks.heading')}</h3>
      <label htmlFor="shuffle-seed">{t('catalog.picks.seed')}</label>
      <div>
        <input className="modal-input" id="shuffle-seed" data-testid="shuffle-seed" value={seed} inputMode="numeric"
          onChange={e => setSeed(e.target.value)} />
        <button type="button" className="btn-mini" onClick={() => setSeed(randomSeed())}>{t('catalog.picks.newSeed')}</button>
      </div>
      <p>{valid ? t('catalog.picks.seedHint') : t('catalog.picks.seedError')}</p>
      <button type="button" className="btn" data-testid="discovery-random" disabled={!valid}
        onClick={() => apply({ kind: 'random', seed: Number(seed) })}>{t('catalog.picks.random')}</button>
      <button type="button" className="btn" data-testid="discovery-old" disabled={!status || busy || error}
        onClick={() => apply({ kind: 'old', sessionId, before: Date.now() - 30 * 86400000 })}>{t('filter.discoveryOld')}</button>
      <p>{t('catalog.picks.oldHint')}</p>
      {current && <button type="button" data-testid="discovery-reset" className="btn-mini"
        onClick={() => apply()}>{t('discovery.reset')}</button>}
      <h3>{t('catalog.picks.history')}</h3>
      {status && <>
        <label><input type="checkbox" data-testid="views-enabled" checked={status.enabled} disabled={readOnly || busy}
          onChange={e => void history(e.target.checked ? 'enable' : 'disable')} />{t('catalog.picks.record')}</label>
        <p data-testid="views-count">{t('settings.viewer.historyCount', { count: status.count })} {readOnly ? t('settings.viewer.historyReadOnly') : t('settings.viewer.historySeparate')}</p>
      </>}
      {(status || error) && (confirm ? <div>
          <button className="btn" onClick={() => setConfirm(false)}>{t('common.cancel')}</button>
          <button className="btn btn-danger" data-testid="views-confirm" disabled={readOnly || busy}
            onClick={() => void history('clear')}>{t('settings.viewer.historyConfirm')}</button>
        </div> : <button type="button" className="btn-mini" data-testid="views-clear" disabled={readOnly || busy}
          onClick={() => setConfirm(true)}>{t('settings.viewer.historyClear')}</button>)}
      {error && <p role="alert">{t('settings.viewer.historyError')}</p>}
    </div>
  </ModalFrame>
}
