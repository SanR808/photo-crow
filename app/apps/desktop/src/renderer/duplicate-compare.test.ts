import { describe, expect, it } from 'vitest'
import type { DuplicateItem, DuplicateMatch } from '@photo-crow/shared-types'
import {
  applyPreviewOutcome,
  explainDuplicatePreviewReason,
  formatDimensions,
  formatDuplicateBytes,
  formatDuplicateQueueLabel,
  getDuplicateActionGuides,
  getExistingPreviewDescriptor,
  getIncomingPreviewDescriptor,
  readPreviewStatus,
  type PreviewSlotState,
} from './duplicate-compare'

const SESSION = '11111111-1111-4111-8111-111111111111'
const OP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ASSET_1 = '22222222-2222-4222-8222-222222222222'

function makeMatch(overrides: Partial<DuplicateMatch> = {}): DuplicateMatch {
  return {
    id: ASSET_1,
    fileName: 'existing.png',
    relPath: 'assets/22/existing.png',
    title: 'Существующая работа',
    contentRev: 3,
    mediaKind: 'image',
    mimeType: 'image/png',
    width: 1200,
    height: 800,
    fileSize: 204800,
    status: 'ok',
    available: true,
    isTrashed: false,
    ...overrides,
  }
}

function makeItem(overrides: Partial<DuplicateItem> = {}): DuplicateItem {
  return {
    opId: OP_A,
    fileName: 'same.png',
    sha256: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    fileSize: 204800,
    mediaKind: 'image',
    mimeType: 'image/png',
    width: 1200,
    height: 800,
    previewAvailable: true,
    matches: [makeMatch()],
    ...overrides,
  }
}

describe('duplicate-compare formatting helpers', () => {
  it('formats byte sizes in Russian units and handles invalid values', () => {
    expect(formatDuplicateBytes(0)).toBe('0 Б')
    expect(formatDuplicateBytes(512)).toBe('512 Б')
    expect(formatDuplicateBytes(1536)).toBe('1,5 КБ')
    expect(formatDuplicateBytes(2 * 1024 * 1024)).toBe('2,00 МБ')
    expect(formatDuplicateBytes(3 * 1024 * 1024 * 1024)).toBe('3,00 ГБ')
    expect(formatDuplicateBytes(-10)).toBe('—')
    expect(formatDuplicateBytes(Number.NaN)).toBe('—')
  })

  it('formats image dimensions cleanly', () => {
    expect(formatDimensions(1920, 1080)).toBe('1920 × 1080 px')
    expect(formatDimensions(null, 1080)).toBe('—')
    expect(formatDimensions(1920, null)).toBe('—')
    expect(formatDimensions(0, 100)).toBe('—')
    expect(formatDimensions(100, -5)).toBe('—')
  })

  it('explains every DuplicatePreviewReason code and falls back safely', () => {
    const reasons = [
      'FILE_UNAVAILABLE',
      'VIDEO_NO_PREVIEW',
      'UNSUPPORTED_FORMAT',
      'DECODE_FAILED',
      'STALE',
    ] as const
    const texts = reasons.map(r => explainDuplicatePreviewReason(r))
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(10)
    }
    expect(new Set(texts).size).toBe(reasons.length)
    expect(explainDuplicatePreviewReason('UNKNOWN_CODE')).toBe('Не удалось загрузить превью.')
    expect(explainDuplicatePreviewReason(undefined)).toBe('Не удалось загрузить превью.')
  })
})

describe('preview descriptors and invariants', () => {
  it('builds safe crow-media://duplicate URL for available incoming item', () => {
    const item = makeItem()
    const desc = getIncomingPreviewDescriptor(item, SESSION)
    expect(desc.key).toBe(`${SESSION}:in:${OP_A}:${item.sha256}`)
    expect(desc.url).toBe(`crow-media://duplicate/${OP_A}?session=${SESSION}`)
    expect(desc.reason).toBeNull()
  })

  it('returns null URL and localized reason when incoming preview is unavailable', () => {
    const video = makeItem({ mediaKind: 'video', mimeType: 'video/mp4', previewAvailable: false, previewReason: 'VIDEO_NO_PREVIEW' })
    expect(getIncomingPreviewDescriptor(video, SESSION)).toMatchObject({
      url: null,
      reason: explainDuplicatePreviewReason('VIDEO_NO_PREVIEW'),
    })

    const missing = makeItem({ previewAvailable: false })
    expect(getIncomingPreviewDescriptor(missing, SESSION)).toMatchObject({
      url: null,
      reason: explainDuplicatePreviewReason('FILE_UNAVAILABLE'),
    })
  })

  it('never builds crow-media:// URL for missing selection, trashed, missing, unavailable, video, or regenerating match', () => {
    const none = getExistingPreviewDescriptor(undefined, OP_A, SESSION, 'v1', 2)
    expect(none).toMatchObject({ key: `${SESSION}:ex:${OP_A}:none`, url: null })
    expect(none.reason).toContain('Выберите карточку')

    const trashed = getExistingPreviewDescriptor(makeMatch({ isTrashed: true, available: false }), OP_A, SESSION, 'v1', 2)
    expect(trashed.url).toBeNull()
    expect(trashed.reason).toContain('корзине')

    const trashedEvenIfAvailable = getExistingPreviewDescriptor(makeMatch({ isTrashed: true, available: true }), OP_A, SESSION, 'v1', 2)
    expect(trashedEvenIfAvailable.url).toBeNull()

    const missing = getExistingPreviewDescriptor(makeMatch({ status: 'missing', available: false }), OP_A, SESSION, 'v1', 2)
    expect(missing.url).toBeNull()
    expect(missing.reason).toContain('недоступен')

    const busy = getExistingPreviewDescriptor(makeMatch({ available: false }), OP_A, SESSION, 'v1', 2)
    expect(busy.url).toBeNull()
    expect(busy.reason).toContain('конфликта')

    const video = getExistingPreviewDescriptor(makeMatch({ mediaKind: 'video', mimeType: 'video/mp4' }), OP_A, SESSION, 'v1', 2)
    expect(video.url).toBeNull()
    expect(video.reason).toContain('Видео')

    const regen = getExistingPreviewDescriptor(makeMatch(), OP_A, SESSION, 'v1', null)
    expect(regen.url).toBeNull()
    expect(regen.reason).toContain('пересоздаётся')
  })

  it('builds thumbnail URL for valid existing match including revision, recipe, session and thumbGen', () => {
    const desc = getExistingPreviewDescriptor(makeMatch(), OP_A, SESSION, 'v1', 7)
    expect(desc.url).toBe(`crow-media://thumb/sm/${ASSET_1}?rev=3&recipe=v1&session=${SESSION}&g=7`)
    expect(desc.reason).toBeNull()
  })
})

