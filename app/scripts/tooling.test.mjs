import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile, copyFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { compare, root, snapshot } from './changes.mjs'
import { plan, summary, installed, details } from './verify.mjs'
import { createPackage } from '@electron/asar'
import { createHash } from 'node:crypto'

test('ASAR compares nested paths with native separators and rejects wrong bytes', async () => {
  const scratch = join(root,'app/.scratch')
  await mkdir(scratch,{recursive:true})
  assert.equal(await realpath(scratch),scratch)
  const dir = await mkdtemp(join(scratch,'asar-test-'))
  const prev = process.env.PHOTO_CROW_EXE
  try {
    await mkdir(join(dir,'bundle/out/main/chunks'),{recursive:true})
    await mkdir(join(dir,'resources'))
    await writeFile(join(dir,'bundle/out/main/chunks/code.js'),'fixture')
    await createPackage(join(dir,'bundle'),join(dir,'resources/app.asar'))
    process.env.PHOTO_CROW_EXE = join(dir,'Photo Crow.exe')
    const path = 'app/out/main/chunks/code.js'
    const digest = createHash('sha256').update('fixture').digest('hex')
    assert.equal(await installed({[path]:digest}),'ASAR совпало 1')
    await assert.rejects(installed({[path]:'wrong'}),/ASAR/)
  } finally {
    if (prev === undefined) delete process.env.PHOTO_CROW_EXE
    else process.env.PHOTO_CROW_EXE = prev
    assert.equal(dirname(await realpath(dir)),scratch)
    await rm(dir,{recursive:true,force:true})
  }
})
import { scopes, scopesFor } from './scopes.mjs'

test('Changes include additions, edits, deletions and conservative fallback', () => {
  const diff = compare({'app/packages/storage/src/import.ts':'a',same:'x','app/extension/a.js':'v'},
    {'app/packages/storage/src/import.ts':'b',same:'x','app/new.ts':'n'})
  assert.equal(diff.unchanged,1)
  assert.equal(diff.total,3)
  assert.deepEqual(diff.areas,['bridge','core','import'])
  assert.ok(diff.ids.includes('WEB-02'))
  assert.deepEqual(scopesFor('app/apps/desktop/src/main/download.ts'),['bridge'])
})

test('Scope filters resolve and include their dependencies', async () => {
  const all = (await Promise.all(['apps','packages'].map(s => readdir(join(root,'app',s),{recursive:true})))).flat()
  for (const [key, scope] of Object.entries(scopes)) {
    for (const test of scope.tests) assert.ok(all.some(p => p.endsWith(test)),key + ' ' + test)
    if (scope.grep) assert.doesNotThrow(() => new RegExp(scope.grep))
  }
  const { jobs } = plan(['--scope=bridge,import','--installed'])
  const unit = jobs.find(j => j[0] === 'unit')
  assert.equal(unit.filter(n => n === 'import.test.ts').length,1)
  assert.ok(unit.includes('bridge.test.ts'))
  assert.ok(!unit.includes('trash.test.ts'))
  assert.equal(jobs.at(-1)[0],'installed')
  for (const bad of ['--scope=','--scope=typo','--base=../024','--junk']) assert.throws(() => plan([bad]))
  assert.match(summary(' Tests  4 passed | 1 skipped (5)\n'),/1 skipped/)
})

test('Targeted E2E runs exactly the requested specs with the installed-app guard', () => {
  const { jobs, areas } = plan(['--e2e=clipper,media','--chrome','--base=025'])
  assert.deepEqual(areas,['bridge','media'])
  assert.deepEqual(jobs,[['installed','node_modules/@playwright/test/cli.js','test','tests/clipper.spec.ts','tests/media.spec.ts']])
  assert.throws(() => plan(['--e2e=clipper']))
  assert.throws(() => plan(['--e2e=unknown']))
  assert.deepEqual(plan(['--e2e=system']).areas, ['system'])
  assert.deepEqual(scopesFor('app/apps/desktop/src/main/view-file.ts'), ['system'])
  assert.throws(() => plan(['--e2e=media','--scope=media']))
  const repeat = plan(['--e2e=b1,d1'])
  assert.deepEqual(repeat.areas, ['catalog', 'ui'])
  assert.deepEqual(repeat.jobs[0].slice(3), ['tests/b1.spec.ts', 'tests/d1.spec.ts'])
  const release = plan(['--e2e=tree,bulk,med01'])
  assert.deepEqual(release.jobs[0].slice(3),['tests/tree.spec.ts','tests/bulk.spec.ts','tests/med01.spec.ts'])
})

