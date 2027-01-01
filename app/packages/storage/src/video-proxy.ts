import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import {
  isQueryUuid, mediaFormat, PROXY_RECIPE, proxyStatus, type MediaGrant, type ProxyKey,
  type VideoProxyRequest, type VideoProxyStatus,
} from '@photo-crow/shared-types'
import type { BackgroundScheduler } from './background'
import { privatePath } from './ownership'
import { safePath } from './path'
import { thumbShard } from './thumbs'
import { encodeVideo, fileDigest } from './video-encoder'
import type { openCoreVault } from './vault'

type Core = ReturnType<typeof openCoreVault>
type Source = NonNullable<MediaGrant['source']> & { sha256: string; webm: boolean }
type Stamp = NonNullable<MediaGrant['source']>
type Input = { assetId: string; contentRev: number; variant: string; source: Source; temp: string }
type Output = { stamp: Stamp; digest: string; reused: boolean }

function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw Error('source')
}

function cacheName(id: string, rev: number) {
  return `proxies/${thumbShard(id)}/${id}-${rev}-${PROXY_RECIPE}.mp4`
}

function cacheStamp(root: string, name: string): Stamp {
  const path = privatePath(root, name)
  const st = lstatSync(path, { bigint: true })
  if (!st.isFile() || st.nlink !== 1n || st.size < 32n) throw Error('cache')
  return { rel: '.photocrow/' + name, dev: String(st.dev), ino: String(st.ino),
    size: Number(st.size), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs) }
}

function fastStart(path: string) {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(12)
    if (readSync(fd, head, 0, 12, 0) !== 12 || head.toString('ascii', 4, 8) !== 'ftyp') return false
    const offset = head.readUInt32BE()
    return offset >= 8 && offset < 1024 && readSync(fd, head, 0, 8, offset) === 8 &&
      head.toString('ascii', 4, 8) === 'moov' && head.readUInt32BE() > 8
  } finally { closeSync(fd) }
}

