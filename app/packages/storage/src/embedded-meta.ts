import { inflateSync } from 'node:zlib'
import type { Metadata } from 'sharp'
import { normalizeTagName } from './fts'

export type EmbeddedMetadata = {
  title?: string
  author?: string
  notes?: string
  rating?: number
  tags?: string[]
}

const MAX_TITLE_LEN = 500
const MAX_AUTHOR_LEN = 300
const MAX_NOTES_LEN = 50_000
const MAX_TAG_LEN = 100
const MAX_TAGS = 100
const MAX_RAW_TAGS = 256
const MAX_EXIF_BYTES = 512 * 1024
const MAX_XMP_BYTES = 512 * 1024
const MAX_IPTC_BYTES = 256 * 1024
const MAX_PNG_INFLATE_BYTES = 128 * 1024
const MAX_PNG_CHUNKS = 512
const MAX_IFD_ENTRIES = 256
const MAX_IPTC_DATASETS = 1024

const EMBEDDED_EXTS = new Set(['jpg', 'png', 'webp', 'avif'])
const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

type PartialMeta = {
  title?: string
  author?: string
  notes?: string
  rating?: number
  tags: string[]
}

function emptyMeta(): PartialMeta {
  return { tags: [] }
}

function cleanSingleLine(raw: string | undefined, maxLen: number): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    .replace(/\0+/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .normalize('NFC')
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() || undefined : cleaned
}

function cleanMultiLine(raw: string | undefined, maxLen: number): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    .replace(/\0+/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .normalize('NFC')
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() || undefined : cleaned
}

function parseDirectRating(raw: number | string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(num)) return undefined
  const rounded = Math.round(num)
  if (rounded < 1 || rounded > 5) return undefined
  return rounded
}

function parseRatingPercent(raw: number | string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(num) || num <= 0 || num > 100) return undefined
  if (num <= 12) return 1
  if (num <= 37) return 2
  if (num <= 62) return 3
  if (num <= 87) return 4
  return 5
}

function decodeUtf8OrLatin1(buf: Buffer, preferUtf8 = false): string {
  if (preferUtf8) return buf.toString('utf8')
  try {
    return utf8Fatal.decode(buf)
  } catch {
    return buf.toString('latin1')
  }
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/g, (match, named, dec, hex) => {
    if (named === 'amp') return '&'
    if (named === 'lt') return '<'
    if (named === 'gt') return '>'
    if (named === 'quot') return '"'
    if (named === 'apos') return "'"
    const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16)
    if (!Number.isFinite(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      return match
    }
    try {
      return String.fromCodePoint(code)
    } catch {
      return match
    }
  })
}

function splitKeywords(raw: string, maxItems = MAX_RAW_TAGS): string[] {
  const out: string[] = []
  if (maxItems <= 0) return out
  let start = 0
  for (let i = 0; i <= raw.length; i++) {
    if (i === raw.length || raw[i] === ',' || raw[i] === ';') {
      if (i > start) {
        const part = raw.slice(start, i).trim()
        if (part) {
          out.push(part)
          if (out.length >= maxItems) break
        }
      }
      start = i + 1
    }
  }
  return out
}

function extractRdfItems(block: string): Array<{ lang?: string; text: string }> {
  const items: Array<{ lang?: string; text: string }> = []
  const liRe = /<rdf:li\b([^>]*)>([\s\S]*?)<\/rdf:li>/gi
  let m: RegExpExecArray | null
  while ((m = liRe.exec(block)) !== null && items.length < MAX_TAGS * 2) {
    const attrs = m[1] ?? ''
    const langMatch = /\bxml:lang\s*=\s*["']([^"']+)["']/i.exec(attrs)
    const text = decodeXmlEntities(m[2].replace(/<[^>]+>/g, ''))
    items.push({ lang: langMatch?.[1]?.toLowerCase(), text })
  }
  return items
}

function pickPreferredRdfText(block: string): string | undefined {
  const items = extractRdfItems(block)
  if (items.length > 0) {
    const xDefault = items.find(item => item.lang === 'x-default' && item.text.trim())
    return (xDefault ?? items.find(item => item.text.trim()))?.text
  }
  const plain = decodeXmlEntities(block.replace(/<[^>]+>/g, '')).trim()
  return plain || undefined
}

