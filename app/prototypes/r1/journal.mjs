// Isolated R1 experiment. No app migration can use this database.
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inside, inspect, key, publish, safeName, stage } from './files.mjs'
import { acquire } from './lock.mjs'

const noop = () => {}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const applicationId = 0x50435231 // PCR1
const schema = `
  CREATE TABLE assets(
    docid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
    rel_path TEXT NOT NULL, rel_path_ci TEXT NOT NULL, rel_path_raw TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','missing')),
    is_trashed INTEGER NOT NULL DEFAULT 0 CHECK(is_trashed IN (0,1)),
    note TEXT NOT NULL, sha256 TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX active_path ON assets(rel_path_ci) WHERE status='ok';
  CREATE VIRTUAL TABLE assets_fts USING fts5(note);
  CREATE VIRTUAL TABLE assets_trigram_fts USING fts5(note, tokenize='trigram');
  CREATE TABLE file_ops(
    op_id TEXT PRIMARY KEY, asset_id TEXT UNIQUE NOT NULL, target_path_ci TEXT,
    state TEXT NOT NULL CHECK(state IN ('planned','staged','published','done','attention','cancelled')),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    result_asset_id TEXT, outcome TEXT, reason TEXT
  ) STRICT;
  CREATE UNIQUE INDEX active_reservation ON file_ops(target_path_ci)
    WHERE state NOT IN ('done','cancelled');
  CREATE TABLE fs_conflicts(
    op_id TEXT PRIMARY KEY, path_ci TEXT NOT NULL, reason TEXT NOT NULL, resolved_at INTEGER
  ) STRICT;
  PRAGMA application_id=${applicationId};
  PRAGMA user_version=1;
`

function requireValid(condition, message = 'Invalid R1 journal') {
  if (!condition) throw new Error(message)
}

function newAssetId() {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes[6] & 15) | 0x70
  bytes[8] = (bytes[8] & 63) | 0x80
  return bytes.toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
}

function fingerprint(request) {
  const { id, source, name, month, note, method } = request
  requireValid(Object.keys(request).length === 6 &&
    [id, source, name, month, note, method].every(x => typeof x === 'string') &&
    uuid.test(id) && isAbsolute(source) && /^\d{4}\/(0[1-9]|1[0-2])$/.test(month) &&
    ['copy', 'link'].includes(method), 'Invalid R1 request')
  const body = JSON.stringify([id, source, name, month, note, method])
  return createHash('sha256').update(body).digest('hex')
}

function tempPath(id, n) {
  return `.photocrow/staging/${id}/part${n === 1 ? '' : '-' + n}`
}

function targetPath(request, n) {
  return request.month + '/' + safeName(request.name, n)
}

function sameFile(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.sha256 === b.sha256
}

function validProof(p) {
  return p && typeof p.dev === 'string' && typeof p.ino === 'string' &&
    Number.isSafeInteger(p.size) && p.size >= 0 && /^[a-f0-9]{64}$/.test(p.sha256)
}

function isPublication(p, actual) {
  if (!actual || p.stage.dev !== actual.dev || p.stage.size !== actual.size ||
      p.stage.sha256 !== actual.sha256) return false
  return p.request.method === 'link' ? sameFile(p.stage, actual) : p.stage.ino !== actual.ino
}

// Paths are derived again before use. Recovery never treats a source path
// read from SQLite as permission to access a file outside the test Vault.
function decode(row) {
  const p = JSON.parse(row.payload_json)
  requireValid(p.version === 1 && p.request.id === row.op_id &&
    p.fingerprint === fingerprint(p.request) && uuid.test(row.asset_id) &&
    Number.isSafeInteger(p.attempt) && p.attempt >= 1 &&
    p.temp === tempPath(row.op_id, p.attempt))
  requireValid(['attention', 'cancelled'].includes(row.state)
    ? ['staged', 'published'].includes(p.last)
    : row.state === p.last)
  if (p.last === 'planned') {
    requireValid(p.target === null && row.target_path_ci === null)
  } else {
    requireValid(Number.isSafeInteger(p.suffix) && p.suffix >= 1 &&
      p.target === targetPath(p.request, p.suffix) && key(p.target) === row.target_path_ci &&
      validProof(p.stage))
    if (p.last !== 'staged') requireValid(validProof(p.final) && isPublication(p, p.final))
  }
  return p
}

