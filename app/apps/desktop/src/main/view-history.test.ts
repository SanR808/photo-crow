import { randomUUID } from 'node:crypto'
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toSavedQuery } from '@photo-crow/shared-types'
import { viewHistory } from './view-history'
import { searchHistory } from './search-history'

const scratch = resolve(import.meta.dirname, '../../../../.scratch')
const allow = async () => true
const vault = randomUUID(), a = randomUUID(), b = randomUUID()

describe('T1.3 · local views', () => {
  let profile: string
  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    profile = mkdtempSync(join(scratch, 'views-'))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    expect(dirname(realpathSync.native(profile))).toBe(scratch)
    rmSync(profile, { recursive: true })
  })

  it('isolates two Vaults and keeps search history and the opt-out after clearing and restarting', async () => {
    const search = searchHistory(profile, vault)
    const query = toSavedQuery({ scope: 'all', search: 'ёж' })
    search.remember(query)
    const first = viewHistory(profile, vault)
    const secondId = randomUUID()
    const second = viewHistory(profile, secondId)
    const now = vi.spyOn(Date, 'now').mockReturnValue(10)
    await first.record(a, allow)
    await first.record(b, allow)
    now.mockReturnValue(20)
    await first.record(a, allow)
    expect(first.recentIds(20)).toEqual([a])
    expect(second.status()).toEqual({ enabled: true, count: 0 })
    await second.record(b, allow)
    first.setEnabled(false)
    expect(await first.record(randomUUID(), allow)).toEqual({ enabled: false, count: 2 })
    first.clear()
    const restarted = viewHistory(profile, vault)
    expect(restarted.status()).toEqual({ enabled: false, count: 0 })
    expect(restarted.recentIds(0)).toEqual([])
    expect(viewHistory(profile, secondId).recentIds(0)).toEqual([b])
    expect(searchHistory(profile, vault).list()).toEqual([query])
    restarted.setEnabled(true)
    expect(await restarted.record(a, allow)).toEqual({ enabled: true, count: 1 })
  })

  it('cancels in-flight checks on clear, opt-out and failed authorization', async () => {
    const history = viewHistory(profile, vault)
    const pending = history.record(a, allow)
    history.clear()
    expect((await pending).count).toBe(0)
    const pending2 = history.record(b, allow)
    history.setEnabled(false)
    history.setEnabled(true)
    expect((await pending2).count).toBe(0)
    await expect(history.record(a, async () => false)).rejects.toThrow('IPC_DENIED')
    expect(history.status().count).toBe(0)
  })

  it('ignores a torn tail without writing on read, repairs on append and refuses hard links', async () => {
    const path = join(profile, 'view-history-v1-' + vault + '.log')
    writeFileSync(path, '5 ' + a + '\n7 incom')
    const history = viewHistory(profile, vault)
    expect(history.recentIds(5)).toEqual([a])
    expect(readFileSync(path, 'utf8')).toContain('incom')
    await history.record(b, allow)
    expect(viewHistory(profile, vault).status().count).toBe(2)
    expect(readFileSync(path, 'utf8')).not.toContain('incom')
    linkSync(path, join(profile, 'alias'))
    await expect(history.record(a, allow)).rejects.toThrow('INVALID_VIEW_HISTORY')
    expect(() => history.clear()).toThrow('INVALID_VIEW_HISTORY')
    expect(() => viewHistory(profile, '../x')).toThrow('INVALID_VAULT')
  })

  it('rejects oversized input before reading and clears even a torn first visit', () => {
    const path = join(profile, 'view-history-v1-' + vault + '.log')
    writeFileSync(path, '5 ' + a)
    const history = viewHistory(profile, vault)
    expect(history.status().count).toBe(0)
    history.clear()
    expect(() => readFileSync(path)).toThrow()
    writeFileSync(path, '')
    truncateSync(path, 64 * 1024 * 1024 + 1)
    const restarted = viewHistory(profile, vault)
    expect(() => restarted.status()).toThrow('INVALID_VIEW_HISTORY')
    expect(restarted.clear()).toEqual({ enabled: true, count: 0 })
  })

  it('compacts repeated visits and never recovers a stale temporary file after clear', async () => {
    const base = join(profile, 'view-history-v1-' + vault)
    writeFileSync(base + '.log', ('10 ' + a + '\n').repeat(4096))
    const history = viewHistory(profile, vault)
    await history.record(b, allow)
    expect(readFileSync(base + '.log', 'utf8').trim().split('\n')).toHaveLength(2)
    appendFileSync(base + '.tmp', '20 ' + b + '\n')
    history.clear()
    expect(viewHistory(profile, vault).status().count).toBe(0)
    expect(() => readFileSync(base + '.tmp')).toThrow()
  })
})
