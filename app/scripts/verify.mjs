import { spawnSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { describe, evidenceDir, reference, root, snapshot, stamp } from './changes.mjs'
import { scopes, scopesFor } from './scopes.mjs'

const app = join(root, 'app')
export function plan(args) {
  const flags = args.map(a => a.split('=')[0])
  if (new Set(flags).size !== args.length ||
      args.some(a => !/^--((scope|e2e)=[a-z0-9,]+|base=\d{3,6}|strict|installed|chrome|dry-run)$/.test(a)))
    throw Error('verify [--scope=bridge,import | --e2e=clipper,media] [--base=025] [--strict] [--installed] [--chrome] [--dry-run]')
  const base = args.find(a => a.startsWith('--base='))?.slice(7)
  if (flags.includes('--e2e')) {
    if (flags.includes('--scope')) throw Error('Выберите --scope или --e2e')
    const specs = [...new Set(args.find(a => a.startsWith('--e2e=')).slice(6).split(','))]
    if (!specs.every(s => ['clipper','media','desktop','recycle','tree','bulk','med01','eyedropper','similar','b1','d1','t2','system'].includes(s)))
      throw Error('Наборы E2E: clipper, media, desktop, recycle, tree, bulk, med01, eyedropper, similar, b1, d1, t2, system')
    if (specs.includes('clipper') && !flags.includes('--chrome')) throw Error('Для clipper нужен --chrome')
    if (specs.includes('recycle') && process.env.PHOTO_CROW_VERIFY_RETURN !== '1')
      throw Error('Для recycle требуется явное PHOTO_CROW_VERIFY_RETURN=1')
    return { base, areas:[...new Set(specs.flatMap(s => scopesFor('app/tests/' + s + '.spec.ts')))],
      jobs:[['installed','node_modules/@playwright/test/cli.js','test',...specs.map(s => 'tests/' + s + '.spec.ts')]] }
  }
  const areas = [...new Set((args.find(a => a.startsWith('--scope='))?.slice(8) ?? 'core').split(','))]
  if (!areas.every(a => Object.hasOwn(scopes,a))) throw Error('Области: ' + Object.keys(scopes).join(', '))
  const all = areas.includes('core')
  const tooling = all || areas.includes('tooling')
  const tests = [...new Set(areas.flatMap(a => scopes[a].tests))]
  const grep = areas.map(a => scopes[a].grep).filter(Boolean).join('|')
  const jobs = [['types','node_modules/typescript/bin/tsc','--noEmit']]
  if (tooling) jobs.push(['tooling','--test','scripts/tooling.test.mjs','scripts/issues.test.mjs'])
  if (all || tests.length)
    jobs.push(['unit','node_modules/vitest/vitest.mjs','run','--reporter=verbose',...(all ? [] : tests)])
  if (flags.includes('--chrome') && !all && !areas.includes('bridge')) throw Error('--chrome требует bridge или core')
  if (flags.includes('--installed')) {
    if (!all && !grep) throw Error('Для области нет тестов установленного приложения')
    jobs.push(['installed','node_modules/@playwright/test/cli.js','test',...(all ? [] : ['--grep',grep])])
  }
  return { areas, jobs, base }
}

export async function installed(output) {
  const exe = process.env.PHOTO_CROW_EXE
  if (!exe || !isAbsolute(exe) || basename(exe).toLowerCase() !== 'photo crow.exe')
    throw Error('Укажите абсолютный PHOTO_CROW_EXE тестовой установки')
  const { extractFile } = await import('@electron/asar')
  const archive = join(dirname(exe),'resources/app.asar')
  const files = Object.entries(output).filter(([name]) => name.startsWith('app/out/'))
  if (!files.length) throw Error('Нет эталона app/out')
  for (const [name,digest] of files) {
    const bytes = extractFile(archive,join(...name.split('/').slice(1)))
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('ASAR отличается: ' + name)
  }
  return 'ASAR совпало ' + files.length
}

const cleanLines = log => stripVTControlCharacters(log).split(/\r?\n/).map(l => l.trim())
export function summary(log) {
  const lines = cleanLines(log)
  return lines.filter(l => /^(Tests\s+\d|\d+ (passed|failed|skipped|flaky|did not run)|[#ℹ] (pass|fail|skipped) )/.test(l)).join(' · ')
}

// Node spec/TAP, Vitest verbose and Playwright list. Exit status remains authoritative.
export function details(log, failed) {
  const lines = cleanLines(log)
  const failures = new Set(), skipped = new Set(), reasons = new Set(), probes = []
  for (const line of lines) {
    const probe = line.match(/^(?:#\s+)?(PROBE_[A-Za-z0-9_]+)\b\s*(.*)$/)
    if (probe) {
      // Don't copy arbitrary payloads, paths or URLs into the compact report.
      let fields = []
      try {
        const data = JSON.parse(probe[2])
        fields = Object.entries(data).filter(([k,v]) =>
          /^(ok|passed|success|status|outcome|errCode|code|count|assetCount|failed)$/.test(k) &&
          (['boolean','number'].includes(typeof v) || (typeof v === 'string' && /^[\w-]{1,48}$/.test(v))))
      } catch { /* Text-only probes retain their names. */ }
      probes.push([probe[1], ...fields.map(([k,v]) => k + '=' + v)].join(' '))
    } else if (/^(?:↓|﹣|○|↷|-\s+\d+\s+|ok \d+ .*# SKIP)/u.test(line)) skipped.add(line)
    else if (failed && /^(?:FAIL\s|× |✗ |✖ |[xX]\s+\d+\s|\d+\) .*\.spec\.|not ok \d+)/u.test(line)) failures.add(line)
    else if (failed && /^(?:[\w.]*Error\b|Expected:|Received:|error:)|\berror TS\d+:/.test(line)) reasons.add(line)
  }
  const notes = []
  for (const [title, items] of [['FAIL',failures],['Причина',reasons],['SKIP',skipped]]) {
    for (const item of [...items].slice(0,8)) notes.push(title + ' · ' + item.slice(0,220))
    if (items.size > 8) notes.push(title + ' · ещё ' + (items.size-8) + ' в полном логе')
  }
  return { notes, probes }
}

async function main(args) {
  const { areas, jobs, base } = plan(args)
  const ref = await reference(base)
  const current = await snapshot()
  const report = ['Области: ' + areas.join(', '), 'Node ' + process.version + ' ' + process.platform + ' ' + process.arch]
  const diff = ref && describe(ref,current)
  if (diff) {
    report.push(...diff.lines)
    const outside = diff.diff.areas.filter(a => !areas.includes('core') && !areas.includes(a))
    if (outside.length) report.push('Изменения вне выбранных областей: ' + outside.join(', '))
  }
  else report.push('Нет эталона SHA-256')
  const withApp = jobs.some(([label]) => label === 'installed')
  const strict = args.includes('--strict') || withApp
  const mismatch = !diff || diff.diff.total || diff.output.total
  if (args.includes('--dry-run')) {
    console.log([...report, ...jobs.map(j => j.join(' '))].join('\n'))
    if (strict && mismatch) process.exitCode = 1
    return
  }
  const out = join(await evidenceDir(), 'verify-' + stamp())
  await mkdir(out)
  const started = performance.now()
  const probes = []
  const save = async () => writeFile(join(out,'summary.txt'),report.join('\n') + '\n')
  console.log(out)
  const env = { ...process.env, NO_COLOR:'1', PHOTO_CROW_CHROME:args.includes('--chrome') ? '1':'0',
    PHOTO_CROW_WEB_CHROME:args.includes('--chrome') ? '1':'0' }
  delete env.FORCE_COLOR
  try {
    if (strict && mismatch) throw Error('Нет совпадающего снимка SHA-256')
    if (withApp) report.push(await installed(current.output))
    else report.push('Playwright не запрошен')
    if (!args.includes('--chrome')) report.push('Chrome не запрошен')
    await writeFile(join(out,'inputs.json'),JSON.stringify({ ...current, jobs, areas }, null, 2))
    await save()
    for (const [label,...argv] of jobs) {
      const path = join(out,label + '.txt')
      const fd = openSync(path,'wx')
      const start = performance.now()
      let result
      try {
        if (label === 'installed') argv.push('--output=.scratch/' + basename(out))
        result = spawnSync(process.execPath,argv,{ cwd:app, env, stdio:['ignore',fd,fd], windowsHide:true })
      } finally { closeSync(fd) }
      const log = await readFile(path,'utf8')
      const ok = result.status === 0
      const { notes, probes: found } = details(log, !ok)
      probes.push(...found.map(p => label + ' · ' + p))
      report.push(label + (ok ? ' OK ' : ' FAIL ') + Math.round(performance.now()-start) + ' ms ' + summary(log), ...notes)
      if (!ok) {
        process.exitCode = 1
        report.push(String(result.error?.message ?? result.signal ?? 'exit ' + result.status),
          ...(notes.some(n => n.startsWith('Причина')) ? [] :
            cleanLines(log).filter(l => l && !l.includes('PROBE_')).slice(-4).map(l => l.slice(0,200))))
      }
      await save()
    }
    const after = describe(current, await snapshot())
    if (after.diff.total || after.output.total) throw Error('Входные файлы изменились во время проверки')
  } catch (e) {
    report.push('FAIL ' + e.message)
    process.exitCode = 1
  } finally {
    if (probes.length) {
      await writeFile(join(out,'probes.txt'), probes.join('\n') + '\n')
      report.push('Пробы: ' + probes.length + ' (probes.txt)', ...probes.slice(0,5))
    }
    report.push('Всего: ' + Math.round(performance.now()-started) + ' ms')
    await save()
    console.log(report.join('\n'))
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1 })
