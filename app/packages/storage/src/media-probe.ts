import { MEDIA_FORMATS as formats, candidateExtension, mediaFormat } from '@photo-crow/shared-types'
import { extname } from 'node:path'
import { open } from 'node:fs/promises'
import sharp, { type Metadata } from 'sharp'
import { type EmbeddedMetadata, extractEmbeddedMetadata } from './embedded-meta'

sharp.cache(false)

export const MAX_INPUT_PIXELS = 134_217_728
const MAX_IMAGE_BYTES = 256 * 1024 * 1024
const MAX_SVG_BYTES = 2 * 1024 * 1024
const MAX_DECODE_BYTES = 512 * 1024 * 1024

export type ProbedImage = {
  mediaKind: 'image' | 'animation' | 'video'
  mimeType: (typeof formats)[keyof typeof formats]['mime']
  ext: keyof typeof formats
  width: number | null
  height: number | null
  exifOrientation: number | null
  iccWarning: string | null
  embeddedMeta?: EmbeddedMetadata
}

export function isProbeFormat(kind: unknown, mime: unknown, ext: unknown): boolean {
  return mediaFormat(kind, mime, ext) !== undefined
}

export function isCandidateImageExt(fileName: string): boolean {
  return candidateExtension(extname(fileName).slice(1))
}

function video(ext: 'mp4' | 'mov' | 'webm'): ProbedImage {
  return { ext, mimeType: formats[ext].mime, mediaKind: 'video', width: null, height: null, exifOrientation: null, iccWarning: null }
}

// Only a consistency check at delivery. Import also verifies the video track.
export function videoContainer(head: Buffer): 'mp4' | 'mov' | 'webm' | undefined {
  if (head.length >= 4 && head.readUInt32BE() === 0x1a45dfa3) return 'webm'
  const brand = head.toString('latin1', 8, 12)
  if (head.toString('latin1', 4, 8) === 'ftyp' && /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |qt  )$/.test(brand)) {
    return brand === 'qt  ' ? 'mov' : 'mp4'
  }
}

// The staging filename has no extension. Identify containers before calling
// sharp and keep large video files off the image decoding path.
async function readInput(path: string): Promise<ProbedImage | Buffer> {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw probeError('UNSUPPORTED_FORMAT', 'Expected a regular media file')
    const { size } = stat
    const readAt = async (offset: number, length: number) => {
      const buf = Buffer.allocUnsafe(length)
      let pos = 0
      while (pos < length) {
        const { bytesRead } = await file.read(buf, pos, length - pos, offset + pos)
        if (!bytesRead) throw probeError('CORRUPT_IMAGE', 'Unexpected end of media')
        pos += bytesRead
      }
      return buf
    }
    const head = await readAt(0, Math.min(32, size))
    const container = videoContainer(head)
    if (container === 'webm') {
      const header = await readAt(0, Math.min(size, 256 * 1024))
      if (header.subarray(0, 4096).includes('webm') && /V_(?:VP8|VP9|AV1)/.test(header.toString('latin1'))) {
        return video('webm')
      }
      throw probeError('UNSUPPORTED_FORMAT', 'Expected a WebM video track')
    }
    if (container) {
      // Skip mdat by declared length. The movie header can follow the payload.
      let hasMedia = false
      let hasVideo = false
      for (let pos = 0, n = 0; pos + 8 <= size && n < 512; n++) {
        const box = await readAt(pos, Math.min(16, size - pos))
        const name = box.toString('latin1', 4, 8)
        let len = box.readUInt32BE() || size - pos
        if (len === 1) {
          if (box.length < 16) break
          len = Number(box.readBigUInt64BE(8))
          if (len < 16) break
        }
        if (len < 8 || !Number.isSafeInteger(len) || len > size - pos) break
        if (name === 'mdat' && len > 8) hasMedia = true
        if (name === 'moov' && !hasVideo) {
          const moov = await readAt(pos, Math.min(len, 4 * 1024 * 1024))
          hasVideo = /hdlr[\s\S]{8}vide/.test(moov.toString('latin1'))
          if (!hasVideo) break
        }
        if (hasMedia && hasVideo) return video(container)
        pos += len
      }
      throw probeError('UNSUPPORTED_FORMAT', 'Expected a movie header and video track')
    }
    if (size > MAX_IMAGE_BYTES) throw probeError('IMAGE_TOO_LARGE', 'Image exceeds byte budget')
    if (size > MAX_SVG_BYTES && head.toString('utf8').trimStart().startsWith('<')) {
      throw probeError('IMAGE_TOO_LARGE', 'SVG exceeds byte budget')
    }
    return await readAt(0, size)
  } finally {
    await file.close()
  }
}

