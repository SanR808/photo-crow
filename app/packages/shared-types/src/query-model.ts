import { advancedTagIds, parseAdvanced, type AdvancedGroup } from './advanced'
import { isQueryUuid } from './query-uuid'
export { isQueryUuid }
export * from './advanced'

export const ADVANCED_QUERY_VERSION = 2 as const
export const QUERY_MODEL_VERSION = 1 as const
export const MAX_QUERY_CONDITIONS = 64
export const MAX_QUERY_TAG_IDS = 500
export const MAX_QUERY_SEARCH_LENGTH = 200
export const MAX_QUERY_JSON_BYTES = 64 * 1024

export const ALLOWED_QUERY_SCOPES = [
  'all',
  'inbox',
  'untagged',
  'unfoldered',
  'missing',
  'trash',
  'folder',
  'batch',
] as const

export const ALLOWED_QUERY_SORTS = [
  'relevance',
  'added_desc',
  'added_asc',
  'rating_desc',
  'name_asc',
] as const

export const ALLOWED_QUERY_MEDIA_KINDS = [
  'image',
  'animation',
  'video',
  'document',
  'design',
  'font',
  'audio',
] as const

export type AssetScope = (typeof ALLOWED_QUERY_SCOPES)[number]
export type AssetSort = (typeof ALLOWED_QUERY_SORTS)[number]
export type MediaKind = (typeof ALLOWED_QUERY_MEDIA_KINDS)[number]
export type RatingFilter = 'any' | 'unrated' | '1+' | '2+' | '3+' | '4+' | '5'
export type ColorFilter = { hex: string; tolerance: number }

// Transient discovery modes never enter saved searches or metadata exports.
// Only Main can attach recentIds after checking the active session.
export type Discovery = { kind: 'random'; seed: number }
  | { kind: 'old'; before: number; sessionId?: string; recentIds?: string[] }

export type AssetQuery = {
  discovery?: Discovery
  scope: AssetScope
  folderId?: string | null
  batchId?: string | null
  includeSubfolders?: boolean
  tagIds?: string[]
  ratingFilter?: RatingFilter
  mediaKind?: MediaKind | null
  orientation?: Orientation | null
  domain?: string
  format?: string
  advanced?: AdvancedGroup
  color?: ColorFilter
  search?: string
  sort?: AssetSort
}

type QueryReferences = {
  folders: readonly { id: string }[]
  tags: readonly { id: string }[]
}

export const ALLOWED_QUERY_MATCH_MODES = ['all'] as const

export const ALLOWED_QUERY_FIELDS = [
  'text',
  'tag',
  'folder',
  'rating',
  'mediaKind',
  'orientation',
  'domain',
  'format',
  'color',
] as const

export const ALLOWED_OPERATORS_BY_FIELD = {
  text: ['literal'],
  tag: ['eq', 'all'],
  folder: ['in_tree', 'eq'],
  rating: ['eq', 'gte'],
  mediaKind: ['eq'],
  orientation: ['eq'],
  domain: ['eq'],
  format: ['eq'],
  color: ['near'],
} as const

export type QueryMatchMode = (typeof ALLOWED_QUERY_MATCH_MODES)[number]
export type QueryField = (typeof ALLOWED_QUERY_FIELDS)[number]

export type QueryConditionV1 =
  | { field: 'text'; op: 'literal'; value: string }
  | { field: 'tag'; op: 'eq'; value: string }
  | { field: 'tag'; op: 'all'; value: string[] }
  | { field: 'folder'; op: 'in_tree' | 'eq'; value: string }
  | { field: 'rating'; op: 'eq'; value: 0 | 5 }
  | { field: 'rating'; op: 'gte'; value: 1 | 2 | 3 | 4 | 5 }
  | { field: 'mediaKind'; op: 'eq'; value: MediaKind }
  | { field: 'orientation'; op: 'eq'; value: Orientation }
  | { field: 'domain' | 'format'; op: 'eq'; value: string }
  | { field: 'color'; op: 'near'; value: ColorFilter }

