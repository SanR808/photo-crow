import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { parseAssignTagArgs } from './ipc'
import { createTagAssignmentHandler } from './tag-assignment'

function fixture() {
  const vaultId = randomUUID(), sessionId = randomUUID()
  const writer = { vaultId, sessionId, readOnly: false, setAssetsTag: vi.fn() }
  const request = {
    vaultId, sessionId, requestId: randomUUID(), tagId: randomUUID(),
    assetIds: [randomUUID(), randomUUID()], undoGroupId: randomUUID(),
  }
  return { writer, request, assign: createTagAssignmentHandler() }
}

describe('B1 · one writer per session', () => {
  it('validates strict packets before using their key', () => {
    const { request } = fixture()
    const ids = Array.from({ length: 500 }, () => randomUUID())
    const valid = { ...request, assetIds: ids }
    expect(parseAssignTagArgs([valid])).toEqual(valid)
    for (const input of [
      [], [null], [valid, 1], [{ ...valid, assign: false }], [{ ...valid, assetIds: [] }],
      [{ ...valid, assetIds: [...ids, randomUUID()] }], ...Object.keys(valid).map(k => [{ ...valid, [k]: 'bad' }]),
    ]) expect(() => parseAssignTagArgs(input)).toThrow('IPC_INVALID_ARGS')
  })

  it('runs identical packets once, rejects changes, permits a new request', () => {
    const { writer, request, assign } = fixture()
    assign(writer, request)
    assign(writer, parseAssignTagArgs([{ ...request, requestId: request.requestId.toUpperCase() }]))
    for (const change of [
      { tagId: randomUUID() }, { assetIds: [...request.assetIds].reverse() }, { undoGroupId: randomUUID() },
    ]) expect(() => assign(writer, { ...request, ...change })).toThrow('OP_CONFLICT')
    expect(writer.setAssetsTag).toHaveBeenCalledExactlyOnceWith(request.assetIds, request.tagId, true, request.undoGroupId)
    assign(writer, { ...request, requestId: randomUUID() })
    expect(writer.setAssetsTag).toHaveBeenCalledTimes(2)
  })

  it('checks the actual writer before both execution and replay', () => {
    const { writer, request, assign } = fixture()
    for (const first of [true, false]) {
      const packet = first ? request : { ...request, requestId: randomUUID() }
      if (first) assign(writer, packet)
      for (const change of [{ vaultId: randomUUID() }, { sessionId: randomUUID() }]) {
        expect(() => assign({ ...writer, ...change }, packet)).toThrow('CONFLICT_STALE')
      }
      expect(() => assign({ ...writer, readOnly: true }, packet)).toThrow('READ_ONLY')
    }
    expect(writer.setAssetsTag).toHaveBeenCalledTimes(1)
  })

  it('reserves failed keys too and never returns their error to a different operation', () => {
    const { writer, request, assign } = fixture()
    writer.setAssetsTag.mockImplementationOnce(() => { throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }) })
    expect(() => assign(writer, request)).toThrow('NOT_FOUND')
    expect(() => assign(writer, request)).toThrow('NOT_FOUND')
    expect(() => assign(writer, { ...request, tagId: randomUUID() })).toThrow('OP_CONFLICT')
    expect(writer.setAssetsTag).toHaveBeenCalledTimes(1)
  })
})
