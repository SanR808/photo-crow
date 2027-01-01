import { describe, expect, it } from 'vitest'
import {
  CARD_DRAG_MIME,
  canAcceptCardDrop,
  isInternalCardDragTransfer,
  resolveCardDragIds,
  type CardDragPayload,
} from './card-drag'

function makeDomStringList(items: string[]): DOMStringList {
  return {
    length: items.length,
    item: (index: number) => items[index] ?? null,
    contains: (str: string) => items.includes(str),
    [Symbol.iterator]: function* () {
      yield* items
    },
  } as unknown as DOMStringList
}

function makeDrag(overrides: Partial<CardDragPayload> = {}): CardDragPayload {
  return {
    token: 'tok-1',
    vaultId: 'v-1',
    sessionId: 's-1',
    assetIds: ['a-1', 'a-2'],
    sourceCardId: 'a-1',
    ...overrides,
  }
}

function baseOpts(overrides: Partial<Parameters<typeof canAcceptCardDrop>[1]> = {}) {
  return {
    ready: true,
    readOnly: false,
    purging: false,
    scope: 'all' as const,
    vaultId: 'v-1',
    sessionId: 's-1',
    targetFolderId: 'f-1',
    validFolderIds: new Set(['f-1', 'f-2']),
    ...overrides,
  }
}

describe('C3 · card-drag pure helpers', () => {
  describe('resolveCardDragIds', () => {
    it('returns deduplicated selectedIds preserving order when anchor is omitted or null', () => {
      expect(resolveCardDragIds(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c'])
      expect(resolveCardDragIds(['b', 'a', 'b'], null)).toEqual(['b', 'a'])
      expect(resolveCardDragIds(['b', 'a', 'b'], undefined)).toEqual(['b', 'a'])
    })

    it('returns deduplicated selectedIds when anchor is inside selection', () => {
      expect(resolveCardDragIds(['c', 'a', 'c', 'b'], 'a')).toEqual(['c', 'a', 'b'])
    })

    it('returns only [anchorAssetId] when anchor is outside selection', () => {
      expect(resolveCardDragIds(['a', 'b'], 'x')).toEqual(['x'])
      expect(resolveCardDragIds([], 'x')).toEqual(['x'])
    })

    it('returns empty array when both selection and anchor are empty', () => {
      expect(resolveCardDragIds([])).toEqual([])
      expect(resolveCardDragIds([], null)).toEqual([])
    })
  })

  describe('isInternalCardDragTransfer', () => {
    it('accepts array containing CARD_DRAG_MIME without Files', () => {
      expect(isInternalCardDragTransfer([CARD_DRAG_MIME])).toBe(true)
      expect(isInternalCardDragTransfer(['text/plain', CARD_DRAG_MIME])).toBe(true)
    })

    it('accepts DOMStringList containing CARD_DRAG_MIME without Files', () => {
      expect(isInternalCardDragTransfer(makeDomStringList([CARD_DRAG_MIME]))).toBe(true)
      expect(isInternalCardDragTransfer(makeDomStringList(['text/uri-list', CARD_DRAG_MIME]))).toBe(true)
    })

    it('handles array-like objects without contains/includes', () => {
      const arrayLike = { length: 1, 0: CARD_DRAG_MIME } as unknown as readonly string[]
      expect(isInternalCardDragTransfer(arrayLike)).toBe(true)
    })

    it('rejects transfers containing Files or folder drag MIME even if CARD_DRAG_MIME is also present', () => {
      expect(isInternalCardDragTransfer(['Files'])).toBe(false)
      expect(isInternalCardDragTransfer([CARD_DRAG_MIME, 'Files'])).toBe(false)
      expect(isInternalCardDragTransfer(makeDomStringList([CARD_DRAG_MIME, 'Files']))).toBe(false)
      expect(isInternalCardDragTransfer([CARD_DRAG_MIME, 'application/x-photocrow-folder'])).toBe(false)
      expect(
        isInternalCardDragTransfer(makeDomStringList([CARD_DRAG_MIME, 'application/x-photocrow-folder'])),
      ).toBe(false)
    })

    it('rejects empty, null, undefined, and unrelated MIME types', () => {
      expect(isInternalCardDragTransfer([])).toBe(false)
      expect(isInternalCardDragTransfer(makeDomStringList([]))).toBe(false)
      expect(isInternalCardDragTransfer(['text/plain', 'text/uri-list'])).toBe(false)
      expect(isInternalCardDragTransfer(null)).toBe(false)
      expect(isInternalCardDragTransfer(undefined)).toBe(false)
    })
  })

  describe('canAcceptCardDrop', () => {
    it('accepts a valid internal dragover without token', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferTypes: [CARD_DRAG_MIME] }))).toBe(true)
    })

    it('accepts valid drop when token matches and requireTokenMatch is true', () => {
      expect(
        canAcceptCardDrop(
          makeDrag({ token: 'secret-token' }),
          baseOpts({
            transferTypes: makeDomStringList([CARD_DRAG_MIME]),
            transferToken: 'secret-token',
            requireTokenMatch: true,
          }),
        ),
      ).toBe(true)
    })

    it('rejects null drag or empty assetIds', () => {
      expect(canAcceptCardDrop(null, baseOpts())).toBe(false)
      expect(canAcceptCardDrop(makeDrag({ assetIds: [] }), baseOpts())).toBe(false)
    })

    it('rejects when not ready, readOnly, purging, or in trash scope', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ ready: false }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ readOnly: true }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ purging: true }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ scope: 'trash' }))).toBe(false)
    })

    it('rejects mismatched or missing vaultId / sessionId', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ vaultId: null }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ sessionId: null }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ vaultId: 'v-other' }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ sessionId: 's-other' }))).toBe(false)
    })

    it('rejects targetFolderId not in validFolderIds', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ targetFolderId: 'missing' }))).toBe(false)
    })

    it('rejects invalid transferTypes when provided (including null, Files, and hybrid folder drag)', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferTypes: ['Files'] }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferTypes: [CARD_DRAG_MIME, 'Files'] }))).toBe(false)
      expect(
        canAcceptCardDrop(makeDrag(), baseOpts({ transferTypes: [CARD_DRAG_MIME, 'application/x-photocrow-folder'] })),
      ).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferTypes: ['text/plain'] }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferTypes: null }))).toBe(false)
    })

    it('rejects mismatched token regardless of requireTokenMatch', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: 'wrong' }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: 'wrong', requireTokenMatch: true }))).toBe(false)
    })

    it('allows missing/empty token when requireTokenMatch is omitted/false, but rejects when true', () => {
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: undefined }))).toBe(true)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: null }))).toBe(true)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: '' }))).toBe(true)

      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: undefined, requireTokenMatch: true }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: null, requireTokenMatch: true }))).toBe(false)
      expect(canAcceptCardDrop(makeDrag(), baseOpts({ transferToken: '', requireTokenMatch: true }))).toBe(false)
    })
  })
})