function transaction(db, body) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = body()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function connect(root, known) {
  const rel = '.photocrow/library.db'
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = lstatSync(inside(root, rel + suffix), { throwIfNoEntry: false })
    requireValid(!info || (info.isFile() && info.nlink === 1), 'Unsafe database file')
    if (!suffix && known) requireValid(info?.size > 0, 'Missing database in known Vault')
  }
  const db = new DatabaseSync(inside(root, rel))
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500; PRAGMA foreign_keys=ON')
    const appId = db.prepare('PRAGMA application_id').get().application_id
    if (known || appId !== 0) {
      requireValid(appId === applicationId && db.prepare('PRAGMA user_version').get().user_version === 1,
        'Incompatible R1 database')
    }
    requireValid(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode === 'wal')
    db.exec('PRAGMA synchronous=FULL')
    if (!known && appId === 0) transaction(db, () => db.exec(schema))
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function openVault(root, hook = noop) {
  const known = !!lstatSync(inside(root, '.photocrow'), { throwIfNoEntry: false })
  const release = acquire(root)
  let db
  try {
    hook('locked')
    db = connect(root, known)
    hook('journal')
    const vault = repository(root, db, release)
    vault.recover(hook)
    return vault
  } catch (error) {
    try { db?.close() } finally { release() }
    throw error
  }
}

