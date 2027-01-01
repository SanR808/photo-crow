import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstat, mkdtemp, open, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { basename, extname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ClipRequest } from '@photo-crow/shared-types'
import { safeName } from '../../../../packages/storage/src/path'

const blocked = new BlockList()
for (const subnet of [
  '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.31.196.0/24','192.52.193.0/24',
  '192.88.99.0/24','192.168.0.0/16','192.175.48.0/24','198.18.0.0/15','198.51.100.0/24',
  '203.0.113.0/24','224.0.0.0/4','240.0.0.0/4',
]) {
  const [base, bits] = subnet.split('/')
  blocked.addSubnet(base, Number(bits))
}
blocked.addSubnet('2001::', 23, 'ipv6')
blocked.addSubnet('2001:db8::', 32, 'ipv6')
blocked.addSubnet('2002::', 16, 'ipv6')
blocked.addSubnet('3fff::', 20, 'ipv6')

export function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !blocked.check(ip)
  return isIP(ip) === 6 && /^[23][0-9a-f]{3}:/i.test(ip) && !ip.includes('%') && !blocked.check(ip, 'ipv6')
}

const fail = (code = 'INVALID_REQUEST'): never => { throw new Error(code) }
export function externalUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^https?:\/\//i.test(raw) || /[\s\\\p{Cc}]/u.test(raw)) {
    return fail()
  }
  let url: URL
  try { url = new URL(raw) } catch { return fail() }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (url.username || url.password || url.href.length > 4096 || !host ||
      (isIP(host) ? !publicAddress(host) : !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home|lan|arpa|onion)$/i.test(host))) {
    return fail('ADDRESS_DENIED')
  }
  return url
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/
export function validateClip(input: ClipRequest): ClipRequest {
  const ids = (v?: string[]) => {
    if (v === undefined) return []
    if (!Array.isArray(v) || v.length > 100 || v.some(id => typeof id !== 'string' || !uuid.test(id))) return fail()
    return [...new Set(v)].sort()
  }
  const text = (s: unknown) => {
    if (s === undefined) return ''
    if (typeof s !== 'string' || s.length > 256 || /[\p{Cc}]/u.test(s)) return fail()
    return s.trim()
  }
  if (!input || [input.vaultId, input.sessionId, input.opId].some(id => typeof id !== 'string' || !uuid.test(id))) return fail()
  return {
    vaultId: input.vaultId, sessionId: input.sessionId, opId: input.opId,
    url: externalUrl(input.url).href,
    pageUrl: input.pageUrl ? externalUrl(input.pageUrl).href : undefined,
    author: text(input.author), title: text(input.title),
    folderIds: ids(input.folderIds), tagIds: ids(input.tagIds),
  }
}

export function clipFingerprint({ sessionId: _session, opId: _op, ...intent }: ClipRequest) {
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex')
}

async function addresses(host: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (isIP(host)) return [{ address: host, family: isIP(host) }]
  // The OS resolver need not finish before the cancelled job releases its slot.
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
  signal.addEventListener('abort', abort, { once: true })
  try { return await Promise.race([lookup(host, { all: true }), cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

// Resolve once per hop. Pin the socket to that literal address while keeping TLS
// certificate verification and Host bound to the original URL.
export async function requestMedia(url: URL, signal: AbortSignal, allowPage = false) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const records = await addresses(host, signal)
  signal.throwIfAborted()
  if (!records.length || records.some(r => !publicAddress(r.address))) return fail('ADDRESS_DENIED')
  const { address, family } = records.find(r => r.family === 4) ?? records[0]
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = get(url, {
      family, agent: false, signal, maxHeaderSize: 16384,
      lookup: (_name, _options, callback) => callback(null, address, family),
      headers: { Accept: allowPage ? 'video/*,image/gif,text/html' : 'image/*,video/*', 'Accept-Encoding': 'identity' },
    }, response => {
      const remote = response.socket.remoteAddress ?? ''
      const expected = new BlockList()
      expected.addAddress(address, family === 4 ? 'ipv4' : 'ipv6')
      if (!publicAddress(remote) || !expected.check(remote, family === 4 ? 'ipv4' : 'ipv6')) {
        response.destroy()
        reject(new Error('ADDRESS_DENIED'))
      } else resolve(response)
    })
    req.once('error', reject)
    req.setTimeout(15_000, () => req.destroy(new Error('DOWNLOAD_TIMEOUT')))
  })
}

const types = new Map([
  ['image/jpeg','jpg'], ['image/png','png'], ['image/gif','gif'], ['image/webp','webp'],
  ['image/avif','avif'], ['image/tiff','tif'], ['image/svg+xml','svg'],
  ['video/mp4','mp4'], ['video/webm','webm'], ['video/quicktime','mov'],
])
export const MAX_REMOTE_BYTES = 500_000_000

export function isTumblrMediaCandidate(url: URL): boolean {
  return /(?:^|\.)media\.tumblr\.com$/i.test(url.hostname) && /\.(?:pnj|gifv)$/i.test(url.pathname)
}

export function detectMagicExtension(head: Buffer): string | undefined {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg'
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
      head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return 'png'
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (head.length >= 6 && (head.toString('latin1', 0, 6) === 'GIF87a' || head.toString('latin1', 0, 6) === 'GIF89a')) return 'gif'
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'webm'
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp' &&
      /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(head.toString('latin1', 8, 12))) return 'mp4'
  return undefined
}

