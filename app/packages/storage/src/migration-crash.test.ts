import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { restoreSnapshotToCopy } from './backup'
import { migrations, scriptHash } from './catalog'
import { uuid7 } from './files'
import { createImportEngine } from './import'
import { type MigrationRun, resumeVaultUpgrade } from './migration'
import { openCoreVault } from './vault'

const scratch = resolve(import.meta.dirname, '../../../.scratch')
const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const catalog = (dir: string) => join(dir, '.photocrow', 'library.db')

async function seed(root: string) {
  const v = openCoreVault(root, { initialSchema: 1 })
  try {
    const input = (suffix: string) => {
      const path = root + '-' + suffix + '.png'
      writeFileSync(path, Buffer.concat([readFileSync(plate), Buffer.from(suffix)]))
      return path
    }
    const imported = await v.importFiles([plate, input('purge')])
    const id = imported.items[0].assetId!
    const purge = imported.items[1].assetId!
    v.trashAssets([purge])
    const pending = v.stagePurge([purge])[0].pendingRel
    v.updateAssetMeta(id, { title: 'Magpie', notes: 'сохранить', rating: 5 })
    v.addAssetSource(id, { url: 'https://example.invalid/trial', author: 'Artist' })
    v.setAssetsFolder([id], v.createFolder({ name: 'Birds' }).id, true)
    v.addTagByNameToAssets([id], 'Сорока')
    const opId = uuid7()
    const engine = createImportEngine(root, v.db)
    await expect(engine.runSingle({
      opId, batchId: uuid7(), sourcePath: plate, sourceName: 'pending.png',
    }, point => {
      if (point === 'planned') throw new Error('Interrupted v1 import')
    })).rejects.toThrow('Interrupted v1 import')
    expect(v.db.prepare('SELECT state FROM file_ops WHERE op_id=?').pluck().get(opId)).toBe('planned')
    const staged = uuid7()
    await expect(engine.runSingle({
      opId: staged, batchId: uuid7(), sourcePath: input('staged'), sourceName: 'staged.png', method: 'copy',
    }, point => {
      if (point === 'staged') throw new Error('Staged v1 import')
    })).rejects.toThrow('Staged v1 import')
    const physical = [join(root, pending), join(root, '.photocrow', 'staging', staged, 'part')]
    return { vaultId: v.vaultId, opId, card: v.getAssetDetail(id)!, physical }
  } finally { v.close() }
}

async function interrupt(worker: string, input: {
  root: string; vaultId: string; destDir: string; stop: string
}): Promise<MigrationRun> {
  const child = fork(worker, [], { execArgv: [], windowsHide: true, serialization: 'advanced' })
  const exit = once(child, 'exit')
  try {
    const receive = once(child, 'message', { signal: AbortSignal.timeout(20_000) })
    child.send(input)
    const [message] = await Promise.race([receive, exit.then(([code, signal]) => {
      throw new Error('Unexpected migration worker exit ' + (code ?? signal))
    })])
    if (message.error) throw new Error(message.error)
    expect(message).toMatchObject({ point: input.stop, version: 2, run: { destDir: input.destDir } })
    expect(child.kill('SIGKILL')).toBe(true)
    const [code, signal] = await exit
    expect(signal === 'SIGKILL' || (code !== null && code !== 0)).toBe(true)
    return message.run
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
}

// Let SQLite itself interpret the copied WAL. The runner must face the original
// post-crash state, without a checkpoint or an SHM rebuilt by this observer.
function inspectCopy(dir: string, fixture: Awaited<ReturnType<typeof seed>>, version: number) {
  const file = catalog(dir)
  const observer = join(dirname(dir), uuid7() + '.db')
  copyFileSync(file, observer)
  if (existsSync(file + '-wal')) copyFileSync(file + '-wal', observer + '-wal')
  const db = new Database(observer, { fileMustExist: true })
  try {
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('user_version', { simple: true })).toBe(version)
    expect(db.prepare("SELECT count(*) FROM sqlite_schema WHERE name IN ('smart_folders','asset_colors','asset_phashes')")
      .pluck().get()).toBe(version === 2 ? 3 : 0)
    const history = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    expect(history).toHaveLength(version)
    if (version === 2) expect(history[1]).toMatchObject({ version: 2, name: '0002_color_and_smart.sql' })
    expect(db.prepare("SELECT value FROM kv_meta WHERE key='migrationHash:2'").pluck().get())
      .toBe(version === 2 ? scriptHash(migrations[1].sql) : undefined)
    const { card } = fixture
    expect(db.prepare(`
      SELECT a.id, a.docid, a.sha256, a.title, a.notes, a.rating, s.id AS source, s.url, f.folder_id, t.tag_id
      FROM assets a JOIN asset_sources s ON s.asset_id=a.id
      JOIN asset_folders f ON f.asset_id=a.id JOIN asset_tags t ON t.asset_id=a.id
    `).all()).toEqual([{
      id: card.id, docid: card.docid, sha256: sha(plate), title: 'Magpie', notes: 'сохранить', rating: 5,
      source: card.sources[0].id, url: card.sources[0].url, folder_id: card.folderIds[0], tag_id: card.tags[0].id,
    }])
    expect(db.prepare("SELECT rowid FROM assets_fts WHERE assets_fts MATCH 'magpie'").pluck().all()).toEqual([card.docid])
    expect(db.prepare("SELECT rowid FROM assets_trigram_fts WHERE assets_trigram_fts MATCH 'agp'").pluck().all())
      .toEqual([card.docid])
    expect(db.prepare(`
      SELECT state, json_extract(payload_json, '$.manualReview') AS manual,
             json_extract(payload_json, '$.restoredFromState') AS previous
      FROM file_ops WHERE op_id=?
    `).get(fixture.opId)).toEqual({ state: 'attention', manual: 1, previous: 'planned' })
    expect(db.prepare(`
      SELECT json_extract(payload_json, '$.restoredFromState') AS previous FROM file_ops
      WHERE state='attention' AND error_code='RESTORED_REQUIRES_REVIEW'
        AND json_extract(payload_json, '$.manualReview')=1 ORDER BY previous
    `).pluck().all()).toEqual(['dispatching', 'planned', 'staged'])
    expect(sha(join(dir, card.relPath))).toBe(card.sha256)
    return history
  } finally { db.close() }
}

