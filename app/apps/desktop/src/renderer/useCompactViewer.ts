import { useLayoutEffect, useRef, useState } from 'react'

// Lightbox and Compare share the same reversible Main window operation.
export function useCompactViewer() {
  const [compact, setCompact] = useState(false)
  const [compactError, setCompactError] = useState(false)
  const compactPending = useRef<Promise<boolean> | null>(null)
  const pinned = useRef(false)

  useLayoutEffect(() => () => {
    if (pinned.current || compactPending.current) void window.photoCrow.compactViewer(false).catch(() => {})
  }, [])

  function changeCompact(enabled: boolean) {
    if (compactPending.current || document.fullscreenElement) return Promise.resolve(false)
    setCompactError(false)
    compactPending.current = window.photoCrow.compactViewer(enabled).then(result => {
      pinned.current = result
      setCompact(result)
      setCompactError(enabled !== result)
      return enabled === result
    }).catch(() => {
      setCompactError(true)
      return false
    }).finally(() => { compactPending.current = null })
    return compactPending.current
  }

  return { compact, compactError, compactPending, pinned, changeCompact }
}