test('Short reports separate diagnostics and skips from probe payloads', () => {
  const log = [
    '\x1b[31m FAIL  example.test.ts > mismatch\x1b[0m',
    'AssertionError: wrong value', '↓ unit.test.ts > skipped', '  -  4 tests/desktop.spec.ts:7 › skipped',
    '✖ broken case', '﹣ disabled case', 'test.ts(8,2): error TS2322: typo',
    'PROBE_ONE {"ok":false,"errCode":"BAD","private":"omitted"}',
    'PROBE_TWO text omitted', '221| console.log("PROBE_THREE")',
  ].join('\n')
  const { notes, probes } = details(log,true)
  assert.deepEqual(probes,['PROBE_ONE ok=false errCode=BAD','PROBE_TWO'])
  assert.equal(notes.filter(n => n.startsWith('SKIP')).length,3)
  assert.equal(notes.filter(n => n.startsWith('FAIL')).length,2)
  assert.match(notes.join(' '),/wrong value.*TS2322/)
  assert.ok(!notes.join(' ').includes('\x1b'))
})

test('Isolated build snapshots, changed source, checksum failure, logs and exit codes', async () => {
  const scratch = join(root,'app/.scratch')
  await mkdir(scratch,{recursive:true})
  assert.equal(await realpath(scratch),scratch)
  const dir = await mkdtemp(join(scratch,'verify-test-'))
  const app = join(dir,'app')
  const put = (p,data) => writeFile(join(dir,p),data)
  const run = (file,...args) => spawnSync(process.execPath,['scripts/'+file+'.mjs',...args],
    {cwd:app,encoding:'utf8',windowsHide:true})
  try {
    for (const p of ['docs/checks','design','release',...['apps','packages','extension','scripts','tests','fixtures',
      'out','node_modules/typescript/bin','node_modules/vitest'].map(k => 'app/'+k)])
      await mkdir(join(dir,p), {recursive:true})
    for (const file of ['changes','scopes','verify']) await copyFile(join(import.meta.dirname,file+'.mjs'),join(app,'scripts',file+'.mjs'))
    await put('docs/HANDOFF.md','## Текущая запись · 999\n')
    await put('app/package.json','{}')
    await put('app/out/test.js','test')
    await put('release/Photo-Crow-test-Setup.exe','fixture')
    await put('app/node_modules/typescript/bin/tsc','process.exit(0)')
    await put('app/node_modules/vitest/vitest.mjs','console.log("Tests 1 failed"); console.log("PROBE_A", JSON.stringify({ok:false})); process.exit(1)')
    assert.equal(run('changes','--build').status,0)
    const logs = join(dir,'docs/checks/999')
    assert.equal(run('verify','--dry-run','--strict','--base=999').status,0)
    assert.equal((await readdir(logs)).length,1)
    await put('app/extension/sample.js','test')
    assert.match(run('changes').stdout,/bridge/)
    assert.equal(run('verify','--strict','--scope=bridge').status,1)
    assert.match(run('verify','--e2e=media').stdout,/Нет совпадающего снимка/)
    const fail = run('verify','--scope=bridge')
    assert.equal(fail.status,1)
    const folder = fail.stdout.split(/\r?\n/)[0]
    assert.equal(dirname(folder),logs)
    assert.match(await readFile(join(folder,'unit.txt'),'utf8'),/1 failed/)
    assert.match(await readFile(join(folder,'summary.txt'),'utf8'),/unit FAIL/)
    assert.match(await readFile(join(folder,'summary.txt'),'utf8'),/Всего: \d+ ms/)
    assert.match(await readFile(join(folder,'probes.txt'),'utf8'),/PROBE_A ok=false/)
    assert.equal(run('changes','--save').status,0)
    assert.match(run('changes','--previous').stdout,/extension\/sample.js/)
    assert.equal((await readdir(logs)).filter(n=>n.startsWith('sources-')).length,2)
    assert.ok(!Object.keys((await snapshot(dir)).files).some(p => p.includes('node_modules')))
  } finally {
    assert.equal(dirname(await realpath(dir)),scratch)
    await rm(dir,{recursive:true,force:true})
  }
})