export function parseXmpBuffer(raw: Buffer | string | undefined): PartialMeta {
  const out = emptyMeta()
  if (!raw) return out
  try {
    const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
    if (buf.length === 0 || buf.length > MAX_XMP_BYTES) return out
    const xml = buf.toString('utf8').replace(/<!--[\s\S]*?-->/g, '')

    const titleEl = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(xml)
    if (titleEl) {
      out.title = cleanSingleLine(pickPreferredRdfText(titleEl[1]), MAX_TITLE_LEN)
    } else {
      const titleAttr = /\bdc:title\s*=\s*["']([^"']+)["']/i.exec(xml)
      if (titleAttr) out.title = cleanSingleLine(decodeXmlEntities(titleAttr[1]), MAX_TITLE_LEN)
    }

    const creatorEl = /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(xml)
    if (creatorEl) {
      const items = extractRdfItems(creatorEl[1]).map(i => i.text.trim()).filter(Boolean)
      const joined = items.length > 0 ? items.join(', ') : decodeXmlEntities(creatorEl[1].replace(/<[^>]+>/g, ''))
      out.author = cleanSingleLine(joined, MAX_AUTHOR_LEN)
    } else {
      const creatorAttr = /\bdc:creator\s*=\s*["']([^"']+)["']/i.exec(xml)
      if (creatorAttr) out.author = cleanSingleLine(decodeXmlEntities(creatorAttr[1]), MAX_AUTHOR_LEN)
    }

    const descEl = /<dc:description\b[^>]*>([\s\S]*?)<\/dc:description>/i.exec(xml)
    if (descEl) {
      out.notes = cleanMultiLine(pickPreferredRdfText(descEl[1]), MAX_NOTES_LEN)
    } else {
      const descAttr = /\bdc:description\s*=\s*["']([^"']+)["']/i.exec(xml)
      if (descAttr) out.notes = cleanMultiLine(decodeXmlEntities(descAttr[1]), MAX_NOTES_LEN)
    }

    const subjectEl = /<dc:subject\b[^>]*>([\s\S]*?)<\/dc:subject>/i.exec(xml)
    if (subjectEl) {
      const items = extractRdfItems(subjectEl[1])
      for (const item of items) {
        if (out.tags.length >= MAX_RAW_TAGS) break
        const cleaned = cleanSingleLine(item.text, MAX_TAG_LEN)
        if (cleaned) out.tags.push(cleaned)
      }
    }

    const ratingAttr = /\b(?:xmp|xap):Rating\s*=\s*["']([^"']+)["']/i.exec(xml)
    const ratingEl = /<(?:xmp|xap):Rating\b[^>]*>([^<]+)<\/(?:xmp|xap):Rating>/i.exec(xml)
    out.rating = parseDirectRating(ratingAttr?.[1] ?? ratingEl?.[1])
    if (out.rating === undefined) {
      const pctAttr = /\b(?:MicrosoftPhoto:Rating|RatingPercent)\s*=\s*["']([^"']+)["']/i.exec(xml)
      const pctEl = /<(?:MicrosoftPhoto:Rating|xmp:RatingPercent)\b[^>]*>([^<]+)<\/(?:MicrosoftPhoto:Rating|xmp:RatingPercent)>/i.exec(xml)
      out.rating = parseRatingPercent(pctAttr?.[1] ?? pctEl?.[1])
    }
  } catch {
    // Ignore malformed XMP.
  }
  return out
}

function decodeUtf16(bytes: Buffer, littleEndian: boolean): string {
  const usable = bytes.length - (bytes.length % 2)
  if (usable <= 0) return ''
  let slice = bytes.subarray(0, usable)
  if (!littleEndian) {
    const swapped = Buffer.allocUnsafe(usable)
    for (let i = 0; i < usable; i += 2) {
      swapped[i] = slice[i + 1]
      swapped[i + 1] = slice[i]
    }
    slice = swapped
  }
  return slice.toString('utf16le').replace(/\0+$/g, '')
}

