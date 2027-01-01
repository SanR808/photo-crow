import { describe, expect, it } from 'vitest'
import type { FolderItem } from '@photo-crow/shared-types'
import { CARD_DRAG_MIME } from './card-drag'
import {
  FOLDER_DRAG_MIME,
  canAcceptFolderDrop,
  evaluateFolderDrop,
  getFolderDescendantIds,
  isInternalFolderDragTransfer,
  type CanAcceptFolderDropOptions,
  type FolderDragPayload,
} from './folder-drag'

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

function makeFolder(id: string, name: string, parentId: string | null = null): FolderItem {
  return {
    id,
    parentId,
    name,
    description: '',
    color: null,
    icon: null,
    sortOrder: 0,
    createdAt: 1,
    assetCount: 0,
  }
}

function makeFolders(): FolderItem[] {
  return [
    makeFolder('root-a', 'Проекты', null),
    makeFolder('child-a1', 'Клиент 1', 'root-a'),
    makeFolder('grand-a1', 'Рефы', 'child-a1'),
    makeFolder('great-a1', 'Цвета', 'grand-a1'),
    makeFolder('child-a2', 'Клиент 2', 'root-a'),
    makeFolder('root-b', 'Личное', null),
    makeFolder('child-b1', 'Вдохновение', 'root-b'),
  ]
}

function makeDrag(overrides: Partial<FolderDragPayload> = {}): FolderDragPayload {
  return {
    token: 'tok-f-1',
    vaultId: 'v-1',
    sessionId: 's-1',
    folderId: 'child-a1',
    currentParentId: 'root-a',
    ...overrides,
  }
}

function baseOpts(overrides: Partial<CanAcceptFolderDropOptions> = {}): CanAcceptFolderDropOptions {
  return {
    ready: true,
    readOnly: false,
    purging: false,
    vaultId: 'v-1',
    sessionId: 's-1',
    targetParentId: 'root-b',
    folders: makeFolders(),
    ...overrides,
  }
}