// Only the drawing subset, never arbitrary XML, CSS, references or compressed
// SVG. Both probe and thumbnail rendering validate the exact buffer they decode.
const svgElements = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line'])
const svgAttributes = new Set((
  'xmlns id width height viewBox preserveAspectRatio x y x1 x2 y1 y2 rx ry r cx cy points d transform ' +
  'fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin ' +
  'stroke-dasharray stroke-dashoffset stroke-miterlimit opacity'
).split(' '))

function checkDrawing(input: Buffer): void {
  const fail = () => probeError('UNSUPPORTED_FORMAT', 'Only static SVG shapes without references are allowed')
  if (input.length > MAX_SVG_BYTES) throw fail()
  const xml = input.toString('utf8').trim().replace(/^<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>\s*/i, '')
  if (!/^<svg(?:\s|>)/.test(xml) || /[&!?\\\0]/.test(xml)) throw fail()
  const tags = /<\/?([a-z]{1,8})(?=[\s/>])([^<>]*?)\/?>\s*/gy
  const attrs = /\s+([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy
  let pos = 0
  let count = 0
  while (pos < xml.length) {
    const tag = tags.exec(xml)
    if (!tag || !svgElements.has(tag[1]) || ++count > 20000) throw fail()
    const rest = tag[2].trimEnd()
    attrs.lastIndex = 0
    while (attrs.lastIndex < rest.length) {
      const attr = attrs.exec(rest)
      if (!attr || !svgAttributes.has(attr[1])) throw fail()
      const value = attr[2] ?? attr[3]
      if (attr[1] === 'xmlns' ? value !== 'http://www.w3.org/2000/svg' :
          /url|[^a-zA-Z0-9_#.,%+\s()-]/i.test(value)) throw fail()
    }
    pos = tags.lastIndex
  }
}

export function imageFormat(input: Buffer): Exclude<ProbedImage['ext'], 'mp4' | 'mov' | 'webm'> {
  const prefix = input.toString('latin1', 0, 12)
  if (prefix.startsWith('\xff\xd8\xff')) return 'jpg'
  if (prefix.startsWith('\x89PNG\r\n\x1a\n')) return 'png'
  if (prefix.startsWith('RIFF') && prefix.endsWith('WEBP')) return 'webp'
  if (/^GIF8[79]a/.test(prefix)) return 'gif'
  if (/^(?:II\x2a\0|MM\0\x2a)/.test(prefix)) return 'tiff'
  if (prefix.slice(4) === 'ftypavif') return 'avif'
  if (input.toString('utf8', 0, 128).trimStart().startsWith('<')) {
    checkDrawing(input)
    return 'svg'
  }
  throw probeError('CORRUPT_IMAGE', 'Unrecognized media header')
}

function probeError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code })
}

function isPixelLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /exceeds pixel limit|pixel limit/i.test(msg)
}

export function isIccError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /icc|lcms|colou?r profile|invalid embedded profile/i.test(msg)
}

function positiveIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

const bytesPerChannel = {
  char: 1, uchar: 1, short: 2, ushort: 2, float: 4, int: 4, uint: 4, double: 8, complex: 8, dpcomplex: 16,
}

// Probe and both thumbnail sizes run in the same data process. Limit their
// combined estimated decoded canvases, separately from compressed buffers.
let reserved = 0
const waiting: Array<{ bytes: number; start: () => void }> = []

export async function withDecodeBudget<T>(bytes: number, run: () => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_DECODE_BYTES) {
    throw probeError('IMAGE_TOO_LARGE', 'Media exceeds decoding budget')
  }
  if (waiting.length || reserved + bytes > MAX_DECODE_BYTES) {
    await new Promise<void>(start => waiting.push({ bytes, start }))
  } else {
    reserved += bytes
  }
  try {
    return await run()
  } finally {
    reserved -= bytes
    while (waiting.length && reserved + waiting[0].bytes <= MAX_DECODE_BYTES) {
      const next = waiting.shift()!
      reserved += next.bytes
      next.start()
    }
  }
}

