import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type {
  AssetQuery,
  AssetQueryCursor,
  AssetSort,
  FolderItem,
  TagItem,
  TaxonomySnapshot,
} from '@photo-crow/shared-types'
import { openVault, type VaultHandle } from '../../../../packages/storage/src/index'
import {
  ALLOWED_QUERY_SCOPES,
  ALLOWED_QUERY_SORTS,
  MAX_QUERY_CONDITIONS,
  MAX_QUERY_JSON_BYTES,
  MAX_QUERY_SEARCH_LENGTH,
  MAX_QUERY_TAG_IDS,
  QUERY_MODEL_VERSION,
  compileSavedQuery,
  inspectAssetQueryReferences,
  inspectSavedQueryReferences,
  isQueryUuid,
  parseSavedQuery,
  serializeSavedQuery,
  toSavedQuery,
  type SavedQueryV1,
} from './query-model'

const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'
const UUID_C = '33333333-3333-4333-8333-333333333333'
const UUID_MISSING_FOLDER = '99999999-9999-4999-8999-999999999991'
const UUID_MISSING_TAG = '99999999-9999-4999-8999-999999999992'

function makeUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function makeTaxonomy(folderIds: string[], tagIds: string[]): Pick<TaxonomySnapshot, 'folders' | 'tags'> {
  const folders: FolderItem[] = folderIds.map(id => ({
    id,
    parentId: null,
    name: `Folder ${id}`,
    description: '',
    color: null,
    icon: null,
    sortOrder: 0,
    createdAt: 1,
    assetCount: 0,
  }))
  const tags: TagItem[] = tagIds.map(id => ({
    id,
    name: `Tag ${id}`,
    nameNorm: `tag ${id}`,
    color: null,
    createdAt: 1,
    assetCount: 0,
  }))
  return { folders, tags }
}

describe('J3 · versioned condition tree', () => {
  it('keeps V1 on simple requests and round trips V2 with six filters and missing exclusions', () => {
    const simple: AssetQuery = {
      scope: 'all', tagIds: [UUID_A], ratingFilter: '4+', orientation: 'portrait', domain: 'example.org',
      format: 'png', color: { hex: '#ABCDEF', tolerance: 0 },
    }
    expect(toSavedQuery(simple).version).toBe(1)
    const query: AssetQuery = { ...simple, advanced: { match: 'any', children: [
      { field: 'width', op: 'range', min: 0 },
      { match: 'all', children: [{ field: 'tag', op: 'none', ids: [UUID_B] }] },
    ] } }
    const saved = toSavedQuery(query)
    expect(saved.version).toBe(2)
    expect(compileSavedQuery(serializeSavedQuery(saved), { folders: [], tags: [{ id: UUID_A }] })).toEqual({
      ok: true, savedQuery: saved, assetQuery: query, missingReferences: [{ kind: 'tag', id: UUID_B }],
    })
    expect(compileSavedQuery({ ...saved, version: 1 }).ok).toBe(false)
    expect(compileSavedQuery({ ...toSavedQuery(simple), version: 2 }).ok).toBe(false)
  })
  it('rejects the whole OR before compiling even if one branch would match everything', () => {
    const bad = { version: 2, scope: 'all', conditions: [], match: 'all', advanced: { match: 'any', children: [
      { field: 'fileSize', op: 'range', min: 0 },
      { match: 'all', children: [{ field: 'tag', op: 'unknown', ids: [UUID_A] }] },
    ] } }
    expect(compileSavedQuery(bad)).toMatchObject({ ok: false, error: { path: '$.advanced.children[1].children[0]' } })
    expect(() => serializeSavedQuery(bad as never)).toThrow()
  })
})