describe('C4 · folder-drag pure helpers', () => {
  describe('getFolderDescendantIds', () => {
    it('returns strict descendants across multiple levels', () => {
      const descendants = getFolderDescendantIds('root-a', makeFolders())
      expect(descendants).toEqual(new Set(['child-a1', 'grand-a1', 'great-a1', 'child-a2']))
      expect(descendants.has('root-a')).toBe(false)
      expect(descendants.has('root-b')).toBe(false)
    })

    it('returns empty set for leaf or missing folders', () => {
      const folders = makeFolders()
      expect(getFolderDescendantIds('great-a1', folders)).toEqual(new Set())
      expect(getFolderDescendantIds('missing', folders)).toEqual(new Set())
    })

    it('terminates safely on cyclic fixtures and excludes the folder itself', () => {
      const cyclic: FolderItem[] = [
        makeFolder('c-1', 'C1', 'c-3'),
        makeFolder('c-2', 'C2', 'c-1'),
        makeFolder('c-3', 'C3', 'c-2'),
        makeFolder('c-4', 'C4', 'c-2'),
      ]
      expect(getFolderDescendantIds('c-1', cyclic)).toEqual(new Set(['c-2', 'c-3', 'c-4']))
      expect(getFolderDescendantIds('c-1', cyclic).has('c-1')).toBe(false)
    })
  })

  describe('isInternalFolderDragTransfer', () => {
    it('accepts array and DOMStringList containing only FOLDER_DRAG_MIME (plus harmless types)', () => {
      expect(isInternalFolderDragTransfer([FOLDER_DRAG_MIME])).toBe(true)
      expect(isInternalFolderDragTransfer(['text/plain', FOLDER_DRAG_MIME])).toBe(true)
      expect(isInternalFolderDragTransfer(makeDomStringList([FOLDER_DRAG_MIME]))).toBe(true)
    })

    it('handles array-like objects without contains/includes', () => {
      const arrayLike = { length: 1, 0: FOLDER_DRAG_MIME } as unknown as readonly string[]
      expect(isInternalFolderDragTransfer(arrayLike)).toBe(true)
    })

    it('rejects Files, CARD_DRAG_MIME, and hybrid transfers', () => {
      expect(isInternalFolderDragTransfer(['Files'])).toBe(false)
      expect(isInternalFolderDragTransfer([FOLDER_DRAG_MIME, 'Files'])).toBe(false)
      expect(isInternalFolderDragTransfer(makeDomStringList([FOLDER_DRAG_MIME, 'Files']))).toBe(false)
      expect(isInternalFolderDragTransfer([CARD_DRAG_MIME])).toBe(false)
      expect(isInternalFolderDragTransfer([FOLDER_DRAG_MIME, CARD_DRAG_MIME])).toBe(false)
      expect(isInternalFolderDragTransfer(makeDomStringList([FOLDER_DRAG_MIME, CARD_DRAG_MIME]))).toBe(false)
      expect(isInternalFolderDragTransfer([FOLDER_DRAG_MIME, CARD_DRAG_MIME, 'Files'])).toBe(false)
    })

    it('rejects empty, null, undefined, and unrelated MIME types', () => {
      expect(isInternalFolderDragTransfer([])).toBe(false)
      expect(isInternalFolderDragTransfer(makeDomStringList([]))).toBe(false)
      expect(isInternalFolderDragTransfer(['text/plain'])).toBe(false)
      expect(isInternalFolderDragTransfer(null)).toBe(false)
      expect(isInternalFolderDragTransfer(undefined)).toBe(false)
    })
  })

  describe('evaluateFolderDrop & canAcceptFolderDrop', () => {
    it('allows moving a folder to a sibling or another branch', () => {
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'child-a1', currentParentId: 'root-a' }),
          baseOpts({ targetParentId: 'child-a2', transferTypes: [FOLDER_DRAG_MIME] }),
        ),
      ).toEqual({ allowed: true })
      expect(
        canAcceptFolderDrop(
          makeDrag({ folderId: 'child-a1', currentParentId: 'root-a' }),
          baseOpts({ targetParentId: 'child-b1', transferTypes: makeDomStringList([FOLDER_DRAG_MIME]) }),
        ),
      ).toBe(true)
    })

    it('allows moving a nested folder to root', () => {
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'child-a1', currentParentId: 'root-a' }),
          baseOpts({ targetParentId: null, transferToken: 'tok-f-1', requireTokenMatch: true }),
        ),
      ).toEqual({ allowed: true })
    })

    it('rejects inactive (null) drag', () => {
      expect(evaluateFolderDrop(null, baseOpts())).toEqual({ allowed: false, reason: 'inactive' })
      expect(canAcceptFolderDrop(null, baseOpts())).toBe(false)
    })

    it('rejects when not ready, readOnly, or purging', () => {
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ ready: false }))).toEqual({ allowed: false, reason: 'readonly' })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ readOnly: true }))).toEqual({ allowed: false, reason: 'readonly' })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ purging: true }))).toEqual({ allowed: false, reason: 'readonly' })
    })

    it('rejects missing or mismatched vaultId / sessionId', () => {
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ vaultId: null }))).toEqual({ allowed: false, reason: 'session_mismatch' })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ sessionId: null }))).toEqual({ allowed: false, reason: 'session_mismatch' })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ vaultId: 'v-2' }))).toEqual({ allowed: false, reason: 'session_mismatch' })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ sessionId: 's-2' }))).toEqual({ allowed: false, reason: 'session_mismatch' })
    })

    it('rejects invalid transferTypes', () => {
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferTypes: ['Files'] }))).toEqual({
        allowed: false,
        reason: 'invalid_transfer',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferTypes: [FOLDER_DRAG_MIME, 'Files'] }))).toEqual({
        allowed: false,
        reason: 'invalid_transfer',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferTypes: [FOLDER_DRAG_MIME, CARD_DRAG_MIME] }))).toEqual({
        allowed: false,
        reason: 'invalid_transfer',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferTypes: null }))).toEqual({
        allowed: false,
        reason: 'invalid_transfer',
      })
    })

    it('enforces token matching rules', () => {
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: 'wrong' }))).toEqual({
        allowed: false,
        reason: 'token_mismatch',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: 'wrong', requireTokenMatch: true }))).toEqual({
        allowed: false,
        reason: 'token_mismatch',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: '', requireTokenMatch: true }))).toEqual({
        allowed: false,
        reason: 'token_mismatch',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: null, requireTokenMatch: true }))).toEqual({
        allowed: false,
        reason: 'token_mismatch',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: undefined, requireTokenMatch: true }))).toEqual({
        allowed: false,
        reason: 'token_mismatch',
      })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: undefined }))).toEqual({ allowed: true })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: null }))).toEqual({ allowed: true })
      expect(evaluateFolderDrop(makeDrag(), baseOpts({ transferToken: '' }))).toEqual({ allowed: true })
    })

    it('rejects self, direct child, and deep grandchild targets', () => {
      expect(evaluateFolderDrop(makeDrag({ folderId: 'root-a', currentParentId: null }), baseOpts({ targetParentId: 'root-a' }))).toEqual({
        allowed: false,
        reason: 'self',
      })
      expect(evaluateFolderDrop(makeDrag({ folderId: 'root-a', currentParentId: null }), baseOpts({ targetParentId: 'child-a1' }))).toEqual({
        allowed: false,
        reason: 'descendant',
      })
      expect(evaluateFolderDrop(makeDrag({ folderId: 'root-a', currentParentId: null }), baseOpts({ targetParentId: 'great-a1' }))).toEqual({
        allowed: false,
        reason: 'descendant',
      })
    })

    it('rejects descendant via cyclic fixture without hanging', () => {
      const cyclic: FolderItem[] = [
        makeFolder('c-1', 'C1', 'c-3'),
        makeFolder('c-2', 'C2', 'c-1'),
        makeFolder('c-3', 'C3', 'c-2'),
        makeFolder('other', 'Other', null),
      ]
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'c-1', currentParentId: 'c-3' }),
          baseOpts({ folders: cyclic, targetParentId: 'c-2' }),
        ),
      ).toEqual({ allowed: false, reason: 'descendant' })
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'c-1', currentParentId: 'c-3' }),
          baseOpts({ folders: cyclic, targetParentId: 'other' }),
        ),
      ).toEqual({ allowed: true })
    })

    it('rejects same parent including root -> root and uses live folder parentId', () => {
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'child-a1', currentParentId: 'root-a' }),
          baseOpts({ targetParentId: 'root-a' }),
        ),
      ).toEqual({ allowed: false, reason: 'same_parent' })
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'root-a', currentParentId: null }),
          baseOpts({ targetParentId: null }),
        ),
      ).toEqual({ allowed: false, reason: 'same_parent' })
      // Live parent differs from stale payload currentParentId
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'child-a1', currentParentId: 'root-b' }),
          baseOpts({ targetParentId: 'root-a' }),
        ),
      ).toEqual({ allowed: false, reason: 'same_parent' })
    })

    it('rejects missing source or missing target', () => {
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'deleted-src' }),
          baseOpts({ targetParentId: 'root-b' }),
        ),
      ).toEqual({ allowed: false, reason: 'source_missing' })
      expect(
        evaluateFolderDrop(
          makeDrag({ folderId: 'child-a1' }),
          baseOpts({ targetParentId: 'deleted-target' }),
        ),
      ).toEqual({ allowed: false, reason: 'target_missing' })
    })
  })
})
