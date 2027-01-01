import { formatBytes } from './i18n'
import { getT, getLocale } from './preferences-store'
import type {
  DuplicateChoice,
  DuplicateItem,
  DuplicateMatch,
  DuplicatePreviewReason,
} from '@photo-crow/shared-types'

export type PreviewDescriptor = {
  key: string
  url: string | null
  reason: string | null
}

export type PreviewSlotState = {
  key: string
  status: 'loading' | 'loaded' | 'error'
  reason?: string
}

export type PreviewSlotView = {
  status: 'loading' | 'loaded' | 'error'
  reason?: string
}

export type DuplicateActionGuide = {
  action: DuplicateChoice['action']
  id: string
  label: string
  description: string
  disabledReason?: string
}

export function formatDuplicateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(getLocale(), bytes < 1024 ? Math.floor(bytes) : bytes)
}

export function formatDimensions(width: number | null, height: number | null): string {
  if (
    width === null ||
    height === null ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return '—'
  }
  return `${Math.round(width)} × ${Math.round(height)} px`
}

export function explainDuplicatePreviewReason(reason?: DuplicatePreviewReason | string): string {
  const t = getT()
  switch (reason) {
    case 'FILE_UNAVAILABLE':
      return t('mediaUi.duplicate.changed')
    case 'VIDEO_NO_PREVIEW':
      return t('mediaUi.duplicate.video')
    case 'UNSUPPORTED_FORMAT':
      return t('mediaUi.duplicate.unsupported')
    case 'DECODE_FAILED':
      return t('mediaUi.duplicate.decode')
    case 'STALE':
      return t('mediaUi.duplicate.stale')
    default:
      return t('mediaUi.duplicate.failed')
  }
}

export function getIncomingPreviewDescriptor(
  item: DuplicateItem,
  sessionId: string,
): PreviewDescriptor {
  const key = `${sessionId}:in:${item.opId}:${item.sha256}`
  if (!item.previewAvailable) {
    return {
      key,
      url: null,
      reason: explainDuplicatePreviewReason(item.previewReason ?? 'FILE_UNAVAILABLE'),
    }
  }
  return {
    key,
    url: `crow-media://duplicate/${item.opId}?session=${sessionId}`,
    reason: null,
  }
}

export function getExistingPreviewDescriptor(
  match: DuplicateMatch | undefined,
  itemOpId: string,
  sessionId: string,
  thumbRecipe: string,
  thumbGen: number | null,
): PreviewDescriptor {
  const t = getT()
  if (!match) {
    return {
      key: `${sessionId}:ex:${itemOpId}:none`,
      url: null,
      reason: t('mediaUi.duplicate.select'),
    }
  }
  const key = `${sessionId}:ex:${itemOpId}:${match.id}:${match.contentRev}:${thumbGen ?? 'regen'}`
  // EXP-010: never construct a crow-media:// URL for trashed cards.
  if (match.isTrashed) {
    return {
      key,
      url: null,
      reason: t('mediaUi.duplicate.hidden'),
    }
  }
  if (match.status === 'missing') {
    return {
      key,
      url: null,
      reason: t('mediaUi.duplicate.missing'),
    }
  }
  if (!match.available) {
    return {
      key,
      url: null,
      reason: t('mediaUi.duplicate.busy'),
    }
  }
  if (match.mediaKind === 'video') {
    return {
      key,
      url: null,
      reason: t('mediaUi.duplicate.noPreview'),
    }
  }
  if (thumbGen === null) {
    return {
      key,
      url: null,
      reason: t('mediaUi.duplicate.regenerating'),
    }
  }
  return {
    key,
    url: `crow-media://thumb/sm/${match.id}?rev=${match.contentRev}&recipe=${thumbRecipe}&session=${sessionId}&g=${thumbGen}`,
    reason: null,
  }
}

export function readPreviewStatus(
  state: PreviewSlotState,
  activeKey: string,
): PreviewSlotView {
  if (state.key !== activeKey) return { status: 'loading' }
  return state.reason !== undefined
    ? { status: state.status, reason: state.reason }
    : { status: state.status }
}

export function applyPreviewOutcome(
  prev: PreviewSlotState,
  eventKey: string,
  activeKey: string,
  outcome: 'loaded' | 'error',
  reason?: string,
): PreviewSlotState {
  if (eventKey !== activeKey) return prev
  if (outcome === 'loaded') {
    return { key: eventKey, status: 'loaded' }
  }
  return reason !== undefined
    ? { key: eventKey, status: 'error', reason }
    : { key: eventKey, status: 'error' }
}

export function getDuplicateActionGuides(
  item: DuplicateItem,
  target: DuplicateMatch | undefined,
): DuplicateActionGuide[] {
  const t = getT()
  const targetDisabledReason = !target
    ? t('mediaUi.duplicate.choose')
    : target.isTrashed
      ? t('mediaUi.duplicate.trashed')
      : !target.available
        ? t('mediaUi.duplicate.unavailable')
        : undefined

  const copyDestination = item.treePath && item.treePath.length > 0
    ? t('mediaUi.duplicate.folder', { path: item.treePath.join(' / ') })
    : t('sidebar.scope.inbox')

  const guides: DuplicateActionGuide[] = [
    {
      action: 'skip',
      id: 'dup-guide-skip',
      label: t('capture.skip'),
      description: t('mediaUi.duplicate.skip'),
    },
    {
      action: 'open',
      id: 'dup-guide-open',
      label: t('capture.open'),
      description: t('mediaUi.duplicate.open'),
      ...(targetDisabledReason ? { disabledReason: targetDisabledReason } : {}),
    },
    {
      action: 'copy',
      id: 'dup-guide-copy',
      label: t('capture.saveCopy'),
      description: t('mediaUi.duplicate.copy', { copyDestination }),
    },
  ]

  if (item.sourceUrl) {
    guides.push({
      action: 'add_source',
      id: 'dup-guide-add_source',
      label: t('capture.addSource'),
      description: t('mediaUi.duplicate.source'),
      ...(targetDisabledReason ? { disabledReason: targetDisabledReason } : {}),
    })
  }

  return guides
}

export function formatDuplicateQueueLabel(item: DuplicateItem, index: number): string {
  const t = getT()
  if (item.missingTarget) {
    const source = item.missingTarget.sourceBranch.join(' / ') || item.opId.slice(0, 8)
    return t('mediaUi.duplicate.queue', { index: index + 1, fileName: item.fileName, source })
  }
  const context = item.treePath && item.treePath.length > 0
    ? item.treePath.join(' / ')
    : item.sourceUrl
      ? item.sourceUrl
      : item.opId.slice(0, 8)
  return `${index + 1}. ${item.fileName} · ${context}`
}
