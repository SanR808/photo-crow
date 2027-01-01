import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const journal = new URL('../../docs/JOURNAL.md', import.meta.url)
const labels = { open: 'открыто', pending: 'ждут проверки', unclear: 'уточнить статус' }

// Read status fields only. Symptoms and historical evidence can mention other issues.
function status(header) {
  const fields = header.replaceAll('**', '').split('·').map(s => s.trim().toLowerCase().replace(/^статус\s*[:—-]?\s*/, ''))
  if (fields.some(s => /^(?:снова |повторно |пере)?открыт[аоы]?(?:[.,\s]|$)/.test(s))) return 'open'
  if (fields.some(s => /(?:жд[её]т|ожидает|требует) (?:(?:повторной|независимой) )?(?:проверки|при[её]мки)/.test(s))) return 'pending'
  if (fields.some(s => /частично |не (?:проверен|подтвержден|исправлен)/.test(s))) return 'unclear'
  if (fields.some(s => /^(?:исправление )?подтверждено(?:[.,\s]|$)|^закрыт[аоы]?(?:[.,\s]|$)/.test(s))) return 'closed'
  if (fields.some(s => /^исправлен[аоы]?(?:[.,\s]|$)/.test(s))) return 'pending'
}

function plain(text) {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replaceAll('**', '').trim()
}

export function parseIssues(markdown) {
  const section = markdown.split(/^## Ошибки[ \t]*\r?$/m)[1]?.split(/^## /m)[0]
  if (!section) throw Error('Не найден раздел «Ошибки» в JOURNAL.md')
  const issues = new Map()
  const [index, ...cards] = section.split(/(?=^### )/m)
  for (const line of index.split(/\r?\n/)) {
    const row = plain(line).match(/^\|\s*(ERR-\d{3,})\s*\|\s*([^|]+)\|\s*(.+?)\s*\|$/)
    if (!row) continue
    const [, id, title, evidence] = row
    // Some early entries exist only as rows. An experiment ID alone is not a verdict.
    const state = status(evidence) ?? (/(?:проверен[аоы]?|подтверждено|пройдено)(?:\s|$)/i.test(evidence) ? 'closed' : 'unclear')
    issues.set(id, { id, title: title.trim(), state, raw: line })
  }
  for (const block of cards) {
    const id = block.match(/^### (ERR-\d{3,})(?=\s|$)/)?.[1]
    if (!id) continue
    const prior = issues.get(id)
    if (prior?.raw.startsWith('### ')) throw Error('Повторная карточка ' + id)
    const lines = block.split(/\r?\n/).slice(1).filter(s => s.trim())
    const first = lines[0] ?? ''
    // Versions contain dots. Stop at the end of the header, before the symptom.
    const [header, symptom] = first.split(/\.(?:\*\*)?(?:\s+|$)/, 2)
    const priority = header.match(/\b(?:P\d|HIGH|MEDIUM|LOW)\b/i)?.[0]
    let state = status(header)
    for (const line of lines.slice(1)) {
      if (/^(?:\*\*)?(?:\d{4}-\d\d-\d\d|Статус)/.test(line)) {
        state = status(line.split(/\.(?:\*\*)?(?:\s+|$)/, 1)[0]) ?? state
      }
    }
    if (!state && !/^(?:\*\*)?\d{4}-/.test(first)) state = prior?.state
    if (prior?.state === 'open' && state !== 'open') state = 'unclear'
    const title = prior?.title || plain(symptom || first) || 'Нет описания'
    issues.set(id, { id, priority, title, state: state ?? 'unclear', raw: block.trimEnd() })
  }
  if (!issues.size) throw Error('Нет записей ERR в разделе «Ошибки»')
  return [...issues.values()].sort((a, b) => Number(a.id.slice(4)) - Number(b.id.slice(4)))
}

export function report(markdown, args = []) {
  if (args.length > 1 || (args.length && !/^--id=ERR-\d{3,}$/.test(args[0]))) {
    throw Error('Укажите npm.cmd run issues или npm.cmd run issues -- --id=ERR-061')
  }
  const issues = parseIssues(markdown)
  if (args.length) {
    const id = args[0].slice(5)
    const item = issues.find(i => i.id === id)
    if (!item) throw Error('Не найдено ' + id)
    return item.raw
  }
  const counts = ['Всего ' + issues.length]
  const lines = []
  for (const [state, label] of Object.entries(labels)) {
    const group = issues.filter(item => item.state === state)
    counts.push(label + ' ' + group.length)
    for (const { id, priority, title } of group) {
      const short = title.length > 110 ? title.slice(0, 109).trimEnd() + '…' : title
      lines.push([id, priority, label, short].filter(Boolean).join(' · '))
    }
  }
  return [counts.join(' · '), ...lines].join('\n')
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  try {
    console.log(report(await readFile(journal, 'utf8'), process.argv.slice(2)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
