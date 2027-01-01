import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  ALLOWED_EXTERNAL_URLS,
  assertNoArgs,
  assertStatusRequest,
  clipChannels,
  parseOpenExternalLinkArgs,
  parseAddAssetSourceArgs,
  parseAddTagByNameArgs,
  parseCreateFolderArgs,
  parseCreateSnapshotArgs,
  parseCreateSmartArgs,
  parseRenameSmartArgs,
  parseCreateTagGroupArgs,
  parseRenameTagGroupArgs,
  parseSetTagGroupArgs,
  parseCreateTagArgs,
  parseDragArgs,
  parseGroupedUuidArrayArgs,
  parseImportDropArgs,
  parseListAssetsArgs,
  parseMoveFolderArgs,
  parseOptionalLimitArgs,
  parseOptionalUuidArrayArgs,
  parsePrioritizeArgs,
  parseViewHistoryArgs,
  parseQueryAssetsArgs,
  parseHexArgs,
  parseCompactViewerArgs,
  parsePreferencesPatchArgs,
  parseVideoProxyArgs, parseVideoFrameArgs, parseExactArgs, parseRuleArgs,
  parseConfirmMergeArgs, parsePreviewMergeArgs, parseCancelMergeArgs,
  parseSimilarPageArgs, parseCancelSimilarArgs, parseInspectSimilarArgs,
  parsePaletteArgs,
  parsePixelArgs,
  parseReconcileArgs,
  parseRenameFolderArgs,
  parseRenameTagArgs,
  parseResolveConflictArgs,
  parseResolvePurgeAttentionArgs,
  parseRestoreSnapshotArgs,
  parseRunMaintenanceArgs,
  parseSetAssetsFolderArgs,
  parseSetAssetsRatingArgs,
  parseAppendAssetNotesArgs,
  parseSetAssetsReviewedArgs,
  parseSetAssetsTagArgs,
  parseSingleIdArgs,
  parseSnapshotRefArgs,
  parseUpdateAssetMetaArgs,
  parseUpdateAssetSourceArgs,
  parseUuidArrayArgs,
  uiURL,
} from './ipc'

