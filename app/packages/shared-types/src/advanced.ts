import { isQueryUuid } from './query-uuid'

export type AdvancedGroup = { match: 'all' | 'any'; children: AdvancedNode[] }
export type AdvancedNode =
  | AdvancedGroup
  | { field: 'fileSize' | 'width' | 'height' | 'pixels' | 'addedAt' | 'modifiedAt'; op: 'range'; min?: number; max?: number }
  | { field: 'notes' | 'source' | 'tags' | 'rating'; op: 'present' | 'absent' }
  | { field: 'tag'; op: 'any' | 'all' | 'exact' | 'none'; ids: string[] }

export const MAX_ADVANCED_DEPTH = 5
export const MAX_ADVANCED_NODES = 64
export const MAX_ADVANCED_TAG_IDS = 500

export function advancedTagIds(group: AdvancedGroup): string[] {
  return group.children.flatMap(child => {
    if ('children' in child) return advancedTagIds(child)
    return child.field === 'tag' ? child.ids : []
  })
}

type AdvancedResult =
  | { ok: true; group: AdvancedGroup }
  | { ok: false; error: { code: 'INVALID_VALUE'; path: string; message: string } }

class InvalidNode extends Error {
  constructor(readonly path: string, message: string) { super(message) }
}

function invalid(path: string, message: string): never {
  throw new InvalidNode(path, message)
}

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).every(key => {
    const d = Object.getOwnPropertyDescriptor(value, key)
    return typeof key === 'string' && d?.enumerable && 'value' in d
  })
}

function list(value: unknown, budget: number): value is unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > budget) return false
  if (Reflect.ownKeys(value).length !== value.length + 1) return false
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i)
    if (!d?.enumerable || !('value' in d)) return false
  }
  return true
}

// Validate every branch before any SQL is built, even in an "any" group.
export function parseAdvanced(input: unknown): AdvancedResult {
  let nodes = MAX_ADVANCED_NODES
  let idsLeft = MAX_ADVANCED_TAG_IDS

  function parse(value: unknown, path: string, depth: number): AdvancedNode {
    if (--nodes < 0 || !record(value)) invalid(path, 'Проверьте условие и число узлов фильтра.')
    const keys = Object.keys(value)
    if ('children' in value || 'match' in value) {
      if (depth > MAX_ADVANCED_DEPTH) invalid(path, 'Допускается до пяти уровней групп.')
      const { match, children } = value
      if (keys.length !== 2 || (match !== 'all' && match !== 'any')) invalid(path, 'Выберите режим группы.')
      if (!list(children, nodes)) invalid(path + '.children', 'Группа должна содержать условия. Всего допустимо до 64 узлов.')
      return { match, children: children.map((child, i) => parse(child, `${path}.children[${i}]`, depth + 1)) }
    }
    const { field, op } = value
    if (field === 'tag') {
      if (keys.length !== 3 || (op !== 'any' && op !== 'all' && op !== 'exact' && op !== 'none')) {
        invalid(path, 'Неизвестный режим набора тегов.')
      }
      const { ids } = value
      if (!list(ids, idsLeft)) invalid(path + '.ids', 'Выберите теги. Всего допустимо до 500 ссылок.')
      idsLeft -= ids.length
      const unique = new Set<string>()
      for (const [i, id] of ids.entries()) {
        if (!isQueryUuid(id) || unique.has(id)) invalid(`${path}.ids[${i}]`, 'Неверная или повторная ссылка на тег.')
        unique.add(id)
      }
      return { field, op, ids: [...unique] }
    }
    if (field === 'notes' || field === 'source' || field === 'tags' || field === 'rating') {
      if (keys.length !== 2 || (op !== 'present' && op !== 'absent')) invalid(path, 'Проверьте условие наличия поля.')
      return { field, op }
    }
    const date = field === 'addedAt' || field === 'modifiedAt'
    if (!date && field !== 'fileSize' && field !== 'width' && field !== 'height' && field !== 'pixels') {
      invalid(path + '.field', 'Неизвестное поле условия.')
    }
    if (op !== 'range' || keys.some(key => !['field', 'op', 'min', 'max'].includes(key))) {
      invalid(path, 'Проверьте условие диапазона.')
    }
    const bound = (key: 'min' | 'max') => {
      if (!Object.hasOwn(value, key)) return undefined
      const n = value[key]
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || (!date && n < 0)) {
        invalid(path + '.' + key, 'Укажите допустимую целую границу.')
      }
      if (date && !Number.isFinite(new Date(n).getTime())) invalid(path + '.' + key, 'Дата вне диапазона календаря.')
      return n
    }
    const min = bound('min'), max = bound('max')
    if (min === undefined && max === undefined) invalid(path, 'Укажите хотя бы одну границу.')
    if (min !== undefined && max !== undefined && min > max) invalid(path, 'Нижняя граница больше верхней.')
    return { field, op, ...(min !== undefined && { min }), ...(max !== undefined && { max }) }
  }

  try {
    const group = parse(input, '$.advanced', 1)
    if (!('children' in group)) invalid('$.advanced', 'Ожидается группа условий.')
    return { ok: true, group }
  } catch (error) {
    if (!(error instanceof InvalidNode)) throw error
    return { ok: false, error: { code: 'INVALID_VALUE', path: error.path, message: error.message } }
  }
}
