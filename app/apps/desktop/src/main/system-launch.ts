import { resolve } from 'node:path'
import type { ImportBatchResult } from '@photo-crow/shared-types'
import type { ViewerSaveResult } from '../standalone-types'

export function viewerSaveResult({ imported, items }: Pick<ImportBatchResult, 'imported' | 'items'>): ViewerSaveResult {
  if (imported === 1) return true
  const [item] = items
  return items.length === 1 && item.outcome === 'attention' && item.errorCode === 'DUPLICATE_SHA256'
    ? 'duplicate' : false
}

export type Launch = { mode: 'view'; path: string } | { mode: 'desktop' | 'hidden' | 'invalid' }

// Parse in the launching process. Chromium may reorder flags in second-instance argv.
export function parseLaunch(args: string[]): Launch {
  const view = args.indexOf('--view')
  const hidden = args.includes('--hidden')
  if (args.some(s => /^--(?:view|hidden)(?:=|$)/i.test(s) && s !== '--view' && s !== '--hidden')) {
    return { mode: 'invalid' }
  }
  if (view === -1) return { mode: hidden ? 'hidden' : 'desktop' }
  const path = args[view + 1]
  if (hidden || !path || !path.trim() || path.startsWith('-') ||
      args.lastIndexOf('--view') !== view || args.some((s, i) => i !== view + 1 && !s.startsWith('--')) ||
      /[\x00-\x1f]/.test(path) || /^[\\/]{2}/.test(path) ||
      (process.platform === 'win32' && (/^[a-z]:(?![\\/])/i.test(path) || /^[\\/]/.test(path)))) {
    return { mode: 'invalid' }
  }
  return { mode: 'view', path: resolve(path) }
}

export function forwardedLaunch(value: unknown): Launch {
  if (value && typeof value === 'object' && 'mode' in value) {
    if (value.mode === 'desktop' || value.mode === 'hidden') return { mode: value.mode }
    if (value.mode === 'view' && 'path' in value && typeof value.path === 'string') {
      const result = parseLaunch(['--view', value.path])
      if (result.mode === 'view' && result.path === value.path) return result
    }
  }
  return { mode: 'invalid' }
}

export function createLoginSetting(productionWindows: boolean,
  setLoginItemSettings: (settings: { openAtLogin: boolean; args: string[] }) => void) {
  return (openAtLogin: boolean) => {
    if (productionWindows) setLoginItemSettings({ openAtLogin, args: ['--hidden'] })
  }
}
