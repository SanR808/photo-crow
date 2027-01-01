import type { IncomingMessage } from 'node:http'
import { externalUrl, MAX_REMOTE_BYTES, requestMedia } from './download'

const formats = new Map([
  ['video/mp4', 'mp4'], ['video/quicktime', 'mov'], ['video/webm', 'webm'], ['image/gif', 'gif'],
])
const pageLimit = 2_000_000

function unavailable(): never { throw new Error('MEDIA_UNAVAILABLE') }

function nextLink(base: URL, value: string) {
  let href: string
  try { href = new URL(value, base).href } catch { return unavailable() }
  const next = externalUrl(href)
  if (base.protocol === 'https:' && next.protocol !== 'https:') throw new Error('ADDRESS_DENIED')
  return next
}

function xVariant(html: string, page: URL, postId: string) {
  // Static JSON only. Ignore quoted posts, replies and streaming playlists.
  const scripts = /<script\b[^<>]{0,2048}\btype=["']application\/json["'][^<>]{0,2048}>/gi
  let match
  while ((match = scripts.exec(html))) {
    const end = html.indexOf('</script>', scripts.lastIndex)
    if (end === -1) break
    const json = html.slice(scripts.lastIndex, end)
    scripts.lastIndex = end + 9
    const stack: unknown[] = []
    try { stack.push(JSON.parse(json)) } catch { continue }
    while (stack.length) {
      const node = stack.pop()
      if (!node || typeof node !== 'object') continue
      const tweet = node as Record<string, unknown>
      if (tweet.id_str === postId || tweet.rest_id === postId) {
        const legacy = (tweet.legacy ?? tweet) as { extended_entities?: { media?: unknown } }
        const media = legacy.extended_entities?.media
        if (!Array.isArray(media)) continue
        const files = media.filter(item => item?.type === 'video' || item?.type === 'animated_gif')
        const index = Number(page.pathname.match(/\/video\/(\d+)/)?.[1] ?? 1) - 1
        const variants = files[index]?.video_info?.variants
        if (!Array.isArray(variants)) continue
        let best: URL | undefined, rate = -1
        for (const item of variants) {
          if (item?.content_type !== 'video/mp4' || typeof item.url !== 'string') continue
          const link = externalUrl(item.url)
          if (link.protocol !== 'https:' || link.port || link.hostname !== 'video.twimg.com') continue
          const bitrate = Number.isSafeInteger(item.bitrate) ? item.bitrate : 0
          if (bitrate > rate) { best = link; rate = bitrate }
        }
        if (best) return best
      }
      for (const value of Object.values(tweet)) if (value && typeof value === 'object') stack.push(value)
    }
  }
}

// Parse only explicit, progressive media. Never execute page code, accept an
// iframe/player, follow a playlist, or forward any page-supplied headers.
function pageFile(html: string, page: URL) {
  const x = /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/i.test(page.hostname)
  if (x) {
    const id = page.pathname.match(/^\/(?:\w+|i\/web)\/status\/(\d+)(?:\/video\/\d+)?\/?$/)?.[1]
    if (page.protocol !== 'https:' || page.port || !id) return unavailable()
    const variant = xVariant(html, page, id)
    if (variant) return variant
  }
  for (const [tag, kind] of html.matchAll(/<(meta|video|source)\b[^<>]{1,8192}>/gi)) {
    const attrs = new Map<string, string>()
    for (const [, name, a, b, c] of tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g)) {
      attrs.set(name.toLowerCase(), a ?? b ?? c)
    }
    const meta = kind.toLowerCase() === 'meta'
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase()
    const raw = attrs.get(meta ? 'content' : 'src')
    if (!raw || (meta && !/^(og:video(?::(?:secure_)?url)?|twitter:player:stream|og:image)$/i.test(key))) continue
    if (kind.toLowerCase() === 'source' && !attrs.get('type')?.startsWith('video/') &&
        !/\.(mp4|mov|gif|webm)(?:[?#]|$)/i.test(raw)) continue
    if ((key === 'og:image' && !/\.gif(?:[?#]|$)/i.test(raw)) ||
        /^(blob:|data:)|\.(?:m3u8|mpd)(?:[?#]|$)/i.test(raw)) continue
    const link = nextLink(page, raw.replace(/&(?:amp|#38);/gi, '&'))
    if (x && (link.port || !['video.twimg.com', 'pbs.twimg.com'].includes(link.hostname))) continue
    return link
  }
  return unavailable()
}

async function readPage(response: IncomingMessage) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of response) {
    length += chunk.length
    if (length > pageLimit) throw new Error('DOWNLOAD_LIMIT')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const publicSource = (url: URL) => url.origin + url.pathname

export async function openMedia(raw: string, signal: AbortSignal, request = requestMedia) {
  let url = externalUrl(raw)
  let pageUrl: string | undefined
  let redirects = 0
  for (;;) {
    signal.throwIfAborted()
    const response = await request(url, signal, !pageUrl)
    // Prevent an unhandled stream error if cancellation races child startup.
    response.on('error', () => {})
    let assigned = false
    try {
      const { statusCode, headers } = response
      if (headers.location && [301,302,303,307,308].includes(statusCode ?? 0)) {
        if (++redirects > 4) throw new Error('REDIRECT_LIMIT')
        url = nextLink(url, headers.location)
        continue
      }
      if (statusCode !== 200 || (headers['content-encoding'] ?? 'identity') !== 'identity') return unavailable()
      const size = Number(headers['content-length'] ?? 0)
      const mime = headers['content-type']?.split(';')[0].trim().toLowerCase() ?? ''
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REMOTE_BYTES) throw new Error('DOWNLOAD_LIMIT')
      if (!pageUrl && mime === 'text/html') {
        pageUrl = publicSource(url)
        url = pageFile(await readPage(response), url)
        continue
      }
      const ext = formats.get(mime)
      if (!ext) return unavailable()
      assigned = true
      return { response, ext, mime, size, source: { url: publicSource(url), pageUrl } }
    } finally {
      if (!assigned) response.destroy()
    }
  }
}
