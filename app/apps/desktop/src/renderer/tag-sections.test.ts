import { afterEach, expect, it, vi } from 'vitest'
import { readCollapsedTags, rememberCollapsedTags, toggleTagSection, UNGROUPED } from './tag-sections'

const group = 'baaa0000-0000-4000-8000-000000000123'

afterEach(() => { vi.unstubAllGlobals() })

it('collapses a group independently of ungrouped tags without mutating the previous set', () => {
  const original = new Set([UNGROUPED])
  const both = toggleTagSection(original, group)
  expect(original).toEqual(new Set([UNGROUPED]))
  expect(both).toEqual(new Set([UNGROUPED, group]))
  expect(toggleTagSection(both, UNGROUPED)).toEqual(new Set([group]))
  expect(toggleTagSection(both, group)).toEqual(original)
})

it('keeps collapsed IDs per library during the window session and forgets fully expanded lists', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  const ids = new Set([group, UNGROUPED])
  rememberCollapsedTags('one', ids)
  expect(readCollapsedTags('one')).toEqual(ids)
  expect(readCollapsedTags('two')).toEqual(new Set())
  rememberCollapsedTags('one', new Set())
  expect(storage.size).toBe(0)
})

it('keeps tags available if session storage is malformed or denied', () => {
  for (const raw of ['{', '{}', '[null]', '["bad-id"]']) {
    vi.stubGlobal('sessionStorage', { getItem: () => raw })
    expect(readCollapsedTags('vault')).toEqual(new Set())
  }
  vi.stubGlobal('sessionStorage', undefined)
  expect(readCollapsedTags('vault')).toEqual(new Set())
  expect(() => rememberCollapsedTags('vault', new Set([group]))).not.toThrow()
})
