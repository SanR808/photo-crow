import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scopes, scopesFor } from './scopes.mjs'

export const root = resolve(import.meta.dirname, '../..')
const checks = join(root, 'docs/checks')
const idPattern = /^\d{3,6}$/
const filename = /^sources-\d{13}\.json$/
export const stamp = () => Date.now().toString()

export async function evidenceDir() {
  const handoff = await readFile(join(root, 'docs/HANDOFF.md'), 'utf8')
  const id = handoff.match(/^## Текущая запись · (\d{3,6})\s*$/m)?.[1]
  if (!id || await realpath(checks) !== checks) throw Error('Проверьте HANDOFF и docs/checks')
  const dir = join(checks, id)
  await mkdir(dir, { recursive:true })
  if (await realpath(dir) !== dir) throw Error('Небезопасный каталог отчёта')
  return dir
}

export async function hash(file) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

export async function snapshot(base = root) {
  const files = {}
  const output = {}
  async function visit(rel, result) {
    const path = join(base, rel)
    const st = await lstat(path)
    if (st.isSymbolicLink()) throw Error('Ссылка в исходниках: ' + rel)
    if (st.isFile()) result[rel] = await hash(path)
    else if (st.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        if (!['node_modules','.git','.scratch','coverage','test-results','dist'].includes(name))
          await visit(rel + '/' + name, result)
      }
    } else throw Error('Необычный файл: ' + rel)
  }
  for (const dir of ['apps','packages','extension','scripts','tests','fixtures']) await visit('app/' + dir, files)
  for (const name of (await readdir(join(base,'app'))).sort()) {
    if (/^(?:package(?:-lock)?\.json|tsconfig.*\.json|electron-builder\.yml|.+\.config\.[cm]?[jt]s)$/.test(name))
      await visit('app/' + name, files)
  }
  await visit('design', files)
  if ((await readdir(join(base,'app'))).includes('out')) await visit('app/out', output)
  for (const name of await readdir(join(base,'release'))) {
    if (/^Photo-Crow-.*-Setup\.exe$/i.test(name)) await visit('release/' + name, output)
  }
  return { schema:1, files, output }
}

export function compare(before, after) {
  const added = [], removed = [], modified = []
  let unchanged = 0
  for (const p of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (!Object.hasOwn(before,p)) added.push(p)
    else if (!Object.hasOwn(after,p)) removed.push(p)
    else if (before[p] !== after[p]) modified.push(p)
    else unchanged++
  }
  const paths = [...added,...removed,...modified]
  const areas = [...new Set(paths.flatMap(scopesFor))].sort()
  const ids = [...new Set(areas.flatMap(a => scopes[a].ids))].sort()
  return { added, removed, modified, unchanged, areas, ids, total:paths.length }
}

export async function reference(id, previous = false) {
  if (id !== undefined && !idPattern.test(id)) throw Error('Ожидается --base=024')
  const dirs = (await readdir(checks)).filter(d => idPattern.test(d) && (!id || id === d))
  for (const dir of dirs.sort((a,b) => Number(b)-Number(a))) {
    const candidates = (await readdir(join(checks,dir))).filter(n => filename.test(n)).sort()
    if (previous && candidates.length) {
      candidates.pop()
      previous = false
    }
    const name = candidates.at(-1)
    if (!name) continue
    const path = join(checks,dir,name)
    if (await realpath(path) !== path) throw Error('Небезопасный путь снимка')
    const data = JSON.parse(await readFile(path,'utf8'))
    if (data.schema !== 1 || !data.files?.['app/package.json'] || !data.output ||
        ![...Object.values(data.files), ...Object.values(data.output)].every(h => /^[a-f0-9]{64}$/.test(h)))
      throw Error('Повреждён снимок ' + name)
    return { ...data, name:dir + '/' + name }
  }
  if (id) throw Error('Нет снимка ' + id)
}

export function describe(ref, current) {
  const diff = compare(ref.files,current.files)
  const output = compare(ref.output,current.output)
  const lines = ['SHA-256 ' + ref.name + ' (' + ref.kind + ')', 'Без изменений: ' + diff.unchanged]
  for (const [label,list] of [['Добавлены',diff.added],['Изменены',diff.modified],['Удалены',diff.removed]]) {
    if (list.length) lines.push(label + ' (' + list.length + '): ' + list.join(', '))
  }
  lines.push('Области: ' + (diff.areas.join(',') || '—'), 'Сценарии: ' + (diff.ids.join(', ') || '—'),
    'out и установщик: совпало ' + output.unchanged + ', отличий ' + output.total)
  return { diff, output, lines }
}

async function main(args) {
  if (args.some(a => !/^--(?:previous|save|build|base=\d{3,6})$/.test(a))) throw Error('changes [--base=024|--previous] [--save]')
  const previous = args.includes('--previous')
  const ref = await reference(args.find(a => a.startsWith('--base='))?.slice(7), previous)
  if (!ref && previous) throw Error('Нет предыдущего снимка')
  const current = await snapshot()
  if (ref) console.log(describe(ref,current).lines.join('\n'))
  else console.log('Нет исходного снимка. Для первого снимка используйте --save.')
  if (args.includes('--save') || args.includes('--build')) {
    const kind = args.includes('--build') ? 'build' : 'manual'
    if (kind === 'build' && (!Object.keys(current.output).some(p=>p.startsWith('release/')) ||
        !Object.keys(current.output).some(p=>p.startsWith('app/out/')))) throw Error('Нет результатов сборки')
    const path = join(await evidenceDir(), 'sources-' + stamp() + '.json')
    await writeFile(path, JSON.stringify({ ...current, kind }, null, 2) + '\n', {flag:'wx'})
    console.log('Снимок: ' + path)
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1 })