function decodeUserComment(bytes: Buffer, littleEndian: boolean): string | undefined {
  if (bytes.length <= 8) return undefined
  const prefix = bytes.subarray(0, 8)
  const payload = bytes.subarray(8)
  const tag = prefix.toString('latin1')
  if (tag.startsWith('ASCII')) {
    return cleanMultiLine(decodeUtf8OrLatin1(payload), MAX_NOTES_LEN)
  }
  if (tag.startsWith('UNICODE')) {
    let le = littleEndian
    let body = payload
    if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) {
      le = true
      body = body.subarray(2)
    } else if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) {
      le = false
      body = body.subarray(2)
    }
    return cleanMultiLine(decodeUtf16(body, le), MAX_NOTES_LEN)
  }
  if (prefix.every(b => b === 0)) {
    return cleanMultiLine(decodeUtf8OrLatin1(payload), MAX_NOTES_LEN)
  }
  return undefined
}

const TIFF_TYPE_SIZE: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
}

export function parseExifBuffer(buf: Buffer | undefined): PartialMeta {
  const out = emptyMeta()
  if (!buf || buf.length < 14 || buf.length > MAX_EXIF_BYTES) return out
  try {
    let base = 0
    if (buf.subarray(0, 6).toString('latin1') === 'Exif\0\0') {
      base = 6
    }
    if (base + 8 > buf.length) return out
    const order = buf.toString('latin1', base, base + 2)
    if (order !== 'II' && order !== 'MM') return out
    const le = order === 'II'
    const u16 = (off: number) => (off < 0 || off + 2 > buf.length ? -1 : le ? buf.readUInt16LE(off) : buf.readUInt16BE(off))
    const u32 = (off: number) => (off < 0 || off + 4 > buf.length ? -1 : le ? buf.readUInt32LE(off) : buf.readUInt32BE(off))
    if (u16(base + 2) !== 0x002a) return out
    const ifd0Rel = u32(base + 4)
    if (ifd0Rel < 8) return out

    const readEntryBytes = (type: number, count: number, valueOff: number): Buffer | null => {
      const unit = TIFF_TYPE_SIZE[type]
      if (!unit || count <= 0 || count > 131_072) return null
      const total = unit * count
      if (total <= 4) {
        if (valueOff + total > buf.length) return null
        return buf.subarray(valueOff, valueOff + total)
      }
      const rel = u32(valueOff)
      if (rel < 0 || base + rel + total > buf.length) return null
      return buf.subarray(base + rel, base + rel + total)
    }

    const readEntryUInt = (type: number, count: number, valueOff: number): number | undefined => {
      if (count < 1) return undefined
      if (type === 3) {
        const v = u16(valueOff)
        return v >= 0 ? v : undefined
      }
      if (type === 4) {
        const v = u32(valueOff)
        return v >= 0 ? v : undefined
      }
      return undefined
    }

    let exifIfdRel = -1
    let ratingPercent: number | undefined
    const parseIfd = (ifdRel: number, isExifSub: boolean) => {
      const ifdOff = base + ifdRel
      const count = u16(ifdOff)
      if (count <= 0 || count > MAX_IFD_ENTRIES) return
      for (let i = 0; i < count; i++) {
        const entryOff = ifdOff + 2 + i * 12
        if (entryOff + 12 > buf.length) break
        const tag = u16(entryOff)
        const type = u16(entryOff + 2)
        const num = u32(entryOff + 4)
        const valOff = entryOff + 8

        if (!isExifSub) {
          if (tag === 0x8769) {
            const ptr = readEntryUInt(type, num, valOff)
            if (ptr !== undefined && ptr >= 8) exifIfdRel = ptr
          } else if (tag === 0x010e && !out.notes) {
            const bytes = readEntryBytes(type, num, valOff)
            if (bytes) out.notes = cleanMultiLine(decodeUtf8OrLatin1(bytes), MAX_NOTES_LEN)
          } else if (tag === 0x013b && !out.author) {
            const bytes = readEntryBytes(type, num, valOff)
            if (bytes) out.author = cleanSingleLine(decodeUtf8OrLatin1(bytes), MAX_AUTHOR_LEN)
          } else if (tag === 0x4746 && out.rating === undefined) {
            out.rating = parseDirectRating(readEntryUInt(type, num, valOff))
          } else if (tag === 0x4749 && ratingPercent === undefined) {
            ratingPercent = parseRatingPercent(readEntryUInt(type, num, valOff))
          } else if (tag === 0x9c9b && !out.title) {
            const bytes = readEntryBytes(type, num, valOff)
            if (bytes) out.title = cleanSingleLine(decodeUtf16(bytes, true), MAX_TITLE_LEN)
          } else if (tag === 0x9c9c && !out.notes) {
            const bytes = readEntryBytes(type, num, valOff)
            if (bytes) out.notes = cleanMultiLine(decodeUtf16(bytes, true), MAX_NOTES_LEN)
          } else if (tag === 0x9c9d && !out.author) {
            const bytes = readEntryBytes(type, num, valOff)
            if (bytes) out.author = cleanSingleLine(decodeUtf16(bytes, true), MAX_AUTHOR_LEN)
          } else if (tag === 0x9c9e && out.tags.length < MAX_RAW_TAGS) {
            const bytes = readEntryBytes(type, num, valOff)
            if (bytes) {
              const remaining = MAX_RAW_TAGS - out.tags.length
              for (const kw of splitKeywords(decodeUtf16(bytes, true), remaining)) {
                if (out.tags.length >= MAX_RAW_TAGS) break
                const cleaned = cleanSingleLine(kw, MAX_TAG_LEN)
                if (cleaned) out.tags.push(cleaned)
              }
            }
          }
        } else if (tag === 0x9286 && !out.notes) {
          const bytes = readEntryBytes(type, num, valOff)
          if (bytes) out.notes = decodeUserComment(bytes, le)
        }
      }
    }

    parseIfd(ifd0Rel, false)
    if (exifIfdRel > 0 && exifIfdRel !== ifd0Rel) {
      parseIfd(exifIfdRel, true)
    }
    if (out.rating === undefined && ratingPercent !== undefined) {
      out.rating = ratingPercent
    }
  } catch {
    // Ignore malformed EXIF.
  }
  return out
}