describe('J1.1 / J1.2 · query-model pure validation & compilation', () => {
  it('G1.3 · round-trips six intersected filters and copies the color value', () => {
    const color = { hex: '#0aB9f0', tolerance: 0.05 }
    const query: AssetQuery = {
      scope: 'all', orientation: 'portrait', format: 'png', domain: 'example.org',
      tagIds: [UUID_A], ratingFilter: '4+', color, sort: 'relevance',
    }
    const saved = toSavedQuery(query)
    color.hex = '#000000'
    expect(saved.conditions).toHaveLength(6)
    const result = compileSavedQuery(serializeSavedQuery(saved))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.assetQuery).toEqual({ ...query, color: { hex: '#0AB9F0', tolerance: 0.05 } })
    expect(result.savedQuery.conditions).toContainEqual({ field: 'color', op: 'near', value: result.assetQuery.color })
  })

  it('G1.3 · rejects ambiguous or malformed colors without losing the condition', () => {
    const color = { field: 'color', op: 'near', value: { hex: '#000000', tolerance: 0 } }
    const parse = (...conditions: unknown[]) => parseSavedQuery({ version: 1, scope: 'all', match: 'all', conditions })
    expect(parse(color).ok).toBe(true)
    expect(parse({ ...color, value: { ...color.value, tolerance: 0.3 } }).ok).toBe(true)
    expect(parse(color, color)).toMatchObject({ error: { code: 'CONFLICTING_CONDITION' } })
    expect(parse({ ...color, op: 'eq' })).toMatchObject({ error: { code: 'UNSUPPORTED_OPERATOR' } })
    for (const value of [
      null, 'red', [], {}, { hex: '#000000' }, { ...color.value, alpha: 1 },
      ...['#fff', '000000', '#FFFFFF00', '#GG0000', '#abcdef ', '#abcdef\n'].map(hex => ({ hex, tolerance: 0.1 })),
      ...[-1, 0.301, NaN, Infinity, '0', true, null, undefined].map(tolerance => ({ ...color.value, tolerance })),
    ]) {
      expect(parse({ ...color, value })).toMatchObject({ error: { code: 'INVALID_VALUE' } })
    }
  })

  it('validates UUIDs strictly', () => {
    expect(isQueryUuid(UUID_A)).toBe(true)
    expect(isQueryUuid(UUID_A.toUpperCase())).toBe(true)
    expect(isQueryUuid('ёж')).toBe(false)
    expect(isQueryUuid('Эскизы')).toBe(false)
    expect(isQueryUuid('A / B')).toBe(false)
    expect(isQueryUuid('')).toBe(false)
    expect(isQueryUuid(null)).toBe(false)
  })

  it('accepts all allowed scopes, sorts, fields, and operators with JSON round-trip', () => {
    for (const scope of ALLOWED_QUERY_SCOPES) {
      const doc: SavedQueryV1 = {
        version: QUERY_MODEL_VERSION,
        scope,
        match: 'all',
        conditions: [],
        ...(scope === 'folder' ? { folderId: UUID_A, includeSubfolders: false } : {}),
        ...(scope === 'batch' ? { batchId: UUID_B } : {}),
      }
      const json = serializeSavedQuery(doc)
      const parsed = parseSavedQuery(json)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) continue
      expect(parsed.query).toEqual(doc)
      expect(serializeSavedQuery(parsed.query)).toBe(json)
    }

    for (const sort of ALLOWED_QUERY_SORTS) {
      const parsed = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        sort,
        conditions: [
          { field: 'text', op: 'literal', value: 'кот' },
          { field: 'tag', op: 'eq', value: UUID_A },
          { field: 'tag', op: 'all', value: [UUID_B, UUID_C] },
          { field: 'folder', op: 'in_tree', value: UUID_A },
          { field: 'rating', op: 'gte', value: 3 },
          { field: 'mediaKind', op: 'eq', value: 'image' },
        ],
      })
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) continue
      expect(parsed.query.sort).toBe(sort)
    }
  })

  it('round-trips live AssetQuery via toSavedQuery and compileSavedQuery', () => {
    const cases: AssetQuery[] = [
      { scope: 'all' },
      { scope: 'inbox', sort: 'added_asc' },
      { scope: 'untagged', ratingFilter: 'unrated' },
      { scope: 'unfoldered', ratingFilter: '1+' },
      { scope: 'missing', ratingFilter: '2+' },
      { scope: 'trash', ratingFilter: '3+' },
      { scope: 'folder', folderId: UUID_A, includeSubfolders: true, ratingFilter: '4+' },
      {
        scope: 'folder',
        folderId: UUID_A,
        includeSubfolders: false,
        tagIds: [UUID_B, UUID_C, UUID_B],
        ratingFilter: '5',
        mediaKind: 'animation',
        search: '  ёж  ',
        sort: 'relevance',
      },
      { scope: 'batch', batchId: UUID_B, sort: 'name_asc' },
    ]

    for (const input of cases) {
      const saved = toSavedQuery(input)
      const json = serializeSavedQuery(saved)
      const compiled = compileSavedQuery(json)
      expect(compiled.ok).toBe(true)
      if (!compiled.ok) continue

      expect(compiled.missingReferences).toEqual([])
      expect(compiled.assetQuery.scope).toBe(input.scope)
      if (input.scope === 'folder') {
        expect(compiled.assetQuery.folderId).toBe(input.folderId)
        expect(compiled.assetQuery.includeSubfolders).toBe(input.includeSubfolders)
      }
      if (input.scope === 'batch') {
        expect(compiled.assetQuery.batchId).toBe(input.batchId)
      }
      if (input.tagIds) {
        expect(compiled.assetQuery.tagIds).toEqual(Array.from(new Set(input.tagIds)))
      }
      if (input.ratingFilter) {
        expect(compiled.assetQuery.ratingFilter).toBe(input.ratingFilter)
      }
      if (input.mediaKind) {
        expect(compiled.assetQuery.mediaKind).toBe(input.mediaKind)
      }
      if (input.search) {
        expect(compiled.assetQuery.search).toBe(input.search)
      }
      if (input.sort) {
        expect(compiled.assetQuery.sort).toBe(input.sort)
      }
    }
  })

  it('ERR-077: re-saves tag/all as one condition without dropping IDs or other filters', () => {
    for (const [count, search] of [[64, 'ровно'], [65, ''], [500, '  ёж  ']] as const) {
      const ids = Array.from({ length: count }, (_, i) => makeUuid(i))
      const doc: SavedQueryV1 = {
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'tag', op: 'all', value: ids }],
      }
      if (search) doc.conditions.unshift({ field: 'text', op: 'literal', value: search })
      const first = compileSavedQuery(serializeSavedQuery(doc))
      if (!first.ok) throw new Error(first.error.message)

      const saved = toSavedQuery(first.assetQuery)
      expect(saved).toEqual(doc)
      const second = compileSavedQuery(serializeSavedQuery(saved))
      expect(second).toEqual(first)
    }
  })

  it('ERR-077: refuses to serialize excess or invalid tag IDs instead of truncating the list', () => {
    const ids = Array.from({ length: MAX_QUERY_TAG_IDS }, (_, i) => makeUuid(i))
    const save = (tagIds: string[]) => serializeSavedQuery(toSavedQuery({ scope: 'all', tagIds }))
    expect(() => save([...ids, UUID_A])).toThrow('INVALID_VALUE')
    expect(() => save([UUID_A, 'ёж'])).toThrow('INVALID_ID_REFERENCE')
  })

  it('checks version FIRST even when unknown fields, operators, or nesting are present', () => {
    for (const version of [undefined, 0, 3, '1', null, 1.5]) {
      const doc: Record<string, unknown> = {
        scope: 'all',
        match: 'any',
        groups: [],
        rawSql: 'SELECT * FROM assets',
        conditions: [{ field: 'domain', op: 'regex', value: '.*' }],
      }
      if (version !== undefined) doc.version = version
      const res = parseSavedQuery(doc)
      expect(res.ok).toBe(false)
      if (res.ok) continue
      expect(res.error.code).toBe('UNSUPPORTED_VERSION')
      expect(res.error.path).toBe('$.version')
    }
  })

  it('rejects unknown fields including prototype pollution keys at root and condition level', () => {
    const unknownRoot = ['color', 'domain', 'rawSql', 'constructor', 'prototype']
    for (const key of unknownRoot) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [],
        [key]: 'x',
      })
      expect(res.ok).toBe(false)
      if (res.ok) continue
      expect(res.error.code).toBe('UNKNOWN_FIELD')
    }

    const protoRootJson = '{"version":1,"scope":"all","match":"all","conditions":[],"__proto__":{"polluted":true}}'
    const protoRootRes = parseSavedQuery(protoRootJson)
    expect(protoRootRes.ok).toBe(false)
    if (!protoRootRes.ok) {
      expect(protoRootRes.error.code).toBe('UNKNOWN_FIELD')
    }

    for (const key of ['color', 'domain', 'rawSql', 'constructor', 'prototype']) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'tag', op: 'eq', value: UUID_A, [key]: 1 }],
      })
      expect(res.ok).toBe(false)
      if (res.ok) continue
      expect(res.error.code).toBe('UNKNOWN_FIELD')
    }

    const protoCondJson = `{"version":1,"scope":"all","match":"all","conditions":[{"field":"tag","op":"eq","value":"${UUID_A}","__proto__":{"a":1}}]}`
    const protoCondRes = parseSavedQuery(protoCondJson)
    expect(protoCondRes.ok).toBe(false)
    if (!protoCondRes.ok) {
      expect(protoCondRes.error.code).toBe('UNKNOWN_FIELD')
    }
  })

  it('rejects unsupported operators and never widens rating eq 1..4', () => {
    for (const op of ['regex', 'fts', 'any', 'not_in', 'exact_set', 'lte', 'neq']) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'text', op, value: 'кот' }],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED_OPERATOR')
    }

    for (const value of [1, 2, 3, 4]) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'rating', op: 'eq', value }],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED_OPERATOR')
    }

    for (const match of ['any', 'or', 'not', 'none']) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match,
        conditions: [],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED_OPERATOR')
    }
  })

  it('rejects unsupported nesting at root and condition level', () => {
    for (const key of ['groups', 'children', 'not', 'or', 'and', 'any', 'all', 'nested', 'rules']) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [],
        [key]: [],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED_NESTING')
    }

    for (const key of ['conditions', 'groups', 'children', 'not', 'or', 'and', 'match', 'logic', 'rules']) {
      const res = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ [key]: [] }],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED_NESTING')
    }

    const groupType = parseSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ type: 'group', field: 'text', op: 'literal', value: 'кот' }],
    })
    expect(groupType.ok).toBe(false)
    if (!groupType.ok) expect(groupType.error.code).toBe('UNSUPPORTED_NESTING')

    const nestedArray = parseSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [[]],
    })
    expect(nestedArray.ok).toBe(false)
    if (!nestedArray.ok) expect(nestedArray.error.code).toBe('UNSUPPORTED_NESTING')
  })

  it('rejects invalid JSON, oversized payloads including multibyte UTF-8, invalid limits, and non-plain objects', () => {
    expect(parseSavedQuery('{bad json').ok).toBe(false)
    const badJson = parseSavedQuery('{bad json')
    if (!badJson.ok) expect(badJson.error.code).toBe('INVALID_JSON')

    const nonPlain = parseSavedQuery(new Date())
    expect(nonPlain.ok).toBe(false)
    if (!nonPlain.ok) expect(nonPlain.error.code).toBe('INVALID_QUERY')

    // Exceeds byte limit via ASCII length.
    const bigAscii = JSON.stringify({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [],
      pad: 'a'.repeat(MAX_QUERY_JSON_BYTES),
    })
    const bigAsciiRes = parseSavedQuery(bigAscii)
    expect(bigAsciiRes.ok).toBe(false)
    if (!bigAsciiRes.ok) expect(bigAsciiRes.error.code).toBe('INVALID_JSON')

    // Less than MAX_QUERY_JSON_BYTES code units, but exceeds 64 KiB in UTF-8 bytes!
    const multibytePad = 'ё'.repeat(Math.floor(MAX_QUERY_JSON_BYTES / 2) + 10)
    expect(multibytePad.length).toBeLessThan(MAX_QUERY_JSON_BYTES)
    const bigUtf8 = `{"version":1,"scope":"all","match":"all","conditions":[],"x":"${multibytePad}"}`
    expect(bigUtf8.length).toBeLessThan(MAX_QUERY_JSON_BYTES)
    expect(new TextEncoder().encode(bigUtf8).byteLength).toBeGreaterThan(MAX_QUERY_JSON_BYTES)
    const bigUtf8Res = parseSavedQuery(bigUtf8)
    expect(bigUtf8Res.ok).toBe(false)
    if (!bigUtf8Res.ok) expect(bigUtf8Res.error.code).toBe('INVALID_JSON')

    // Search length > MAX_QUERY_SEARCH_LENGTH and NUL byte.
    const longSearch = parseSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'text', op: 'literal', value: 'a'.repeat(MAX_QUERY_SEARCH_LENGTH + 1) }],
    })
    expect(longSearch.ok).toBe(false)
    if (!longSearch.ok) expect(longSearch.error.code).toBe('INVALID_VALUE')

    const nulSearch = parseSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'text', op: 'literal', value: 'cat\0dog' }],
    })
    expect(nulSearch.ok).toBe(false)
    if (!nulSearch.ok) expect(nulSearch.error.code).toBe('INVALID_VALUE')

    // Exceeds MAX_QUERY_CONDITIONS.
    const tooManyConds = parseSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: Array.from({ length: MAX_QUERY_CONDITIONS + 1 }, (_, i) => ({
        field: 'tag',
        op: 'eq',
        value: makeUuid(i),
      })),
    })
    expect(tooManyConds.ok).toBe(false)
    if (!tooManyConds.ok) expect(tooManyConds.error.code).toBe('INVALID_VALUE')

    // Exceeds MAX_QUERY_TAG_IDS across conditions.
    const tooManyTags = parseSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [
        {
          field: 'tag',
          op: 'all',
          value: Array.from({ length: MAX_QUERY_TAG_IDS + 1 }, (_, i) => makeUuid(i)),
        },
      ],
    })
    expect(tooManyTags.ok).toBe(false)
    if (!tooManyTags.ok) expect(tooManyTags.error.code).toBe('INVALID_VALUE')
  })

  it('rejects conflicting conditions and scopes', () => {
    const cases: Array<Record<string, unknown>> = [
      {
        version: 1,
        scope: 'inbox',
        match: 'all',
        conditions: [{ field: 'folder', op: 'in_tree', value: UUID_A }],
      },
      {
        version: 1,
        scope: 'all',
        includeSubfolders: true,
        match: 'all',
        conditions: [],
      },
      {
        version: 1,
        scope: 'all',
        folderId: UUID_A,
        match: 'all',
        conditions: [],
      },
      {
        version: 1,
        scope: 'all',
        batchId: UUID_B,
        match: 'all',
        conditions: [],
      },
      {
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [
          { field: 'text', op: 'literal', value: 'a' },
          { field: 'text', op: 'literal', value: 'b' },
        ],
      },
      {
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [
          { field: 'folder', op: 'in_tree', value: UUID_A },
          { field: 'folder', op: 'eq', value: UUID_B },
        ],
      },
      {
        version: 1,
        scope: 'folder',
        folderId: UUID_A,
        includeSubfolders: true,
        match: 'all',
        conditions: [{ field: 'folder', op: 'eq', value: UUID_A }],
      },
      {
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [
          { field: 'rating', op: 'eq', value: 0 },
          { field: 'rating', op: 'gte', value: 3 },
        ],
      },
      {
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [
          { field: 'mediaKind', op: 'eq', value: 'image' },
          { field: 'mediaKind', op: 'eq', value: 'video' },
        ],
      },
    ]

    for (const doc of cases) {
      const res = parseSavedQuery(doc)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('CONFLICTING_CONDITION')
    }
  })

  it('rejects raw names and paths as ID references', () => {
    for (const badId of ['ёж', 'Эскизы', 'A / B', '']) {
      const tagRes = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'tag', op: 'eq', value: badId }],
      })
      expect(tagRes.ok).toBe(false)
      if (!tagRes.ok) expect(tagRes.error.code).toBe('INVALID_ID_REFERENCE')

      const folderRes = parseSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'folder', op: 'in_tree', value: badId }],
      })
      expect(folderRes.ok).toBe(false)
      if (!folderRes.ok) expect(folderRes.error.code).toBe('INVALID_ID_REFERENCE')
    }
  })

  it('reports missing folder/tag references without stripping IDs from compiled AssetQuery', () => {
    const taxonomy = makeTaxonomy([UUID_A], [UUID_B])
    const doc: SavedQueryV1 = {
      version: 1,
      scope: 'folder',
      folderId: UUID_MISSING_FOLDER,
      includeSubfolders: true,
      match: 'all',
      conditions: [
        { field: 'folder', op: 'in_tree', value: UUID_MISSING_FOLDER },
        { field: 'tag', op: 'eq', value: UUID_MISSING_TAG },
        { field: 'tag', op: 'all', value: [UUID_B, UUID_MISSING_TAG] },
      ],
    }

    const compiled = compileSavedQuery(doc, taxonomy)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return

    expect(compiled.missingReferences).toEqual([
      { kind: 'folder', id: UUID_MISSING_FOLDER },
      { kind: 'tag', id: UUID_MISSING_TAG },
    ])
    expect(compiled.assetQuery.scope).toBe('folder')
    expect(compiled.assetQuery.folderId).toBe(UUID_MISSING_FOLDER)
    expect(compiled.assetQuery.tagIds).toEqual([UUID_MISSING_TAG, UUID_B])

    expect(inspectSavedQueryReferences(doc, taxonomy)).toEqual(compiled.missingReferences)
    expect(inspectAssetQueryReferences(compiled.assetQuery, taxonomy.folders, taxonomy.tags)).toEqual(
      compiled.missingReferences,
    )
  })

  it('preserves literal search strings verbatim and does not leak caller mutations', () => {
    const literals = [
      'ёж',
      'еж',
      '3D',
      'C#',
      '"рыжий"',
      '"""',
      'NOT OR AND NEAR * ^ : ( )',
      '---',
      'a"b',
      'кот:1',
      '  ёж  ',
    ]
    for (const literal of literals) {
      const compiled = compileSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'text', op: 'literal', value: literal }],
      })
      expect(compiled.ok).toBe(true)
      if (!compiled.ok) continue
      expect(compiled.assetQuery.search).toBe(literal)
    }

    const input: SavedQueryV1 = {
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'tag', op: 'all', value: [UUID_A, UUID_B] }],
    }
    const parsed = parseSavedQuery(input)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const compiled = compileSavedQuery(input)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return

    const tagCond = input.conditions[0]
    if (tagCond.field === 'tag' && tagCond.op === 'all') {
      tagCond.value.push(UUID_C)
    }
    input.conditions.push({ field: 'mediaKind', op: 'eq', value: 'video' })

    expect(parsed.query.conditions).toHaveLength(1)
    expect(parsed.query.conditions[0]).toEqual({ field: 'tag', op: 'all', value: [UUID_A, UUID_B] })
    expect(compiled.assetQuery.tagIds).toEqual([UUID_A, UUID_B])
    expect(compiled.assetQuery.mediaKind).toBeUndefined()
  })
})