export function normalizeColorFilter(value: unknown): ColorFilter | null {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== 2 ||
      !hasOwn(value, 'hex') || !hasOwn(value, 'tolerance')) return null
  const { hex, tolerance } = value
  if (typeof hex !== 'string' || !/^#[\da-f]{6}$/i.test(hex) ||
      typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 0.3) return null
  return { hex: hex.toUpperCase(), tolerance }
}

export type Orientation = 'portrait' | 'landscape' | 'square'

export function isOrientation(value: unknown): value is Orientation {
  return value === 'portrait' || value === 'landscape' || value === 'square'
}

export function normalizeQueryFilter(field: 'domain' | 'format', value: unknown): string | null {
  if (typeof value !== 'string') return null
  const input = value.trim().toLowerCase()
  if (field === 'format') return /^\.?[a-z0-9]{1,16}$/.test(input) ? input.replace(/^\./, '') : null
  if (!input || input.length > 253 || /[^\p{L}\p{M}\p{N}.-]/u.test(input)) return null
  try {
    const host = new URL('https://' + input).hostname
    return host.length <= 253 && host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
      ? host : null
  } catch {
    return null
  }
}

export function normalizeSmartName(value: unknown): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return null
  const name = value.trim().normalize('NFC')
  return name && name.length <= 120 ? name : null
}

export type SmartFolder = {
  id: string
  name: string
  color: string | null
  icon: string | null
  sortOrder: number
  query: SavedQuery
  createdAt: number
}

export type SavedQueryV1 = {
  version: typeof QUERY_MODEL_VERSION
  scope: AssetScope
  folderId?: string | null
  batchId?: string | null
  includeSubfolders?: boolean
  match: QueryMatchMode
  conditions: QueryConditionV1[]
  sort?: AssetSort
}

export type SavedQueryV2 = Omit<SavedQueryV1, 'version'> & {
  version: typeof ADVANCED_QUERY_VERSION
  advanced: AdvancedGroup
}
export type SavedQuery = SavedQueryV1 | SavedQueryV2

export type QueryModelErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_QUERY'
  | 'UNSUPPORTED_VERSION'
  | 'UNKNOWN_FIELD'
  | 'UNSUPPORTED_OPERATOR'
  | 'UNSUPPORTED_NESTING'
  | 'INVALID_ID_REFERENCE'
  | 'CONFLICTING_CONDITION'
  | 'INVALID_VALUE'

export type QueryModelError = {
  code: QueryModelErrorCode
  path: string
  message: string
}

export type MissingQueryReference = {
  kind: 'folder' | 'tag'
  id: string
}

export type QueryParseResult =
  | { ok: true; query: SavedQuery }
  | { ok: false; error: QueryModelError }

export type QueryCompileResult =
  | {
      ok: true
      savedQuery: SavedQuery
      assetQuery: AssetQuery
      missingReferences: MissingQueryReference[]
    }
  | { ok: false; error: QueryModelError }

const ALLOWED_SCOPE_SET = new Set<string>(ALLOWED_QUERY_SCOPES)
const ALLOWED_SORT_SET = new Set<string>(ALLOWED_QUERY_SORTS)
const ALLOWED_MEDIA_KIND_SET = new Set<string>(ALLOWED_QUERY_MEDIA_KINDS)
const ALLOWED_FIELD_SET = new Set<string>(ALLOWED_QUERY_FIELDS)

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const ROOT_ALLOWED_KEYS = new Set([
  'version',
  'scope',
  'folderId',
  'batchId',
  'includeSubfolders',
  'match',
  'conditions',
  'sort',
])

const ROOT_NESTING_KEYS = new Set([
  'groups',
  'children',
  'not',
  'or',
  'and',
  'any',
  'all',
  'nested',
  'rules',
])

const CONDITION_ALLOWED_KEYS = new Set(['field', 'op', 'value'])

const CONDITION_NESTING_KEYS = new Set([
  'conditions',
  'groups',
  'children',
  'not',
  'or',
  'and',
  'match',
  'logic',
  'rules',
])

