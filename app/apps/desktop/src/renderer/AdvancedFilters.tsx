import { MAX_ADVANCED_DEPTH, type AdvancedGroup, type AdvancedNode, type TagItem } from '@photo-crow/shared-types'
import { getT, useI18n } from './preferences-store'

type Rule = Exclude<AdvancedNode, AdvancedGroup>
type Interval = Extract<Rule, { op: 'range' }>
type TagSet = Extract<Rule, { field: 'tag' }>

const names = {
  fileSize: 'catalog.field.size', width: 'catalog.field.width', height: 'catalog.field.height', pixels: 'catalog.field.pixels',
  addedAt: 'catalog.field.added', modifiedAt: 'catalog.field.modified',
  notes: 'catalog.field.notes', source: 'catalog.field.source', tags: 'sidebar.tags', rating: 'catalog.field.rating', tag: 'catalog.field.tagSet',
} as const satisfies Record<Rule['field'], string>
const modes = { any: 'catalog.match.any', all: 'catalog.match.all', exact: 'catalog.match.exact', none: 'catalog.match.none' } as const

function emptyRule(field: Rule['field']): Rule {
  switch (field) {
    case 'tag': return { field, op: 'any', ids: [] }
    case 'notes': case 'source': case 'tags': case 'rating': return { field, op: 'present' }
    default: return { field, op: 'range' }
  }
}

function dateString(ms: number) {
  const date = new Date(ms)
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-')
}

function isDate(rule: Interval) {
  return rule.field === 'addedAt' || rule.field === 'modifiedAt'
}

function boundary(raw: string, upper: boolean) {
  const date = new Date(raw + 'T00:00:00')
  if (!upper) return date.getTime()
  // The following local midnight is not necessarily 24 hours away.
  date.setDate(date.getDate() + 1)
  date.setHours(0, 0, 0, 0)
  return date.getTime() - 1
}

export function advancedSummary(group: AdvancedGroup, tags: TagItem[], t = getT()): string {
  return group.children.map(node => {
    if ('children' in node) return '(' + advancedSummary(node, tags, t) + ')'
    if (node.field === 'tag') {
      const labels = node.ids.map(id => '#' + (tags.find(tag => tag.id === id)?.name ?? t('catalog.summary.deleted')))
      return t(modes[node.op]) + ' ' + labels.join(', ')
    }
    if (node.op === 'range') {
      const label = (n: number) => isDate(node) ? dateString(n) : String(n)
      return t(names[node.field]) + (node.min == null ? '' : t('catalog.summary.min') + label(node.min)) +
        (node.max == null ? '' : t('catalog.summary.max') + label(node.max))
    }
    return t(names[node.field]) + (node.op === 'present' ? t('catalog.summary.present') : t('catalog.summary.absent'))
  }).join(group.match === 'all' ? t('catalog.summary.and') : t('catalog.summary.or'))
}

export function replaceAdvancedTags(group: AdvancedGroup, replacements: Record<string, string>): AdvancedGroup {
  return {
    ...group,
    children: group.children.map(node => {
      if ('children' in node) return replaceAdvancedTags(node, replacements)
      if (node.field !== 'tag') return node
      return { ...node, ids: node.ids.map(id => replacements['tag:' + id] || id) }
    }),
  }
}

function RangeInputs({ rule, change }: { rule: Interval; change: (next: Interval) => void }) {
  const { t } = useI18n()
  const date = isDate(rule)
  return <>
    {(['min', 'max'] as const).map(key => {
      const value = rule[key]
      return <label key={key}>{key === 'min' ? t('catalog.advanced.from') : t('catalog.advanced.to')}
        <input type={date ? 'date' : 'number'} className="modal-input" data-testid={'advanced-' + key}
          min={date ? '0001-01-01' : 0} max={date ? '9999-12-31' : Number.MAX_SAFE_INTEGER}
          value={value == null ? '' : date ? dateString(value) : value}
          onChange={({ currentTarget: el }) => {
            const next = { ...rule }
            if (!el.value) delete next[key]
            else next[key] = date ? boundary(el.value, key === 'max') : el.valueAsNumber
            change(next)
          }} />
      </label>
    })}
    <small>{t('catalog.advanced.rangeHint')}{date && t('catalog.advanced.dateHint')}</small>
  </>
}

