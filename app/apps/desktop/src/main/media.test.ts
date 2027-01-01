import { describe, expect, it } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PROXY_RECIPE } from '@photo-crow/shared-types'
import { createHash, randomUUID } from 'node:crypto'
import { rangeOf, serveMedia } from './media'
import { ThumbGrants } from './thumb-grants'

describe('thumbnail permission lifetime', () => {
  const sessionId = randomUUID()
  const scope = { vaultId: randomUUID(), sessionId, thumbGen: 1 }
  const req = { kind: 'thumb', session: sessionId, id: randomUUID(), size: 'sm', rev: 1, recipe: 'v1', gen: 1 } as const
  const grant = { kind: 'thumb', gen: 1, recipe: 'v1', rel: '.photocrow/thumbs/sm/ab/test.webp',
    dev: '1', ino: '2', size: 5, mime: 'image/webp' } as const

  it('retires a cached permission when a card is trashed without changing thumbGen', async () => {
    const grants = new ThumbGrants()
    grants.open(scope)
    const issued = await grants.authorize(req, async () => grant)
    const other = await grants.authorize({ ...req, id: randomUUID() }, async () => grant)
    grants.invalidate([req.id])
    expect(other.current()).toBe(true)
    expect(issued.current()).toBe(false)
    await expect(grants.authorize(req, async () => { throw Error('trashed') })).rejects.toThrow('trashed')
  })

  it.each([1, 2])('rejects a delayed generation %i reply to g=1 after advancing to g=2', async gen => {
    const grants = new ThumbGrants()
    grants.open(scope)
    let finish!: () => void
    const response = grants.authorize(req, () => new Promise(resolve => {
      finish = () => resolve({ ...grant, gen })
    }))
    grants.advance(2)
    finish()
    await expect(response).rejects.toThrow('MEDIA_DENIED')
    grants.open(scope) // a delayed status cannot roll the generation back
    await expect(grants.authorize(req, async () => grant)).rejects.toThrow('MEDIA_DENIED')
    expect((await grants.authorize({ ...req, gen: 2 }, async () => ({ ...grant, gen: 2 }))).gen).toBe(2)
  })

  it('revokes cached and in-flight permissions before the first regeneration event', async () => {
    const grants = new ThumbGrants()
    grants.open(scope)
    const issued = await grants.authorize(req, async () => grant)
    const cached = await grants.authorize(req, async () => { throw Error('cache miss') })
    const pending = grants.regenerate(async () => {
      expect(issued.current()).toBe(false)
      expect(cached.current()).toBe(false)
      await expect(grants.authorize(req, async () => grant)).rejects.toThrow('MEDIA_DENIED')
      return { phase: 'done', generation: 2, total: 0, done: 0, failed: 0 }
    })
    await pending
    await expect(grants.authorize(req, async () => grant)).rejects.toThrow('MEDIA_DENIED')
  })

  it('rejects wrong generations and old sessions even for requests without g', async () => {
    const grants = new ThumbGrants()
    grants.open(scope)
    const implicit = { ...req, gen: undefined }
    await expect(grants.authorize(implicit, async () => ({ ...grant, gen: 2 }))).rejects.toThrow('MEDIA_DENIED')
    const pending = grants.authorize(implicit, async () => grant)
    grants.open({ ...scope, sessionId: randomUUID() })
    await expect(pending).rejects.toThrow('MEDIA_DENIED')
  })
})

