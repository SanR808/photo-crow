import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openVault, restoreSnapshotToCopy, type VaultHandle } from './index'

const scratch = resolve('.scratch')
const encoderPath = resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
const probe = resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
type Status = ReturnType<VaultHandle['videoProxy']>

function sha(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function streams(file: string) {
  const result = execFileSync(probe, [
    '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt', '-of', 'json', file,
  ], { windowsHide: true, encoding: 'utf8' })
  return JSON.parse(result).streams as { codec_type: string; codec_name: string; pix_fmt?: string }[]
}

function makeVideo(path: string, audio: boolean) {
  execFileSync(encoderPath, [
    '-nostdin', '-v', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=3',
    ...(audio
      ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
        '-c:a', 'pcm_s16le', '-c:v', 'prores_ks', '-pix_fmt', 'yuv422p10le']
      : ['-an', '-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error',
        '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p']),
    '-threads', '2', path,
  ], { windowsHide: true })
  expect(streams(path).map(s => s.codec_name).sort()).toEqual(audio ? ['pcm_s16le', 'prores'] : ['hevc'])
}

const shard = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 2)
const cache = (root: string) => join(root, '.photocrow', 'proxies')

function controls(v: VaultHandle, assetId: string, contentRev = 1) {
  const { sessionId, vaultId } = v
  const command = (action: 'start' | 'status' | 'retry' | 'cancel', generation?: number) =>
    v.videoProxy(sessionId, { assetId, contentRev, action, ...(generation === undefined ? {} : { generation }) })
  async function settled() {
    const end = Date.now() + 15_000
    for (;;) {
      const status = command('status')
      expect(status).toMatchObject({ sessionId, vaultId, assetId, contentRev })
      expect(status.progress).toBeGreaterThanOrEqual(0)
      expect(status.progress).toBeLessThanOrEqual(100)
      expect(JSON.stringify(status)).not.toContain('.photocrow')
      if (status.state !== 'building') return status
      if (Date.now() > end) throw new Error('Video conversion did not finish')
      await setTimeout(25)
    }
  }
  function grant(status: Status) {
    return v.authorizeProxy(sessionId, assetId, contentRev, status.generation, status.algorithmVersion)
  }
  async function render() {
    const start = command('start')
    expect(start.state).toBe('building')
    const status = await settled()
    expect(status).toMatchObject({ state: 'ready', generation: start.generation, progress: 100 })
    const rel = `.photocrow/proxies/${shard(assetId)}/${assetId}-${contentRev}-${status.algorithmVersion}.mp4`
    const path = join(v.root, rel)
    const size = statSync(path).size
    expect(size).toBeGreaterThan(0)
    expect(status.bytes).toBe(size)
    expect(grant(status)).toMatchObject({ kind: 'proxy', mime: 'video/mp4', rel, size })
    return { path, status }
  }
  return { command, settled, grant, render }
}

