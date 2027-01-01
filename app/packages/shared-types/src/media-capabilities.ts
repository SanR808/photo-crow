import type { MediaKind } from './query-model'

// Container names are canonical probe results, never extensions supplied by a user.
// Profiles describe decoder expectations. Only a loaded image/frame proves playback.
const raster = { thumbnail: true, original: true, proxy: false, external: false, animated: false }
const preview = { ...raster, original: false }
const video = { thumbnail: false, original: true, proxy: true, external: true, animated: false }

export const MEDIA_FORMATS = {
  jpg:  { ...raster, mime: 'image/jpeg', aliases: ['jpeg', 'jfif'] },
  png:  { ...raster, mime: 'image/png' },
  webp: { ...raster, mime: 'image/webp', animated: true },
  gif:  { ...raster, mime: 'image/gif', animated: true },
  avif: { ...raster, mime: 'image/avif' },
  tiff: { ...preview, mime: 'image/tiff', aliases: ['tif'] },
  svg:  { ...preview, mime: 'image/svg+xml' },
  mp4:  { ...video, mime: 'video/mp4', profiles: {
    'h264-420-8-aac': 'baseline', 'h264-10bit': 'fallback', 'h264-444': 'fallback', hevc: 'fallback',
  } },
  webm: { ...video, mime: 'video/webm', profiles: {
    'vp8-opus': 'baseline', 'vp9-opus': 'baseline', av1: 'runtime',
  } },
  mov:  { ...video, mime: 'video/quicktime', profiles: {
    'h264-420-8-aac': 'runtime', hevc: 'fallback', prores: 'fallback',
  } },
} as const

export type MediaContainer = keyof typeof MEDIA_FORMATS
type Format = (typeof MEDIA_FORMATS)[MediaContainer]
const containers = Object.keys(MEDIA_FORMATS) as MediaContainer[]
const candidates = new Set<string>(containers)
const byMime = new Map<string, Format>()
for (const container of containers) {
  const format = MEDIA_FORMATS[container]
  byMime.set(format.mime, format)
  if ('aliases' in format) for (const alias of format.aliases) candidates.add(alias)
}

export function candidateExtension(extension: string) {
  return candidates.has(extension.toLowerCase())
}

export function formatByMime(mime: string) {
  return byMime.get(mime)
}

export function mediaFormat(kind: unknown, mime: unknown, container: unknown) {
  if (typeof container !== 'string' || !Object.hasOwn(MEDIA_FORMATS, container)) return
  const format = MEDIA_FORMATS[container as MediaContainer]
  if (format.mime !== mime) return
  if ('profiles' in format) return kind === 'video' ? format : undefined
  if (kind === 'image' || (kind === 'animation' && format.animated)) return format
}

// The OS chooses a handler by the real suffix. MOV named .mp4 is allowed,
// a video named .png and an image named .mp4 are both refused.
export function canOpenExternal(mime: string, suffix: string): boolean {
  if (!byMime.get(mime)?.external || !suffix.startsWith('.')) return false
  const ext = suffix.slice(1).toLowerCase()
  return Object.hasOwn(MEDIA_FORMATS, ext) && MEDIA_FORMATS[ext as MediaContainer].external
}

export type ProxyKey = {
  vaultId: string
  sessionId: string
  assetId: string
  contentRev: number
  generation: number
  algorithmVersion: string
}

export const PROXY_RECIPE = 'avc-aac-1'
export type VideoProxyRequest = {
  assetId: string
  contentRev: number
  action: 'status' | 'start' | 'cancel' | 'retry'
  generation?: number
}
export type VideoProxyStatus = ProxyObservation & {
  progress: number
  bytes: number
  error?: 'encoder' | 'source' | 'encode' | 'cache'
}

// The provider checks the local file before reporting ready.
// This status contains neither a path nor authority to serve the derivative.
export type ProxyObservation = ProxyKey & { state: 'absent' | 'building' | 'ready' | 'failed' }

export function proxyStatus(eligible: boolean, expected?: ProxyKey, observed?: ProxyObservation) {
  if (!eligible) return 'not-applicable'
  if (!expected) return 'disabled'
  if (!observed || observed.assetId !== expected.assetId || observed.contentRev !== expected.contentRev ||
      observed.vaultId !== expected.vaultId || observed.sessionId !== expected.sessionId ||
      observed.generation !== expected.generation || observed.algorithmVersion !== expected.algorithmVersion) return 'absent'
  return observed.state
}

export type DecodeStatus = 'loading' | 'ready' | 'failed' | 'unavailable'

export function mediaCapabilities(
  item: { mediaKind: MediaKind; mimeType: string; ext: string; relPath: string },
  codecProfile?: string,
) {
  const format = mediaFormat(item.mediaKind, item.mimeType, item.ext)
  const profiles: Readonly<Record<string, 'baseline' | 'runtime' | 'fallback'>> | undefined =
    format && 'profiles' in format ? format.profiles : undefined
  const suffix = /\.[^./\\]+$/.exec(item.relPath)?.[0] ?? ''
  return {
    thumbnail: !!format?.thumbnail,
    original: !!format?.original,
    external: !!format?.external && canOpenExternal(item.mimeType, suffix),
    proxy: proxyStatus(!!format?.proxy),
    playback: profiles && codecProfile && Object.hasOwn(profiles, codecProfile)
      ? profiles[codecProfile] : profiles ? 'runtime' : undefined,
  } as const
}
