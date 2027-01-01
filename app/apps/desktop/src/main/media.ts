import type { BigIntStats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { DuplicatePreviewResult, MediaGrant, ThumbSize } from '@photo-crow/shared-types'
import { createHash } from 'node:crypto'
import { formatByMime, PROXY_RECIPE } from '@photo-crow/shared-types'
import { safePath } from '../../../../packages/storage/src/path'

export type MediaRouteRequest =
  | { kind: 'thumb'; size: ThumbSize; id: string; rev: number; recipe: string; session: string; gen?: number }
  | { kind: 'proxy'; id: string; rev: number; recipe: string; session: string; gen: number }
  | { kind: 'asset' | 'original'; id: string; rev: number; session: string }
  | { kind: 'duplicate'; opId: string; session: string }

type Authorize = (req: Exclude<MediaRouteRequest, { kind: 'duplicate' }>) =>
  Promise<MediaGrant & { current?: () => boolean; release?: () => void; revalidate?: () => Promise<MediaGrant> | void }>
type AuthorizeDuplicate = (
  req: Extract<MediaRouteRequest, { kind: 'duplicate' }>,
) => Promise<DuplicatePreviewResult & { current?: () => boolean }>

const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const thumbRoute = new RegExp(
  '^crow-media://thumb/(sm|md)/(' + uuid + ')\\?rev=([1-9][0-9]*)&recipe=([a-z0-9_-]{1,32})&session=(' + uuid + ')(?:&g=([1-9][0-9]*))?$',
)
const assetRoute = new RegExp(
  '^crow-media://(asset|original)/(' + uuid + ')\\?rev=([1-9][0-9]*)&session=(' + uuid + ')$',
)
const proxyRoute = new RegExp(
  '^crow-media://proxy/(' + uuid + ')\\?rev=([1-9][0-9]*)&recipe=' + PROXY_RECIPE + '&session=(' + uuid + ')&g=([1-9][0-9]*)$',
)
const duplicateRoute = new RegExp(
  '^crow-media://duplicate/(' + uuid + ')\\?session=(' + uuid + ')$',
)

export function parseMediaRoute(url: string): MediaRouteRequest | null {
  const thumbMatch = thumbRoute.exec(url)
  if (thumbMatch) {
    const rev = Number(thumbMatch[3])
    const gen = thumbMatch[6] ? Number(thumbMatch[6]) : undefined
    if (!Number.isSafeInteger(rev) || (gen !== undefined && !Number.isSafeInteger(gen))) {
      return null
    }
    return {
      kind: 'thumb',
      size: thumbMatch[1] as ThumbSize,
      id: thumbMatch[2],
      rev,
      recipe: thumbMatch[4],
      session: thumbMatch[5],
      gen,
    }
  }
  const assetMatch = assetRoute.exec(url)
  if (assetMatch) {
    const rev = Number(assetMatch[3])
    if (!Number.isSafeInteger(rev)) return null
    return {
      kind: assetMatch[1] as 'asset' | 'original',
      id: assetMatch[2],
      rev,
      session: assetMatch[4],
    }
  }
  const proxy = proxyRoute.exec(url)
  if (proxy) {
    const rev = Number(proxy[2]), gen = Number(proxy[4])
    if (!Number.isSafeInteger(rev) || !Number.isSafeInteger(gen)) return null
    return { kind: 'proxy', id: proxy[1], rev, recipe: PROXY_RECIPE, session: proxy[3], gen }
  }
  const dupMatch = duplicateRoute.exec(url)
  if (dupMatch) {
    return {
      kind: 'duplicate',
      opId: dupMatch[1],
      session: dupMatch[2],
    }
  }
  return null
}

// Multi-range requests can fall back to a full response. BigInt avoids
// truncating a very large end offset or suffix into a different range.
export function rangeOf(header: string | null, size: number) {
  if (!header || header.includes(',') || !/^bytes=/i.test(header)) return null
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!m || (!m[1] && !m[2]) || !size) return false
  const last = BigInt(size - 1)
  const end = m[1] && m[2] ? BigInt(m[2]) : last
  const start = m[1] ? BigInt(m[1]) : BigInt(size) - BigInt(m[2])
  if (start > end || start > last) return false
  return { start: Number(start < 0n ? 0n : start), end: Number(end > last ? last : end) }
}

// A stable file ID alone does not detect an in-place overwrite.
export function matchesOriginal(st: BigIntStats, source: NonNullable<MediaGrant['source']>) {
  return st.isFile() && st.nlink >= 1n && String(st.dev) === source.dev && String(st.ino) === source.ino &&
    st.size === BigInt(source.size) && String(st.mtimeNs) === source.mtimeNs && String(st.ctimeNs) === source.ctimeNs
}