const UNSUPPORTED_MATCH_MODES = new Set(['any', 'or', 'not', 'none'])

const utf8Encoder = new TextEncoder()

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function fail(code: QueryModelErrorCode, path: string, message: string): QueryParseResult {
  return { ok: false, error: { code, path, message } }
}

export function parseSavedQuery(input: unknown): QueryParseResult {
  let candidate: unknown = input

  if (typeof input === 'string') {
    if (input.length > MAX_QUERY_JSON_BYTES) {
      return fail(
        'INVALID_JSON',
        '$',
        `Размер JSON запроса превышает лимит ${MAX_QUERY_JSON_BYTES} байт.`,
      )
    }
    const byteLength = utf8Encoder.encode(input).byteLength
    if (byteLength > MAX_QUERY_JSON_BYTES) {
      return fail(
        'INVALID_JSON',
        '$',
        `Размер JSON запроса (${byteLength} байт UTF-8) превышает лимит ${MAX_QUERY_JSON_BYTES} байт.`,
      )
    }
    try {
      candidate = JSON.parse(input)
    } catch {
      return fail('INVALID_JSON', '$', 'Некорректный JSON сохранённого запроса.')
    }
  }

  if (!isPlainObject(candidate)) {
    return fail('INVALID_QUERY', '$', 'Запрос должен быть обычным объектом JSON.')
  }

  // Check schema version before inspecting any other fields.
  const advancedVersion = candidate.version === ADVANCED_QUERY_VERSION
  if (!hasOwn(candidate, 'version') || (!advancedVersion && candidate.version !== QUERY_MODEL_VERSION)) {
    return fail(
      'UNSUPPORTED_VERSION',
      '$.version',
      'Поддерживаются версии запроса 1 и 2.',
    )
  }

  const rootKeys = Object.getOwnPropertyNames(candidate)

  for (const key of rootKeys) {
    if (PROTOTYPE_KEYS.has(key)) {
      return fail('UNKNOWN_FIELD', `$.${key}`, `Недопустимое служебное поле «${key}».`)
    }
  }

  for (const key of rootKeys) {
    if (ROOT_NESTING_KEYS.has(key)) {
      return fail(
        'UNSUPPORTED_NESTING',
        `$.${key}`,
        `Вложенность и булевы группы («${key}») не поддерживаются в версии ${candidate.version}.`,
      )
    }
  }

  for (const key of rootKeys) {
    if (!ROOT_ALLOWED_KEYS.has(key) && !(advancedVersion && key === 'advanced')) {
      return fail('UNKNOWN_FIELD', `$.${key}`, `Неизвестное поле запроса «${key}».`)
    }
  }

  const tree = advancedVersion ? parseAdvanced(candidate.advanced) : null
  if (tree && !tree.ok) return tree

  const rawScope = candidate.scope
  if (typeof rawScope !== 'string' || !ALLOWED_SCOPE_SET.has(rawScope)) {
    return fail('INVALID_VALUE', '$.scope', 'Указана недопустимая область поиска.')
  }
  const scope = rawScope as AssetScope

  let folderId: string | undefined
  if (scope === 'folder') {
    if (!isQueryUuid(candidate.folderId)) {
      return fail(
        'INVALID_ID_REFERENCE',
        '$.folderId',
        'Для области «folder» требуется корректный UUID папки.',
      )
    }
    folderId = candidate.folderId
  } else if (candidate.folderId !== undefined && candidate.folderId !== null) {
    return fail(
      'CONFLICTING_CONDITION',
      '$.folderId',
      `Поле folderId нельзя задавать для области «${scope}».`,
    )
  }

  let batchId: string | undefined
  if (scope === 'batch') {
    if (!isQueryUuid(candidate.batchId)) {
      return fail(
        'INVALID_ID_REFERENCE',
        '$.batchId',
        'Для области «batch» требуется корректный UUID пакета импорта.',
      )
    }
    batchId = candidate.batchId
  } else if (candidate.batchId !== undefined && candidate.batchId !== null) {
    return fail(
      'CONFLICTING_CONDITION',
      '$.batchId',
      `Поле batchId нельзя задавать для области «${scope}».`,
    )
  }

  let includeSubfolders: boolean | undefined
  if (candidate.includeSubfolders !== undefined) {
    if (typeof candidate.includeSubfolders !== 'boolean') {
      return fail(
        'INVALID_VALUE',
        '$.includeSubfolders',
        'Поле includeSubfolders должно быть логическим значением.',
      )
    }
    if (scope !== 'folder') {
      return fail(
        'CONFLICTING_CONDITION',
        '$.includeSubfolders',
        `Поле includeSubfolders допустимо только для области «folder», но указано «${scope}».`,
      )
    }
    includeSubfolders = candidate.includeSubfolders
  }

  if (!hasOwn(candidate, 'match') || candidate.match === undefined) {
    return fail('INVALID_VALUE', '$.match', 'Требуется указать режим совпадения match.')
  }
  if (candidate.match !== 'all') {
    if (typeof candidate.match === 'string' && UNSUPPORTED_MATCH_MODES.has(candidate.match)) {
      return fail(
        'UNSUPPORTED_OPERATOR',
        '$.match',
        `В версии ${candidate.version} поддерживается только режим match: "all" (получено «${candidate.match}»).`,
      )
    }
    return fail(
      'UNSUPPORTED_OPERATOR',
      '$.match',
      `В версии ${candidate.version} поддерживается только режим match: "all".`,
    )
  }

  let sort: AssetSort | undefined
  if (hasOwn(candidate, 'sort') && candidate.sort !== undefined) {
    if (typeof candidate.sort !== 'string' || !ALLOWED_SORT_SET.has(candidate.sort)) {
      return fail('INVALID_VALUE', '$.sort', 'Указан недопустимый порядок сортировки.')
    }
    sort = candidate.sort as AssetSort
  }

  const rawConditions = candidate.conditions
  if (!Array.isArray(rawConditions)) {
    return fail('INVALID_VALUE', '$.conditions', 'Поле conditions должно быть массивом условий.')
  }
  if (rawConditions.length > MAX_QUERY_CONDITIONS) {
    return fail(
      'INVALID_VALUE',
      '$.conditions',
      `Число условий превышает лимит ${MAX_QUERY_CONDITIONS}.`,
    )
  }

  const conditions: QueryConditionV1[] = []
  const uniqueTagIds = new Set<string>()
  let seenText = false
  let seenFolder = false
  let seenRating = false
  let seenMediaKind = false

  for (let i = 0; i < rawConditions.length; i++) {
    const condPath = `$.conditions[${i}]`
    const rawCond = rawConditions[i]

    if (Array.isArray(rawCond)) {
      return fail(
        'UNSUPPORTED_NESTING',
        condPath,
        `Вложенные массивы условий не поддерживаются в версии ${candidate.version}.`,
      )
    }
    if (!isPlainObject(rawCond)) {
      return fail('INVALID_QUERY', condPath, 'Каждое условие должно быть обычным объектом.')
    }

    const condKeys = Object.getOwnPropertyNames(rawCond)

    for (const key of condKeys) {
      if (PROTOTYPE_KEYS.has(key)) {
        return fail('UNKNOWN_FIELD', `${condPath}.${key}`, `Недопустимое служебное поле «${key}».`)
      }
    }

    for (const key of condKeys) {
      if (CONDITION_NESTING_KEYS.has(key)) {
        return fail(
          'UNSUPPORTED_NESTING',
          `${condPath}.${key}`,
          `Вложенность условий («${key}») не поддерживается в версии ${candidate.version}.`,
        )
      }
    }
    if (rawCond.type === 'group') {
      return fail(
        'UNSUPPORTED_NESTING',
        `${condPath}.type`,
        `Группы условий не поддерживаются в версии ${QUERY_MODEL_VERSION}.`,
      )
    }

    for (const key of condKeys) {
      if (!CONDITION_ALLOWED_KEYS.has(key)) {
        return fail('UNKNOWN_FIELD', `${condPath}.${key}`, `Неизвестное поле условия «${key}».`)
      }
    }

    const rawField = rawCond.field
    if (typeof rawField !== 'string' || !ALLOWED_FIELD_SET.has(rawField)) {
      return fail('UNKNOWN_FIELD', `${condPath}.field`, 'Указано неизвестное поле условия.')
    }
    const field = rawField as QueryField

    const rawOp = rawCond.op
    const allowedOps: readonly string[] = ALLOWED_OPERATORS_BY_FIELD[field]
    if (typeof rawOp !== 'string' || !allowedOps.includes(rawOp)) {
      return fail(
        'UNSUPPORTED_OPERATOR',
        `${condPath}.op`,
        `Оператор не поддерживается для поля «${field}».`,
      )
    }

    const rawValue = rawCond.value
    switch (field) {
      case 'text': {
        if (
          typeof rawValue !== 'string' ||
          rawValue.includes('\0') ||
          rawValue.length > MAX_QUERY_SEARCH_LENGTH ||
          rawValue.trim().length === 0
        ) {
          return fail(
            'INVALID_VALUE',
            `${condPath}.value`,
            `Текстовый запрос должен быть непустой строкой без нулевых байтов длиной не более ${MAX_QUERY_SEARCH_LENGTH} символов.`,
          )
        }
        if (seenText) {
          return fail(
            'CONFLICTING_CONDITION',
            condPath,
            'Допускается не более одного текстового условия.',
          )
        }
        seenText = true
        conditions.push({ field: 'text', op: 'literal', value: rawValue })
        break
      }

      case 'tag': {
        if (rawOp === 'eq') {
          if (!isQueryUuid(rawValue)) {
            return fail(
              'INVALID_ID_REFERENCE',
              `${condPath}.value`,
              'Для условия tag требуется корректный UUID тега.',
            )
          }
          uniqueTagIds.add(rawValue)
          if (uniqueTagIds.size > MAX_QUERY_TAG_IDS) {
            return fail(
              'INVALID_VALUE',
              `${condPath}.value`,
              `Суммарное число уникальных тегов превышает лимит ${MAX_QUERY_TAG_IDS}.`,
            )
          }
          conditions.push({ field: 'tag', op: 'eq', value: rawValue })
        } else {
          if (!Array.isArray(rawValue) || rawValue.length === 0) {
            return fail(
              'INVALID_VALUE',
              `${condPath}.value`,
              'Для оператора tag/all требуется непустой массив UUID тегов.',
            )
          }
          const clonedIds: string[] = []
          for (let j = 0; j < rawValue.length; j++) {
            const tagId = rawValue[j]
            if (!isQueryUuid(tagId)) {
              return fail(
                'INVALID_ID_REFERENCE',
                `${condPath}.value[${j}]`,
                'Каждый элемент tag/all должен быть корректным UUID тега.',
              )
            }
            uniqueTagIds.add(tagId)
            if (uniqueTagIds.size > MAX_QUERY_TAG_IDS) {
              return fail(
                'INVALID_VALUE',
                `${condPath}.value[${j}]`,
                `Суммарное число уникальных тегов превышает лимит ${MAX_QUERY_TAG_IDS}.`,
              )
            }
            clonedIds.push(tagId)
          }
          conditions.push({ field: 'tag', op: 'all', value: clonedIds })
        }
        break
      }

      case 'folder': {
        if (!isQueryUuid(rawValue)) {
          return fail(
            'INVALID_ID_REFERENCE',
            `${condPath}.value`,
            'Для условия folder требуется корректный UUID папки.',
          )
        }
        if (seenFolder) {
          return fail(
            'CONFLICTING_CONDITION',
            condPath,
            'Допускается не более одного условия по папке.',
          )
        }
        seenFolder = true
        const op = rawOp as 'in_tree' | 'eq'
        if (scope !== 'all') {
          const matchesScope =
            scope === 'folder' &&
            folderId === rawValue &&
            (includeSubfolders !== false) === (op === 'in_tree')
          if (!matchesScope) {
            return fail(
              'CONFLICTING_CONDITION',
              condPath,
              `Условие по папке конфликтует с областью «${scope}» или параметрами папки запроса.`,
            )
          }
        }
        conditions.push({ field: 'folder', op, value: rawValue })
        break
      }

      case 'rating': {
        if (rawOp === 'eq') {
          if (typeof rawValue === 'number' && Number.isInteger(rawValue) && rawValue >= 1 && rawValue <= 4) {
            return fail(
              'UNSUPPORTED_OPERATOR',
              `${condPath}.op`,
              `Точное равенство рейтинга ${rawValue} не поддерживается; используйте оператор «gte».`,
            )
          }
          if (rawValue !== 0 && rawValue !== 5) {
            return fail(
              'INVALID_VALUE',
              `${condPath}.value`,
              'Для оператора rating/eq допустимы только значения 0 или 5.',
            )
          }
          if (seenRating) {
            return fail(
              'CONFLICTING_CONDITION',
              condPath,
              'Допускается не более одного условия по рейтингу.',
            )
          }
          seenRating = true
          conditions.push({ field: 'rating', op: 'eq', value: rawValue })
        } else {
          if (
            typeof rawValue !== 'number' ||
            !Number.isInteger(rawValue) ||
            rawValue < 1 ||
            rawValue > 5
          ) {
            return fail(
              'INVALID_VALUE',
              `${condPath}.value`,
              'Для оператора rating/gte допустимо целое значение от 1 до 5.',
            )
          }
          if (seenRating) {
            return fail(
              'CONFLICTING_CONDITION',
              condPath,
              'Допускается не более одного условия по рейтингу.',
            )
          }
          seenRating = true
          conditions.push({
            field: 'rating',
            op: 'gte',
            value: rawValue as 1 | 2 | 3 | 4 | 5,
          })
        }
        break
      }

      case 'color': {
        if (conditions.some(c => c.field === field)) {
          return fail('CONFLICTING_CONDITION', condPath, 'Цвет уже задан.')
        }
        const value = normalizeColorFilter(rawValue)
        if (!value) return fail('INVALID_VALUE', condPath, 'Проверьте цвет и допуск.')
        conditions.push({ field, op: 'near', value })
        break
      }

      case 'orientation':
      case 'domain':
      case 'format': {
        if (conditions.some(c => c.field === field)) {
          return fail('CONFLICTING_CONDITION', condPath, 'Условие уже задано.')
        }
        if (field === 'orientation') {
          if (!isOrientation(rawValue)) return fail('INVALID_VALUE', condPath, 'Неизвестная ориентация.')
          conditions.push({ field, op: 'eq', value: rawValue })
        } else {
          const value = normalizeQueryFilter(field, rawValue)
          if (!value) return fail('INVALID_VALUE', condPath, 'Проверьте домен или расширение файла.')
          conditions.push({ field, op: 'eq', value })
        }
        break
      }

      case 'mediaKind': {
        if (typeof rawValue !== 'string' || !ALLOWED_MEDIA_KIND_SET.has(rawValue)) {
          return fail('INVALID_VALUE', `${condPath}.value`, 'Указан недопустимый тип медиа.')
        }
        if (seenMediaKind) {
          return fail(
            'CONFLICTING_CONDITION',
            condPath,
            'Допускается не более одного условия по типу медиа.',
          )
        }
        seenMediaKind = true
        conditions.push({ field: 'mediaKind', op: 'eq', value: rawValue as MediaKind })
        break
      }
    }
  }

  const normalized: SavedQueryV1 = {
    version: QUERY_MODEL_VERSION,
    scope,
    match: 'all',
    conditions,
  }
  if (folderId !== undefined) normalized.folderId = folderId
  if (batchId !== undefined) normalized.batchId = batchId
  if (includeSubfolders !== undefined) normalized.includeSubfolders = includeSubfolders
  if (sort !== undefined) normalized.sort = sort

  if (!tree) return { ok: true, query: normalized }
  const query: SavedQueryV2 = { ...normalized, version: ADVANCED_QUERY_VERSION, advanced: tree.group }
  if (utf8Encoder.encode(JSON.stringify(query)).byteLength > MAX_QUERY_JSON_BYTES) {
    return fail('INVALID_JSON', '$', 'Запрос превышает 64 КиБ.')
  }
  return { ok: true, query }
}

