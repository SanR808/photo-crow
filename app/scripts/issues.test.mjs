import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseIssues, report } from './issues.mjs'

const row = '| ERR-002 | Пакетная правка | BM-002 · проверено в памяти |'
const card = [
  '### ERR-061', '',
  '**2026-12-21 · 0.0.5 · P1 · открыта.** Клиент ждёт ответ. ERR-055 подтверждено.',
  '', '**2026-12-21 · [026](checks/026/README.md).** Пример открытой проблемы.',
].join('\r\n')
const journal = [
  '## Отчёты', '### ERR-090', '## Ошибки', row,
  '| ERR-003 | Кеш | EXP-001 · синтетические ID |',
  '| [ERR-013](#err-013) | Выделение | 013 · исправлено в проверенном сценарии |',
  '| [ERR-055](#err-055) | Копия | P1 · подтверждено |',
  '### ERR-009', '2026-12-20 · MEDIUM · v0.0.1 · подтверждено исправление. Сценарий.',
  '### ERR-013', '2026-12-20 · MEDIUM · 0.0.2 · частично воспроизведено. Описание.',
  '### ERR-055', '**2026-12-21 · P1 · подтверждено в исходных сценариях 023 (см. ERR-061).** Ошибка открыта ранее.',
  card, '', '### ERR-062', '**2026-12-21 · P2 · исправлена, ждёт проверки.** Проверить повтор.',
  '## Как вести журнал', '### ERR-091',
].join('\r\n')

test('issues counts distinct IDs, separates uncertainty and ignores references outside status fields', () => {
  const summary = report(journal)
  assert.match(summary, /^Всего 7 · открыто 1 · ждут проверки 1 · уточнить статус 2\n/)
  assert.match(summary, /ERR-061 · P1 · открыто · Клиент ждёт ответ/)
  assert.match(summary, /ERR-062 · P2 · ждут проверки/)
  assert.match(summary, /ERR-003 · уточнить статус · Кеш/)
  assert.match(summary, /ERR-013 · MEDIUM · уточнить статус · Выделение/)
  assert.doesNotMatch(summary, /ERR-0(?:02|09|55|90|91)/)
})

test('issues returns the complete original card or an early table-only entry', () => {
  assert.equal(report(journal, ['--id=ERR-061']), card)
  assert.equal(report(journal, ['--id=ERR-002']), row)
  assert.match(report(journal, ['--id=ERR-055']), /^### ERR-055\r\n/)
})

test('issues handles dated updates, reopenings, unknown states and duplicate headings', () => {
  const source = [
    '## Ошибки', '### ERR-101', '2026-12-20 · P1 · подтверждено.',
    '**2026-12-21 · снова открыта.** Повторный отказ.',
    '### ERR-102', '2026-12-21 · ждёт независимой проверки.',
    '### ERR-103', '2026-12-21 · разбираемся.',
    '### ERR-104', '**2026-12-20 · открыта.** Исправлена позже.',
    '**2026-12-21 · исправление подтверждено.** Готово.',
  ].join('\n')
  assert.deepEqual(parseIssues(source).map(i => i.state), ['open', 'pending', 'unclear', 'closed'])
  assert.throws(() => parseIssues(source + '\n### ERR-104\n'), /Повторная/)
  assert.throws(() => parseIssues('## Ошибки\n'), /Нет записей|Не найден/)
})

test('issues recognizes the first 61 historical IDs without freezing their status', async () => {
  const text = await readFile(new URL('../../docs/JOURNAL.md', import.meta.url), 'utf8')
  const ids = parseIssues(text).map(i => i.id)
  assert.deepEqual(ids.slice(0, 61), Array.from({ length: 61 }, (_, n) => 'ERR-' + String(n + 1).padStart(3, '0')))
  assert.match(report(text, ['--id=ERR-061']), /^### ERR-061\r?\n/)
})

test('issues exits with a failure for invalid arguments or an unknown ID', () => {
  const script = fileURLToPath(new URL('./issues.mjs', import.meta.url))
  for (const args of [['--all'], ['--id=ERR-1'], ['--id=ERR-061', '--id=ERR-001'], ['--id=ERR-999999']]) {
    const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true })
    assert.equal(child.status, 1)
    assert.match(child.stderr, /Укажите|Не найдено/)
    assert.equal(child.stdout, '')
  }
})