describe.runIf(process.platform === 'win32')('I1 · video proxy on an isolated Vault', () => {
  let dir: string, prores: string, hevc: string, root: string
  let v: VaultHandle
  beforeAll(() => {
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    dir = mkdtempSync(join(scratch, 'video-'))
    prores = join(dir, 'prores.mov')
    hevc = join(dir, 'hevc.mov')
    makeVideo(prores, true)
    makeVideo(hevc, false)
  }, 30_000)
  beforeEach(() => {
    root = join(mkdtempSync(join(dir, 'test-')), 'library')
    v = openVault(root, { encoderPath, method: 'copy', vaultName: 'Study' })
  })
  afterEach(() => { v?.close() })
  afterAll(() => {
    if (!dir) return
    expect(dirname(realpathSync.native(dir))).toBe(scratch)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  })

  async function add(path = prores) {
    const [item] = (await v.importFiles([path])).items
    expect(item.outcome).toBe('imported')
    const id = item.assetId!
    const original = join(v.root, item.relPath!)
    expect(sha(original)).toBe(sha(path))
    return { id, original, ...controls(v, id) }
  }

  it.each([true, false])('ART-03 · creates H.264 lazily, preserves the original and audio presence (%s)', async audio => {
    const { id, original, command, grant, render } = await add(audio ? prores : hevc)
    const before = sha(original)
    expect(command('status').state).toBe('absent')
    expect(readdirSync(cache(root), { recursive: true }).filter(name => String(name).endsWith('.mp4'))).toEqual([])
    const { path, status } = await render()
    const tracks = streams(path)
    expect(tracks.find(t => t.codec_type === 'video')).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p' })
    expect(tracks.filter(t => t.codec_type === 'audio').map(t => t.codec_name)).toEqual(audio ? ['aac'] : [])
    const bytes = readFileSync(path)
    expect(bytes.indexOf('moov')).toBeGreaterThan(0)
    expect(bytes.indexOf('moov')).toBeLessThan(bytes.indexOf('mdat'))
    expect(sha(original)).toBe(before)
    expect(v.getAssetDetail(id)?.sha256).toBe(before)
    expect(v.authorizeAsset(v.sessionId, id, 1, 'original').rel).toBe(v.getAssetDetail(id)?.relPath)
    expect(() => grant({ ...status, algorithmVersion: 'not-current' })).toThrow()
    expect(() => grant({ ...status, generation: status.generation + 1 })).toThrow()
    const previousSession = v.sessionId
    const digest = sha(path)
    v.close()
    v = openVault(root, { encoderPath })
    expect(() => v.authorizeProxy(previousSession, id, 1, status.generation, status.algorithmVersion)).toThrow()
    const reopened = controls(v, id)
    const ready = await reopened.settled()
    expect(ready.state).toBe('ready')
    expect(reopened.grant(ready).rel).toBe(`.photocrow/proxies/${shard(id)}/${id}-1-${ready.algorithmVersion}.mp4`)
    expect(sha(path)).toBe(digest)
    console.log('PROBE_I1', JSON.stringify({
      codec: audio ? 'prores' : 'hevc', audio, proxy: 'h264', bytes: status.bytes, unchanged: sha(original) === before,
    }))
  }, 35_000)

  it('I1.1 · missing encoder leaves the original available for a checked external action', async () => {
    const { id, original } = await add()
    v.close()
    v = openVault(root)
    const api = controls(v, id)
    api.command('start')
    const status = await api.settled()
    expect(status).toMatchObject({ state: 'failed', error: 'encoder' })
    expect(() => api.grant(status)).toThrow()
    expect(v.authorizeAsset(v.sessionId, id, 1, 'original').rel).toBe(v.getAssetDetail(id)?.relPath)
    expect(v.authorizeReveal(v.sessionId, id).rel).toBe(v.getAssetDetail(id)?.relPath)
    expect(sha(original)).toBe(sha(prores))
  })

  it('I1.2 · cancels, rejects stale generations and starts again', async () => {
    const { command, settled, grant, original } = await add()
    const running = command('start')
    expect(running.state).toBe('building')
    expect(command('start').generation).toBe(running.generation)
    const cancelled = command('cancel', running.generation)
    expect(cancelled.state).toBe('absent')
    expect(cancelled.generation).not.toBe(running.generation)
    await setImmediate()
    expect(command('status').state).toBe('absent')
    expect(() => grant(running)).toThrow()
    const next = command('start')
    expect(next.generation).not.toBe(running.generation)
    expect(() => command('cancel', running.generation)).toThrow()
    const success = await settled()
    expect(success).toMatchObject({ state: 'ready', generation: next.generation })
    expect(grant(success).kind).toBe('proxy')
    expect(sha(original)).toBe(sha(prores))
  }, 20_000)

  it('I1.2 · retries a cache failure without clobbering a foreign file', async () => {
    const { id, command, settled, grant, original } = await add()
    const blocker = join(cache(root), shard(id))
    writeFileSync(blocker, 'keep', { flag: 'wx' })
    command('start')
    const failed = await settled()
    expect(failed).toMatchObject({ state: 'failed', error: 'cache' })
    expect(readFileSync(blocker, 'utf8')).toBe('keep')
    unlinkSync(blocker)
    expect(() => command('retry', failed.generation + 1)).toThrow()
    const retry = command('retry', failed.generation)
    expect(retry.state).toBe('building')
    expect(retry.generation).not.toBe(failed.generation)
    expect(() => command('cancel', failed.generation)).toThrow()
    const success = await settled()
    expect(success).toMatchObject({ state: 'ready', generation: retry.generation })
    expect(grant(success).kind).toBe('proxy')
    expect(sha(original)).toBe(sha(prores))
  }, 35_000)

  it('I1.2 · a damaged cache cannot be reused across sessions, explicit retry repairs it', async () => {
    const { id, original, render } = await add()
    const { path } = await render()
    v.close()
    const bytes = readFileSync(path)
    bytes[bytes.length - 1] ^= 1
    writeFileSync(path, bytes)
    v = openVault(root, { encoderPath })
    const api = controls(v, id)
    const bad = await api.settled()
    expect(bad).toMatchObject({ state: 'failed', error: 'cache' })
    expect(() => api.grant(bad)).toThrow()
    api.command('retry', bad.generation)
    expect((await api.settled()).state).toBe('ready')
    expect(readFileSync(path).equals(bytes)).toBe(false)
    expect(sha(original)).toBe(sha(prores))
  }, 30_000)

  it('I1.2 · closing the Vault cancels publication and excludes the previous session on switch and reopen', async () => {
    const { id, command, original } = await add()
    const last = command('start')
    expect(last.state).toBe('building')
    await setImmediate()
    v.close()
    v = openVault(join(dirname(root), 'other'), { encoderPath })
    function rejectPrevious() {
      expect(() => v.videoProxy(last.sessionId, { assetId: id, contentRev: 1, action: 'start' })).toThrow()
      expect(() => v.authorizeProxy(last.sessionId, id, 1, last.generation, last.algorithmVersion)).toThrow()
    }
    rejectPrevious()
    const another = await add(hevc)
    await another.render()
    expect(readdirSync(cache(root), { recursive: true }).filter(name => String(name).endsWith('.mp4'))).toEqual([])
    v.close()
    v = openVault(root, { encoderPath })
    rejectPrevious()
    expect(controls(v, id).command('status').state).toBe('absent')
    expect(sha(original)).toBe(sha(prores))
  }, 20_000)

  it('I1.2 · invalidates the existing file and grant on a new content_rev without changing the asset ID', async () => {
    const { id, render, grant, original } = await add()
    const old = await render()
    writeFileSync(original, readFileSync(hevc))
    expect(() => grant(old.status)).toThrow()
    expect(await v.reconcile('full')).toMatchObject({ updatedContent: 1, newConflicts: 0 })
    expect(v.getAssetDetail(id)).toMatchObject({ id, contentRev: 2, sha256: sha(hevc) })
    expect(() => grant(old.status)).toThrow()
    const changed = controls(v, id, 2)
    expect(changed.command('status').state).toBe('absent')
    const fresh = await changed.render()
    expect(fresh.path).not.toBe(old.path)
    expect(streams(fresh.path).map(s => s.codec_name)).toEqual(['h264'])
    expect(sha(original)).toBe(sha(hevc))
  }, 35_000)

  it.each(['original', 'cache', 'replaced original', 'trash'])(
    'I1.3 · rejects a prior grant after %s change, including same-length tampering', async caseName => {
      const { id, original, render, grant } = await add()
      const { path, status } = await render()
      if (caseName === 'trash') v.trashAssets([id])
      else if (caseName === 'replaced original') {
        renameSync(original, join(dirname(root), 'held.mov'))
        copyFileSync(prores, original)
      } else {
        const target = caseName === 'cache' ? path : original
        const prev = statSync(target)
        const bytes = readFileSync(target)
        bytes[Math.floor(bytes.length / 2)] ^= 1
        writeFileSync(target, bytes)
        utimesSync(target, prev.atime, prev.mtime)
        expect(statSync(target).size).toBe(prev.size)
      }
      expect(() => grant(status)).toThrow()
      if (caseName !== 'original') expect(sha(original)).toBe(sha(prores))
    }, 20_000,
  )

  it('DB-03 · snapshot and complete JSON omit the cache, read-only access is denied, restore rebuilds on demand', async () => {
    const { id, original, render } = await add()
    const tag = v.addTagByNameToAssets([id], 'Study')
    const folder = v.createFolder({ name: 'Motion' })
    v.setAssetsFolder([id], folder.id, true)
    v.addAssetSource(id, { url: 'https://example.test/motion' })
    const manual = v.updateAssetMeta(id, { title: 'Movement', notes: 'Checked', rating: 4 })
    function portable(name: string) {
      const file = join(dirname(root), name + '.json')
      v.exportMetadataJson(file)
      const text = readFileSync(file, 'utf8')
      expect(text).not.toMatch(/prox(?:y|ies)|\.photocrow|\.mp4/i)
      const { exportedAt, ...doc } = JSON.parse(text)
      expect(exportedAt).toBeTruthy()
      expect(doc.assets).toMatchObject([{
        id, sha256: sha(prores), notes: manual.notes, rating: manual.rating, folderIds: [folder.id],
        tags: [{ id: tag.id }], sources: [{ url: 'https://example.test/motion' }],
      }])
      return doc
    }
    const before = portable('before')
    v.setDuplicateRule(v.sessionId, 'copy')
    expect(portable('rule')).toEqual(before)
    const { path, status } = await render()
    expect(portable('ready')).toEqual(before)
    const { fileName } = v.createSnapshot()
    const snapshot = join(root, '.photocrow', 'backups', fileName)
    const protectedFiles = [snapshot, path, original]
    const initial = protectedFiles.map(sha)
    const vaultId = v.vaultId
    v.close()
    v = openVault(root, { readOnlySnapshot: fileName, encoderPath })
    const ro = controls(v, id)
    expect(v.getDuplicateRule(v.sessionId)).toBe('copy')
    expect(() => v.setDuplicateRule(v.sessionId, 'ask')).toThrow()
    for (const action of ['status', 'start', 'retry', 'cancel'] as const) {
      expect(() => ro.command(action, status.generation)).toThrow()
    }
    expect(() => ro.grant(status)).toThrow()
    expect(v.getAssetDetail(id)).toEqual(manual)
    v.close()
    const copy = join(dirname(root), 'restored')
    expect(restoreSnapshotToCopy({
      sourceVaultRoot: root, expectedVaultId: vaultId, snapshotFileName: fileName,
      expectedSnapshotSha256: initial[0], destDir: copy,
    })).toMatchObject({ verifiedOriginals: 1, assetsTotal: 1, hashMismatches: 0, ftsOk: true })
    expect(readdirSync(cache(copy))).toEqual([])
    v = openVault(copy, { expectedVaultId: vaultId, encoderPath })
    const rebuilt = controls(v, id)
    expect(v.getDuplicateRule(v.sessionId)).toBe('copy')
    v.setDuplicateRule(v.sessionId, 'ask')
    expect(rebuilt.command('status').state).toBe('absent')
    expect(portable('cacheless')).toEqual(before)
    const fresh = await rebuilt.render()
    expect(streams(fresh.path)).toEqual(streams(path))
    expect(sha(join(copy, manual.relPath))).toBe(sha(prores))
    expect(portable('rebuilt')).toEqual(before)
    expect(protectedFiles.map(sha)).toEqual(initial)
    console.log('PROBE_I1_DB03', JSON.stringify({ ok: true, restored: 1, cacheCopied: false, exportsEqual: 5, restoredRule: true }))
  }, 35_000)
})