export function serializeSavedQuery(query: SavedQuery): string {
  const parsed = parseSavedQuery(query)
  if (!parsed.ok) {
    throw new Error(`${parsed.error.code} (${parsed.error.path}): ${parsed.error.message}`)
  }
  return JSON.stringify(parsed.query)
}

function ratingFilterToCondition(filter: RatingFilter | undefined): QueryConditionV1 | null {
  switch (filter) {
    case undefined:
    case 'any':
      return null
    case 'unrated':
      return { field: 'rating', op: 'eq', value: 0 }
    case '1+':
      return { field: 'rating', op: 'gte', value: 1 }
    case '2+':
      return { field: 'rating', op: 'gte', value: 2 }
    case '3+':
      return { field: 'rating', op: 'gte', value: 3 }
    case '4+':
      return { field: 'rating', op: 'gte', value: 4 }
    case '5':
      return { field: 'rating', op: 'eq', value: 5 }
  }
}

export function toSavedQuery(query: AssetQuery): SavedQuery {
  const conditions: QueryConditionV1[] = []

  if (typeof query.search === 'string' && query.search.trim().length > 0) {
    conditions.push({ field: 'text', op: 'literal', value: query.search })
  }

  if (query.tagIds && query.tagIds.length > 0) {
    // A valid tag list can be longer than the condition limit.
    const ids = [...new Set(query.tagIds)]
    conditions.push(ids.length === 1
      ? { field: 'tag', op: 'eq', value: ids[0] }
      : { field: 'tag', op: 'all', value: ids })
  }

  const ratingCond = ratingFilterToCondition(query.ratingFilter)
  if (ratingCond) conditions.push(ratingCond)

  if (query.mediaKind) {
    conditions.push({ field: 'mediaKind', op: 'eq', value: query.mediaKind })
  }

  if (query.orientation != null) conditions.push({ field: 'orientation', op: 'eq', value: query.orientation })
  if (query.color !== undefined) conditions.push({ field: 'color', op: 'near', value: { ...query.color } })
  for (const field of ['domain', 'format'] as const) {
    const value = query[field]
    if (value !== undefined) conditions.push({ field, op: 'eq', value })
  }

  const saved: SavedQueryV1 = {
    version: QUERY_MODEL_VERSION,
    scope: query.scope,
    match: 'all',
    conditions,
  }

  if (query.scope === 'folder') {
    saved.folderId = query.folderId ?? null
    if (query.includeSubfolders !== undefined) {
      saved.includeSubfolders = query.includeSubfolders
    }
  } else if (query.scope === 'batch') {
    saved.batchId = query.batchId ?? null
  }

  if (query.sort !== undefined) {
    saved.sort = query.sort
  }

  return query.advanced === undefined ? saved : { ...saved, version: ADVANCED_QUERY_VERSION, advanced: query.advanced }
}