function RuleEditor({ rule, tags, change }: { rule: Rule; tags: TagItem[]; change: (next: Rule) => void }) {
  const { t } = useI18n()
  return <div className="advanced-rule">
    <label>{t('catalog.advanced.field')}
      <select className="modal-input" data-testid="advanced-field" value={rule.field}
        onChange={e => change(emptyRule(e.target.value as Rule['field']))}>
        {Object.entries(names).map(([key, label]) => <option value={key} key={key}>{t(label)}</option>)}
      </select>
    </label>
    {rule.field === 'tag' ? <>
      <label>{t('catalog.advanced.match')}
        <select className="modal-input" data-testid="advanced-op" value={rule.op}
          onChange={e => change({ ...rule, op: e.target.value as TagSet['op'] })}>
          {Object.entries(modes).map(([key, label]) => <option value={key} key={key}>{t(label)}</option>)}
        </select>
      </label>
      <label>{t('catalog.advanced.tags')}{rule.ids.length}
        <select multiple className="modal-input" data-testid="advanced-tags" value={rule.ids}
          onChange={e => change({ ...rule, ids: Array.from(e.currentTarget.selectedOptions, option => option.value) })}>
          {rule.ids.filter(id => !tags.some(tag => tag.id === id)).map(id =>
            <option key={id} value={id}>{t('catalog.advanced.deleted')}{id.slice(0, 8)}</option>)}
          {tags.map(tag => <option key={tag.id} value={tag.id}>#{tag.name}</option>)}
        </select>
      </label>
      <small>{tags.length ? t('catalog.advanced.tagsHint') : t('catalog.advanced.noTags')}</small>
    </> : rule.op === 'range' ? <RangeInputs rule={rule} change={change} /> :
      <label>{t('catalog.advanced.presence')}
        <select className="modal-input" data-testid="advanced-op" value={rule.op}
          onChange={e => change({ ...rule, op: e.target.value === 'present' ? 'present' : 'absent' })}>
          <option value="present">{t('catalog.advanced.present')}</option>
          <option value="absent">{t('catalog.advanced.absent')}</option>
        </select>
      </label>}
  </div>
}

type EditorProps = {
  tags: TagItem[]
  group: AdvancedGroup
  change: (next: AdvancedGroup) => void
  depth?: number
}

export function AdvancedFilters({ tags, group, change, depth = 1 }: EditorProps) {
  const { t } = useI18n()
  function append(node: AdvancedNode) {
    change({ ...group, children: [...group.children, node] })
  }
  return <section className="advanced-group" aria-label={depth === 1 ? t('catalog.search.advanced') : t('catalog.advanced.nested')}>
    <div className="advanced-controls">
      <select className="modal-input" aria-label={t('catalog.advanced.combine')} data-testid="advanced-match"
        value={group.match} onChange={e => change({ ...group, match: e.target.value === 'any' ? 'any' : 'all' })}>
        <option value="all">{t('catalog.advanced.all')}</option>
        <option value="any">{t('catalog.advanced.any')}</option>
      </select>
      <button type="button" className="btn-mini" data-testid="advanced-add"
        onClick={() => append(emptyRule('fileSize'))}>{t('catalog.advanced.add')}</button>
      {depth < MAX_ADVANCED_DEPTH && <button type="button" className="btn-mini" data-testid="advanced-group-add"
        onClick={() => append({ match: 'all', children: [emptyRule('fileSize')] })}>{t('catalog.advanced.addGroup')}</button>}
      {depth === 1 && !!group.children.length &&
        <button type="button" className="btn-mini" data-testid="advanced-reset"
          onClick={() => change({ match: 'all', children: [] })}>{t('catalog.advanced.clear')}</button>}
    </div>
    {group.children.map((node, index) => {
      const update = (next: AdvancedNode) =>
        change({ ...group, children: group.children.map((old, i) => i === index ? next : old) })
      const nested = 'children' in node
      return <div key={index} className="advanced-row">
        {nested ? <AdvancedFilters group={node} tags={tags} depth={depth + 1} change={update} /> :
          <RuleEditor rule={node} tags={tags} change={update} />}
        <button type="button" className="icon-btn" data-testid="advanced-remove"
          aria-label={nested ? t('catalog.advanced.removeGroup') : t('catalog.advanced.remove')}
          onClick={() => change({ ...group, children: group.children.filter((_, i) => i !== index) })}>×</button>
      </div>
    })}
    {!group.children.length && <small>{depth === 1
      ? t('catalog.advanced.hint')
      : t('catalog.advanced.empty')}</small>}
  </section>
}