describe('crow IPC guards', () => {
  it('T1 · validates the session, action and shuffle cursor and refuses injected view lists', () => {
    const id = '12345678-0000-4000-8000-000000000001'
    expect(parseViewHistoryArgs([id, 'record', id])).toEqual({ sessionId: id, action: 'record', assetId: id })
    for (const bad of [[id, 'record'], [id, 'record', 'path'], [id, 'clear', id], [id, 'load'], ['', 'status']]) {
      expect(() => parseViewHistoryArgs(bad)).toThrow()
    }
    const cursor = { sort: 'added_desc', docid: 1, seed: 0, shuffleKey: 0xffffffff }
    const query = { scope: 'all', discovery: { kind: 'random', seed: 0 } }
    expect(parseQueryAssetsArgs([query, cursor]).cursor).toEqual(cursor)
    expect(() => parseQueryAssetsArgs([query, { ...cursor, seed: 1 }])).toThrow()
    for (const discovery of [{ kind: 'old', sessionId: id, before: 0, recentIds: [] },
      { kind: 'old', before: 0 }, { kind: 'random', seed: -1 }, { kind: 'random', seed: 2 ** 32 }]) {
      expect(() => parseQueryAssetsArgs([{ scope: 'all', discovery }])).toThrow()
    }
  })
  const sender = { mainFrame: { url: uiURL }, isDestroyed: () => false }
  const valid = { sender, senderFrame: sender.mainFrame }

  it('G2.3 permits only a single boolean, never native window options', () => {
    for (const value of [true, false]) expect(parseCompactViewerArgs([value])).toBe(value)
    for (const args of [[], [1], ['false'], [null], [{ alwaysOnTop: true }], [true, { x: 50 }]]) {
      expect(() => parseCompactViewerArgs(args)).toThrow()
    }
  })

  it('H2 accepts explicit bounded ID sets only, confirmation cannot carry new choices', () => {
    const session = randomUUID(), token = randomUUID(), id = randomUUID()
    const choice = { comparisonId: randomUUID(), primaryId: randomUUID(), sourceIds: [id],
      tagIds: [], folderIds: [], appendNotes: false, useRating: false }
    expect(parsePreviewMergeArgs([session, choice])).toEqual([session, choice])
    for (const patch of [{ sourceIds: [] }, { sourceIds: [id, id] }, { useRating: 1 }, { delete: true },
      { appendNotes: undefined }, { folderIds: ['path'] }, { tagIds: Array.from({ length: 500 }, () => randomUUID()) }]) {
      expect(() => parsePreviewMergeArgs([session, { ...choice, ...patch }])).toThrow()
    }
    for (const parse of [parseConfirmMergeArgs, parseCancelMergeArgs]) {
      expect(parse([session, token])).toEqual([session, token])
      for (const args of [[session, token, choice], [session], [session, {}], ['path', token]]) {
        expect(() => parse(args)).toThrow()
      }
    }
  })

  it('H1 limits thresholds, cursors and distinct, revision-bound pairs', () => {
    const session = randomUUID(), cursor = randomUUID()
    const left = { id: randomUUID(), contentRev: 1 }, right = { ...left, id: randomUUID() }
    const pair = { left, right, distance: 8 }
    expect(parseInspectSimilarArgs([session, pair])).toEqual([session, pair])
    expect(parseSimilarPageArgs([session, 0, null])).toEqual([session, 0, null])
    expect(parseCancelSimilarArgs([session, cursor])).toEqual([session, cursor])
    for (const bad of [-1, 10, NaN, 1.5, '8']) {
      expect(() => parseSimilarPageArgs([session, bad, cursor])).toThrow()
      expect(() => parseInspectSimilarArgs([session, { ...pair, distance: bad }])).toThrow()
    }
    for (const bad of [{ right: left }, { right: { ...right, contentRev: 0 } }, { delete: true }]) {
      expect(() => parseInspectSimilarArgs([session, { ...pair, ...bad }])).toThrow()
    }
    expect(() => parseSimilarPageArgs([session, 8, 'path'])).toThrow()
    expect(() => parseCancelSimilarArgs([session, cursor, true])).toThrow()
  })

  it('G1 validates the session, revision, normalized pixel, clipboard and exact color shape', () => {
    const session = randomUUID(), id = randomUUID()
    const key = [session, id, 3]
    expect(parsePaletteArgs(key)).toEqual({ session, id, rev: 3 })
    expect(parsePixelArgs([...key, 0, 0.999])).toEqual({ session, id, rev: 3, x: 0, y: 0.999 })
    expect(parseHexArgs(['#1a2b3c'])).toBe('#1A2B3C')
    for (const args of [[session, id, 0], ['path', id, 1], [session, {}, 1], [...key, 2]]) {
      expect(() => parsePaletteArgs(args)).toThrow('IPC_INVALID_ARGS')
    }
    for (const n of [-1, 1, NaN, Infinity, '0', null]) {
      expect(() => parsePixelArgs([...key, n, 0])).toThrow()
      expect(() => parsePixelArgs([...key, 0, n])).toThrow()
    }
    for (const args of [['#ABCDEF', ''], ['#12345Z'], ['#123'], [2], ['#ffffffff']]) {
      expect(() => parseHexArgs(args)).toThrow()
    }
    const color = { hex: '#AB00CD', tolerance: 0.05 }
    expect(parseQueryAssetsArgs([{ scope: 'all', color }]).query.color).toEqual(color)
    for (const bad of [null, '#abc', { ...color, tolerance: NaN }, { ...color, tolerance: 0.4 }, { ...color, path: '/' }]) {
      expect(() => parseQueryAssetsArgs([{ scope: 'all', color: bad }])).toThrow()
    }
  })

  it('accepts the expected top-level document', () => {
    expect(() => assertStatusRequest(sender, valid, [])).not.toThrow()
  })

  it('rejects an unknown WebContents even with the correct URL', () => {
    const other = { ...sender, mainFrame: { url: uiURL } }
    expect(() => assertStatusRequest(sender, {
      sender: other, senderFrame: other.mainFrame,
    }, [])).toThrow('IPC_DENIED')
  })

  it('rejects subframes, detached frames and unexpected arguments', () => {
    for (const senderFrame of [{ url: uiURL }, null]) {
      expect(() => assertStatusRequest(sender, { sender, senderFrame }, [])).toThrow('IPC_DENIED')
    }
    expect(() => assertStatusRequest(sender, valid, ['../outside'])).toThrow('IPC_DENIED')
  })

  it('defines openExtensionFolder channel and rejects extra args', () => {
    expect(clipChannels.openExtensionFolder).toBe('crow:open-extension-folder')
    expect(() => assertNoArgs(sender, valid, [])).not.toThrow()
    expect(() => assertNoArgs(sender, valid, ['../outside'])).toThrow('IPC_DENIED')
  })

  it('rejects destroyed and navigated views', () => {
    for (const view of [
      { ...sender, isDestroyed: () => true },
      { ...sender, mainFrame: { url: uiURL + '.other' } },
    ]) {
      expect(() => assertStatusRequest(view, {
        sender: view, senderFrame: view.mainFrame,
      }, [])).toThrow('IPC_DENIED')
    }
  })

  it('validates listAssets cursor and limit strictly', () => {
    expect(parseListAssetsArgs([])).toEqual({ cursor: null, limit: 100 })
    expect(parseListAssetsArgs([{ addedAt: 1000, docid: 5 }, 50])).toEqual({
      cursor: { addedAt: 1000, docid: 5 }, limit: 50,
    })
    expect(() => parseListAssetsArgs([null, 0])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseListAssetsArgs([null, 501])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseListAssetsArgs([{ addedAt: 1, docid: 1, extra: true }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseListAssetsArgs([{ addedAt: -1, docid: 1 }])).toThrow('IPC_INVALID_ARGS')
  })

  it('validates prioritizeThumbnails args strictly', () => {
    const id = randomUUID()
    expect(parsePrioritizeArgs([[id], 'sm'])).toEqual({ assetIds: [id], size: 'sm' })
    expect(parsePrioritizeArgs([[], 'md'])).toEqual({ assetIds: [], size: 'md' })
    expect(() => parsePrioritizeArgs([['../bad'], 'sm'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parsePrioritizeArgs([[id], 'lg'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parsePrioritizeArgs([[id]])).toThrow('IPC_INVALID_ARGS')
  })

  it('allows only bounded, unique, revision-bound Drag-Out items and an empty reset', () => {
    const item = { id: randomUUID(), contentRev: 1 }
    expect(parseDragArgs([[item]])).toEqual([item])
    expect(parseDragArgs([[]])).toEqual([])
    for (const args of [
      [], [item], [[item], 0], [[item, item]], [[{ ...item, file: 'C:/other.png' }]],
      [[{ id: '../file', contentRev: 1 }]], [[{ id: item.id }]], [[{ ...item, contentRev: 0 }]],
      [[{ ...item, contentRev: 1.5 }]], [Array.from({ length: 501 }, () => ({ id: randomUUID(), contentRev: 1 }))],
    ]) expect(() => parseDragArgs(args)).toThrow('IPC_INVALID_ARGS')
  })

  it('validates queryAssets args, enums, folderId coupling, cursors and limits', () => {
    const folderId = randomUUID()
    const tagId = randomUUID()
    expect(parseQueryAssetsArgs([{ scope: 'all' }])).toEqual({
      query: { scope: 'all' },
      cursor: null,
      limit: 100,
    })
    expect(parseQueryAssetsArgs([
      {
        scope: 'folder',
        folderId: folderId.toUpperCase(),
        includeSubfolders: true,
        tagIds: [tagId],
        ratingFilter: '3+',
        mediaKind: 'image',
        search: 'crow',
        sort: 'relevance',
      },
      { sort: 'relevance', docid: 42, addedAt: 1234, rating: 4, fileName: 'a.jpg', tier: 1, score: -1.5 },
      25,
    ])).toEqual({
      query: {
        scope: 'folder',
        folderId: folderId.toUpperCase(),
        includeSubfolders: true,
        tagIds: [tagId],
        ratingFilter: '3+',
        mediaKind: 'image',
        search: 'crow',
        sort: 'relevance',
      },
      cursor: { sort: 'relevance', docid: 42, addedAt: 1234, rating: 4, fileName: 'a.jpg', tier: 1, score: -1.5 },
      limit: 25,
    })
    expect(parseQueryAssetsArgs([{ scope: 'inbox', folderId: null, mediaKind: null }, undefined, 10])).toEqual({
      query: { scope: 'inbox', folderId: null, mediaKind: null },
      cursor: null,
      limit: 10,
    })

    // Bad arg counts and shapes
    expect(() => parseQueryAssetsArgs([])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, null, 10, 'extra'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([[]])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', extra: 1 }])).toThrow('IPC_INVALID_ARGS')

    // v0.0.4 scopes: trash & batch
    const batchId = randomUUID()
    expect(parseQueryAssetsArgs([{ scope: 'trash' }])).toEqual({
      query: { scope: 'trash' },
      cursor: null,
      limit: 100,
    })
    expect(parseQueryAssetsArgs([{ scope: 'batch', batchId }])).toEqual({
      query: { scope: 'batch', batchId },
      cursor: null,
      limit: 100,
    })
    expect(() => parseQueryAssetsArgs([{ scope: 'batch' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'batch', batchId: null }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'batch', batchId: 'bad-id' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', batchId }])).toThrow('IPC_INVALID_ARGS')

    // Invalid enums
    expect(() => parseQueryAssetsArgs([{ scope: 'archive' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', sort: 'size_desc' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', ratingFilter: '6+' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', mediaKind: 'archive' }])).toThrow('IPC_INVALID_ARGS')

    // folder scope coupling
    expect(() => parseQueryAssetsArgs([{ scope: 'folder' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'folder', folderId: null }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'folder', folderId: 'not-a-uuid' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', folderId }])).toThrow('IPC_INVALID_ARGS')

    // search length & tagIds limits
    expect(() => parseQueryAssetsArgs([{ scope: 'all', search: 'x'.repeat(201) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', tagIds: ['bad'] }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all', tagIds: Array.from({ length: 501 }, () => randomUUID()) }])).toThrow('IPC_INVALID_ARGS')

    // Bad cursors and limits
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'added_desc', docid: 0 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'bogus', docid: 1 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'added_desc', docid: 1, extra: true }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'added_desc', docid: 1, addedAt: -1 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'rating_desc', docid: 1, rating: 6 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'relevance', docid: 1, score: Number.NaN }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, { sort: 'relevance', docid: 1, tier: -1 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, [], 10])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, null, 0])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseQueryAssetsArgs([{ scope: 'all' }, null, 501])).toThrow('IPC_INVALID_ARGS')
  })

  it('validates single ID, asset metadata, ratings and reviewed flags', () => {
    const id = randomUUID()
    const tooManyIds = Array.from({ length: 501 }, () => randomUUID())

    expect(parseSingleIdArgs([id])).toBe(id)
    expect(() => parseSingleIdArgs(['not-a-uuid'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseSingleIdArgs([id, 'extra'])).toThrow('IPC_INVALID_ARGS')

    expect(parseUpdateAssetMetaArgs([id, { title: 'T', author: 'A', notes: 'N', rating: 5 }])).toEqual({
      assetId: id,
      patch: { title: 'T', author: 'A', notes: 'N', rating: 5 },
    })
    expect(() => parseUpdateAssetMetaArgs([id, { title: 'T', extra: true }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetMetaArgs([id, { title: 'x'.repeat(501) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetMetaArgs([id, { author: 'x'.repeat(301) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetMetaArgs([id, { notes: 'x'.repeat(50001) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetMetaArgs([id, { rating: 6 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetMetaArgs([id, { rating: -1 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetMetaArgs([id, { rating: 1.5 }])).toThrow('IPC_INVALID_ARGS')

    expect(parseSetAssetsRatingArgs([[id], 0])).toEqual({ assetIds: [id], rating: 0 })
    expect(parseAppendAssetNotesArgs([[id], 'текст', id])).toEqual({ assetIds:[id], text:'текст', undoGroupId:id })
    for (const args of [[tooManyIds, 'text'], [[], 'text'], [[id], '   '], [[id], 'x'.repeat(1001)],
      [[id], 123], [[id], 't', 'bad'], [[id], '\0'], [[id], 't', id, 1]]) {
      expect(() => parseAppendAssetNotesArgs(args)).toThrow('IPC_INVALID_ARGS')
    }
    expect(() => parseSetAssetsRatingArgs([tooManyIds, 3])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseSetAssetsRatingArgs([[id], 6])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseSetAssetsRatingArgs([[id], -1])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseSetAssetsRatingArgs([[id], 1.5])).toThrow('IPC_INVALID_ARGS')

    expect(parseSetAssetsReviewedArgs([[id], true])).toEqual({ assetIds: [id], reviewed: true })
    expect(() => parseSetAssetsReviewedArgs([[id], 'yes'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseSetAssetsReviewedArgs([tooManyIds, false])).toThrow('IPC_INVALID_ARGS')
  })

  it('validates source URLs strictly and rejects dangerous schemes', () => {
    const id = randomUUID()
    expect(parseAddAssetSourceArgs([id, { url: 'https://example.com/art', author: 'Bob', kind: 'web', isPrimary: true }])).toEqual({
      assetId: id,
      input: { url: 'https://example.com/art', author: 'Bob', kind: 'web', isPrimary: true },
    })
    expect(parseUpdateAssetSourceArgs([id, { url: 'http://example.org/p' }])).toEqual({
      sourceId: id,
      patch: { url: 'http://example.org/p' },
    })
    expect(() => parseAddAssetSourceArgs([id, { url: 'javascript:alert(1)' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddAssetSourceArgs([id, { url: 'file:///C:/secret.txt' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddAssetSourceArgs([id, { url: 'data:text/html,hi' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddAssetSourceArgs([id, { url: 'https://' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddAssetSourceArgs([id, { url: 'https://example.com/' + 'a'.repeat(2048) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddAssetSourceArgs([id, { url: 'https://example.com', kind: 'k'.repeat(41) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddAssetSourceArgs([id, { url: 'https://example.com', extra: 1 }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetSourceArgs([id, { url: 'javascript:void(0)' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUpdateAssetSourceArgs([id, { extra: true }])).toThrow('IPC_INVALID_ARGS')
  })

  it('validates folder and tag IPC parsers strictly', () => {
    const id = randomUUID()
    const folderId = randomUUID()
    const tagId = randomUUID()

    expect(parseCreateFolderArgs([{ name: 'Refs', parentId: null }])).toEqual({ name: 'Refs', parentId: null })
    expect(parseCreateFolderArgs([{ name: 'Sub', parentId: folderId }])).toEqual({ name: 'Sub', parentId: folderId })
    expect(() => parseCreateFolderArgs([{ name: 'x'.repeat(121) }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseCreateFolderArgs([{ name: 'Ok', extra: true }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseCreateFolderArgs([{ name: 'Ok', parentId: 'bad' }])).toThrow('IPC_INVALID_ARGS')

    expect(parseRenameFolderArgs([folderId, 'New'])).toEqual({ folderId, name: 'New' })
    expect(() => parseRenameFolderArgs([folderId, 'x'.repeat(121)])).toThrow('IPC_INVALID_ARGS')

    expect(parseMoveFolderArgs([folderId, null])).toEqual({ folderId, newParentId: null })
    expect(parseMoveFolderArgs([folderId, id])).toEqual({ folderId, newParentId: id })
    expect(() => parseMoveFolderArgs([folderId, 'bad'])).toThrow('IPC_INVALID_ARGS')

    expect(parseSetAssetsFolderArgs([[id], folderId, true])).toEqual({ assetIds: [id], folderId, assign: true })
    expect(() => parseSetAssetsFolderArgs([[id], folderId, 1])).toThrow('IPC_INVALID_ARGS')

    expect(parseCreateTagArgs(['sunset'])).toBe('sunset')
    expect(() => parseCreateTagArgs(['x'.repeat(101)])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseCreateTagArgs(['a', 'b'])).toThrow('IPC_INVALID_ARGS')

    expect(parseRenameTagArgs([tagId, 'dusk'])).toEqual({ tagId, name: 'dusk' })
    expect(() => parseRenameTagArgs(['bad', 'dusk'])).toThrow('IPC_INVALID_ARGS')

    expect(parseSetAssetsTagArgs([[id], tagId, false])).toEqual({ assetIds: [id], tagId, assign: false })
    expect(() => parseSetAssetsTagArgs([[id], tagId, 'false'])).toThrow('IPC_INVALID_ARGS')

    expect(parseAddTagByNameArgs([[id], 'portrait'])).toEqual({ assetIds: [id], name: 'portrait' })
    expect(() => parseAddTagByNameArgs([[id], 'x'.repeat(101)])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseAddTagByNameArgs([['bad'], 'portrait'])).toThrow('IPC_INVALID_ARGS')
  })

  it('validates v0.0.4 reconcile, conflict resolution and path traversal guards strictly', () => {
    const conflictId = randomUUID()
    const assetId = randomUUID()

    expect(parseReconcileArgs(['quick'])).toBe('quick')
    expect(parseReconcileArgs(['full'])).toBe('full')
    expect(() => parseReconcileArgs(['deep'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseReconcileArgs(['quick', 'extra'])).toThrow('IPC_INVALID_ARGS')

    expect(parseResolveConflictArgs([conflictId, { action: 'rebind', assetId, relPath: '2026/05/a.png' }])).toEqual({
      conflictId,
      resolution: { action: 'rebind', assetId, relPath: '2026/05/a.png' },
    })
    expect(parseResolveConflictArgs([conflictId, { action: 'adopt_separate', relPath: '2026/05/b.jpg' }])).toEqual({
      conflictId,
      resolution: { action: 'adopt_separate', relPath: '2026/05/b.jpg' },
    })
    expect(parseResolveConflictArgs([conflictId, { action: 'new_version', assetId, relPath: 'a.webp' }])).toEqual({
      conflictId,
      resolution: { action: 'new_version', assetId, relPath: 'a.webp' },
    })
    expect(parseResolveConflictArgs([conflictId, { action: 'separate_asset', assetId, relPath: 'a.webp' }])).toEqual({
      conflictId,
      resolution: { action: 'separate_asset', assetId, relPath: 'a.webp' },
    })
    expect(parseResolveConflictArgs([conflictId, { action: 'adopt_file', relPath: 'dir/c.png' }])).toEqual({
      conflictId,
      resolution: { action: 'adopt_file', relPath: 'dir/c.png' },
    })
    expect(parseResolveConflictArgs([conflictId, { action: 'detach_and_adopt', relPath: 'dir/c.png' }])).toEqual({
      conflictId,
      resolution: { action: 'detach_and_adopt', relPath: 'dir/c.png' },
    })
    expect(parseResolveConflictArgs([conflictId, { action: 'dismiss' }])).toEqual({
      conflictId,
      resolution: { action: 'dismiss' },
    })

    // Reject dangerous relPaths, unknown actions, extra keys, and non-UUID IDs
    for (const badPath of [
      '',
      '../secret.png',
      'a/../b.png',
      'a/./b.png',
      'a//b.png',
      '/etc/passwd',
      'C:/Users/me/photo.png',
      'C:\\Windows\\win.ini',
      'a\\b.png',
      'a\0b.png',
      '.photocrow/library.db',
      '.PhotoCrow/pending-trash/x/y.png',
      'x'.repeat(1025),
    ]) {
      expect(() => parseResolveConflictArgs([conflictId, { action: 'adopt_file', relPath: badPath }])).toThrow('IPC_INVALID_ARGS')
    }
    expect(() => parseResolveConflictArgs([conflictId, { action: 'dismiss', extra: true }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseResolveConflictArgs([conflictId, { action: 'rebind', relPath: 'a.png' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseResolveConflictArgs([conflictId, { action: 'unknown' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseResolveConflictArgs([conflictId, { action: '__proto__' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseResolveConflictArgs(['not-a-uuid', { action: 'dismiss' }])).toThrow('IPC_INVALID_ARGS')
  })

  it('validates v0.0.4 trash, purge, history, snapshot and maintenance parsers strictly', () => {
    const id = randomUUID()
    const validSnap = 'snapshot-2026-12-20T12-30-45-123Z-manual-deadbeef.db'
    const validDaily = 'snapshot-2026-12-20T00-00-00-000Z-daily-0123abcd.db'
    const validPre = 'snapshot-2026-12-20T00-00-00-000Z-pre-migration-abcdef01.db'

    expect(parseUuidArrayArgs([[id]])).toEqual([id])
    expect(() => parseUuidArrayArgs([['../bad']])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseUuidArrayArgs([])).toThrow('IPC_INVALID_ARGS')

    expect(parseOptionalUuidArrayArgs([])).toBeUndefined()
    expect(parseOptionalUuidArrayArgs([undefined])).toBeUndefined()
    expect(parseOptionalUuidArrayArgs([[id]])).toEqual([id])
    expect(() => parseOptionalUuidArrayArgs([[id], 'extra'])).toThrow('IPC_INVALID_ARGS')

    expect(parseOptionalLimitArgs([])).toBeUndefined()
    expect(parseOptionalLimitArgs([undefined])).toBeUndefined()
    expect(parseOptionalLimitArgs([50])).toBe(50)
    expect(() => parseOptionalLimitArgs([0])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseOptionalLimitArgs([501])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseOptionalLimitArgs([1.5])).toThrow('IPC_INVALID_ARGS')

    for (const action of ['delete_card', 'keep_missing', 'return_file', 'retry_dispatch', 'cancel_replaced']) {
      expect(parseResolvePurgeAttentionArgs([id, action])).toEqual({ opId: id, action })
    }
    expect(() => parseResolvePurgeAttentionArgs([id, 'rm_rf'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseResolvePurgeAttentionArgs(['bad', 'delete_card'])).toThrow('IPC_INVALID_ARGS')

    expect(parseCreateSnapshotArgs([])).toBeUndefined()
    expect(parseCreateSnapshotArgs([undefined])).toBeUndefined()
    expect(parseCreateSnapshotArgs(['manual'])).toBe('manual')
    expect(parseCreateSnapshotArgs(['daily'])).toBe('daily')
    expect(parseCreateSnapshotArgs(['pre-migration'])).toBe('pre-migration')
    expect(() => parseCreateSnapshotArgs(['auto'])).toThrow('IPC_INVALID_ARGS')

    expect(parseRunMaintenanceArgs([{}])).toEqual({})
    expect(parseRunMaintenanceArgs([{ rebuildFts: true, vacuum: false }])).toEqual({ rebuildFts: true, vacuum: false })
    expect(() => parseRunMaintenanceArgs([{ rebuildFts: 'yes' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseRunMaintenanceArgs([{ vacuum: true, extra: 1 }])).toThrow('IPC_INVALID_ARGS')

    expect(parseSnapshotRefArgs([id, validSnap])).toEqual({ vaultEntryId: id, snapshotFileName: validSnap })
    expect(parseSnapshotRefArgs([id, validDaily])).toEqual({ vaultEntryId: id, snapshotFileName: validDaily })
    expect(parseSnapshotRefArgs([id, validPre])).toEqual({ vaultEntryId: id, snapshotFileName: validPre })
    expect(parseRestoreSnapshotArgs([id, validSnap])).toEqual({ vaultEntryId: id, snapshotFileName: validSnap })
    expect(parseRestoreSnapshotArgs([id, validSnap, true])).toEqual({
      vaultEntryId: id,
      snapshotFileName: validSnap,
      asNewClone: true,
    })
    for (const badSnap of [
      '../' + validSnap,
      'backups/' + validSnap,
      'backups\\' + validSnap,
      'snapshot-bad.db',
      'library.db',
      'snapshot-2026-12-20T12-30-45-123Z-evil-deadbeef.db',
      'snapshot-2026-12-20T12-30-45-123Z-manual-DEADBEEF.db',
      validSnap + '.bak',
    ]) {
      expect(() => parseSnapshotRefArgs([id, badSnap])).toThrow('IPC_INVALID_ARGS')
      expect(() => parseRestoreSnapshotArgs([id, badSnap])).toThrow('IPC_INVALID_ARGS')
    }
    expect(() => parseRestoreSnapshotArgs([id, validSnap, 'yes'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseRestoreSnapshotArgs([id, validSnap, true, 'extra'])).toThrow('IPC_INVALID_ARGS')

    const groupId = randomUUID()
    const folderId = randomUUID()
    const tagId = randomUUID()
    const tooManyIds = Array.from({ length: 501 }, () => randomUUID())
    expect(parseGroupedUuidArrayArgs([[id]])).toEqual({ assetIds: [id] })
    expect(parseGroupedUuidArrayArgs([[id], groupId])).toEqual({ assetIds: [id], undoGroupId: groupId })
    expect(() => parseGroupedUuidArrayArgs([tooManyIds, groupId])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseGroupedUuidArrayArgs([[id], 'not-a-uuid'])).toThrow('IPC_INVALID_ARGS')
    expect(parseSetAssetsRatingArgs([[id], 4, groupId])).toEqual({ assetIds: [id], rating: 4, undoGroupId: groupId })
    expect(parseSetAssetsReviewedArgs([[id], true, groupId])).toEqual({ assetIds: [id], reviewed: true, undoGroupId: groupId })
    expect(parseSetAssetsFolderArgs([[id], folderId, true, groupId])).toEqual({ assetIds: [id], folderId, assign: true, undoGroupId: groupId })
    const session = randomUUID()
    expect(parseSetAssetsFolderArgs([[id], folderId, true, groupId, session])).toMatchObject({ sessionId: session })
    expect(() => parseSetAssetsFolderArgs([[id], folderId, true, groupId, undefined])).toThrow('IPC_INVALID_ARGS')
    expect(parseSetAssetsTagArgs([[id], tagId, false, groupId])).toEqual({ assetIds: [id], tagId, assign: false, undoGroupId: groupId })
    expect(parseAddTagByNameArgs([[id], 'portrait', groupId])).toEqual({ assetIds: [id], name: 'portrait', undoGroupId: groupId })
  })

  it('validates parseImportDropArgs strictly (C2 / ADR-21)', () => {
    const sessionId = randomUUID()
    const folderId = randomUUID()

    expect(parseImportDropArgs([['D:\\a\\one.png'], { sessionId }])).toEqual({
      paths: ['D:\\a\\one.png'],
      options: { sessionId },
    })
    expect(parseImportDropArgs([
      ['D:\\a\\one.png', 'D:\\a\\dir'],
      { sessionId, targetFolderId: folderId, keepCopies: true },
    ])).toEqual({
      paths: ['D:\\a\\one.png', 'D:\\a\\dir'],
      options: { sessionId, targetFolderId: folderId, keepCopies: true },
    })
    expect(parseImportDropArgs([
      ['D:\\a\\one.png'],
      { sessionId, targetFolderId: null, keepCopies: false },
    ])).toEqual({
      paths: ['D:\\a\\one.png'],
      options: { sessionId, targetFolderId: null, keepCopies: false },
    })

    // Wrong arg counts
    expect(() => parseImportDropArgs([])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a\\one.png']])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a\\one.png'], { sessionId }, 'extra'])).toThrow('IPC_INVALID_ARGS')

    // Invalid paths array
    expect(() => parseImportDropArgs([[], { sessionId }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs(['D:\\a\\one.png', { sessionId }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([[123], { sessionId }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([[''], { sessionId }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a\0b.png'], { sessionId }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\' + 'a'.repeat(4094)], { sessionId }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([Array.from({ length: 10_001 }, (_, i) => `D:\\${i}.png`), { sessionId }])).toThrow('IPC_INVALID_ARGS')

    // Invalid options object
    expect(() => parseImportDropArgs([['D:\\a.png'], null])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a.png'], []])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a.png'], {}])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a.png'], { sessionId: 'bad-uuid' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a.png'], { sessionId, targetFolderId: 'bad-uuid' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a.png'], { sessionId, keepCopies: 'yes' }])).toThrow('IPC_INVALID_ARGS')
    expect(() => parseImportDropArgs([['D:\\a.png'], { sessionId, extra: true }])).toThrow('IPC_INVALID_ARGS')
  })
})

it('J3 · IPC rejects malformed branches before searching or saving', () => {
  const child = { field: 'fileSize', op: 'range', min: 0 }
  const advanced = { match: 'any', children: [child] }
  const query = { version: 2, scope: 'all', match: 'all', conditions: [], advanced }
  expect(parseQueryAssetsArgs([{ scope: 'all', advanced }]).query.advanced).toEqual(advanced)
  expect(parseCreateSmartArgs(['Тест', query]).query).toEqual(query)
  advanced.children.push({ ...child, min: -1 })
  expect(() => parseQueryAssetsArgs([{ scope: 'all', advanced }])).toThrow()
  expect(() => parseCreateSmartArgs(['Тест', query])).toThrow()
})

describe('J2 · typed IPC', () => {
  const id = randomUUID()
  const query = { version: 1, scope: 'all', match: 'all', conditions: [{ field: 'format', op: 'eq', value: '.PNG' }] }
  it('normalizes exact domains and extensions at both query boundaries', () => {
    const raw = { scope: 'all', domain: 'ПРИМЕР.рф', format: '.PNG', orientation: 'square' }
    expect(parseQueryAssetsArgs([raw]).query).toEqual({ ...raw, domain: 'xn--e1afmkfd.xn--p1ai', format: 'png' })
    expect(parseCreateSmartArgs([' Печать ', query])).toMatchObject({ name: 'Печать', query: { conditions: [{ value: 'png' }] } })
    expect(parseRenameSmartArgs([id, ' Фото '])).toEqual({ id, name: 'Фото' })
  })
  it('rejects unknown facets, duplicate conditions, bad IDs, invalid names and surplus arguments', () => {
    for (const patch of [{ domain: 'a/b' }, { domain: 'u@site.test' }, { domain: '*.com' }, { format: '%' },
      { format: '' }, { orientation: 'auto' }, { color: 'red' }]) {
      expect(() => parseQueryAssetsArgs([{ scope: 'all', ...patch }])).toThrow('IPC_INVALID_ARGS')
    }
    for (const args of [[' ', query], ['x', { ...query, version: 2 }], ['x', { ...query, sql: 'select 1' }],
      ['x', { ...query, conditions: [...query.conditions, ...query.conditions] }], ['x', JSON.stringify(query)],
      ['x', query, id]]) expect(() => parseCreateSmartArgs(args)).toThrow('IPC_INVALID_ARGS')
    for (const args of [['id', 'x'], [id, 'x\0'], [id, 'x'.repeat(121)], [id, 'x', 0]]) {
      expect(() => parseRenameSmartArgs(args)).toThrow('IPC_INVALID_ARGS')
    }
  })
})

describe('K1 · tag group IPC', () => {
  const id = randomUUID()
  const tagId = randomUUID()
  it('requires one group ID or explicit null for removal', () => {
    expect(parseCreateTagGroupArgs([' МаИ\u0306 '])).toBe('МаЙ')
    expect(parseRenameTagGroupArgs([id, ' Тема '])).toEqual({ id, name: 'Тема' })
    expect(parseSetTagGroupArgs([tagId, id])).toEqual({ tagId, groupId: id })
    expect(parseSetTagGroupArgs([tagId, null])).toEqual({ tagId, groupId: null })
  })
  it('rejects blank names, invalid IDs, partial and surplus commands', () => {
    for (const bad of [' ', 'a\nb', 'x'.repeat(101), 1, {}, null]) {
      expect(() => parseCreateTagGroupArgs([bad])).toThrow('IPC_INVALID_ARGS')
      expect(() => parseRenameTagGroupArgs([id, bad])).toThrow('IPC_INVALID_ARGS')
    }
    for (const args of [[id], [null, id], [tagId, ''], [tagId, undefined], [tagId, id, null]]) {
      expect(() => parseSetTagGroupArgs(args)).toThrow('IPC_INVALID_ARGS')
    }
  })
})

it('H3 only accepts session, explicit target, bounded manual fields and the two rule values', () => {
  const session = randomUUID()
  const choice = { opId: randomUUID(), assetId: randomUUID(), notes: 'New', rating: null, useRating: false }
  expect(parseExactArgs([session, choice])).toEqual([session, choice])
  for (const bad of [{ path: 'x' }, { rating: 6 }, { useRating: true }, { notes: 'a'.repeat(50001) },
    { assetId: null }, { opId: '' }, { folderIds: [] }]) {
    expect(() => parseExactArgs([session, { ...choice, ...bad }])).toThrow()
  }
  for (const rule of ['ask', 'copy']) expect(parseRuleArgs([session, rule])).toEqual([session, rule])
  for (const args of [[session, 'merge'], [session, 'copy', 1], ['bad', 'ask']]) expect(() => parseRuleArgs(args)).toThrow()
})

it('I1 accepts scoped video commands only and requires the intended generation for cancel/retry', () => {
  const session = randomUUID(), assetId = randomUUID()
  const request = { action: 'start', assetId, contentRev: 1 }
  for (const action of ['start', 'status', 'retry', 'cancel']) {
    const payload = { ...request, action, generation: 3 }
    expect(parseVideoProxyArgs([session, payload])).toEqual([session, payload])
  }
  for (const change of [{ action: 'cancel' }, { action: 'retry' }, { action: 'write' }, { contentRev: 0 },
    { assetId: 'file' }, { path: 'x' }, { generation: 1.5 }, { executable: 'x' }]) {
    expect(() => parseVideoProxyArgs([session, { ...request, ...change }])).toThrow()
  }
  expect(() => parseVideoProxyArgs(['stale', request])).toThrow()
})

it('I2 accepts only session-bound cover reads and complete, bounded RGBA frames', () => {
  const session = randomUUID()
  const read = { assetId: randomUUID(), contentRev: 2, action: 'read' }
  const frame = { ...read, action: 'cover', width: 2, height: 1, pixels: new Uint8Array(8) }
  const wide = { ...frame, width: 1025, pixels: new Uint8Array(1025 * 4) }
  for (const valid of [read, frame, { ...wide, action: 'copy' }]) {
    expect(parseVideoFrameArgs([session, valid])).toEqual([session, valid])
  }
  for (const invalid of [
    ['old', read], [session, read, true], [session, wide], [session, { ...read, action: 'copy' }],
    [session, { ...frame, action: 'copy', width: 16385, pixels: new Uint8Array(16385 * 4) }],
    ...[{ contentRev: -1 }, { assetId: 'x' }, { path: 'x' }, { action: 'read' }, { action: 'delete' },
      { width: 0 }, { height: 0.5 }, { height: 2 }, { pixels: new Uint32Array(2) },
      { pixels: new Uint8Array(9).subarray(1) }, { pixels: new Uint8Array(7) },
    ].map(change => [session, { ...frame, ...change }]),
  ]) expect(() => parseVideoFrameArgs(invalid)).toThrow('IPC_INVALID_ARGS')
})

it('T2 validates preference patches strictly and rejects unknown keys or bad colors', () => {
  for (const locale of ['ja', 'zh-CN', 'ko']) {
    expect(parsePreferencesPatchArgs([{ locale }])).toEqual({ locale })
  }
  for (const locale of ['zh_CN', 'zh-TW', 'ko-KR', 'JA', null]) {
    expect(() => parsePreferencesPatchArgs([{ locale }])).toThrow('IPC_INVALID_ARGS')
  }
  expect(parsePreferencesPatchArgs([{ savedAccents: ['#abc', '#AABBCC'], wholeCardDrag: false, showCommands: true }]))
    .toEqual({ savedAccents: ['#AABBCC'], wholeCardDrag: false, showCommands: true })
  expect(parsePreferencesPatchArgs([{ locale: 'en', theme: 'light', accentHex: '#e87a64', hoverPreview: false }])).toEqual({
    locale: 'en',
    theme: 'light',
    accentHex: '#E87A64',
    hoverPreview: false,
  })
  expect(parsePreferencesPatchArgs([{ viewerDefaultBg: 'gray', mouseBackClosesViewer: true }])).toEqual({
    viewerDefaultBg: 'gray',
    mouseBackClosesViewer: true,
  })
  for (const bad of [
    [],
    [{}, {}],
    [null],
    [{ unknown: true }],
    [{ locale: 'de' }],
    [{ theme: 'sepia' }],
    [{ accentHex: 'oklch(0.5 0.1 200)' }],
    [{ accentHex: '#123;color:red' }],
    [{ viewerDefaultBg: 'red' }],
    [{ hoverPreview: 'yes' }],
    [{ wholeCardDrag: 1 }],
    [{ showDiagnostics: 'false' }],
    [{ savedAccents: Array(33).fill('#123') }],
    [{ savedAccents: ['#fff', '#123;color:red'] }],
  ]) {
    expect(() => parsePreferencesPatchArgs(bad)).toThrow('IPC_INVALID_ARGS')
  }
})

it('R1.1 accepts only explicit booleans for tray and Windows login preferences', () => {
  for (const key of ['closeToTray', 'launchAtLogin']) {
    for (const value of [false, true]) {
      expect(parsePreferencesPatchArgs([{ [key]: value }])).toEqual({ [key]: value })
    }
    for (const value of [1, 'false', null, undefined, [], {}]) {
      expect(() => parsePreferencesPatchArgs([{ [key]: value }])).toThrow('IPC_INVALID_ARGS')
    }
  }
})

it('CUSTOM-KEYS-01 validates customShortcuts strictly at the IPC boundary', () => {
  expect(parsePreferencesPatchArgs([{ customShortcuts: { assignFolder: 'KeyB', assignTags: 'KeyT' } }]))
    .toEqual({ customShortcuts: { assignFolder: 'KeyB' } })
  expect(parsePreferencesPatchArgs([{ customShortcuts: {} }])).toEqual({ customShortcuts: {} })
  for (const bad of [
    [{ customShortcuts: null }],
    [{ customShortcuts: ['KeyB'] }],
    [{ customShortcuts: { unknown: 'KeyB' } }],
    [{ customShortcuts: { assignFolder: 'Escape' } }],
    [{ customShortcuts: { assignFolder: 'ControlLeft' } }],
    [{ customShortcuts: { assignFolder: 'Tab' } }],
    [{ customShortcuts: { assignFolder: 'Enter' } }],
  ]) {
    expect(() => parsePreferencesPatchArgs(bad)).toThrow('IPC_INVALID_ARGS')
  }
})

it('133 restricts openExternalLink IPC strictly to the 3 project HTTPS URLs', () => {
  expect(ALLOWED_EXTERNAL_URLS).toEqual([
    'https://github.com/SanR808/photo-crow',
    'https://github.com/SanR808/photo-crow/issues',
    'https://sanr808.itch.io',
  ])
  for (const url of ALLOWED_EXTERNAL_URLS) {
    expect(parseOpenExternalLinkArgs([url])).toBe(url)
  }
  for (const bad of [
    [],
    ['https://github.com/SanR808/photo-crow', 'extra'],
    ['file:///etc/passwd'],
    ['javascript:alert(1)'],
    ['http://github.com/SanR808/photo-crow'],
    ['https://github.com/SanR808/photo-crow/settings'],
    ['https://evil.example'],
    ['https://sanr808.itch.io/extra'],
    [''],
    [null],
    [123],
    [{ url: 'https://sanr808.itch.io' }],
  ]) {
    expect(() => parseOpenExternalLinkArgs(bad)).toThrow('IPC_INVALID_ARGS')
  }
})