describe('race-safe preview slot state', () => {
  it('reports loading whenever slot state key does not match active key', () => {
    const loadedA: PreviewSlotState = { key: `${SESSION}:in:${OP_A}:h1`, status: 'loaded' }
    expect(readPreviewStatus(loadedA, loadedA.key)).toEqual({ status: 'loaded' })
    expect(readPreviewStatus(loadedA, `${SESSION}:in:${OP_B}:h1`)).toEqual({ status: 'loading' })
  })

  it('ignores late load/error events from previous items', () => {
    const keyA = `${SESSION}:in:${OP_A}:h1`
    const keyB = `${SESSION}:in:${OP_B}:h2`
    const initial: PreviewSlotState = { key: keyB, status: 'loading' }

    const afterStaleLoad = applyPreviewOutcome(initial, keyA, keyB, 'loaded')
    expect(afterStaleLoad).toBe(initial)
    expect(readPreviewStatus(afterStaleLoad, keyB)).toEqual({ status: 'loading' })

    const afterStaleError = applyPreviewOutcome(initial, keyA, keyB, 'error', 'old error')
    expect(afterStaleError).toBe(initial)

    const afterFreshLoad = applyPreviewOutcome(initial, keyB, keyB, 'loaded')
    expect(afterFreshLoad).toEqual({ key: keyB, status: 'loaded' })

    const afterFreshError = applyPreviewOutcome(afterFreshLoad, keyB, keyB, 'error', 'Файл недоступен')
    expect(afterFreshError).toEqual({ key: keyB, status: 'error', reason: 'Файл недоступен' })
  })
})

describe('action guides and queue labels', () => {
  it('ERR-080: name the source branch separately and promise only Inbox after target deletion', () => {
    const item = makeItem({ missingTarget: { sourceBranch: ['Album', 'Leaf'] } })
    const copy = getDuplicateActionGuides(item, item.matches[0]).find(g => g.action === 'copy')!
    expect(copy.description).toContain('Inbox')
    expect(copy.description).not.toContain('Album')
    const label = formatDuplicateQueueLabel(item, 0)
    expect(label).toContain('Album / Leaf')
    expect(label).toContain('Inbox')
  })

  it('describes consequences for skip, open, copy, and only includes add_source when sourceUrl exists', () => {
    const item = makeItem({ treePath: ['Album', 'A'] })
    const guides = getDuplicateActionGuides(item, item.matches[0])
    expect(guides.map(g => g.action)).toEqual(['skip', 'open', 'copy'])

    const copy = guides.find(g => g.action === 'copy')!
    expect(copy.description).toContain('Album / A')
    expect(copy.description).toContain('Файл, имя, папки, теги и заметки')
    expect(copy.description).toContain('без изменений')

    const withSource = makeItem({ sourceUrl: 'https://example.org/image.png' })
    const sourceGuides = getDuplicateActionGuides(withSource, withSource.matches[0])
    expect(sourceGuides.map(g => g.action)).toEqual(['skip', 'open', 'copy', 'add_source'])
    expect(sourceGuides.find(g => g.action === 'copy')!.description).toContain('Inbox')
  })

  it('adds disabledReason for open and add_source when no target or target is trashed/unavailable', () => {
    const item = makeItem({ sourceUrl: 'https://example.org/a.png' })
    const noTarget = getDuplicateActionGuides(item, undefined)
    expect(noTarget.find(g => g.action === 'open')!.disabledReason).toBeTruthy()
    expect(noTarget.find(g => g.action === 'add_source')!.disabledReason).toBeTruthy()
    expect(noTarget.find(g => g.action === 'copy')!.disabledReason).toBeUndefined()

    const trashed = getDuplicateActionGuides(item, makeMatch({ isTrashed: true, available: false }))
    expect(trashed.find(g => g.action === 'open')!.disabledReason).toContain('корзине')
  })

  it('distinguishes identical filenames in queue labels by treePath, sourceUrl, or short opId', () => {
    expect(formatDuplicateQueueLabel(makeItem({ treePath: ['Album', 'B'] }), 1)).toBe('2. same.png · Album / B')
    expect(formatDuplicateQueueLabel(makeItem({ sourceUrl: 'https://example.org/p.png' }), 0)).toBe('1. same.png · https://example.org/p.png')
    expect(formatDuplicateQueueLabel(makeItem({ opId: OP_B }), 2)).toBe(`3. same.png · ${OP_B.slice(0, 8)}`)
  })
})
