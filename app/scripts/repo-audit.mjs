// Offline preview of a clean checkout. Never inspect Git state or follow links.
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const template = join(root, 'docs/release-kit/.gitignore')
const local = join(root, '.gitignore')
const policy = readFileSync(existsSync(template) ? template : local, 'utf8').replaceAll('\r\n', '\n')
if (existsSync(local) && readFileSync(local, 'utf8').replaceAll('\r\n', '\n') !== policy)
  throw Error('Root .gitignore differs from release template')
const MB = 1_000_000
const limit = Number(process.env.REPO_MAX_MB ?? 25)
if (!Number.isFinite(limit) || limit <= 0 || limit > 25) throw Error('REPO_MAX_MB must be in (0, 25]')

// Only the subset used in the template: comments, !, *, root and directory rules.
// Reject unsupported syntax rather than silently auditing a different file set.
const rules = policy.split('\n').filter(line => line && !line.startsWith('#')).map(line => {
  if (!/^!?\/?[\w.* /-]+$/.test(line) || line.includes('**') || line !== line.trim())
    throw Error('Unsupported ignore rule: ' + line)
  const pattern = line.replace(/^!/, '').replace(/\/$/, '')
  const anchored = pattern.includes('/')
  const source = pattern.replace(/^\//, '').replaceAll('.', '\\.').replaceAll('*', '[^/]*')
  return {
    directory: line.endsWith('/'), ignored: !line.startsWith('!'),
    match: new RegExp((anchored ? '^' : '(?:^|/)') + source + '$', process.platform === 'win32' ? 'i' : ''),
  }
}).reverse()

const checks = [
  ['personal path', /(?:(?<![\w\\])[a-z]:[\\/]+users[\\/]+|(?<![\w\\])[d-z]:[\\/]+(?![\\/])[\w\u0080-\uffff .-])/i],
  ['home path', /\/(?:Users|home)\/[\w.-]+\//],
  ['private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['access token', /\b(?:gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|AKIA[A-Z0-9]{16}|sk-[\w-]{20,}|npm_[\w-]{20,}|xox[baprs]-[\w-]{16,})/],
  ['credential', /\b(?:password|passwd|secret|api[_-]?key|(?:access[_-]?)?token|client[_-]?secret)["']?\s*[:=]\s*(?:["'\x60][a-z0-9_./+=@!-]{8,}|[a-z0-9_/-]{16,}(?=\s*$))|Bearer\s+[\w.+/=-]{16,}|https?:\/\/[^/\s:@]+:[^/\s@]+@/i],
]
let bytes = 0, files = 0, failures = 0
const manifest = []
const json = process.argv.includes('--json')
function fail(message) {
  console.error(message)
  failures++
}
function inspect(path, data) {
  if (/\.(png|ico|jpg|gif|mp4)$/i.test(path)) return
  if (data.includes(0)) return fail('Unexpected binary: ' + path)
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(data).split('\n')
  for (let [i, line] of lines.entries()) {
    // Exact fake path literals used in the IPC argument-validation tests.
    if (path === 'app/apps/desktop/src/main/ipc.test.ts')
      line = line.replace(/'[C]:\/Users\/me\/photo\.png'|'[D]:\\\\(?:a\\\\(?:one\.png|dir)|a\\0b\.png|a\.png)?'|[D]:\\\\\$\{i\}\.png/g, '')
    if (path === 'app/apps/desktop/src/main/bridge.w2.test.ts') line = line.replace(/https:\/\/a:b@site\.invalid\/x/g, '')
    if (path === 'app/apps/desktop/src/renderer/card-drag.test.ts') line = line.replace(/'secret-token'/g, '')
    for (const [kind, regex] of checks)
      if (regex.test(line)) fail(kind + ': ' + path + ':' + (i + 1))
  }
}
function count(path, absolute) {
  const info = lstatSync(absolute)
  if (!info.isFile()) return fail('Expected regular file: ' + path)
  files++
  bytes += info.size
  if (json) manifest.push(path)
  else if (process.argv.includes('--list')) console.log(path)
  if (info.size > 2 * MB) console.error('Large:', info.size, path)
  if (info.size <= limit * MB) inspect(path, readFileSync(absolute))
}
function visit(dir) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir + entry.name
    if (entry.name === '.git') continue
    if (entry.isSymbolicLink()) { fail('Unexpected link: ' + path); continue }
    const directory = entry.isDirectory()
    if (rules.find(r => (!r.directory || directory) && r.match.test(path))?.ignored) continue
    if (directory) { visit(path + '/'); continue }
    count(path, join(root, path))
  }
}
visit('')

// Include planned copies once, even before a separate public tree exists.
for (const path of ['.gitignore', 'LICENSE', 'README.md', '.github/workflows/release.yml', '.github/FUNDING.yml']) {
  const source = join(root, 'docs/release-kit', path.split('/').at(-1))
  if (!existsSync(join(root, path)) && existsSync(source)) count(path, source)
}
if (!files || bytes > limit * MB) fail('Empty or oversized public tree')
if (!json) console.log(files, 'candidate files,', bytes, 'bytes, limit', limit, 'MB,', failures, 'errors')
else if (!failures) console.log(JSON.stringify(manifest))
if (failures) process.exitCode = 1