export async function serveMedia(
  request: Request,
  root: string,
  authorize: Authorize,
  authorizeDuplicate?: AuthorizeDuplicate,
): Promise<Response> {
  const headers = new Headers({
    'Access-Control-Allow-Origin': 'app://ui',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, X-Crow-Preview-Reason',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  const empty = (status: number) => new Response(null, { status, headers })

  const parsed = parseMediaRoute(request.url)
  if (
    request.method === 'OPTIONS' &&
    request.headers.get('Origin') === 'app://ui' &&
    request.headers.get('Access-Control-Request-Method') === 'GET' &&
    parsed
  ) {
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD')
    headers.set('Access-Control-Allow-Headers', 'Range')
    return empty(204)
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    headers.set('Allow', 'GET, HEAD')
    return empty(405)
  }
  if (!parsed) return empty(400)

  if (parsed.kind === 'duplicate') {
    if (!authorizeDuplicate) return empty(403)
    try {
      const result = await authorizeDuplicate(parsed)
      if (request.signal.aborted) return empty(408)
      if (result.current?.() === false) return empty(403)
      if (result.kind !== 'duplicate-preview' || result.opId !== parsed.opId) {
        return empty(403)
      }
      if (!result.ok) {
        if (result.reason === 'STALE') return empty(403)
        headers.set('X-Crow-Preview-Reason', result.reason)
        const status =
          result.reason === 'FILE_UNAVAILABLE'
            ? 404
            : result.reason === 'DECODE_FAILED'
              ? 422
              : 415
        return empty(status)
      }
      const bytes = result.bytes
      if (
        result.mime !== 'image/webp' ||
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength < 12 ||
        bytes.byteLength > 2 * 1024 * 1024 ||
        bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46 ||
        bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50 ||
        result.current?.() === false
      ) {
        return empty(403)
      }
      headers.set('Content-Type', 'image/webp')
      headers.set('Content-Length', String(bytes.byteLength))
      headers.set('Cache-Control', 'no-store')
      if (request.method === 'HEAD') return empty(200)
      return new Response(new Uint8Array(bytes), { status: 200, headers })
    } catch {
      return empty(403)
    }
  }

  let file: FileHandle | undefined
  let release: (() => void) | undefined
  try {
    const grant = await authorize(parsed)
    release = grant.release
    // Never send markup or unrestricted MIME types to Chromium, including
    // when a restored catalog has an invalid media label.
    if (parsed.kind === 'thumb'
      ? grant.mime !== 'image/webp'
      : !formatByMime(grant.mime)?.original) {
      return empty(403)
    }
    if (request.signal.aborted) return empty(408)
    const beforeOpen = grant.revalidate?.()
    if (beforeOpen) await beforeOpen
    if (grant.current?.() === false) return empty(403)

    // Strict ADR-12 permission separation: thumb grants never open originals and vice versa.
    if (parsed.kind === 'thumb') {
      if (grant.kind !== 'thumb' || !grant.rel.startsWith('.photocrow/thumbs/') || grant.recipe !== parsed.recipe ||
          (parsed.gen !== undefined && grant.gen !== parsed.gen)) {
        return empty(403)
      }
    } else if (parsed.kind === 'proxy') {
      const shard = createHash('sha256').update(parsed.id).digest('hex').slice(0, 2)
      if (grant.kind !== 'proxy' || grant.mime !== 'video/mp4' || !grant.source ||
          grant.gen !== parsed.gen || grant.recipe !== parsed.recipe ||
          grant.rel !== `.photocrow/proxies/${shard}/${parsed.id}-${parsed.rev}-${parsed.recipe}.mp4`) return empty(403)
    } else {
      if (grant.kind !== parsed.kind || /^\.photocrow(?:\/|$)/i.test(grant.rel)) {
        return empty(403)
      }
    }

    const path = safePath(root, grant.rel)
    file = await open(path, 'r')
    // Rechecking a ticket crosses IPC. Use a descriptor stamp taken after
    // that reply, even when another scan finished while we waited.
    let stat: BigIntStats
    for (;;) {
      stat = await file.stat({ bigint: true })
      const pending = grant.revalidate?.()
      if (!pending) break
      await pending
      if (request.signal.aborted) return empty(408)
    }
    // Thumbnails strictly require nlink === 1; published originals allow nlink >= 1
    // because DEBT-003 retains NTFS hardlinked staging entries until handle-based cleanup.
    const matches = grant.kind === 'thumb'
      ? stat.isFile() && stat.nlink === 1n && String(stat.dev) === grant.dev &&
        String(stat.ino) === grant.ino && stat.size === BigInt(grant.size)
      : matchesOriginal(stat, grant) && (grant.kind !== 'proxy' || stat.nlink === 1n)
    if (grant.current?.() === false || !matches || safePath(root, grant.rel) !== path) {
      return empty(403)
    }

    headers.set('Content-Type', grant.mime)
    headers.set('Accept-Ranges', 'bytes')
    if (parsed.kind === 'thumb') {
      headers.set('Cache-Control', 'private, max-age=3600')
    }
    const range = request.method === 'GET' ? rangeOf(request.headers.get('Range'), grant.size) : null
    if (range === false) {
      headers.set('Content-Range', 'bytes */' + grant.size)
      return empty(416)
    }
    const { start, end } = range ?? { start: 0, end: grant.size - 1 }
    const status = range ? 206 : 200
    if (range) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + grant.size)
    headers.set('Content-Length', String(end - start + 1))
    if (request.method === 'HEAD' || grant.size === 0) return empty(status)

    // Stream the same descriptor that passed the identity check. Both
    // cancellation paths (request abort and consumer cancel) close it.
    const stream = file.createReadStream({ start, end, autoClose: true, signal: request.signal })
    const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>
    const response = new Response(body, { status, headers })
    file = undefined
    return response
  } catch {
    return empty(403)
  } finally {
    release?.()
    await file?.close()
  }
}