describe('crow-media', () => {
  it('I1 binds a proxy grant to its cache shard, session, recipe and generation', async () => {
    const id = randomUUID(), session = randomUUID()
    mkdirSync(resolve('.scratch'), { recursive: true })
    const dir = mkdtempSync(resolve('.scratch/media-i1-'))
    const shard = createHash('sha256').update(id).digest('hex').slice(0, 2)
    const rel = `.photocrow/proxies/${shard}/${id}-2-${PROXY_RECIPE}.mp4`
    try {
      mkdirSync(join(dir, '.photocrow/proxies', shard), { recursive: true })
      const path = join(dir, rel)
      writeFileSync(path, 'video')
      const st = statSync(path, { bigint: true })
      const original = { rel: 'original.mp4', dev: String(st.dev), ino: String(st.ino), size: Number(st.size),
        mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs) }
      const grant = { ...original, kind: 'proxy' as const, rel, source: original, mime: 'video/mp4', recipe: PROXY_RECIPE, gen: 3 }
      const url = `crow-media://proxy/${id}?rev=2&recipe=${PROXY_RECIPE}&session=${session}&g=3`
      const head = (src: string, data = grant) => serveMedia(new Request(src, { method: 'HEAD' }), dir, async () => data)
      expect((await head(url)).status).toBe(200)
      for (const bad of [url + '&path=x', url.replace('&g=3',''), url.replace(PROXY_RECIPE, 'old')]) {
        expect((await head(bad)).status).toBe(400)
      }
      for (const denied of [url.replace('rev=2', 'rev=1'), url.replace('&g=3', '&g=2'),
        url.replace(id, randomUUID()), `crow-media://original/${id}?rev=2&session=${session}`]) {
        expect((await head(denied)).status).toBe(403)
      }
      expect((await head(url, { ...grant, mime: 'text/html' })).status).toBe(403)
      expect((await head(url, { ...grant, rel: 'original.mp4' })).status).toBe(403)
      expect((await serveMedia(new Request(url), dir, async () => ({ ...grant, current: () => false }))).status).toBe(403)
      linkSync(path, join(dir, 'alias'))
      expect((await head(url)).status).toBe(403)
    } finally { rmSync(dir, { recursive: true, maxRetries: 3 }) }
  })

  it('clips ranges to the file, including huge offsets', () => {
    expect(rangeOf('bytes=4-99999999999999999999', 7)).toEqual({ start: 4, end: 6 })
    expect(rangeOf('bytes=-7', 3)).toEqual({ start: 0, end: 2 })
    expect(rangeOf('bytes=0-1,3-4', 6)).toBeNull()
    for (const value of ['7-', '6-5', '-0', '-', '0-x']) expect(rangeOf('bytes=' + value, 7)).toBe(false)
    expect(rangeOf('bytes=0-', 0)).toBe(false)
  })

  it('rejects arbitrary parameters before consulting the data process', async () => {
    let calls = 0
    const url = 'crow-media://asset/' + randomUUID() + '?rev=1&session=' + randomUUID()
    for (const suffix of ['&path=x', '&rev=2', '#fragment']) {
      const reply = await serveMedia(new Request(url + suffix), '', async () => {
        calls++
        throw Error()
      })
      expect(reply.status).toBe(400)
    }
    expect(calls).toBe(0)
  })

  it.each(['asset', 'original'] as const)('rejects %s if the session ends during open/stat', async kind => {
    mkdirSync(resolve('.scratch'), { recursive: true })
    const dir = mkdtempSync(resolve('.scratch/media-revoke-'))
    try {
      const rel = 'item.png'
      const path = join(dir, rel)
      writeFileSync(path, 'original')
      const st = statSync(path, { bigint: true })
      const url = 'crow-media://' + kind + '/' + randomUUID() + '?rev=1&session=' + randomUUID()
      let checks = 0
      const response = await serveMedia(new Request(url), dir, async () => ({
        kind, rel, dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mime: 'image/png',
        mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs),
        current: () => ++checks === 1,
      }))
      expect(checks).toBe(2)
      expect(response.status).toBe(403)
      expect(response.body).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, maxRetries: 3 })
    }
  })

  it.each(['asset', 'original'] as const)('ERR-087 · rejects a same-size rewrite after authorizing %s', async kind => {
    mkdirSync(resolve('.scratch'), { recursive: true })
    const root = mkdtempSync(resolve('.scratch/media-stale-'))
    try {
      const rel = 'clip.mp4'
      const path = join(root, rel)
      writeFileSync(path, 'before')
      const st = statSync(path, { bigint: true })
      const grant = {
        kind, rel, dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mime: 'video/mp4',
        mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs),
      }
      const url = 'crow-media://' + kind + '/' + randomUUID() + '?rev=1&session=' + randomUUID()
      const reply = await serveMedia(new Request(url), root, async () => {
        writeFileSync(path, 'edited')
        utimesSync(path, new Date(), new Date(Number(st.mtimeMs) - 60_000))
        return grant
      })
      await reply.body?.cancel()
      expect(reply.status).toBe(403)
      const now = statSync(path, { bigint: true })
      const stale = { ...grant, mtimeNs: String(now.mtimeNs), ctimeNs: String(now.ctimeNs - 1n) }
      expect((await serveMedia(new Request(url, { method: 'HEAD' }), root, async () => stale)).status).toBe(403)
    } finally {
      rmSync(root, { recursive: true, maxRetries: 3 })
    }
  })

  it('refuses a changed file identity and cancels a streaming response', async () => {
    mkdirSync(resolve('.scratch'), { recursive: true })
    const dir = mkdtempSync(resolve('.scratch/media-'))
    const path = join(dir, 'test.mp4')
    try {
      writeFileSync(path, Buffer.alloc(256 * 1024))
      const st = statSync(path, { bigint: true })
      const grant = {
        kind: 'asset' as const,
        rel: 'test.mp4',
        dev: String(st.dev),
        ino: String(st.ino),
        size: Number(st.size),
        mtimeNs: String(st.mtimeNs),
        ctimeNs: String(st.ctimeNs),
        mime: 'video/mp4',
      }
      const url = 'crow-media://asset/' + randomUUID() + '?rev=1&session=' + randomUUID()
      const bad = await serveMedia(new Request(url), dir, async () => ({ ...grant, ino: '0' }))
      expect(bad.status).toBe(403)
      const reply = await serveMedia(new Request(url), dir, async () => grant)
      expect(reply.status).toBe(200)
      const reader = reply.body!.getReader()
      expect((await reader.read()).done).toBe(false)
      await reader.cancel()
      expect((await reader.read()).done).toBe(true)
      const cancelled = new AbortController()
      cancelled.abort()
      const aborted = await serveMedia(new Request(url, { signal: cancelled.signal }), dir, async () => grant)
      expect(aborted.status).toBe(408)
      expect(aborted.body).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, maxRetries: 3 })
    }
  })

  it('enforces ADR-12 separation between thumb and asset grants and nlink rules', async () => {
    mkdirSync(resolve('.scratch'), { recursive: true })
    const dir = mkdtempSync(resolve('.scratch/media-sep-'))
    const thumbRel = '.photocrow/thumbs/sm/ab/item.webp'
    const origRel = '2026/12/item.png'
    const stagingRel = '.photocrow/staging/part'
    try {
      mkdirSync(join(dir, '.photocrow/thumbs/sm/ab'), { recursive: true })
      mkdirSync(join(dir, '.photocrow/staging'), { recursive: true })
      mkdirSync(join(dir, '2026/12'), { recursive: true })
      const thumbPath = join(dir, thumbRel)
      const origPath = join(dir, origRel)
      const stagingPath = join(dir, stagingRel)
      writeFileSync(thumbPath, Buffer.from('thumb-bytes'))
      writeFileSync(origPath, Buffer.from('orig-bytes'))
      // Simulate retained NTFS staging hardlink (nlink === 2 on published original).
      linkSync(origPath, stagingPath)

      const thumbSt = statSync(thumbPath, { bigint: true })
      const origSt = statSync(origPath, { bigint: true })
      const id = randomUUID()
      const session = randomUUID()
      const thumbUrl = `crow-media://thumb/sm/${id}?rev=1&recipe=v1&session=${session}&g=1`
      const assetUrl = `crow-media://asset/${id}?rev=1&session=${session}`

      const thumbGrant = {
        kind: 'thumb' as const,
        rel: thumbRel,
        dev: String(thumbSt.dev),
        ino: String(thumbSt.ino),
        size: Number(thumbSt.size),
        mime: 'image/webp',
        recipe: 'v1',
        gen: 1,
      }
      const origGrant = {
        kind: 'asset' as const,
        rel: origRel,
        dev: String(origSt.dev),
        ino: String(origSt.ino),
        size: Number(origSt.size),
        mtimeNs: String(origSt.mtimeNs),
        ctimeNs: String(origSt.ctimeNs),
        mime: 'image/png',
      }

      // Valid thumb route works and caches privately.
      const okThumb = await serveMedia(new Request(thumbUrl), dir, async () => thumbGrant)
      expect(okThumb.status).toBe(200)
      expect(okThumb.headers.get('Cache-Control')).toContain('max-age=3600')
      expect((await serveMedia(new Request(thumbUrl), dir, async () => ({ ...thumbGrant, gen: 2 }))).status).toBe(403)
      // Simulate revocation during async open/stat, after the first scope check.
      let checks = 0
      const revoked = await serveMedia(new Request(thumbUrl), dir, async () => ({
        ...thumbGrant, current: () => ++checks === 1,
      }))
      expect(revoked.status).toBe(403)
      expect(checks).toBe(2)

      // Valid published original with nlink === 2 works (DEBT-003 retained staging link).
      for (const mime of ['text/html', 'image/svg+xml', 'image/tiff', 'image/unknown', '__proto__']) {
        const response = await serveMedia(new Request(assetUrl), dir, async () => ({ ...origGrant, mime }))
        expect(response.status).toBe(403)
      }
      expect((await serveMedia(new Request(assetUrl.replace('://asset/', '://proxy/')), dir,
        async () => { throw Error('Proxy must not be authorized') })).status).toBe(400)
      const okOrig = await serveMedia(new Request(assetUrl), dir, async () => origGrant)
      expect(okOrig.status).toBe(200)
      expect(okOrig.headers.get('Cache-Control')).toBe('no-store')

      for (const mime of ['image/svg+xml', 'image/svg+xml;charset=utf-8', 'text/html', 'image/tiff']) {
        const unsafe = await serveMedia(new Request(assetUrl), dir, async () => ({ ...origGrant, mime }))
        expect(unsafe.status).toBe(403)
        expect(unsafe.body).toBeNull()
      }

      // Cross-kind grants are rejected.
      expect((await serveMedia(new Request(thumbUrl), dir, async () => origGrant)).status).toBe(403)
      expect((await serveMedia(new Request(assetUrl), dir, async () => thumbGrant)).status).toBe(403)
      // Private .photocrow path rejected on asset route even if kind says asset.
      expect((await serveMedia(new Request(assetUrl), dir, async () => ({ ...origGrant, rel: stagingRel }))).status).toBe(403)
      // Recipe mismatch rejected on thumb route.
      expect((await serveMedia(new Request(thumbUrl), dir, async () => ({ ...thumbGrant, recipe: 'v2' }))).status).toBe(403)

      // ERR-089: nlink can change while the owner revalidates an open WebP.
      const linkedThumb = join(dir, 'extra-thumb-link')
      let passes = 0
      const linkedDuringScan = await serveMedia(new Request(thumbUrl, { method: 'HEAD' }), dir, async () => ({
        ...thumbGrant,
        revalidate() {
          if (++passes !== 2) return
          linkSync(thumbPath, linkedThumb)
          return Promise.resolve(thumbGrant)
        },
      }))
      expect(linkedDuringScan.status).toBe(403)
      // A request starting after the link appeared is denied too.
      expect((await serveMedia(new Request(thumbUrl), dir, async () => thumbGrant)).status).toBe(403)
    } finally {
      rmSync(dir, { recursive: true, maxRetries: 3 })
    }
  })
})