function unwrapIptcIrb(buf: Buffer): Buffer {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== '8BIM') return buf
  let pos = 0
  let blocks = 0
  while (pos + 12 <= buf.length && blocks++ < 128) {
    if (buf.toString('latin1', pos, pos + 4) !== '8BIM') break
    const resourceId = buf.readUInt16BE(pos + 4)
    const nameLen = buf[pos + 6]
    const paddedName = nameLen + 1 + ((nameLen + 1) % 2)
    const sizeOff = pos + 6 + paddedName
    if (sizeOff + 4 > buf.length) break
    const size = buf.readUInt32BE(sizeOff)
    const dataStart = sizeOff + 4
    const dataEnd = dataStart + size
    if (dataEnd > buf.length) break
    if (resourceId === 0x0404) return buf.subarray(dataStart, dataEnd)
    pos = dataEnd + (size % 2)
  }
  return buf
}

export function parseIptcBuffer(raw: Buffer | undefined): PartialMeta {
  const out = emptyMeta()
  if (!raw || raw.length < 5 || raw.length > MAX_IPTC_BYTES) return out
  try {
    const buf = unwrapIptcIrb(raw)
    let pos = 0
    let count = 0
    let isUtf8 = false
    while (pos + 5 <= buf.length && count++ < MAX_IPTC_DATASETS) {
      if (buf[pos] !== 0x1c) {
        pos++
        continue
      }
      const record = buf[pos + 1]
      const dataset = buf[pos + 2]
      let len = buf.readUInt16BE(pos + 3)
      pos += 5
      if (len & 0x8000) {
        const extBytes = len & 0x7fff
        if (extBytes === 0 || extBytes > 4 || pos + extBytes > buf.length) break
        len = 0
        for (let i = 0; i < extBytes; i++) len = len * 256 + buf[pos + i]
        pos += extBytes
      }
      if (pos + len > buf.length) break
      const slice = buf.subarray(pos, pos + len)
      pos += len

      if (record === 1 && dataset === 90) {
        if (slice.includes(Buffer.from([0x1b, 0x25, 0x47]))) isUtf8 = true
      } else if (record === 2) {
        const text = decodeUtf8OrLatin1(slice, isUtf8)
        if (dataset === 5 && !out.title) {
          out.title = cleanSingleLine(text, MAX_TITLE_LEN)
        } else if (dataset === 25 && out.tags.length < MAX_RAW_TAGS) {
          const kw = cleanSingleLine(text, MAX_TAG_LEN)
          if (kw) out.tags.push(kw)
        } else if (dataset === 80 && !out.author) {
          out.author = cleanSingleLine(text, MAX_AUTHOR_LEN)
        } else if (dataset === 120 && !out.notes) {
          out.notes = cleanMultiLine(text, MAX_NOTES_LEN)
        }
      }
    }
  } catch {
    // Ignore malformed IPTC.
  }
  return out
}