export async function withDownload<T>(
  rawUrl: string, temp: string, signal: AbortSignal, consume: (path: string) => Promise<T>,
  request = requestMedia, maxBytes = MAX_REMOTE_BYTES,
): Promise<T> {
  let url = externalUrl(rawUrl)
  for (let hop = 0; ; hop++) {
    const response = await request(url, signal)
    const status = response.statusCode
    const location = response.headers.location
    if (location && [301, 302, 303, 307, 308].includes(status ?? 0)) {
      response.destroy()
      if (hop >= 4) return fail('REDIRECT_LIMIT')
      const next = externalUrl(new URL(location, url).href)
      if (url.protocol === 'https:' && next.protocol !== 'https:') return fail('ADDRESS_DENIED')
      url = next
      continue
    }
    const mime = response.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? ''
    const tumblrCandidate = isTumblrMediaCandidate(url)
    const extension = types.get(mime) ?? (tumblrCandidate ? 'bin' : undefined)
    const size = Number(response.headers['content-length'] ?? 0)
    if (status !== 200 || !extension || (response.headers['content-encoding'] ?? 'identity') !== 'identity' ||
        !Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
      response.destroy()
      return fail(size > maxBytes ? 'DOWNLOAD_LIMIT' : 'DOWNLOAD_FAILED')
    }
    let dir: string | undefined
    let path: string | undefined
    let identity: { dev: bigint; ino: bigint } | undefined
    try {
      // No Content-Disposition, URL query, cookies, or user-provided headers.
      const segment = url.pathname.split('/').at(-1) ?? ''
      let decoded: string
      try { decoded = decodeURIComponent(segment) }
      catch { decoded = segment } // A literal % or invalid UTF-8 need not invalidate the media.
      const leaf = basename(decoded)
      const stem = basename(leaf, extname(leaf)) || 'Photo Crow'
      dir = await mkdtemp(join(await realpath(temp), 'crow-web-'))
      path = join(dir, safeName(stem + '.' + extension))
      const file = await open(path, 'wx', 0o600)
      let total = 0
      const headChunks: Buffer[] = []
      let headLen = 0
      try {
        identity = await file.stat({ bigint: true })
        const limit = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            total += chunk.length
            if (total > maxBytes) return done(new Error('DOWNLOAD_LIMIT'))
            if (headLen < 16) {
              const take = chunk.subarray(0, 16 - headLen)
              headChunks.push(Buffer.from(take))
              headLen += take.length
            }
            done(null, chunk)
          },
        })
        await pipeline(response, limit, file.createWriteStream(), { signal })
      } finally {
        await file.close()
      }
      if (!total || (size && total !== size)) return fail('DOWNLOAD_FAILED')
      if (tumblrCandidate) {
        const magicExt = detectMagicExtension(Buffer.concat(headChunks, headLen))
        if (!magicExt) return fail('DOWNLOAD_FAILED')
        if (magicExt !== extension) {
          const finalPath = join(dir, safeName(stem + '.' + magicExt))
          await rename(path, finalPath)
          path = finalPath
        }
      }
      signal.throwIfAborted()
      return await consume(path)
    } finally {
      response.destroy()
      if (identity && path && dir) {
        const stat = await lstat(path, { bigint: true }).catch(() => undefined)
        if (stat?.isFile() && stat.dev === identity.dev && stat.ino === identity.ino && stat.nlink === 1n &&
            await realpath(dir).catch(() => '') === dir) await unlink(path).catch(() => {})
      }
      if (dir) await rmdir(dir).catch(() => {})
    }
  }
}
