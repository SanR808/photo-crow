import { describe, expect, it } from 'vitest'
import { parseCopyAssetImageArgs } from './ipc'

const S = '11111111-1111-4111-8111-111111111111'
const A = '22222222-2222-4222-8222-222222222222'

describe('parseCopyAssetImageArgs', () => {
  it('accepts exactly two valid UUID strings', () => {
    expect(parseCopyAssetImageArgs([S, A])).toEqual({ sessionId: S, assetId: A })
  })

  it('rejects wrong argument count, non-UUIDs, and raw filesystem paths', () => {
    const cases: unknown[][] = [
      [],
      [S],
      [S, A, 'extra'],
      ['not-a-uuid', A],
      [S, 'C:\\temp\\secret.png'],
      [S, '../.photocrow/library.db'],
      [S, 123],
      [{ sessionId: S }, A],
    ]
    for (const args of cases) {
      expect(() => parseCopyAssetImageArgs(args)).toThrow('IPC_INVALID_ARGS')
    }
  })
})
