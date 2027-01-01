import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toSavedQuery } from '@photo-crow/shared-types'
import { parseRememberSearchArgs } from './ipc'
import { searchHistory } from './search-history'

const scratch = resolve(import.meta.dirname, '../../../../.scratch')
const query = (search: string) => toSavedQuery({ scope: 'all', search, sort: 'added_asc', format: 'png' })
describe('J2.3 · local history', () => {
  let profile: string
  const id = randomUUID()
  beforeEach(() => {
    mkdirSync(scratch, { recursive: true })
    profile = mkdtempSync(join(scratch, 'history-'))
  })
  afterEach(() => {
    expect(dirname(realpathSync.native(profile))).toBe(scratch)
    rmSync(profile, { recursive: true })
  })
  it('J3 · keeps mixed V1/V2 history and skips a whole damaged OR', () => {
    const history = searchHistory(profile, id)
    const saved = toSavedQuery({ scope: 'all', search: 'ёж', advanced: { match: 'any', children: [
      { field: 'width', op: 'range', min: 0 }, { field: 'notes', op: 'present' },
    ] } })
    history.remember(query('ёж'))
    history.remember(parseRememberSearchArgs([saved]))
    expect(searchHistory(profile, id).list()).toEqual([saved, query('ёж')])
    const broken = { ...saved, advanced: { match: 'any', children: [{ field: 'notes', op: 'present' }, {}] } }
    writeFileSync(join(profile, readdirSync(profile)[0]), JSON.stringify([broken, query('ёж')]))
    expect(history.list()).toEqual([query('ёж')])
  })
  it('retains 20 most recent distinct full queries across sessions, with independent clear per Vault', () => {
    const first = searchHistory(profile, id)
    const second = searchHistory(profile, randomUUID())
    for (let i = 0; i <= 20; i++) first.remember(query(String(i)))
    second.remember(query('21'))
    first.remember(query('1'))
    const reopened = searchHistory(profile, id)
    const entries = reopened.list()
    expect(entries).toHaveLength(20)
    expect(entries.slice(0, 2)).toEqual([query('1'), query('20')])
    expect(entries).not.toContainEqual(query('0'))
    reopened.clear()
    reopened.clear()
    expect(first.list()).toEqual([])
    expect(second.list()).toEqual([query('21')])
  })
  it('excludes empty, malformed and unsupported queries, extra arguments and unsafe profile keys', () => {
    const history = searchHistory(profile, id)
    for (const bad of [query(''), { ...query('abc'), version: 2 }, { ...query('x'), sql: 'drop' }]) {
      expect(() => history.remember(bad as never)).toThrow()
      expect(() => parseRememberSearchArgs([bad])).toThrow('IPC_INVALID_ARGS')
    }
    expect(() => parseRememberSearchArgs([query('a'), id])).toThrow('IPC_INVALID_ARGS')
    expect(() => searchHistory(profile, '../../abc')).toThrow()
    expect(readdirSync(profile)).toHaveLength(0)
    history.remember(parseRememberSearchArgs([query('abc')]))
    const path = join(profile, readdirSync(profile)[0])
    writeFileSync(path, JSON.stringify([{}, query('a'), query('')]))
    expect(history.list()).toEqual([query('a')])
    writeFileSync(path, '{')
    expect(history.list()).toEqual([])
    history.clear()
  })
})