export async function checkedImageMetadata(input: Buffer) {
  const ext = imageFormat(input)
  let meta: Metadata
  try {
    meta = await sharp(input, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS }).metadata()
  } catch (error) {
    if (isPixelLimitError(error)) {
      throw probeError('IMAGE_TOO_LARGE', 'Image exceeds pixel budget', error)
    }
    throw probeError('CORRUPT_IMAGE', 'Failed to read image metadata', error)
  }

  const expected = ext === 'jpg' ? 'jpeg' : ext === 'avif' ? 'heif' : ext
  if (meta.format !== expected || (ext === 'avif' && meta.compression !== 'av1')) {
    throw probeError('UNSUPPORTED_FORMAT', 'Container and image format differ')
  }
  const frames = meta.pages ?? 1
  const animated = formats[ext].animated && frames > 1
  const pixels = meta.width * meta.height
  // For animations budget at least one RGBA canvas for every frame. TIFF
  // thumbnails use the first page and never request an all-pages decode.
  const decodedPixels = animated ? pixels * frames : pixels
  const bytesPerPixel = Math.max(4, meta.channels * bytesPerChannel[meta.depth])
  if (frames > 2000 || decodedPixels > MAX_INPUT_PIXELS) {
    throw probeError('IMAGE_TOO_LARGE', 'Media exceeds decoding budget')
  }
  // keepIccProfile can copy an invalid profile verbatim. Detect malformed
  // headers before asking the colour engine to process the profile.
  const icc = meta.icc
  const invalidIcc = !!icc && (icc.length < 132 || icc.readUInt32BE() !== icc.length ||
    icc.toString('latin1', 36, 40) !== 'acsp')
  return { ext, meta, animated, invalidIcc, decodedBytes: decodedPixels * bytesPerPixel }
}

export async function probeImage(absPath: string): Promise<ProbedImage> {
  const input = await readInput(absPath)
  if (!Buffer.isBuffer(input)) return input
  return probeImageBuffer(input)
}

export async function probeImageBuffer(input: Buffer): Promise<ProbedImage> {
  const { ext, meta, animated, invalidIcc, decodedBytes } = await checkedImageMetadata(input)

  let fallback = invalidIcc
  await withDecodeBudget(decodedBytes, async () => {
    const decode = () => sharp(input, {
      animated, ignoreIcc: fallback, failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS,
    }).resize(1, 1, { fit: 'fill' }).raw().toBuffer()
    try {
      await decode().catch(error => {
        if (fallback || !isIccError(error)) throw error
        fallback = true
        return decode()
      })
    } catch (error) {
      if (isPixelLimitError(error)) {
        throw probeError('IMAGE_TOO_LARGE', 'Image exceeds pixel budget', error)
      }
      throw probeError('CORRUPT_IMAGE', 'Failed to decode image payload', error)
    }
  })

  const embeddedMeta = extractEmbeddedMetadata(ext, input, meta)

  return {
    mediaKind: animated ? 'animation' : 'image',
    mimeType: formats[ext].mime,
    ext,
    ...orientedDimensions(meta),
    iccWarning: fallback ? 'Invalid ICC profile, using sRGB' : null,
    ...(embeddedMeta ? { embeddedMeta } : {}),
  }
}

export function orientedDimensions(meta: Pick<Metadata, 'width' | 'height' | 'orientation'> & Partial<Pick<Metadata, 'autoOrient'>>) {
  const exifOrientation =
    typeof meta.orientation === 'number' &&
    Number.isInteger(meta.orientation) &&
    meta.orientation >= 1 &&
    meta.orientation <= 8
      ? meta.orientation
      : null

  let rawWidth = meta.autoOrient?.width
  let rawHeight = meta.autoOrient?.height
  if (typeof rawWidth !== 'number' || typeof rawHeight !== 'number') {
    const swapped = exifOrientation !== null && exifOrientation >= 5 && exifOrientation <= 8
    rawWidth = swapped ? meta.height : meta.width
    rawHeight = swapped ? meta.width : meta.height
  }

  return {
    width: positiveIntOrNull(rawWidth),
    height: positiveIntOrNull(rawHeight),
    exifOrientation,
  }
}

