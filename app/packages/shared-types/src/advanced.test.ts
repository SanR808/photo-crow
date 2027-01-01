import { describe, expect, it } from 'vitest'
import { advancedTagIds, parseAdvanced } from './advanced'

const id = (i: number) => '11111111-1111-4111-8111-' + String(i).padStart(12, '0')
const group = (...children: unknown[]) => ({ match: 'any', children })
const leaf = { field: 'notes', op: 'absent' }
const range = { field: 'fileSize', op: 'range' }
const tags = { field: 'tag', op: 'none', ids: [id(1)] }

describe('J3 · nested query validation', () => {
  it('keeps exact zero and pre-epoch dates, rejects empty, inverted or unsafe ranges', () => {
    const input = group({ ...range, min: 0, max: 0 }, { ...range, field: 'addedAt', min: -1, max: 0 })
    expect(parseAdvanced(input)).toEqual({ ok: true, group: input })
    expect(parseAdvanced(group({ ...range, field: 'addedAt', min: Number.MAX_SAFE_INTEGER })).ok).toBe(false)
    for (const bad of [range, { ...range, min: 2, max: 1 }, { ...range, min: 0, extra: true },
      ...[null, undefined, '', '0', false, -1, 0.1, Infinity, NaN, 2 ** 53].map(max => ({ ...range, max }))]) {
      expect(parseAdvanced(group(leaf, bad)).ok).toBe(false)
    }
  })

  it('rejects the entire OR on any bad nested condition and identifies its path', () => {
    const broken = group(leaf, group(tags, { ...leaf, field: 'заметки' }))
    expect(parseAdvanced(broken)).toMatchObject({
      ok: false, error: { code: 'INVALID_VALUE', path: '$.advanced.children[1].children[1].field' },
    })
    for (const bad of [null, [], group(), { ...group(leaf), not: true }, { ...leaf, op: 'eq' },
      { ...leaf, ids: [] }, { ...tags, op: 'exclude' }, { ...tags, ids: ['ёж'] },
      { ...tags, ids: [id(1), id(1)] }, { ...tags, ids: [] }, { ...tags, ids: Array(1) }]) {
      expect(parseAdvanced(group(leaf, group(bad))).ok).toBe(false)
    }
    expect(parseAdvanced(leaf).ok).toBe(false)
    expect(parseAdvanced({ match: 'all', children: Array(2) }).ok).toBe(false)
  })

  it('enforces depth and node budgets across branches including the root', () => {
    const fifth = group(group(group(group(group(leaf)))))
    expect(parseAdvanced(fifth).ok).toBe(true)
    expect(parseAdvanced(group(fifth)).ok).toBe(false)
    const cycle = group(leaf)
    cycle.children.push(cycle)
    expect(parseAdvanced(cycle).ok).toBe(false)
    const limit = group(...Array(61).fill(leaf), group(leaf))
    expect(parseAdvanced(limit).ok).toBe(true)
    limit.children.push(leaf)
    expect(parseAdvanced(limit).ok).toBe(false)
  })

  it('counts all tag references, including exclusions, and copies the input', () => {
    const ids = Array.from({ length: 499 }, (_, i) => id(i + 2))
    const input = group(tags, group({ ...tags, op: 'exact', ids }))
    const result = parseAdvanced(input)
    if (!result.ok) throw new Error(result.error.message)
    const expected = [id(1), ...ids]
    ids.push(id(501))
    expect(advancedTagIds(result.group)).toEqual(expected)
    expect(parseAdvanced(input).ok).toBe(false)
  })
})