function repository(root, db, release) {
  const byId = db.prepare('SELECT * FROM file_ops WHERE op_id=?')
  const taken = db.prepare(`
    SELECT 1 FROM assets WHERE status='ok' AND rel_path_ci=?
    UNION ALL SELECT 1 FROM file_ops
      WHERE target_path_ci=? AND op_id<>? AND state NOT IN ('done','cancelled')
    UNION ALL SELECT 1 FROM fs_conflicts WHERE path_ci=? AND resolved_at IS NULL
    LIMIT 1`)

  function occupied(rel, ownId = '') {
    const normalized = key(rel)
    return !!taken.get(normalized, normalized, ownId, normalized)
  }

  function result(id) {
    const row = byId.get(id)
    return { state: row.state, target: decode(row).target, assetId: row.result_asset_id }
  }

  function reserve(p) {
    transaction(db, () => {
      const id = p.request.id
      do {
        if (++p.suffix > 10_000) throw new Error('No available name')
        p.target = targetPath(p.request, p.suffix)
      } while (occupied(p.target, id))
      p.last = 'staged'
      db.prepare(`UPDATE file_ops SET target_path_ci=?, payload_json=?, state='staged'
        WHERE op_id=?`).run(key(p.target), JSON.stringify(p), id)
    })
  }

  function attention(p, reason) {
    db.prepare("UPDATE file_ops SET state='attention', reason=? WHERE op_id=?")
      .run(reason, p.request.id)
    return result(p.request.id)
  }

  function cancel(id) {
    transaction(db, () => {
      const row = byId.get(id)
      requireValid(row?.state === 'attention' && decode(row).last === 'staged',
        'Cancellation requires an unresolved publication')
      db.prepare('INSERT INTO fs_conflicts(op_id,path_ci,reason) VALUES (?,?,?)')
        .run(id, row.target_path_ci, row.reason)
      db.prepare("UPDATE file_ops SET state='cancelled', outcome='cancelled' WHERE op_id=?").run(id)
    })
    return result(id)
  }

  function clean(p) {
    // Only remove a proven staging name, with a separate, still valid target.
    const temp = inspect(root, p.temp)
    if (sameFile(temp, p.stage) && sameFile(inspect(root, p.target), p.final)) {
      unlinkSync(inside(root, p.temp))
    }
  }

  function finish(p, hook) {
    const { id, note } = p.request
    if (!sameFile(inspect(root, p.target), p.final)) return attention(p, 'Destination changed')
    transaction(db, () => {
      const row = byId.get(id)
      requireValid(row.state === 'published' && row.target_path_ci === key(p.target) &&
        !occupied(p.target, id), 'Reservation lost before commit')
      const { lastInsertRowid } = db.prepare(`INSERT INTO assets
        (id,rel_path,rel_path_ci,rel_path_raw,note,sha256) VALUES (?,?,?,?,?,?)`)
        .run(row.asset_id, p.target.normalize('NFC'), key(p.target), p.target, note, p.final.sha256)
      const search = key(note).replaceAll('ё', 'е')
      db.prepare('INSERT INTO assets_fts(rowid,note) VALUES (?,?)').run(lastInsertRowid, search)
      db.prepare('INSERT INTO assets_trigram_fts(rowid,note) VALUES (?,?)').run(lastInsertRowid, search)
      p.last = 'done'
      db.prepare(`UPDATE file_ops SET state='done', outcome='imported',
        result_asset_id=asset_id, payload_json=? WHERE op_id=?`).run(JSON.stringify(p), id)
    })
    hook('done')
    clean(p)
    return result(id)
  }

  function publishOrRecover(p, hook, fresh) {
    const { id, month, method } = p.request
    const folder = inside(root, month)
    mkdirSync(folder, { recursive: true })
    if (fresh) hook('staged')
    for (;;) {
      if (!sameFile(inspect(root, p.temp), p.stage)) return attention(p, 'Staging file missing or changed')
      if (occupied(p.target, id)) return attention(p, 'Reservation conflict')
      const current = lstatSync(inside(root, p.target), { bigint: true, throwIfNoEntry: false })
      if (current && !fresh) {
        // A copy gets a new object ID. Even identical bytes cannot prove that
        // the object came from our interrupted copy before 'published'.
        if (method === 'copy') return attention(p, 'Unconfirmed copy')
        if (String(current.dev) === p.stage.dev && String(current.ino) === p.stage.ino) {
          p.final = inspect(root, p.target)
          break
        }
      }
      // Also respect portable NFC/case collisions on a non-normalizing FS.
      if (current || readdirSync(inside(root, month)).some(name => key(month + '/' + name) === key(p.target))) {
        reserve(p)
        fresh = true
        continue
      }
      hook('before-publish')
      try {
        p.final = publish(root, p.temp, p.target, method, hook)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        reserve(p)
        fresh = true
        continue
      }
      hook('after-publish')
      break
    }
    if (!isPublication(p, p.final) || !sameFile(inspect(root, p.target), p.final)) {
      return attention(p, 'Published object does not match staging proof')
    }
    p.last = 'published'
    db.prepare("UPDATE file_ops SET state='published', payload_json=? WHERE op_id=?")
      .run(JSON.stringify(p), id)
    hook('published')
    return finish(p, hook)
  }

  function resume(row, hook, source) {
    const p = decode(row)
    if (row.state === 'planned' && source) {
      // Never truncate or discard a possible remnant from a previous attempt.
      while (lstatSync(inside(root, p.temp), { throwIfNoEntry: false })) {
        p.temp = tempPath(row.op_id, ++p.attempt)
      }
      if (p.attempt > 1) {
        db.prepare('UPDATE file_ops SET payload_json=? WHERE op_id=?').run(JSON.stringify(p), row.op_id)
      }
      p.stage = stage(root, p.temp, source, hook)
      reserve(p)
      return publishOrRecover(p, hook, true)
    }
    if (row.state === 'staged') return publishOrRecover(p, hook, false)
    if (row.state === 'published') return finish(p, hook)
    if (row.state === 'done') clean(p)
    return result(row.op_id)
  }

  function run(request, hook = noop) {
    const digest = fingerprint(request)
    const { id, source } = request
    const prior = byId.get(id)
    if (prior) {
      requireValid(decode(prior).fingerprint === digest, 'Operation ID reused with different request')
    } else {
      const p = { version: 1, request, fingerprint: digest, attempt: 1, temp: tempPath(id, 1),
        suffix: 0, target: null, last: 'planned' }
      db.prepare(`INSERT INTO file_ops(op_id,asset_id,state,payload_json)
        VALUES (?,?,'planned',?)`).run(id, newAssetId(), JSON.stringify(p))
      hook('planned')
    }
    return resume(byId.get(id), hook, source)
  }

  function recover(hook = noop) {
    const rows = db.prepare('SELECT * FROM file_ops ORDER BY rowid').all()
    // Reject a corrupt journal before performing any filesystem work.
    rows.forEach(decode)
    return rows.map(row => resume(row, hook))
  }

  function close() {
    db.close()
    release()
  }

  return { db, run, recover, cancel, blocked: rel => occupied(rel), close }
}

