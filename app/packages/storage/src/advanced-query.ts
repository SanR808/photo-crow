import { advancedTagIds, parseAdvanced, type AdvancedNode } from '@photo-crow/shared-types'

const columns = {
  fileSize: 'a.file_size', width: 'a.width', height: 'a.height', pixels: '(a.width * a.height)',
  addedAt: 'a.added_at', modifiedAt: 'a.file_mtime_ms',
}

// SQLite trim() defaults to ASCII space. Treat whitespace-only values like JS trim().
const whitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)'
const presence = {
  notes: `trim(a.notes, ${whitespace}) <> ''`,
  source: `EXISTS (SELECT 1 FROM asset_sources s WHERE s.asset_id = a.id AND trim(s.url, ${whitespace}) <> '')`,
  tags: 'EXISTS (SELECT 1 FROM asset_tags t WHERE t.asset_id = a.id)',
  rating: 'a.rating > 0',
}

export function advancedPredicate(input: unknown) {
  const parsed = parseAdvanced(input)
  if (!parsed.ok) throw new Error('INVALID_QUERY')
  const params: Array<string | number> = []
  function bind(value: string | number) {
    params.push(value)
    return '?'
  }

  function predicate(node: AdvancedNode): string {
    if ('children' in node) {
      return '(' + node.children.map(predicate).join(node.match === 'all' ? ' AND ' : ' OR ') + ')'
    }
    if (node.op === 'range') {
      const column = columns[node.field]
      const terms = []
      if (node.min !== undefined) terms.push(`${column} >= ${bind(node.min)}`)
      if (node.max !== undefined) terms.push(`${column} <= ${bind(node.max)}`)
      return '(' + terms.join(' AND ') + ')'
    }
    if (node.field !== 'tag') {
      const test = presence[node.field]
      return node.op === 'present' ? test : `NOT (${test})`
    }
    const ids = node.ids
    const members = 'FROM asset_tags t WHERE t.asset_id = a.id'
    const included = `${members} AND t.tag_id IN (${ids.map(bind).join(',')})`
    if (node.op === 'any') return `EXISTS (SELECT 1 ${included})`
    if (node.op === 'none') return `NOT EXISTS (SELECT 1 ${included})`
    // The primary key (asset_id, tag_id) guarantees one row per tag.
    const all = `(SELECT count(*) ${included}) = ${bind(ids.length)}`
    return node.op === 'all' ? all : `(${all} AND (SELECT count(*) ${members}) = ${bind(ids.length)})`
  }

  // An orphaned ID invalidates the entire tree, even inside OR or exclusions.
  const ids = [...new Set(advancedTagIds(parsed.group))]
  const guard = ids.length ? `(SELECT count(*) FROM tags WHERE id IN (${ids.map(bind).join(',')})) = ${bind(ids.length)} AND ` : ''
  return { sql: guard + predicate(parsed.group), params }
}
