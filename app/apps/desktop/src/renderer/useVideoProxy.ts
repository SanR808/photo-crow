import { useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from './preferences-store'
import type { MessageKey } from './i18n'
import { PROXY_RECIPE, type AssetItem, type VideoProxyRequest, type VideoProxyStatus } from '@photo-crow/shared-types'
import { useAppStore } from './store'

const failures = {
  encoder: 'mediaUi.proxy.encoder',
  source: 'mediaUi.proxy.source',
  encode: 'mediaUi.proxy.encode',
  cache: 'mediaUi.proxy.cacheError',
} as const

// The viewer is keyed by session, asset and revision. Closing it stops only
// observation. Cancellation of a background job always needs its generation.
export function useVideoProxy(session: string, item: AssetItem, enabled: boolean) {
  const { t } = useI18n()
  const [status, setStatus] = useState<VideoProxyStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | ''>('')
  const request = useRef(0)
  const timer = useRef<number | undefined>(undefined)

  function stop() {
    request.current++
    window.clearTimeout(timer.current)
  }

  useLayoutEffect(() => stop, [session, item.id, item.contentRev, enabled])

  function reset() {
    stop()
    setBusy(false)
    setStatus(undefined)
    setError('')
  }

  async function send(action: VideoProxyRequest['action'], poll = false) {
    if (!enabled) return
    const snapshot = useAppStore.getState().snapshot
    if (!snapshot || snapshot.sessionId !== session || snapshot.readOnly) return
    const guarded = action === 'cancel' || action === 'retry'
    if (guarded && !status) return
    stop()
    const current = request.current
    if (!poll) setBusy(true)
    try {
      const next = await window.photoCrow.videoProxy(session, {
        assetId: item.id, contentRev: item.contentRev, action,
        ...(guarded && status ? { generation: status.generation } : {}),
      })
      if (current !== request.current) return
      if (next.vaultId !== snapshot.vaultId || next.sessionId !== session || next.algorithmVersion !== PROXY_RECIPE ||
          next.assetId !== item.id || next.contentRev !== item.contentRev) throw new Error('STALE')
      setStatus(next)
      setError(next.state === 'failed' ? failures[next.error ?? 'encode'] : '')
      if (next.state === 'building') {
        timer.current = window.setTimeout(() => {
          if (current === request.current) void send('status', true)
        }, 250)
      }
    } catch {
      if (current !== request.current) return
      setStatus(undefined)
      setError('mediaUi.proxy.statusError')
    } finally {
      if (current === request.current) setBusy(false)
    }
  }

  const src = enabled && !error && status?.state === 'ready'
    ? `crow-media://proxy/${item.id}?rev=${item.contentRev}&recipe=${encodeURIComponent(status.algorithmVersion)}&session=${session}&g=${status.generation}`
    : null
  function playbackFailed() {
    setError('mediaUi.proxy.playError')
  }

  return {
    src, status, busy, error: error && t(error), send, reset, playbackFailed,
    state: error ? 'failed' as const : status?.state,
  }
}