export function inspectSavedQueryReferences(
  query: SavedQuery,
  taxonomy: QueryReferences,
): MissingQueryReference[] {
  const folderIds = new Set(taxonomy.folders.map(f => f.id))
  const tagIds = new Set(taxonomy.tags.map(t => t.id))
  const missingFolders = new Set<string>()
  const missingTags = new Set<string>()
  const missing: MissingQueryReference[] = []

  const checkFolder = (id: string) => {
    if (!folderIds.has(id) && !missingFolders.has(id)) {
      missingFolders.add(id)
      missing.push({ kind: 'folder', id })
    }
  }

  const checkTag = (id: string) => {
    if (!tagIds.has(id) && !missingTags.has(id)) {
      missingTags.add(id)
      missing.push({ kind: 'tag', id })
    }
  }

  if (typeof query.folderId === 'string') {
    checkFolder(query.folderId)
  }

  for (const cond of query.conditions) {
    if (cond.field === 'folder') {
      checkFolder(cond.value)
    } else if (cond.field === 'tag') {
      if (cond.op === 'eq') {
        checkTag(cond.value)
      } else {
        for (const id of cond.value) {
          checkTag(id)
        }
      }
    }
  }

  if (query.version === ADVANCED_QUERY_VERSION) advancedTagIds(query.advanced).forEach(checkTag)
  return missing
}