describe('crow-media duplicate preview route (ADR-20)', () => {
  const validWebp = (() => {
    const b = Buffer.alloc(20)
    b.write('RIFF', 0, 'ascii')
    b.writeUInt32LE(12, 4)
    b.write('WEBP', 8, 'ascii')
    b.write('VP8 ', 12, 'ascii')
    b.writeUInt32LE(0, 16)
    return new Uint8Array(b)
  })()

  const unusedAuthorize = async () => {
    throw new Error('should not call asset authorizer')
  }

  it('serves GET and HEAD with image/webp, no-store, Content-Length and exposes reason header', async () => {
    const opId = randomUUID()
    const session = randomUUID()
    const url = `crow-media://duplicate/${opId}?session=${session}`
    const okResult = {
      ok: true as const,
      kind: 'duplicate-preview' as const,
      opId,
      sha256: 'a'.repeat(64),
      mime: 'image/webp' as const,
      bytes: validWebp,
    }

    const getRes = await serveMedia(new Request(url, { method: 'GET' }), '', unusedAuthorize, async () => okResult)
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('Content-Type')).toBe('image/webp')
    expect(getRes.headers.get('Content-Length')).toBe(String(validWebp.byteLength))
    expect(getRes.headers.get('Cache-Control')).toBe('no-store')
    expect(getRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(getRes.headers.get('Access-Control-Expose-Headers')).toContain('X-Crow-Preview-Reason')
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(validWebp)

    const headRes = await serveMedia(new Request(url, { method: 'HEAD' }), '', unusedAuthorize, async () => okResult)
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('Content-Type')).toBe('image/webp')
    expect(headRes.headers.get('Content-Length')).toBe(String(validWebp.byteLength))
    expect(headRes.headers.get('Cache-Control')).toBe('no-store')
    expect(headRes.body).toBeNull()

    const preflight = await serveMedia(
      new Request(url, {
        method: 'OPTIONS',
        headers: { Origin: 'app://ui', 'Access-Control-Request-Method': 'GET' },
      }),
      '',
      unusedAuthorize,
      async () => okResult,
    )
    expect(preflight.status).toBe(204)
  })

  it('rejects malformed URLs (400) and non-GET/HEAD methods (405) before calling handler', async () => {
    const opId = randomUUID()
    const session = randomUUID()
    const url = `crow-media://duplicate/${opId}?session=${session}`
    let calls = 0
    const handler = async () => {
      calls++
      return { ok: false as const, kind: 'duplicate-preview' as const, opId, reason: 'STALE' as const }
    }

    for (const badUrl of [
      `${url}&path=secret`,
      `${url}&rev=1`,
      `${url}#frag`,
      `crow-media://duplicate/not-a-uuid?session=${session}`,
      `crow-media://duplicate/${opId}`,
      `crow-media://duplicate/${opId}?session=bad`,
    ]) {
      const res = await serveMedia(new Request(badUrl), '', unusedAuthorize, handler)
      expect(res.status).toBe(400)
    }

    const postRes = await serveMedia(new Request(url, { method: 'POST' }), '', unusedAuthorize, handler)
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('Allow')).toBe('GET, HEAD')
    expect(calls).toBe(0)
  })

  it('returns 403 for missing handler, STALE, wrong opId, non-WebP, raw SVG, oversized, short, and revoked session', async () => {
    const opId = randomUUID()
    const session = randomUUID()
    const url = `crow-media://duplicate/${opId}?session=${session}`
    const okBase = {
      ok: true as const,
      kind: 'duplicate-preview' as const,
      opId,
      sha256: 'b'.repeat(64),
      mime: 'image/webp' as const,
      bytes: validWebp,
    }

    // Missing handler
    expect((await serveMedia(new Request(url), '', unusedAuthorize)).status).toBe(403)

    // STALE has no X-Crow-Preview-Reason header
    const staleRes = await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ok: false,
      kind: 'duplicate-preview',
      opId,
      reason: 'STALE',
    }))
    expect(staleRes.status).toBe(403)
    expect(staleRes.headers.get('X-Crow-Preview-Reason')).toBeNull()

    // Wrong opId
    expect((await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      opId: randomUUID(),
    }))).status).toBe(403)

    // Wrong mime (non-WebP)
    expect((await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      mime: 'image/svg+xml' as 'image/webp',
    }))).status).toBe(403)

    // Raw SVG bytes disguised as image/webp
    const svgBytes = new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    expect((await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      bytes: svgBytes,
    }))).status).toBe(403)

    // Short bytes (< 12)
    expect((await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      bytes: new Uint8Array(8),
    }))).status).toBe(403)

    // Oversized (> 2 MiB)
    const oversized = new Uint8Array(2 * 1024 * 1024 + 1)
    oversized.set(validWebp, 0)
    expect((await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      bytes: oversized,
    }))).status).toBe(403)

    // Revoked session before body return
    let checks = 0
    const revoked1 = await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      current: () => ++checks === 1,
    }))
    expect(revoked1.status).toBe(403)
    expect(checks).toBe(2)

    const revoked2 = await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ...okBase,
      current: () => false,
    }))
    expect(revoked2.status).toBe(403)

    // Aborted signal
    const ac = new AbortController()
    ac.abort()
    const aborted = await serveMedia(new Request(url, { signal: ac.signal }), '', unusedAuthorize, async () => okBase)
    expect(aborted.status).toBe(408)
  })

  it.each([
    { reason: 'FILE_UNAVAILABLE' as const, status: 404 },
    { reason: 'VIDEO_NO_PREVIEW' as const, status: 415 },
    { reason: 'UNSUPPORTED_FORMAT' as const, status: 415 },
    { reason: 'DECODE_FAILED' as const, status: 422 },
  ])('maps $reason to HTTP $status with X-Crow-Preview-Reason', async ({ reason, status }) => {
    const opId = randomUUID()
    const session = randomUUID()
    const url = `crow-media://duplicate/${opId}?session=${session}`
    const res = await serveMedia(new Request(url), '', unusedAuthorize, async () => ({
      ok: false,
      kind: 'duplicate-preview',
      opId,
      reason,
    }))
    expect(res.status).toBe(status)
    expect(res.headers.get('X-Crow-Preview-Reason')).toBe(reason)
    expect(res.body).toBeNull()
  })
})
