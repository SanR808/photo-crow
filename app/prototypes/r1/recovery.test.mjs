import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { inside, key, safeName } from './files.mjs'
import { openVault } from './journal.mjs'
import { walk } from './lock.mjs'

const data = Buffer.alloc(256 * 1024 + 17, 'Photo Crow fixture 008\n')
const scratch = resolve(import.meta.dirname, '../../.scratch')

function fixture(t, method = 'link') {
  mkdirSync(scratch, { recursive: true })
  assert.equal(realpathSync.native(scratch), scratch)
  const dir = mkdtempSync(join(scratch, 'r1-'))
  const root = join(dir, 'vault')
  mkdirSync(root)
  const source = join(dir, 'источник.bin')
  writeFileSync(source, data, { flag: 'wx' })
  const id = randomUUID()
  const request = { id, source, name: 'Ёж.bin', note: 'Графика №8', month: '2026/12', method }
  const rel = request.month + '/' + request.name
  const target = join(root, rel)
  const temp = join(root, '.photocrow', 'staging', id, 'part')
  let vault
  function close() {
    vault?.close()
    vault = undefined
  }
  function open(hook) {
    close()
    return vault = openVault(root, hook)
  }
  t.after(() => {
    close()
    assert.equal(dirname(realpathSync.native(dir)), scratch)
    assert.match(basename(dir), /^r1-[\w-]{6}$/)
    assert.equal(lstatSync(dir).isSymbolicLink(), false)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  return { root, request, source, rel, target, temp, open, close }
}

async function crash(f, stop, whileOpen) {
  const child = fork(new URL('./worker.mjs', import.meta.url), [], { execArgv: [], windowsHide: true })
  const exit = once(child, 'exit')
  async function step(message) {
    const signal = AbortSignal.timeout(15_000)
    const reply = once(child, 'message', { signal })
    child.send(message)
    const [value] = await Promise.race([
      reply,
      exit.then(([code, reason]) => assert.fail('Unexpected worker exit: ' + (code ?? reason))),
    ])
    return value
  }
  try {
    assert.equal(await step({ action: 'open', root: f.root }), 'open')
    if (whileOpen) await whileOpen(() => step({ action: 'walk', root: f.root }))
    assert.equal(await step({ action: 'run', request: f.request, stop }), stop)
    assert.ok(child.kill('SIGKILL'))
    const [code, reason] = await exit
    assert.ok(reason === 'SIGKILL' || code !== 0)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
  assert.deepEqual(readFileSync(f.source), data)
}

const count = (v) => v.db.prepare('SELECT count(*) AS n FROM assets').get().n
const state = (v, f) => v.db.prepare('SELECT state FROM file_ops WHERE op_id=?').get(f.request.id).state
const identity = (path) => {
  const s = statSync(path, { bigint: true })
  return [s.dev, s.ino]
}
function checkCard(v, f, expected = f.rel) {
  assert.equal(count(v), 1)
  assert.equal(state(v, f), 'done')
  const card = v.db.prepare('SELECT id, docid, rel_path, note FROM assets').get()
  assert.equal(card.rel_path, expected)
  assert.equal(card.note, f.request.note)
  for (const table of ['assets_fts', 'assets_trigram_fts']) {
    assert.deepEqual(v.db.prepare('SELECT rowid FROM ' + table).all().map(r => r.rowid), [card.docid])
  }
  const path = join(f.root, expected)
  assert.deepEqual(readFileSync(path), data)
  assert.notDeepEqual(identity(path), identity(f.source))
  return card.id
}

for (const point of ['planned', 'mid-stage']) {
  test('FS-01 · ' + point + ' — no automatic success, explicit retry', async (t) => {
    const f = fixture(t)
    await crash(f, point)
    if (point === 'mid-stage') {
      const size = statSync(f.temp).size
      assert.ok(size > 0 && size < data.length)
    }
    const v = f.open()
    assert.equal(count(v), 0)
    assert.equal(state(v, f), 'planned')
    assert.equal(existsSync(f.target), false)
    assert.equal(v.run(f.request).state, 'done')
    checkCard(v, f)
  })
}

test('FS-02 · ENOSPC at staging preserves external source and reports no card', (t) => {
  const f = fixture(t)
  const v = f.open()
  assert.throws(() => v.run(f.request, (point) => {
    if (point === 'mid-stage') throw Object.assign(new Error('Injected disk full'), { code: 'ENOSPC' })
  }), { code: 'ENOSPC' })
  assert.equal(count(v), 0)
  assert.equal(count(f.open()), 0)
  assert.deepEqual(readFileSync(f.source), data)
  assert.equal(existsSync(f.target), false)
})

test('FS-01 · staged then death and name occupied, preserve intent under new name', async (t) => {
  const f = fixture(t)
  await crash(f, 'staged')
  assert.deepEqual(readFileSync(f.temp), data)
  mkdirSync(dirname(f.target), { recursive: true })
  writeFileSync(f.target, 'unrelated', { flag: 'wx' })
  const v = f.open()
  checkCard(v, f, '2026/12/Ёж-2.bin')
  assert.equal(readFileSync(f.target, 'utf8'), 'unrelated')
})

for (const method of ['link', 'copy']) {
  test('FS-01 · ' + method + ' refuses collision after check and reserves next path', (t) => {
    const f = fixture(t, method)
    const v = f.open()
    const reservations = []
    const result = v.run(f.request, (point) => {
      if (point !== 'before-publish') return
      reservations.push(v.db.prepare('SELECT target_path_ci FROM file_ops').get().target_path_ci)
      if (reservations.length === 1) {
        mkdirSync(dirname(f.target), { recursive: true })
        writeFileSync(f.target, 'foreign', { flag: 'wx' })
      }
    })
    const next = '2026/12/Ёж-2.bin'
    assert.deepEqual(reservations, [key(f.rel), key(next)])
    assert.equal(result.target, next)
    checkCard(v, f, next)
    assert.equal(readFileSync(f.target, 'utf8'), 'foreign')
  })
}

test('FS-01 · death after link, two names of same object become one card', async (t) => {
  const f = fixture(t)
  await crash(f, 'after-publish')
  assert.deepEqual(identity(f.temp), identity(f.target))
  assert.notDeepEqual(identity(f.source), identity(f.target))
  const v = f.open()
  const id = checkCard(v, f)
  assert.equal(existsSync(f.temp), false)
  assert.equal(v.run(f.request).assetId, id)
  assert.equal(count(v), 1)
})

test('FS-01 · deferred foreign key rejects final COMMIT, recovery from published', (t) => {
  const f = fixture(t)
  const v = f.open()
  // Deferred constraint lets the asset, both projections and 'done' be written
  // and provokes a real SQLite error only at COMMIT. TEMP vanishes on close.
  v.db.exec(`
    CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE child(id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fail_commit AFTER INSERT ON assets BEGIN
      INSERT INTO child VALUES (1);
    END;`)
  assert.throws(() => v.run(f.request), /FOREIGN KEY constraint failed/i)
  assert.equal(v.db.isTransaction, false)
  assert.equal(state(v, f), 'published')
  assert.equal(count(v), 0)
  for (const table of ['assets_fts', 'assets_trigram_fts']) {
    assert.equal(v.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
  }
  assert.deepEqual(readFileSync(f.temp), data)
  checkCard(f.open(), f)
})

test('FS-01 · forced copy branch, death before published cannot prove ownership by hash', async (t) => {
  const f = fixture(t, 'copy')
  await crash(f, 'after-publish')
  assert.notDeepEqual(identity(f.temp), identity(f.target))
  const v = f.open()
  assert.equal(state(v, f), 'attention')
  assert.equal(count(v), 0)
  assert.deepEqual(readFileSync(f.temp), data)
  assert.deepEqual(readFileSync(f.target), data)
})

test('FS-01/04 · partial target, attention, cancellation, reopen and exclusion from scan', async (t) => {
  const f = fixture(t, 'copy')
  await crash(f, 'mid-copy')
  const partial = readFileSync(f.target)
  assert.ok(partial.length > 0 && partial.length < data.length)
  assert.deepEqual(readFileSync(f.temp), data)
  const v = f.open()
  assert.equal(state(v, f), 'attention')
  assert.equal(v.run(f.request).state, 'attention')
  assert.equal(count(v), 0)
  assert.ok(v.blocked(f.rel))
  // Remove the on-disk obstacle temporarily: arbitration must rely on the journal itself.
  const aside = f.target + '.aside'
  renameSync(f.target, aside)
  const other = { ...f.request, id: randomUUID(), name: f.request.name.toLowerCase() }
  assert.equal(v.run(other).target, '2026/12/ёж-2.bin')
  renameSync(aside, f.target)
  v.cancel(f.request.id)
  const reopened = f.open()
  assert.equal(state(reopened, f), 'cancelled')
  assert.equal(reopened.run(f.request).state, 'cancelled')
  assert.equal(count(reopened), 1)
  assert.ok(reopened.blocked(f.rel))
  assert.ok(walk(f.root).includes(f.rel))
  assert.ok(!walk(f.root).filter((rel) => !reopened.blocked(rel)).includes(f.rel))
  assert.deepEqual(readFileSync(f.target), partial)
  assert.deepEqual(readFileSync(f.temp), data)
})

test('FS-01 · lost response after COMMIT returns prior result, rejects changed request', async (t) => {
  const f = fixture(t)
  await crash(f, 'done')
  const v = f.open()
  const id = checkCard(v, f)
  const result = v.run(f.request)
  assert.equal(result.assetId, id)
  assert.equal(result.state, 'done')
  assert.equal(result.target, f.rel)
  assert.throws(() => v.run({ ...f.request, note: 'Другой запрос' }))
  assert.equal(checkCard(v, f), id)
})

test('FS-01 · missing final name after COMMIT cannot cause loss of last copy', async (t) => {
  const f = fixture(t)
  await crash(f, 'done')
  assert.deepEqual(identity(f.target), identity(f.temp))
  unlinkSync(f.target)
  const v = f.open()
  assert.equal(state(v, f), 'done')
  assert.equal(count(v), 1)
  assert.deepEqual(readFileSync(f.temp), data)
})

test('FS-01/04 · trashed card with a live binding reserves NFC + case-folded path', (t) => {
  const f = fixture(t)
  const v = f.open()
  v.run(f.request)
  v.db.exec('UPDATE assets SET is_trashed=1')
  renameSync(f.target, f.target + '.aside')
  const name = f.request.name.toLowerCase().normalize('NFD')
  const result = v.run({ ...f.request, id: randomUUID(), name })
  assert.equal(key(result.target), '2026/12/ёж-2.bin')
  assert.equal(count(v), 2)
})

test('FS-06 · second process denied before and after walk, recovery after SIGKILL', async (t) => {
  const f = fixture(t)
  await crash(f, 'after-publish', async (scan) => {
    const denied = () => assert.throws(() => openVault(f.root).close(), { code: 'VAULT_BUSY' })
    denied()
    for (const file of ['vault.lock.db', 'library.db']) {
      linkSync(join(f.root, '.photocrow', file), join(f.root, file + '.bin'))
    }
    writeFileSync(join(f.root, 'visible.bin'), 'visible', { flag: 'wx' })
    assert.deepEqual(await scan(), ['visible.bin'])
    denied()
  })
  // A fresh owner refuses databases with extra links. Retire only the two
  // aliases created by this test, after the original owner has died.
  for (const file of ['vault.lock.db', 'library.db']) {
    const alias = join(f.root, file + '.bin')
    assert.deepEqual(identity(alias), identity(join(f.root, '.photocrow', file)))
    unlinkSync(alias)
  }
  const events = []
  const v = f.open((event) => events.push(event))
  assert.deepEqual(events.slice(0, 2), ['locked', 'journal'])
  checkCard(v, f)
})

test('FS-08 · unsafe Windows components, alternate streams, normalization, junction', (t) => {
  const f = fixture(t)
  for (const rel of ['../источник.bin', '/outside', 'C:/outside', 'X:stream', 'a\\b', 'a/../b',
    'a//b', 'a/./b', 'a/file:ads', 'a/CON', 'a/LpT1.txt', 'a/NUL.', 'a/b ', 'a/b.']) {
    assert.throws(() => inside(f.root, rel), rel)
  }
  assert.equal(key(f.rel.normalize('NFD')), '2026/12/ёж.bin')
  for (const raw of ['AUX.jpg', 'prn.', 'COM1.png', 'nul', 'LPT9', 'a*:b<>?|. ', 'Я'.repeat(300) + '.png']) {
    const name = safeName(raw)
    assert.ok(name.length > 0 && Buffer.byteLength(name) <= 255)
    assert.ok(name.split('.')[0].length <= 120)
    assert.doesNotThrow(() => inside(f.root, '2026/12/' + name))
  }
  const redirect = join(f.root, 'forward')
  symlinkSync(dirname(f.source), redirect, 'junction')
  try {
    assert.throws(() => inside(f.root, 'forward/источник.bin'))
  } finally {
    unlinkSync(redirect)
  }
  assert.deepEqual(readFileSync(f.source), data)
})

test('FS-08 · tampered journal cannot direct recovery outside the Vault', (t) => {
  const f = fixture(t)
  const v = f.open()
  assert.throws(() => v.run(f.request, (event) => {
    if (event === 'staged') throw new Error('stop after stage')
  }), /stop after stage/)
  v.db.exec("UPDATE file_ops SET payload_json=json_set(payload_json,'$.target','../foreign.bin')")
  assert.throws(() => f.open())
  assert.equal(existsSync(join(dirname(f.root), 'foreign.bin')), false)
  assert.deepEqual(readFileSync(f.source), data)
  assert.deepEqual(readFileSync(f.temp), data)
})