export function inspectAssetQueryReferences(
  query: AssetQuery,
  folders: QueryReferences['folders'],
  tags: QueryReferences['tags'],
): MissingQueryReference[] {
  const folderIds = new Set(folders.map(f => f.id))
  const tagIds = new Set(tags.map(t => t.id))
  const missingFolders = new Set<string>()
  const missingTags = new Set<string>()
  const missing: MissingQueryReference[] = []

  if (query.scope === 'folder' && typeof query.folderId === 'string' && query.folderId.length > 0) {
    if (!folderIds.has(query.folderId) && !missingFolders.has(query.folderId)) {
      missingFolders.add(query.folderId)
      missing.push({ kind: 'folder', id: query.folderId })
    }
  }

  for (const id of [...(query.tagIds ?? []), ...(query.advanced ? advancedTagIds(query.advanced) : [])]) {
    if (!tagIds.has(id) && !missingTags.has(id)) {
      missingTags.add(id)
      missing.push({ kind: 'tag', id })
    }
  }

  return missing
}

export function compileSavedQuery(
  input: unknown,
  taxonomy?: QueryReferences,
): QueryCompileResult {
  const parsed = parseSavedQuery(input)
  if (!parsed.ok) return parsed

  const savedQuery = parsed.query
  const assetQuery: AssetQuery = {
    scope: savedQuery.scope,
  }

  if (savedQuery.version === ADVANCED_QUERY_VERSION) assetQuery.advanced = savedQuery.advanced
  if (savedQuery.scope === 'folder') {
    assetQuery.folderId = savedQuery.folderId ?? null
    if (savedQuery.includeSubfolders !== undefined) {
      assetQuery.includeSubfolders = savedQuery.includeSubfolders
    }
  } else if (savedQuery.scope === 'batch') {
    assetQuery.batchId = savedQuery.batchId ?? null
  }

  if (savedQuery.sort !== undefined) {
    assetQuery.sort = savedQuery.sort
  }

  const tagIdSet = new Set<string>()

  for (const cond of savedQuery.conditions) {
    switch (cond.field) {
      case 'text':
        assetQuery.search = cond.value
        break
      case 'tag':
        if (cond.op === 'eq') {
          tagIdSet.add(cond.value)
        } else {
          for (const id of cond.value) tagIdSet.add(id)
        }
        break
      case 'folder':
        if (savedQuery.scope === 'all') {
          assetQuery.scope = 'folder'
          assetQuery.folderId = cond.value
          assetQuery.includeSubfolders = cond.op === 'in_tree'
        }
        break
      case 'rating':
        if (cond.op === 'eq') {
          assetQuery.ratingFilter = cond.value === 0 ? 'unrated' : '5'
        } else {
          assetQuery.ratingFilter = cond.value === 5 ? '5' : (`${cond.value}+` as RatingFilter)
        }
        break
      case 'orientation':
        assetQuery.orientation = cond.value
        break
      case 'color':
        assetQuery.color = cond.value
        break
      case 'domain':
      case 'format':
        assetQuery[cond.field] = cond.value
        break
      case 'mediaKind':
        assetQuery.mediaKind = cond.value
        break
    }
  }

  if (tagIdSet.size > 0) {
    assetQuery.tagIds = Array.from(tagIdSet)
  }

  const missingReferences = taxonomy ? inspectSavedQueryReferences(savedQuery, taxonomy) : []

  return {
    ok: true,
    savedQuery,
    assetQuery,
    missingReferences,
  }
}