function applyPngKeyword(target: PartialMeta, keyword: string, value: string): void {
  const key = keyword.trim().toLowerCase()
  if (key === 'title' && !target.title) {
    target.title = cleanSingleLine(value, MAX_TITLE_LEN)
  } else if ((key === 'author' || key === 'artist') && !target.author) {
    target.author = cleanSingleLine(value, MAX_AUTHOR_LEN)
  } else if ((key === 'description' || key === 'comment') && !target.notes) {
    target.notes = cleanMultiLine(value, MAX_NOTES_LEN)
  } else if (key === 'keywords' || key === 'tags') {
    if (target.tags.length >= MAX_RAW_TAGS) return
    const remaining = MAX_RAW_TAGS - target.tags.length
    for (const kw of splitKeywords(value, remaining)) {
      if (target.tags.length >= MAX_RAW_TAGS) break
      const cleaned = cleanSingleLine(kw, MAX_TAG_LEN)
      if (cleaned) target.tags.push(cleaned)
    }
  } else if (key === 'rating' && target.rating === undefined) {
    target.rating = parseDirectRating(value)
  }
}

export function parsePngTextChunks(input: Buffer | undefined): { text: PartialMeta; xmp: PartialMeta } {
  const text = emptyMeta()
  let xmp = emptyMeta()
  if (!input || input.length < 33 || input.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n') {
    return { text, xmp }
  }
  try {
    let pos = 8
    let chunks = 0
    while (pos + 12 <= input.length && chunks++ < MAX_PNG_CHUNKS) {
      const len = input.readUInt32BE(pos)
      const type = input.toString('latin1', pos + 4, pos + 8)
      const dataStart = pos + 8
      const dataEnd = dataStart + len
      if (dataEnd + 4 > input.length) break
      pos = dataEnd + 4

      if (type === 'IEND') break
      if (type !== 'tEXt' && type !== 'zTXt' && type !== 'iTXt') continue
      if (len === 0 || len > MAX_XMP_BYTES) continue
      const data = input.subarray(dataStart, dataEnd)
      const nul = data.indexOf(0)
      if (nul <= 0 || nul > 79) continue
      const keyword = data.toString('latin1', 0, nul)

      if (type === 'tEXt') {
        const value = decodeUtf8OrLatin1(data.subarray(nul + 1))
        applyPngKeyword(text, keyword, value)
      } else if (type === 'zTXt') {
        if (nul + 2 >= data.length || data[nul + 1] !== 0) continue
        try {
          const inflated = inflateSync(data.subarray(nul + 2), { maxOutputLength: MAX_PNG_INFLATE_BYTES })
          applyPngKeyword(text, keyword, decodeUtf8OrLatin1(inflated))
        } catch {
          // Skip corrupt or oversized zTXt chunk.
        }
      } else if (type === 'iTXt') {
        if (nul + 3 > data.length) continue
        const compFlag = data[nul + 1]
        const compMethod = data[nul + 2]
        const langEnd = data.indexOf(0, nul + 3)
        if (langEnd < 0) continue
        const transEnd = data.indexOf(0, langEnd + 1)
        if (transEnd < 0) continue
        const body = data.subarray(transEnd + 1)
        let decoded: string | undefined
        if (compFlag === 0) {
          decoded = body.toString('utf8')
        } else if (compFlag === 1 && compMethod === 0) {
          try {
            decoded = inflateSync(body, { maxOutputLength: MAX_PNG_INFLATE_BYTES }).toString('utf8')
          } catch {
            // Skip corrupt or oversized iTXt chunk.
          }
        }
        if (decoded === undefined) continue
        if (keyword === 'XML:com.adobe.xmp') {
          xmp = parseXmpBuffer(decoded)
        } else {
          applyPngKeyword(text, keyword, decoded)
        }
      }
    }
  } catch {
    // Ignore malformed PNG chunks.
  }
  return { text, xmp }
}

