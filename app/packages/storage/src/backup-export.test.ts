import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import {
  SNAPSHOT_NAME_RE,
  createSnapshot,
  listSnapshots,
  restoreSnapshotToCopy,
  shouldCreateDailySnapshot,
  verifySnapshotFile,
} from './backup'
import { runMaintenance } from './diagnostics'
import { exportFolderCollection, exportMetadataJson } from './export'
import { uuid7 } from './files'
import { getImportBatchItems, listImportAttentionOps, listImportBatches } from './history'
import { openVault, type VaultHandle } from './index'

const competingFiles = vi.hoisted(() => new Set<string>())
const races = vi.hoisted(() => ({
  beforeCopy: undefined as undefined | ((from: string) => void),
  beforeLink: undefined as undefined | ((to: string) => void),
  afterFlush: undefined as undefined | (() => void),
}))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    openSync(file: string, flags: string | number, mode?: number) {
      if (flags === 'wx+' && competingFiles.delete(file)) fs.writeFileSync(file, 'other producer', { flag: 'wx' })
      return fs.openSync(file, flags, mode)
    },
    linkSync(source: string, destination: string) {
      races.beforeLink?.(destination)
      fs.linkSync(source, destination)
    },
    fsyncSync(fd: number) {
      fs.fsyncSync(fd)
      races.afterFlush?.()
    },
    copyFileSync(source: string, destination: string, mode?: number) {
      races.beforeCopy?.(source)
      if (competingFiles.delete(destination)) {
        fs.writeFileSync(destination, 'other producer', { flag: 'wx' })
      }
      fs.copyFileSync(source, destination, mode)
    },
  }
})
function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function withCatalogDb<T>(vaultRoot: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(vaultRoot, '.photocrow', 'library.db'), { fileMustExist: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    return fn(db)
  } finally {
    db.close()
  }
}