describe.runIf(process.platform === 'win32')('J1.1 / J1.2 / J1.3 · query-model SQLite Vault integration', () => {
  const plate = resolve(import.meta.dirname, '../../../../fixtures/plate.png')
  let temp: string
  let root: string
  let vault: VaultHandle

  beforeEach(() => {
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-j1-'))
    root = join(temp, 'Vault')
    vault = openVault(root)
  }, 15_000)

  afterEach(() => {
    vault.close()
    rmSync(temp, { recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  function stageSource(name: string): string {
    const target = join(temp, name)
    copyFileSync(plate, target)
    return target
  }

  async function importNamed(names: string[]) {
    const paths = names.map(name => stageSource(name))
    const result = await vault.importFiles(paths, { keepCopies: true })
    expect(result.imported).toBe(names.length)
    return result.items.map(item => item.assetId!)
  }

  function runCompiled(doc: SavedQueryV1) {
    const compiled = compileSavedQuery(doc, vault.getTaxonomy())
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) throw new Error(compiled.error.message)
    return {
      compiled,
      page: vault.queryAssets(compiled.assetQuery),
    }
  }

  function collectAllPages(query: AssetQuery, limit: number): string[] {
    const ids: string[] = []
    let cursor: AssetQueryCursor | null = null
    for (let guard = 0; guard < 100; guard++) {
      const page = vault.queryAssets(query, cursor, limit)
      ids.push(...page.items.map(i => i.id))
      if (!page.nextCursor) {
        expect(ids).toHaveLength(page.total)
        return ids
      }
      cursor = page.nextCursor
    }
    throw new Error('Pagination did not terminate')
  }

  it('executes literal FTS5, exact tag ё vs е, йод vs иод, 3D/C#, trigram, and hostile operators', async () => {
    const [aHedgehog, aMini, aCloak, aIodine, aIon] = await importNamed([
      'hedgehog.png',
      'mini.png',
      'red_cloak_v2.png',
      'iodine.png',
      'ion.png',
    ])

    const tagYo = vault.addTagByNameToAssets([aHedgehog], 'ёж')
    const tagE = vault.addTagByNameToAssets([aMini], 'еж')
    vault.addTagByNameToAssets([aCloak], '3D')
    vault.addTagByNameToAssets([aCloak], 'C#')
    vault.updateAssetMeta(aHedgehog, { title: 'Колючий ёж', notes: 'лесной зверь' })
    vault.updateAssetMeta(aMini, { title: 'Маленький ежик', notes: 'утренний эскиз' })
    vault.updateAssetMeta(aCloak, { title: 'Кот "рыжий"', notes: 'плащ героя' })
    vault.updateAssetMeta(aIodine, { title: 'йод', author: 'Аптекарь' })
    vault.updateAssetMeta(aIon, { title: 'иод', author: 'Физик' })

    const yoText = runCompiled({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'text', op: 'literal', value: 'ёж' }],
    })
    expect(new Set(yoText.page.items.map(i => i.id))).toEqual(new Set([aHedgehog, aMini]))

    const eText = runCompiled({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'text', op: 'literal', value: 'еж' }],
    })
    expect(new Set(eText.page.items.map(i => i.id))).toEqual(new Set([aHedgehog, aMini]))

    // Exact tag ID keeps ё and е strictly distinct.
    expect(
      runCompiled({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'tag', op: 'eq', value: tagYo.id }],
      }).page.items.map(i => i.id),
    ).toEqual([aHedgehog])
    expect(
      runCompiled({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'tag', op: 'eq', value: tagE.id }],
      }).page.items.map(i => i.id),
    ).toEqual([aMini])

    // 3D and C# match; 2-char 'lo' does NOT trigram-match 'cloak'.
    for (const term of ['3D', 'C#', 'cloak', 'oak_v2', '"рыжий"']) {
      expect(
        runCompiled({
          version: 1,
          scope: 'all',
          match: 'all',
          conditions: [{ field: 'text', op: 'literal', value: term }],
        }).page.items.map(i => i.id),
      ).toEqual([aCloak])
    }
    expect(
      runCompiled({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'text', op: 'literal', value: 'lo' }],
      }).page.items,
    ).toEqual([])

    // йод vs иод distinct.
    expect(
      runCompiled({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'text', op: 'literal', value: 'йод' }],
      }).page.items.map(i => i.id),
    ).toEqual([aIodine])
    expect(
      runCompiled({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'text', op: 'literal', value: 'иод' }],
      }).page.items.map(i => i.id),
    ).toEqual([aIon])

    // FTS5 operator payloads execute literally without syntax errors.
    for (const evil of ['"""', 'NOT OR AND NEAR * ^ : ( )', '---', 'a"b', 'кот:1']) {
      const { page } = runCompiled({
        version: 1,
        scope: 'all',
        match: 'all',
        conditions: [{ field: 'text', op: 'literal', value: evil }],
      })
      expect(page.total).toBe(0)
      expect(page.items).toEqual([])
    }
  })

  it('survives tag and folder renames via immutable IDs and returns empty on missing IDs', async () => {
    const [a1, a2] = await importNamed(['first.png', 'second.png'])
    const tag = vault.addTagByNameToAssets([a1], 'Кот')
    const folder = vault.createFolder({ name: 'Эскизы' })
    vault.setAssetsFolder([a1], folder.id, true)
    vault.setAssetsTag([a2], tag.id, false)

    const savedByIds: SavedQueryV1 = {
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [
        { field: 'folder', op: 'in_tree', value: folder.id },
        { field: 'tag', op: 'eq', value: tag.id },
      ],
    }

    expect(runCompiled(savedByIds).page.items.map(i => i.id)).toEqual([a1])

    vault.renameTag(tag.id, 'Рысь')
    vault.renameFolder(folder.id, 'Наброски')

    const afterRename = runCompiled(savedByIds)
    expect(afterRename.compiled.missingReferences).toEqual([])
    expect(afterRename.page.items.map(i => i.id)).toEqual([a1])

    // Missing tag and missing folder IDs yield missingReferences + empty result.
    const missingTag = runCompiled({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'tag', op: 'eq', value: UUID_MISSING_TAG }],
    })
    expect(missingTag.compiled.missingReferences).toEqual([{ kind: 'tag', id: UUID_MISSING_TAG }])
    expect(missingTag.page.total).toBe(0)
    expect(missingTag.page.items).toEqual([])

    const missingFolder = runCompiled({
      version: 1,
      scope: 'all',
      match: 'all',
      conditions: [{ field: 'folder', op: 'in_tree', value: UUID_MISSING_FOLDER }],
    })
    expect(missingFolder.compiled.missingReferences).toEqual([
      { kind: 'folder', id: UUID_MISSING_FOLDER },
    ])
    expect(missingFolder.page.total).toBe(0)
    expect(missingFolder.page.items).toEqual([])
  })

  it('paginates compiled queries consistently across all 5 sorts with page sizes 1, 3, 7 and equal-key tie-breaking', async () => {
    const ids = await importNamed(['d.png', 'b.png', 'c.png', 'a.png', 'e.png', 'f.png', 'g.png'])
    // Force equal rating across multiple items and verify docid tie-breaking stays stable across pages.
    vault.setAssetsRating([ids[0], ids[1]], 4)
    vault.setAssetsRating([ids[2]], 2)

    const sorts: AssetSort[] = ['added_desc', 'added_asc', 'rating_desc', 'name_asc', 'relevance']
    for (const sort of sorts) {
      const compiled = compileSavedQuery({
        version: 1,
        scope: 'all',
        match: 'all',
        sort,
        conditions: sort === 'relevance' ? [{ field: 'text', op: 'literal', value: 'png' }] : [],
      })
      expect(compiled.ok).toBe(true)
      if (!compiled.ok) continue

      const full = collectAllPages(compiled.assetQuery, 100)
      expect(new Set(full).size).toBe(7)
      for (const pageSize of [1, 3, 7]) {
        expect(collectAllPages(compiled.assetQuery, pageSize)).toEqual(full)
      }
    }

    // Explicitly verify rating_desc equal-key tie-breaking matches (rating DESC, addedAt DESC, docid DESC).
    const ratingCompiled = compileSavedQuery({
      version: 1,
      scope: 'all',
      match: 'all',
      sort: 'rating_desc',
      conditions: [],
    })
    expect(ratingCompiled.ok).toBe(true)
    if (!ratingCompiled.ok) return
    const firstPage = vault.queryAssets(ratingCompiled.assetQuery, null, 2)
    expect(firstPage.items.map(i => i.rating)).toEqual([4, 4])
    const [first, second] = firstPage.items
    expect(first.addedAt > second.addedAt || (first.addedAt === second.addedAt && first.docid > second.docid)).toBe(true)
  })
})