function normalizeEmbeddedTags(candidates: readonly string[]): string[] | undefined {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of candidates) {
    if (out.length >= MAX_TAGS) break
    const cleaned = cleanSingleLine(raw, MAX_TAG_LEN)
    if (!cleaned) continue
    try {
      const { name, nameNorm } = normalizeTagName(cleaned)
      if (!name || name.length > MAX_TAG_LEN || seen.has(nameNorm)) continue
      seen.add(nameNorm)
      out.push(name)
    } catch {
      // Skip invalid tags safely.
    }
  }
  return out.length > 0 ? out : undefined
}

export function extractEmbeddedMetadata(
  ext: string,
  input: Buffer,
  meta: Pick<Metadata, 'exif' | 'xmp' | 'iptc'>,
): EmbeddedMetadata | undefined {
  if (!EMBEDDED_EXTS.has(ext)) return undefined
  const xmp = parseXmpBuffer(meta.xmp)
  const iptc = parseIptcBuffer(meta.iptc)
  const exif = parseExifBuffer(meta.exif)
  const png = ext === 'png' ? parsePngTextChunks(input) : { text: emptyMeta(), xmp: emptyMeta() }

  // Priority: XMP > PNG XMP > IPTC > EXIF > PNG text
  const sources = [xmp, png.xmp, iptc, exif, png.text]
  const pick = <K extends 'title' | 'author' | 'notes' | 'rating'>(key: K): PartialMeta[K] => {
    for (const src of sources) {
      if (src[key] !== undefined) return src[key]
    }
    return undefined
  }

  const title = pick('title')
  const author = pick('author')
  const notes = pick('notes')
  const rating = pick('rating')
  const tags = normalizeEmbeddedTags(sources.flatMap(src => src.tags))

  if (!title && !author && !notes && rating === undefined && !tags) {
    return undefined
  }

  const result: EmbeddedMetadata = {}
  if (title) result.title = title
  if (author) result.author = author
  if (notes) result.notes = notes
  if (rating !== undefined) result.rating = rating
  if (tags) result.tags = tags
  return result
}

export function validEmbeddedMetadata(value: unknown): value is EmbeddedMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const m = value as Record<string, unknown>
  const allowed = new Set(['title', 'author', 'notes', 'rating', 'tags'])
  for (const key of Object.keys(m)) {
    if (!allowed.has(key)) return false
  }
  if (m.title !== undefined && (typeof m.title !== 'string' || m.title.length === 0 || m.title.length > MAX_TITLE_LEN)) {
    return false
  }
  if (m.author !== undefined && (typeof m.author !== 'string' || m.author.length === 0 || m.author.length > MAX_AUTHOR_LEN)) {
    return false
  }
  if (m.notes !== undefined && (typeof m.notes !== 'string' || m.notes.length === 0 || m.notes.length > MAX_NOTES_LEN)) {
    return false
  }
  if (
    m.rating !== undefined &&
    (typeof m.rating !== 'number' || !Number.isInteger(m.rating) || m.rating < 0 || m.rating > 5)
  ) {
    return false
  }
  if (m.tags !== undefined) {
    if (!Array.isArray(m.tags) || m.tags.length === 0 || m.tags.length > MAX_TAGS) return false
    for (const tag of m.tags) {
      if (typeof tag !== 'string' || tag.length === 0 || tag.length > MAX_TAG_LEN) return false
      try {
        if (normalizeTagName(tag).name !== tag) return false
      } catch {
        return false
      }
    }
  }
  return true
}