describe.runIf(process.platform === 'win32')('v0.0.4 · backup, restore, export, history, diagnostics', () => {
  const plate = resolve(import.meta.dirname, '../../../fixtures/plate.png')
  let temp: string
  let root: string
  let vault: VaultHandle

  beforeEach(() => {
    temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'crow-bak-'))
    root = join(temp, 'Vault')
    vault = openVault(root)
  }, 15_000)

  afterEach(() => {
    competingFiles.clear()
    races.beforeCopy = races.beforeLink = races.afterFlush = undefined
    try {
      vault.close()
    } catch {
      // May already be closed by a test.
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  function stageSource(name: string, extraByte?: number): string {
    const target = join(temp, `src-${uuid7()}-${name}`)
    if (extraByte === undefined) {
      copyFileSync(plate, target)
    } else {
      const buf = readFileSync(plate)
      // Append harmless trailing bytes after PNG IEND chunk so SHA-256 differs if needed.
      writeFileSync(target, Buffer.concat([buf, Buffer.from([extraByte])]))
    }
    return target
  }

  async function importNamed(names: string[]) {
    const paths = names.map(name => stageSource(name))
    const result = await vault.importFiles(paths, { keepCopies: true })
    expect(result.imported).toBe(names.length)
    return result.items.map(item => item.assetId!)
  }

  it('ERR-021: exclusive export retries races on the original and manifest without unlinking either', async () => {
    const [id] = await importNamed(['art.png'])
    const detail = vault.getAssetDetail(id)!
    const folder = vault.createFolder({ name: 'Art' })
    vault.setAssetsFolder([id], folder.id, true)
    const out = join(temp, 'out')
    const destinations = [join(out, detail.fileName), join(out, 'manifest.json')]
    for (const path of destinations) competingFiles.add(path)
    expect(vault.exportFolderCollection(folder.id, out)).toMatchObject({ exportedFiles: 1, errorCount: 0 })
    expect(competingFiles.size).toBe(0)
    for (const path of destinations) expect(readFileSync(path, 'utf8')).toBe('other producer')
    const manifest = JSON.parse(readFileSync(join(out, 'manifest-2.json'), 'utf8'))
    expect(sha256File(join(out, manifest.items[0].exportedFile))).toBe(detail.sha256)
  })
  it('ERR-025: the clone authorizes verified originals and thumbnails before any manual reconcile', async () => {
    const [id] = await importNamed(['art.png'])
    const destDir = join(temp, 'clone')
    const snapshotFileName = vault.createSnapshot('manual').fileName
    const report = restoreSnapshotToCopy({ sourceVaultRoot: root, snapshotFileName, destDir, asNewClone: true })
    expect(report.verifiedOriginals).toBe(1)
    for (let i = 0; i < 2; i++) {
      const clone = openVault(destDir)
      try {
        expect(clone.authorizeAsset(clone.sessionId, id, 1, 'original')).toBeTruthy()
        await expect(clone.authorizeThumb(clone.sessionId, id, 1, 'sm', clone.snapshot().thumbRecipe)).resolves.toBeTruthy()
      } finally {
        clone.close()
      }
    }
  })
  it('ERR-029: a restored purge stays frozen until cancelled via the purge action', async () => {
    const [id] = await importNamed(['art.png'])
    vault.trashAssets([id])
    const [grant] = vault.stagePurge([id])
    const destDir = join(temp, 'clone')
    const snapshotFileName = vault.createSnapshot('manual').fileName
    const report = restoreSnapshotToCopy({ sourceVaultRoot: root, snapshotFileName, destDir, asNewClone: true })
    expect(report.frozenOpsCount).toBe(1)
    const clone = openVault(destDir)
    try {
      expect(clone.getDiagnostics().attentionOps[0]).toMatchObject({
        kind: 'purge', errorCode: 'RESTORED_REQUIRES_REVIEW', canCancel: true, canRetry: false,
      })
      expect(() => clone.cancelAttention(grant.opId)).toThrow()
      expect(() => clone.resolvePurgeAttention(grant.opId, 'retry_dispatch')).toThrow()
      expect(clone.resolvePurgeAttention(grant.opId, 'cancel_replaced').dispatchGrant).toBeUndefined()
      expect(clone.getDiagnostics().attentionOps).toHaveLength(0)
      clone.restoreAssets([id])
    } finally {
      clone.close()
    }
    const reopened = openVault(destDir)
    try {
      expect(reopened.getDiagnostics().attentionOps).toHaveLength(0)
      expect(reopened.getAssetDetail(id)?.isTrashed).toBe(false)
      expect(existsSync(join(root, grant.pendingRel))).toBe(true)
    } finally {
      reopened.close()
    }
  })
  it('ERR-031: import history and grid select identical IDs for both import and adopt', async () => {
    const [id] = await importNamed(['art.png'])
    copyFileSync(plate, join(root, 'external.png'))
    expect((await vault.reconcile('full')).adopted).toBe(1)
    const batches = vault.listImportHistory()
    expect(batches).toHaveLength(2)
    const ids = batches.map(({ batchId }) => {
      const history = vault.getImportBatchItems(batchId)
      const grid = vault.queryAssets({ scope: 'batch', batchId }).items
      expect(grid).toHaveLength(1)
      expect(history).toHaveLength(1)
      expect(grid[0].id).toBe(history[0].assetId)
      return grid[0].id
    })
    expect(ids).toContain(id)
    expect(new Set(ids).size).toBe(2)
  })
  it('FS-02: ENOSPC on createSnapshot throws ENOSPC and preserves existing backups', async () => {
    await importNamed(['alpha.png'])
    const vaultId = vault.vaultId
    vault.close()

    const first = withCatalogDb(root, db => createSnapshot(root, db, vaultId, 'daily'))
    expect(first.verified).toBe(true)
    expect(first.includesOriginals).toBe(false)
    expect(SNAPSHOT_NAME_RE.test(first.fileName)).toBe(true)
    expect(shouldCreateDailySnapshot(root)).toBe(false)

    const firstPath = join(root, '.photocrow', 'backups', first.fileName)
    const firstHash = sha256File(firstPath)

    let caught: unknown
    try {
      withCatalogDb(root, db =>
        createSnapshot(root, db, vaultId, 'manual', { freeSpaceOverrideBytes: 128 }),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeTruthy()
    expect((caught as { code?: string }).code).toBe('ENOSPC')

    const snapshots = listSnapshots(root)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0].fileName).toBe(first.fileName)
    expect(sha256File(firstPath)).toBe(firstHash)
  })
  it('verifySnapshotFile rejects corrupt files and vaultId mismatches', async () => {
    await importNamed(['verify.png'])
    const vaultId = vault.vaultId
    vault.close()

    const snap = withCatalogDb(root, db => createSnapshot(root, db, vaultId, 'manual'))
    const snapPath = join(root, '.photocrow', 'backups', snap.fileName)

    const ok = verifySnapshotFile(snapPath, vaultId)
    expect(ok.vaultId).toBe(vaultId)
    expect(ok.schema).toBe(2)

    expect(() => verifySnapshotFile(snapPath, randomUUID())).toThrow(/vaultId|INVALID_BACKUP/)

    const badFile = join(temp, 'corrupt.db')
    writeFileSync(badFile, 'not a sqlite database')
    expect(() => verifySnapshotFile(badFile)).toThrow()

    const dest = join(temp, 'restore-bad')
    expect(() =>
      restoreSnapshotToCopy({
        sourceVaultRoot: root,
        snapshotFileName: '../library.db',
        destDir: dest,
      }),
    ).toThrow()
    expect(() =>
      restoreSnapshotToCopy({
        sourceVaultRoot: root,
        snapshotFileName: 'not-matching-pattern.db',
        destDir: dest,
      }),
    ).toThrow()
  })
  it('DB-02: rename tag, remove source & folder, runMaintenance({ rebuildFts, vacuum }) preserves search invariants', async () => {
    const [aYo, aE, a3d, aQuote] = await importNamed(['yo.png', 'e.png', 'mesh.png', 'quote.png'])

    const tagYo = vault.addTagByNameToAssets([aYo], 'ёж')
    const tagE = vault.addTagByNameToAssets([aE], 'еж')
    const tag3d = vault.addTagByNameToAssets([a3d], '3D')
    expect(tagYo.id).not.toBe(tagE.id)

    vault.updateAssetMeta(aYo, { title: 'Колючий ёж', notes: 'лесной зверь' })
    vault.updateAssetMeta(aE, { title: 'Быстрый ежик', notes: 'осенний эскиз' })
    vault.updateAssetMeta(aQuote, { title: 'Кот "рыжий"', notes: 'плащ героя' })
    const folder = vault.createFolder({ name: 'Временная папка' })
    vault.setAssetsFolder([aYo, a3d], folder.id, true)

    const added = vault.addAssetSource(a3d, { url: 'https://example.com/model/123', author: 'Автор' })
    expect(added.status).toBe('added')
    if (added.status === 'added') {
      vault.removeAssetSource(added.source.id)
    }

    // Rename the 3D tag and remove the folder.
    vault.renameTag(tag3d.id, '3D модель')
    vault.deleteFolder(folder.id)

    vault.close()

    const maint = withCatalogDb(root, db => {
      // Deliberately drop FTS rows to confirm rebuild restores them completely.
      db.exec('DELETE FROM assets_fts; DELETE FROM assets_trigram_fts;')
      return runMaintenance(db, { rebuildFts: true, vacuum: true })
    })
    expect(maint.integrityOk).toBe(true)
    expect(maint.foreignKeysOk).toBe(true)
    expect(maint.vacuumed).toBe(true)
    expect(maint.fts).not.toBeNull()
    expect(maint.fts!.ok).toBe(true)
    expect(maint.fts!.assetsCount).toBe(4)
    expect(maint.fts!.ftsCount).toBe(4)
    expect(maint.fts!.trigramCount).toBe(4)
    expect(maint.fts!.missingInFts).toBe(0)
    expect(maint.fts!.extraInFts).toBe(0)
    expect(maint.fts!.missingInTrigram).toBe(0)
    expect(maint.fts!.extraInTrigram).toBe(0)

    // Reopen and verify search behavior.
    vault = openVault(root)

    // ё / е both directions in free-text search.
    expect(new Set(vault.queryAssets({ scope: 'all', search: 'ёж' }).items.map(i => i.id))).toEqual(
      new Set([aYo, aE]),
    )
    expect(new Set(vault.queryAssets({ scope: 'all', search: 'еж' }).items.map(i => i.id))).toEqual(
      new Set([aYo, aE]),
    )
    // Exact tags remain separate.
    expect(vault.queryAssets({ scope: 'all', tagIds: [tagYo.id] }).items.map(i => i.id)).toEqual([aYo])
    expect(vault.queryAssets({ scope: 'all', tagIds: [tagE.id] }).items.map(i => i.id)).toEqual([aE])
    // 3D finds renamed tag.
    expect(vault.queryAssets({ scope: 'all', search: '3D' }).items.map(i => i.id)).toEqual([a3d])
    // Literal quotes work without FTS syntax error.
    expect(vault.queryAssets({ scope: 'all', search: '"рыжий"' }).items.map(i => i.id)).toEqual([aQuote])
  })
  it('DB-03: restoreSnapshotToCopy freezes dispatching purge op, skips cache, keeps source untouched, and supports asNewClone', async () => {
    const [assetId] = await importNamed(['keep-me.png'])
    const detail = vault.getAssetDetail(assetId)!
    const vaultId = vault.vaultId

    // Put a dummy thumbnail file in cache to prove cache is never copied into restore.
    const cacheDir = join(root, '.photocrow', 'thumbs', 'sm', 'aa')
    mkdirSync(cacheDir, { recursive: true })
    const cacheFile = join(cacheDir, 'dummy.webp')
    writeFileSync(cacheFile, 'stale-cache')

    vault.close()

    const sourceOriginalPath = join(root, ...detail.relPath.split('/'))
    const sourceOriginalHash = sha256File(sourceOriginalPath)
    const purgeOpId = uuid7()

    // Inject an incomplete purge (dispatching) op into the live DB, then snapshot it.
    const snap = withCatalogDb(root, db => {
      const now = Date.now()
      db.prepare(`
        INSERT INTO file_ops (
          op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
          pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
        ) VALUES (?, NULL, 'purge', ?, 'dispatching', NULL, NULL, NULL, ?, ?, NULL, ?, ?)
      `).run(
        purgeOpId,
        assetId,
        detail.relPath.toLowerCase(),
        JSON.stringify({ version: 1, fileName: detail.fileName, target: detail.relPath }),
        now,
        now,
      )
      return createSnapshot(root, db, vaultId, 'manual')
    })
    // Cannot restore inside source Vault.
    expect(() =>
      restoreSnapshotToCopy({
        sourceVaultRoot: root,
        snapshotFileName: snap.fileName,
        destDir: join(root, 'nested-restore'),
      }),
    ).toThrow()

    // Restore into non-empty dir must fail.
    const nonEmpty = join(temp, 'non-empty')
    mkdirSync(nonEmpty)
    writeFileSync(join(nonEmpty, 'existing.txt'), 'keep')
    expect(() =>
      restoreSnapshotToCopy({
        sourceVaultRoot: root,
        snapshotFileName: snap.fileName,
        destDir: nonEmpty,
      }),
    ).toThrow()

    // Restore into separate empty dir as independent clone.
    const cloneDir = join(temp, 'RestoredClone')
    const report = restoreSnapshotToCopy({
      sourceVaultRoot: root,
      snapshotFileName: snap.fileName,
      destDir: cloneDir,
      asNewClone: true,
    })
    expect(report.vaultId).not.toBe(vaultId)
    expect(report.assetsTotal).toBe(1)
    expect(report.verifiedOriginals).toBe(1)
    expect(report.missingOriginals).toBe(0)
    expect(report.hashMismatches).toBe(0)
    expect(report.frozenOpsCount).toBe(1)
    expect(report.ftsOk).toBe(true)

    // Source vault original and cache untouched.
    expect(sha256File(sourceOriginalPath)).toBe(sourceOriginalHash)
    expect(existsSync(cacheFile)).toBe(true)

    // Restored clone has NO stale cache copied.
    expect(existsSync(join(cloneDir, '.photocrow', 'thumbs', 'sm', 'aa', 'dummy.webp'))).toBe(false)
    // Restored original exists with exact bytes.
    const cloneOriginalPath = join(cloneDir, ...detail.relPath.split('/'))
    expect(sha256File(cloneOriginalPath)).toBe(sourceOriginalHash)

    // Both vault.json and kv_meta carry the new clone vaultId.
    const cloneManifest = JSON.parse(readFileSync(join(cloneDir, '.photocrow', 'vault.json'), 'utf8'))
    expect(cloneManifest.vaultId).toBe(report.vaultId)

    withCatalogDb(cloneDir, db => {
      const dbVaultId = db.prepare("SELECT value FROM kv_meta WHERE key = 'vaultId'").pluck().get()
      expect(dbVaultId).toBe(report.vaultId)

      const op = db
        .prepare<[string], { state: string; error_code: string; payload_json: string; target_path_ci: string }>(
          'SELECT state, error_code, payload_json, target_path_ci FROM file_ops WHERE op_id = ?',
        )
        .get(purgeOpId)!
      expect(op.state).toBe('attention')
      expect(op.error_code).toBe('RESTORED_REQUIRES_REVIEW')
      expect(op.target_path_ci).toBe(detail.relPath.toLowerCase())
      const payload = JSON.parse(op.payload_json)
      expect(payload.restoredFromState).toBe('dispatching')
      expect(payload.manualReview).toBe(true)
    })
    // The clone opens cleanly through openVault without auto-deleting the original.
    const cloneVault = openVault(cloneDir)
    try {
      expect(cloneVault.vaultId).toBe(report.vaultId)
      expect(cloneVault.getAssetDetail(assetId)).not.toBeNull()
      expect(existsSync(cloneOriginalPath)).toBe(true)
    } finally {
      cloneVault.close()
    }
  })
  it('exportMetadataJson writes standalone portable JSON without docid, file_ops, fs_conflicts, or absolute paths', async () => {
    const [a1, a2] = await importNamed(['portrait.png', 'sketch.png'])
    const folder = vault.createFolder({ name: 'Портреты' })
    vault.setAssetsFolder([a1], folder.id, true)
    const tag = vault.addTagByNameToAssets([a1], 'портрет')
    vault.updateAssetMeta(a1, { title: 'Портрет 1', author: 'Художник', notes: 'Заметка', rating: 4 })
    vault.setAssetsReviewed([a1], true)
    vault.addAssetSource(a1, { url: 'https://example.org/work/1', author: 'Художник', isPrimary: true })
    // Mark a2 trashed directly via SQLite (since v0.0.4 trash API is in a sibling module).
    const vaultId = vault.vaultId
    vault.close()

    withCatalogDb(root, db => {
      const row = db
        .prepare<[string], { sha256: string; rel_path: string; content_rev: number }>(
          'SELECT sha256, rel_path, content_rev FROM assets WHERE id = ?',
        )
        .get(a2)!
      db.prepare(`
        UPDATE assets
        SET is_trashed = 1, trashed_at = ?, trash_sha256 = ?, trash_snapshot_json = ?
        WHERE id = ?
      `).run(
        Date.now(),
        row.sha256,
        JSON.stringify({ relPath: row.rel_path, contentRev: row.content_rev }),
        a2,
      )
    })
    const exportFile = join(temp, 'metadata-export.json')
    const result = withCatalogDb(root, db =>
      exportMetadataJson(root, db, vaultId, 'Photo Crow', exportFile),
    )

    expect(result.fileName).toBe('metadata-export.json')
    expect(result.assetCount).toBe(2)
    expect(result.folderCount).toBe(1)
    expect(result.tagCount).toBe(1)
    expect(result.sourceCount).toBe(1)

    // Standalone read without DB.
    const raw = readFileSync(exportFile, 'utf8')
    expect(raw).not.toContain('"docid"')
    expect(raw).not.toContain('"file_ops"')
    expect(raw).not.toContain('"fs_conflicts"')
    expect(raw).not.toContain(root)
    expect(raw).not.toContain(root.replaceAll('\\', '\\\\'))
    expect(raw).not.toContain('.photocrow')

    const parsed = JSON.parse(raw)
    expect(parsed.formatVersion).toBe(1)
    expect(parsed.vaultId).toBe(vaultId)
    expect(parsed.vaultName).toBe('Photo Crow')
    expect(typeof parsed.exportedAt).toBe('string')
    expect(parsed.assets).toHaveLength(2)
    expect(parsed.folders).toHaveLength(1)
    expect(parsed.tags).toHaveLength(1)
    expect(parsed.sources).toHaveLength(1)

    const expA1 = parsed.assets.find((a: { id: string }) => a.id === a1)
    expect(expA1.folderIds).toEqual([folder.id])
    expect(expA1.tags).toEqual([{ id: tag.id, name: 'портрет', source: 'user', confidence: null }])
    expect(expA1.rating).toBe(4)
    expect(expA1.isTrashed).toBe(false)
    expect(expA1.reviewedAt).toBeTypeOf('number')
    expect(expA1.relPath).not.toMatch(/^[a-zA-Z]:|^\//)

    const expA2 = parsed.assets.find((a: { id: string }) => a.id === a2)
    expect(expA2.isTrashed).toBe(true)
    expect(expA2.trashedAt).toBeTypeOf('number')
  })
  it('exportFolderCollection deduplicates subtree, excludes trashed, reports missing, verifies SHA-256, and never overwrites', async () => {
    const [aShared, aChild, aMissing, aTrashed] = await importNamed([
      'shared.png',
      'child.png',
      'missing.png',
      'trashed.png',
    ])

    const parentFolder = vault.createFolder({ name: 'Коллекция' })
    const childFolder = vault.createFolder({ name: 'Подпапка', parentId: parentFolder.id })
    // Assign aShared to BOTH parent and child to verify 1 ID = 1 file deduplication.
    vault.setAssetsFolder([aShared, aMissing, aTrashed], parentFolder.id, true)
    vault.setAssetsFolder([aShared, aChild], childFolder.id, true)

    const dShared = vault.getAssetDetail(aShared)!
    const dChild = vault.getAssetDetail(aChild)!
    const vaultId = vault.vaultId
    vault.close()

    withCatalogDb(root, db => {
      db.prepare("UPDATE assets SET status = 'missing' WHERE id = ?").run(aMissing)
      const row = db
        .prepare<[string], { sha256: string; rel_path: string; content_rev: number }>(
          'SELECT sha256, rel_path, content_rev FROM assets WHERE id = ?',
        )
        .get(aTrashed)!
      db.prepare(`
        UPDATE assets
        SET is_trashed = 1, trashed_at = ?, trash_sha256 = ?, trash_snapshot_json = ?
        WHERE id = ?
      `).run(
        Date.now(),
        row.sha256,
        JSON.stringify({ relPath: row.rel_path, contentRev: row.content_rev }),
        aTrashed,
      )
    })
    const outDir = join(temp, 'ExportedCollection')
    mkdirSync(outDir, { recursive: true })
    // Pre-populate a file with the same name as shared.png to ensure no overwrite.
    const existingSentinel = join(outDir, dShared.fileName)
    writeFileSync(existingSentinel, 'DO_NOT_OVERWRITE')

    const res = withCatalogDb(root, db =>
      exportFolderCollection(root, db, vaultId, parentFolder.id, outDir),
    )

    expect(res.folderName).toBe('Коллекция')
    expect(res.exportedFiles).toBe(2) // aShared + aChild only
    expect(res.missingCount).toBe(1) // aMissing
    expect(res.errorCount).toBe(0)
    expect(res.missingItems.map(m => m.id)).toEqual([aMissing])

    // Existing file MUST be untouched.
    expect(readFileSync(existingSentinel, 'utf8')).toBe('DO_NOT_OVERWRITE')

    const manifestRaw = readFileSync(join(outDir, 'manifest.json'), 'utf8')
    expect(manifestRaw).not.toContain('"docid"')
    expect(manifestRaw).not.toContain(root)
    const manifest = JSON.parse(manifestRaw)
    expect(manifest.folders).toHaveLength(2)
    expect(manifest.items).toHaveLength(2)

    const itemShared = manifest.items.find((i: { id: string }) => i.id === aShared)
    const itemChild = manifest.items.find((i: { id: string }) => i.id === aChild)
    expect(itemShared.exportedFile).not.toBe(dShared.fileName)
    expect(sha256File(join(outDir, itemShared.exportedFile))).toBe(dShared.sha256)
    expect(sha256File(join(outDir, itemChild.exportedFile))).toBe(dChild.sha256)
    expect(lstatSync(join(outDir, itemShared.exportedFile)).isFile()).toBe(true)

    // Re-running into same dir must NOT overwrite manifest.json either.
    const res2 = withCatalogDb(root, db =>
      exportFolderCollection(root, db, vaultId, parentFolder.id, outDir),
    )
    expect(res2.exportedFiles).toBe(2)
    expect(readFileSync(join(outDir, 'manifest.json'), 'utf8')).toBe(manifestRaw)
    expect(existsSync(join(outDir, 'manifest-2.json'))).toBe(true)
  })
  it('history.ts reports batch summaries, surviving counts, batch items, and attention ops with restoredFromState', async () => {
    const [a1, a2] = await importNamed(['one.png', 'two.png'])
    vault.close()

    const extraBatchId = uuid7()
    const attentionOpId = uuid7()
    const restoredOpId = uuid7()
    const skippedOpId = uuid7()
    const failedOpId = uuid7()
    const now = Date.now()

    withCatalogDb(root, db => {
      // Remove a1 to test survivingAssetCount < imported.
      db.prepare('DELETE FROM assets WHERE id = ?').run(a1)

      const insertOp = db.prepare(`
        INSERT INTO file_ops (
          op_id, batch_id, kind, asset_id, state, result_asset_id, outcome,
          pairing_id, target_path_ci, payload_json, error_code, created_at, updated_at
        ) VALUES (?, ?, 'import', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
      `)
      insertOp.run(
        attentionOpId,
        extraBatchId,
        uuid7(),
        'attention',
        null,
        null,
        '2026/12/retryable.png',
        JSON.stringify({ version: 1, sourceName: 'retryable.png', target: '2026/12/retryable.png' }),
        'PUBLISH_CONFLICT',
        now + 10,
        now + 10,
      )
      insertOp.run(
        restoredOpId,
        extraBatchId,
        uuid7(),
        'attention',
        null,
        null,
        '2026/12/restored.png',
        JSON.stringify({
          version: 1,
          sourceName: 'restored.png',
          target: '2026/12/restored.png',
          restoredFromState: 'published',
          manualReview: true,
        }),
        'RESTORED_REQUIRES_REVIEW',
        now + 11,
        now + 11,
      )
      insertOp.run(
        skippedOpId,
        extraBatchId,
        uuid7(),
        'cancelled',
        null,
        'skipped',
        null,
        JSON.stringify({ version: 1, sourceName: 'skipped.png' }),
        null,
        now + 12,
        now + 12,
      )
      insertOp.run(
        failedOpId,
        extraBatchId,
        uuid7(),
        'cancelled',
        null,
        'cancelled',
        null,
        JSON.stringify({ version: 1, sourceName: 'failed.png' }),
        'CORRUPT_IMAGE',
        now + 13,
        now + 13,
      )
    })
    const { batches, items, attentionOps } = withCatalogDb(root, db => ({
      batches: listImportBatches(db, 10),
      items: getImportBatchItems(db, extraBatchId),
      attentionOps: listImportAttentionOps(db),
    }))

    expect(batches).toHaveLength(2)
    const extraBatch = batches.find(b => b.batchId === extraBatchId)!
    expect(extraBatch.total).toBe(4)
    expect(extraBatch.attention).toBe(2)
    expect(extraBatch.retryableCount).toBe(1) // manualReview op is NOT retryable
    expect(extraBatch.skipped).toBe(1)
    expect(extraBatch.failed).toBe(1)
    expect(extraBatch.survivingAssetCount).toBe(0)

    const initialBatch = batches.find(b => b.batchId !== extraBatchId)!
    expect(initialBatch.imported).toBe(2)
    expect(initialBatch.survivingAssetCount).toBe(1) // a1 deleted, only a2 survives

    expect(items).toHaveLength(4)
    const restoredItem = items.find(i => i.opId === restoredOpId)!
    expect(restoredItem.canRetry).toBe(false)
    expect(restoredItem.canCancel).toBe(true)

    const retryableItem = items.find(i => i.opId === attentionOpId)!
    expect(retryableItem.canRetry).toBe(true)
    expect(retryableItem.canCancel).toBe(true)

    expect(attentionOps).toHaveLength(2)
    const attRestored = attentionOps.find(o => o.opId === restoredOpId)!
    expect(attRestored.restoredFromState).toBe('published')
    expect(attRestored.canRetry).toBe(false)

    // Verify a2 still intact.
    expect(a2).toBeTruthy()
  })
  it('rotation keeps newest manual snapshots and protects latest pre-migration snapshot', async () => {
    await importNamed(['rot.png'])
    const vaultId = vault.vaultId
    vault.close()

    // Seed an old pre-migration snapshot (mtime old, timestamp old).
    const backupsDir = join(root, '.photocrow', 'backups')
    const baseSnap = withCatalogDb(root, db => createSnapshot(root, db, vaultId, 'pre-migration'))
    const preMigPath = join(backupsDir, baseSnap.fileName)
    const oldDate = new Date('2025-01-01T00:00:00.000Z')
    utimesSync(preMigPath, oldDate, oldDate)

    // Create 12 manual snapshots; rotation should keep 10 manual + the protected pre-migration.
    for (let i = 0; i < 12; i++) {
      withCatalogDb(root, db => createSnapshot(root, db, vaultId, 'manual'))
    }

    const remaining = listSnapshots(root)
    const manualCount = remaining.filter(s => s.kind === 'manual').length
    const preMigCount = remaining.filter(s => s.kind === 'pre-migration').length
    expect(manualCount).toBe(10)
    expect(preMigCount).toBe(1)
    expect(remaining.some(s => s.fileName === baseSnap.fileName)).toBe(true)
  })
  it('MEDIUM-9: restoreSnapshotToCopy skips Windows NTFS junctions inside Vault', async () => {
    const externalDir = join(temp, 'ExternalSecret')
    mkdirSync(externalDir, { recursive: true })
    copyFileSync(plate, join(externalDir, 'secret.png'))

    const src = join(temp, 'legit.png')
    copyFileSync(plate, src)
    await vault.importFiles([src])
    const snap = vault.createSnapshot('manual')
    vault.close()

    // Create a junction inside the Vault pointing to ExternalSecret.
    const junctionPath = join(root, '2026', 'ext-junction')
    mkdirSync(join(root, '2026'), { recursive: true })
    const { symlinkSync } = await import('node:fs')
    symlinkSync(externalDir, junctionPath, 'junction')

    const dest = join(temp, 'Restored')
    const report = restoreSnapshotToCopy({
      sourceVaultRoot: root,
      snapshotFileName: snap.fileName,
      destDir: dest,
    })
    expect(report.verifiedOriginals).toBe(1)
    expect(existsSync(join(dest, '2026', 'ext-junction', 'secret.png'))).toBe(false)
  })

  it('ERR-034 & ERR-035: exportMetadataJson never overwrites competing file and blocks Vault/.photocrow destinations', async () => {
    await importNamed(['guard.png'])
    const vaultId = vault.vaultId
    vault.close()

    // ERR-034: pre-existing file at requested path must remain untouched; export publishes under suffixed name.
    const exportDir = join(temp, 'json-out')
    mkdirSync(exportDir, { recursive: true })
    const exportFile = join(exportDir, 'metadata-export.json')
    writeFileSync(exportFile, '{"existing":"keep"}', 'utf8')
    const res = withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', exportFile))
    expect(readFileSync(exportFile, 'utf8')).toBe('{"existing":"keep"}')
    expect(res.fileName).toBe('metadata-export-2.json')
    expect(JSON.parse(readFileSync(join(exportDir, res.fileName), 'utf8')).assets).toHaveLength(1)

    // ERR-034 TOCTOU race: competing writer creates the file right before exclusive open.
    const raceFile = join(exportDir, 'race-export.json')
    competingFiles.add(raceFile)
    const raceRes = withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', raceFile))
    expect(competingFiles.size).toBe(0)
    expect(readFileSync(raceFile, 'utf8')).toBe('other producer')
    expect(raceRes.fileName).toBe('race-export-2.json')
    expect(JSON.parse(readFileSync(join(exportDir, raceRes.fileName), 'utf8')).assets).toHaveLength(1)

    // ERR-035: exporting into .photocrow or Vault root must throw EXPORT_FAILED and preserve vault.json.
    const manifestPath = join(root, '.photocrow', 'vault.json')
    const manifestBefore = readFileSync(manifestPath, 'utf8')
    expect(() =>
      withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', manifestPath)),
    ).toThrow()
    expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore)

    expect(() =>
      withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', join(root, 'inside.json'))),
    ).toThrow()
    expect(() =>
      withCatalogDb(root, db => exportFolderCollection(root, db, vaultId, uuid7(), join(root, 'sub-export'))),
    ).toThrow()
  })

  it('ERR-041: foreign daily snapshot from Vault B does not suppress Vault A daily snapshot or appear verified', async () => {
    await importNamed(['va.png'])
    const vaultAId = vault.vaultId
    vault.close()

    const rootB = join(temp, 'VaultB')
    const vaultB = openVault(rootB)
    const srcB = join(temp, 'vb.png')
    copyFileSync(plate, srcB)
    await vaultB.importFiles([srcB])
    const snapB = vaultB.createSnapshot('daily')
    vaultB.close()

    // Plant Vault B's daily snapshot inside Vault A's backups directory.
    const backupsA = join(root, '.photocrow', 'backups')
    mkdirSync(backupsA, { recursive: true })
    copyFileSync(join(rootB, '.photocrow', 'backups', snapB.fileName), join(backupsA, snapB.fileName))

    const listA = listSnapshots(root, vaultAId)
    const planted = listA.find(s => s.fileName === snapB.fileName)!
    expect(planted).toBeTruthy()
    expect(planted.verified).toBe(false)
    expect(shouldCreateDailySnapshot(root, vaultAId)).toBe(true)

    // Reopening Vault A must create its own verified daily snapshot.
    const reopened = openVault(root)
    try {
      const snapsAfter = listSnapshots(root, vaultAId)
      const ownDaily = snapsAfter.filter(s => s.kind === 'daily' && s.verified)
      expect(ownDaily.length).toBeGreaterThanOrEqual(1)
      expect(ownDaily.some(s => s.fileName !== snapB.fileName)).toBe(true)
    } finally {
      reopened.close()
    }
  })

  it('ERR-049: a snapshot without the required path index cannot suppress a new daily or restore', async () => {
    await importNamed(['art.png'])
    const { fileName } = vault.createSnapshot('daily')
    const path = join(root, '.photocrow', 'backups', fileName)
    const db = new Database(path, { fileMustExist: true })
    try { db.exec('DROP INDEX uq_assets_present_path') } finally { db.close() }
    expect(shouldCreateDailySnapshot(root, vault.vaultId)).toBe(true)
    vault.close()
    vault = openVault(root)
    const daily = vault.getDiagnostics().snapshots.filter(s => s.kind === 'daily')
    expect(daily.filter(s => s.verified)).toHaveLength(1)
    expect(daily.find(s => s.fileName === fileName)?.verified).toBe(false)
    const destDir = join(temp, 'clone')
    expect(() => restoreSnapshotToCopy({
      sourceVaultRoot: root, snapshotFileName: fileName, destDir, expectedVaultId: vault.vaultId, asNewClone: true,
    })).toThrow(/Unexpected catalog structure/)
    expect(existsSync(destDir)).toBe(false)
  })

  it.each([false, true])('ERR-050: refuse a snapshot changed during restore before assigning a clone ID (same Vault: %s)', async same => {
    const other = same ? vault : openVault(join(temp, 'Other'))
    let replacement: string
    try {
      replacement = join(other.root, '.photocrow', 'backups', other.createSnapshot('manual').fileName)
    } finally {
      if (!same) other.close()
    }
    const [id] = await importNamed(['art.png'])
    const original = join(root, vault.getAssetDetail(id)!.relPath)
    const { fileName } = vault.createSnapshot('manual')
    const snapshot = join(root, '.photocrow', 'backups', fileName)
    const destDir = join(temp, 'clone')
    races.beforeCopy = from => {
      if (from !== original) return
      races.beforeCopy = undefined
      renameSync(snapshot, join(temp, 'saved.db'))
      copyFileSync(replacement, snapshot)
    }
    expect(() => restoreSnapshotToCopy({
      sourceVaultRoot: root, snapshotFileName: fileName, destDir, expectedVaultId: vault.vaultId, asNewClone: true,
    })).toThrow(/Snapshot changed during restore/)
    expect(races.beforeCopy).toBeUndefined()
    expect(existsSync(join(destDir, '.photocrow', 'vault.json'))).toBe(false)
    expect(sha256File(join(destDir, '.photocrow', 'library.db'))).toBe(sha256File(replacement))
    expect(vault.getAssetDetail(id)).toBeTruthy()
  })

  it('ERR-051: a competing writer keeps the first snapshot name, publication retries exclusively', async () => {
    await importNamed(['art.png'])
    let occupied = ''
    races.beforeLink = to => {
      races.beforeLink = undefined
      occupied = to
      writeFileSync(to, 'other producer', { flag: 'wx' })
    }
    const { fileName } = vault.createSnapshot('manual')
    const path = join(root, '.photocrow', 'backups', fileName)
    expect(occupied).not.toBe('')
    expect(path).not.toBe(occupied)
    expect(readFileSync(occupied, 'utf8')).toBe('other producer')
    expect(verifySnapshotFile(path, vault.vaultId)).toMatchObject({ vaultId: vault.vaultId })
  })

  it('ERR-051: rotation excludes a valid competing snapshot even at the retention limit', async () => {
    await importNamed(['art.png'])
    const dir = join(root, '.photocrow', 'backups')
    const first = join(dir, vault.createSnapshot('manual').fileName)
    let occupied = ''
    races.beforeLink = to => {
      races.beforeLink = undefined
      occupied = to
      copyFileSync(first, to)
    }
    const published = vault.createSnapshot('pre-migration')
    expect(occupied).not.toBe('')
    expect(sha256File(occupied)).toBe(sha256File(first))
    expect(sha256File(join(dir, published.fileName))).toBeTruthy()
  })

  it('ERR-052: incomplete output is preserved without reporting success or replacing an earlier export', async () => {
    await importNamed(['art.png'])
    const existing = join(temp, 'export.json')
    const partial = join(temp, 'export-2.json')
    writeFileSync(existing, 'previous export', { flag: 'wx' })
    races.afterFlush = () => {
      races.afterFlush = undefined
      writeFileSync(partial, '{')
    }
    expect(() => vault.exportMetadataJson(existing)).toThrow(/output may be incomplete/)
    expect(readFileSync(existing, 'utf8')).toBe('previous export')
    expect(readFileSync(partial, 'utf8')).toBe('{')
  })

  it.each(['metadata', 'collection'])('ERR-052: replacement after writing %s JSON fails without touching either file', async mode => {
    const [id] = await importNamed(['art.png'])
    const folder = vault.createFolder({ name: 'Art' })
    vault.setAssetsFolder([id], folder.id, true)
    const out = join(temp, 'out')
    const target = join(out, mode === 'metadata' ? 'metadata.json' : 'manifest.json')
    const saved = join(temp, 'saved.json')
    races.afterFlush = () => {
      races.afterFlush = undefined
      renameSync(target, saved)
      writeFileSync(target, '{"other":true}', { flag: 'wx' })
    }
    expect(() => mode === 'metadata' ? vault.exportMetadataJson(target) : vault.exportFolderCollection(folder.id, out))
      .toThrow(/output may be incomplete/)
    expect(races.afterFlush).toBeUndefined()
    expect(readFileSync(target, 'utf8')).toBe('{"other":true}')
    const json = JSON.parse(readFileSync(saved, 'utf8'))
    expect((json.assets ?? json.items)[0].id).toBe(id)
  })

  it('ERR-045: restoreSnapshotToCopy counts already-missing cards in missingOriginals', async () => {
    const [a1] = await importNamed(['gone.png'])
    const detail = vault.getAssetDetail(a1)!
    vault.close()

    rmSync(join(root, detail.relPath))
    withCatalogDb(root, db => {
      db.prepare("UPDATE assets SET status = 'missing' WHERE id = ?").run(a1)
    })

    const vaultId = withCatalogDb(root, db => String(db.prepare("SELECT value FROM kv_meta WHERE key = 'vaultId'").pluck().get()))
    const snap = withCatalogDb(root, db => createSnapshot(root, db, vaultId, 'manual'))
    const dest = join(temp, 'RestoredMissing')
    const report = restoreSnapshotToCopy({
      sourceVaultRoot: root,
      snapshotFileName: snap.fileName,
      destDir: dest,
      expectedVaultId: vaultId,
    })
    expect(report.assetsTotal).toBe(1)
    expect(report.verifiedOriginals).toBe(0)
    expect(report.missingOriginals).toBe(1)
  })

  it('exportMetadataJson throws EXPORT_ACCESS_DENIED on read-only directory while keeping EXPORT_FAILED inside Vault', async () => {
    await importNamed(['acl-guard.png'])
    const vaultId = vault.vaultId
    vault.close()

    // Vault-internal and .photocrow destinations must keep throwing EXPORT_FAILED (ERR-035).
    for (const insidePath of [
      join(root, 'inside.json'),
      join(root, '.photocrow', 'vault.json'),
    ]) {
      let caught: unknown
      try {
        withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', insidePath))
      } catch (err) {
        caught = err
      }
      expect((caught as { code?: string })?.code).toBe('EXPORT_FAILED')
    }

    if (process.platform !== 'win32') return

    const roDir = join(temp, 'readonly-export')
    mkdirSync(roDir, { recursive: true })
    const principal = execFileSync('whoami', { encoding: 'utf8' }).trim()
    let denied = false
    try {
      execFileSync('icacls', [roDir, '/deny', `${principal}:(OI)(CI)(WD,AD)`], { stdio: 'pipe' })
      denied = true

      // Direct file write inside read-only dir (openSync path).
      let caughtOpen: unknown
      try {
        withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', join(roDir, 'meta.json')))
      } catch (err) {
        caughtOpen = err
      }
      expect((caughtOpen as { code?: string })?.code).toBe('EXPORT_ACCESS_DENIED')

      // Missing subdirectory inside read-only dir (mkdirSync path).
      let caughtMkdir: unknown
      try {
        withCatalogDb(root, db => exportMetadataJson(root, db, vaultId, 'Photo Crow', join(roDir, 'sub', 'meta.json')))
      } catch (err) {
        caughtMkdir = err
      }
      expect((caughtMkdir as { code?: string })?.code).toBe('EXPORT_ACCESS_DENIED')
    } finally {
      if (denied) {
        execFileSync('icacls', [roDir, '/remove:d', principal], { stdio: 'pipe' })
      }
    }
  })
})