describe.runIf(process.platform === 'win32')('J2.1/A2.3 · 0002_color_and_smart.sql isolated process failure', () => {
  let work: string
  beforeAll(async () => {
    mkdirSync(scratch, { recursive: true })
    work = mkdtempSync(join(realpathSync.native(scratch), 'migration-worker-'))
    await build({
      logLevel: 'silent', configFile: false,
      build: {
        outDir: work, emptyOutDir: false, target: 'node22',
        ssr: resolve(import.meta.dirname, 'migration-crash-worker.ts'),
        rollupOptions: {
          external: [/^node:/, 'better-sqlite3', 'sharp'],
          output: { format: 'cjs', entryFileNames: 'worker.cjs' },
        },
      },
    })
  }, 30_000)
  afterAll(() => {
    if (!work) return
    expect(dirname(realpathSync.native(work))).toBe(realpathSync.native(scratch))
    expect(lstatSync(work).isSymbolicLink()).toBe(false)
    rmSync(work, { recursive: true, maxRetries: 5 })
  })

  it.each(['before-commit', 'after-commit'])('SIGKILL %s, reopen, retry twice and restore v1', async stop => {
    const root = join(work, 'source-' + stop)
    const destDir = join(work, 'v2-' + stop)
    const fixture = await seed(root)
    const before = sha(catalog(root))
    const pending = fixture.physical.map(sha)
    const run = await interrupt(join(work, 'worker.cjs'), { root, vaultId: fixture.vaultId, destDir, stop })
    const backup = join(root, '.photocrow', 'backups', run.backup.snapshotFileName)
    expect(sha(backup)).toBe(run.backup.expectedSnapshotSha256)
    const wal = catalog(destDir) + '-wal'
    expect(existsSync(wal)).toBe(true)
    if (stop === 'after-commit') expect(lstatSync(wal).size).toBeGreaterThan(32)
    const initial = inspectCopy(destDir, fixture, stop === 'before-commit' ? 1 : 2)
    resumeVaultUpgrade(run)
    const first = inspectCopy(destDir, fixture, 2)
    expect(first.slice(0, initial.length)).toEqual(initial)
    resumeVaultUpgrade(run)
    expect(inspectCopy(destDir, fixture, 2)).toEqual(first)

    const restored = join(work, 'rollback-' + stop)
    expect(restoreSnapshotToCopy({ ...run.backup, destDir: restored })).toMatchObject({
      verifiedOriginals: 1, hashMismatches: 0, frozenOpsCount: 3, ftsOk: true,
    })
    const v1 = openCoreVault(restored, { expectedVaultId: fixture.vaultId })
    try { expect(v1.getAssetDetail(fixture.card.id)).toEqual(fixture.card) } finally { v1.close() }
    expect(inspectCopy(restored, fixture, 1)).toEqual(first.slice(0, 1))
    expect(sha(catalog(root))).toBe(before)
    expect(fixture.physical.map(sha)).toEqual(pending)
    expect(sha(join(root, fixture.card.relPath))).toBe(fixture.card.sha256)
    expect(sha(backup)).toBe(run.backup.expectedSnapshotSha256)
    console.log('PROBE_MIGRATION_KILL', JSON.stringify({ ok: true, status: stop, count: initial.length }))
  }, 45_000)
})