export function createVideoProxy(core: Core, scheduler: BackgroundScheduler, executable?: string) {
  const { root, db, vaultId, sessionId } = core
  const active = new Set<Promise<Output>>()
  const conflict = db.prepare(`SELECT 1 FROM fs_conflicts WHERE resolved_at IS NULL AND
    (json_extract(candidates_json,'$.assetId')=? OR ? IN (SELECT value FROM json_each(candidates_json,'$.assetIds')))`)

  function original(id: string, rev: number): Source {
    requireCurrent(db.open && sessionId === core.sessionId && vaultId === core.vaultId && isQueryUuid(id) &&
      Number.isSafeInteger(rev) && rev > 0)
    const grant = core.authorizeAsset(sessionId, id, rev, 'original')
    const detail = core.getAssetDetail(id)
    requireCurrent(grant.kind === 'original' && detail && !conflict.get(id, id) &&
      mediaFormat(detail.mediaKind, detail.mimeType, detail.ext)?.proxy)
    return { rel: grant.rel, dev: grant.dev, ino: grant.ino, size: grant.size,
      mtimeNs: grant.mtimeNs, ctimeNs: grant.ctimeNs, sha256: detail.sha256, webm: detail.ext === 'webm' }
  }

  function removeTemp(name: string) {
    try { unlinkSync(privatePath(root, name)) } catch { /* missing or no longer our private file */ }
  }

  async function compute(job: Input, signal: AbortSignal, report: (percent: number, bytes: number) => void): Promise<Output> {
    const { assetId, contentRev, source, temp, variant } = job
    const name = cacheName(assetId, contentRev)
    const input = safePath(root, source.rel)
    const reused = variant === 'validate'
    const verifySource = async () => {
      requireCurrent(await fileDigest(input, signal) === source.sha256)
      requireCurrent(isDeepStrictEqual(source, original(assetId, contentRev)))
    }
    let failure = 'source'
    try {
      await verifySource()
      report(5, 0)
      failure = 'cache'
      if (!reused) {
        mkdirSync(safePath(root, '.photocrow/proxies/' + thumbShard(assetId)), { recursive: true })
        const output = privatePath(root, temp)
        failure = 'encoder'
        await encodeVideo(executable, input, source.webm, output, signal, report)
        failure = 'cache'
      }
      signal.throwIfAborted()
      const file = reused ? name : temp
      const stamp = cacheStamp(root, file)
      const path = privatePath(root, file)
      if (!fastStart(path)) throw Error('cache')
      const digest = await fileDigest(path, signal)
      if (reused) {
        const receipt = privatePath(root, name + '.sha256')
        if (lstatSync(receipt).size !== 129 ||
            readFileSync(receipt, 'utf8') !== source.sha256 + ' ' + digest) throw Error('cache')
      }
      report(97, stamp.size)
      failure = 'source'
      await verifySource()
      return { stamp, digest, reused }
    } catch (error) {
      if (!reused) removeTemp(temp)
      throw Error(error instanceof Error && error.message === 'encode' ? 'encode' : failure)
    }
  }

  // One generation counter per asset. Cancelling a clip cannot evict another
  // clip or consume a fourth scheduler slot while its encoder is exiting.
  function track(assetId: string) {
    let status: VideoProxyStatus | undefined
    let verified: { source: Source; cache: Stamp } | undefined
    const worker = scheduler.worker<Input, Output, Stamp>({
      algorithmVersion: () => PROXY_RECIPE,
      current(job) {
        return db.open && isDeepStrictEqual(job.source, original(assetId, job.contentRev))
      },
      compute(job, signal) {
        const running = compute(job, signal, (progress, bytes) => {
          if (status?.generation === job.generation && status.state === 'building') {
            status.progress = Math.max(status.progress, progress)
            status.bytes = Math.max(status.bytes, bytes)
          }
        })
        active.add(running)
        const done = () => { active.delete(running) }
        running.then(done, done)
        return running
      },
      publish(job, output) {
        const { digest, stamp, reused } = output
        const name = cacheName(assetId, job.contentRev)
        if (!isDeepStrictEqual(cacheStamp(root, reused ? name : job.temp), stamp)) throw Error('cache')
        if (reused) return stamp
        const receipt = job.temp + '.sha256'
        try {
          writeFileSync(privatePath(root, receipt), job.source.sha256 + ' ' + digest, { flag: 'wx', flush: true })
          renameSync(privatePath(root, job.temp), privatePath(root, name))
          renameSync(privatePath(root, receipt), privatePath(root, name + '.sha256'))
          const saved = cacheStamp(root, name)
          if (saved.dev !== stamp.dev || saved.ino !== stamp.ino || saved.size !== stamp.size ||
              saved.mtimeNs !== stamp.mtimeNs) throw Error('cache')
          return saved
        } finally { removeTemp(receipt) }
      },
    })

    function key(contentRev: number): ProxyKey {
      return { assetId, contentRev, vaultId, sessionId, generation: worker.generation, algorithmVersion: PROXY_RECIPE }
    }
    function reset() {
      worker.cancel()
      verified = undefined
      status = undefined
    }
    function valid(rev: number, source: Source) {
      if (proxyStatus(true, key(rev), status) !== 'ready' || !verified ||
          !isDeepStrictEqual(source, verified.source)) return false
      try { return isDeepStrictEqual(cacheStamp(root, cacheName(assetId, rev)), verified.cache) }
      catch { return false }
    }
    function start(contentRev: number, source: Source, variant: 'validate' | 'encode') {
      const temp = `proxies/${thumbShard(assetId)}/${randomUUID()}.part.mp4`
      const ticket: VideoProxyStatus = { ...key(contentRev), state: 'building', progress: 0, bytes: 0 }
      status = ticket
      const task = worker.enqueue({ assetId, contentRev, source, temp, variant }, true)
      void task.then(cache => {
        if (status !== ticket) return
        verified = { source, cache }
        status = { ...ticket, state: 'ready', progress: 100, bytes: cache.size }
      }, error => {
        if (status !== ticket) return
        if (variant !== 'validate') removeTemp(temp)
        const code = error instanceof Error ? error.message : ''
        status = { ...ticket, state: 'failed', progress: 0, bytes: 0,
          error: code === 'encoder' || code === 'source' || code === 'encode' ? code : 'cache' }
      })
    }

    function request({ contentRev, action, generation }: VideoProxyRequest, source: Source): VideoProxyStatus {
      if (status && status.contentRev !== contentRev) reset()
      if (generation !== undefined) requireCurrent(generation === worker.generation)
      if (action === 'cancel' || action === 'retry') requireCurrent(generation === worker.generation)
      if (action === 'cancel') {
        if (status?.state === 'building') {
          reset()
          status = { ...key(contentRev), state: 'absent', progress: 0, bytes: 0 }
        }
      } else if (action === 'retry') {
        requireCurrent(status?.state === 'failed' || status?.state === 'ready')
        reset()
        start(contentRev, source, 'encode')
      } else {
        requireCurrent(action === 'start' || action === 'status')
        if (status?.state === 'ready' && !valid(contentRev, source)) {
          reset()
          status = { ...key(contentRev), state: 'failed', error: 'cache', progress: 0, bytes: 0 }
        }
        if (!status) {
          const name = cacheName(assetId, contentRev)
          try {
            if (lstatSync(privatePath(root, name), { throwIfNoEntry: false })) start(contentRev, source, 'validate')
          } catch {
            status = { ...key(contentRev), state: 'failed', error: 'cache', progress: 0, bytes: 0 }
          }
        }
        if (action === 'start' && (!status || status.state === 'absent')) start(contentRev, source, 'encode')
      }
      return status ? { ...status } : { ...key(contentRev), state: 'absent', progress: 0, bytes: 0 }
    }

    function grant(rev: number, gen: number, recipe: string): MediaGrant {
      const source = original(assetId, rev)
      requireCurrent(gen === worker.generation && recipe === PROXY_RECIPE && valid(rev, source) && verified)
      return { kind: 'proxy', ...verified.cache, gen, recipe, mime: 'video/mp4', source }
    }
    function refresh() {
      if (!status || status.state === 'absent') return
      try {
        const source = original(assetId, status.contentRev)
        if (verified && !isDeepStrictEqual(verified.source, source)) reset()
      } catch { reset() }
    }
    return { request, grant, refresh, reset }
  }

  const clips = new Map<string, ReturnType<typeof track>>()
  return {
    videoProxy(session: string, request: VideoProxyRequest) {
      requireCurrent(session === sessionId)
      const source = original(request.assetId, request.contentRev)
      let clip = clips.get(request.assetId)
      if (!clip) {
        clip = track(request.assetId)
        clips.set(request.assetId, clip)
      }
      return clip.request(request, source)
    },
    authorizeProxy(session: string, id: string, rev: number, gen: number, recipe: string) {
      const clip = clips.get(id)
      requireCurrent(session === sessionId && clip)
      return clip.grant(rev, gen, recipe)
    },
    invalidate(ids: string[]) { for (const id of ids) clips.get(id)?.reset() },
    refresh() { for (const clip of clips.values()) clip.refresh() },
    async drain() { await Promise.allSettled(active) },
  }
}
