import { describe, expect, it } from 'vitest'
import { CARD_DRAG_MIME } from './card-drag'
import { FOLDER_DRAG_MIME } from './folder-drag'
import {
  canAcceptExternalDrop,
  isExternalFileDropTransfer,
  type CanAcceptExternalDropOptions,
} from './external-drop'

function fakeDOMStringList(values: string[]): DOMStringList {
  const list = {
    length: values.length,
    contains: (token: string) => values.includes(token),
    item: (index: number) => values[index] ?? null,
    [Symbol.iterator]: function* () {
      yield* values
    },
  }
  return list as unknown as DOMStringList
}

function baseOpts(
  overrides: Partial<CanAcceptExternalDropOptions> = {},
): CanAcceptExternalDropOptions {
  return {
    ready: true,
    readOnly: false,
    purging: false,
    importing: false,
    hasActiveDialog: false,
    viewing: false,
    activeCardDrag: false,
    activeFolderDrag: false,
    ...overrides,
  }
}

describe('C2 · external-drop transfer detection', () => {
  it('accepts plain arrays and DOMStringList containing Files', () => {
    expect(isExternalFileDropTransfer(['Files'])).toBe(true)
    expect(isExternalFileDropTransfer(['text/plain', 'Files'])).toBe(true)
    expect(isExternalFileDropTransfer(fakeDOMStringList(['Files']))).toBe(true)
    expect(isExternalFileDropTransfer(fakeDOMStringList(['text/uri-list', 'Files']))).toBe(true)
  })

  it('rejects missing, empty, or non-Files transfer types', () => {
    expect(isExternalFileDropTransfer(null)).toBe(false)
    expect(isExternalFileDropTransfer(undefined)).toBe(false)
    expect(isExternalFileDropTransfer([])).toBe(false)
    expect(isExternalFileDropTransfer(fakeDOMStringList([]))).toBe(false)
    expect(isExternalFileDropTransfer(['text/plain'])).toBe(false)
    expect(isExternalFileDropTransfer(['text/uri-list'])).toBe(false)
  })

  it('rejects internal card/folder drags and hybrid transfers', () => {
    expect(isExternalFileDropTransfer([CARD_DRAG_MIME])).toBe(false)
    expect(isExternalFileDropTransfer([FOLDER_DRAG_MIME])).toBe(false)
    expect(isExternalFileDropTransfer(['Files', CARD_DRAG_MIME])).toBe(false)
    expect(isExternalFileDropTransfer(['Files', FOLDER_DRAG_MIME])).toBe(false)
    expect(isExternalFileDropTransfer(['Files', CARD_DRAG_MIME, FOLDER_DRAG_MIME])).toBe(false)
    expect(isExternalFileDropTransfer(fakeDOMStringList(['Files', CARD_DRAG_MIME]))).toBe(false)
    expect(isExternalFileDropTransfer(fakeDOMStringList(['Files', FOLDER_DRAG_MIME]))).toBe(false)
    expect(
      isExternalFileDropTransfer(fakeDOMStringList(['Files', CARD_DRAG_MIME, FOLDER_DRAG_MIME])),
    ).toBe(false)
  })
})

describe('C2 · canAcceptExternalDrop', () => {
  it('allows drop when all guards are clear and transferTypes is omitted', () => {
    expect(canAcceptExternalDrop(baseOpts())).toBe(true)
  })

  it('validates transferTypes when provided (including null)', () => {
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: ['Files'] }))).toBe(true)
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: fakeDOMStringList(['Files']) }))).toBe(true)
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: null }))).toBe(false)
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: [] }))).toBe(false)
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: ['text/plain'] }))).toBe(false)
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: ['Files', CARD_DRAG_MIME] }))).toBe(false)
    expect(canAcceptExternalDrop(baseOpts({ transferTypes: ['Files', FOLDER_DRAG_MIME] }))).toBe(false)
  })

  it.each<[string, Partial<CanAcceptExternalDropOptions>]>([
    ['not ready', { ready: false }],
    ['readOnly', { readOnly: true }],
    ['purging', { purging: true }],
    ['importing', { importing: true }],
    ['hasActiveDialog', { hasActiveDialog: true }],
    ['viewing', { viewing: true }],
    ['activeCardDrag', { activeCardDrag: true }],
    ['activeFolderDrag', { activeFolderDrag: true }],
  ])('rejects drop when %s', (_label, override) => {
    expect(canAcceptExternalDrop(baseOpts({ ...override, transferTypes: ['Files'] }))).toBe(false)
    expect(canAcceptExternalDrop(baseOpts(override))).toBe(false)
  })
})
