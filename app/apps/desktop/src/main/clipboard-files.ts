import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_DROP_ENTRIES } from '@photo-crow/shared-types'

export type ClipboardItemLike = {
  readonly types: readonly string[]
  getType(type: string): Promise<unknown>
}

export type AsyncClipboardReader = {
  read(): Promise<readonly ClipboardItemLike[]>
}

function collectUniqueAbsolute(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of paths) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) continue
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
    if (out.length >= MAX_DROP_ENTRIES) break
  }
  return out
}

/**
 * Parses a Windows CF_HDROP (DROPFILES) clipboard buffer.
 * Header is 20 bytes: uint32 pFiles offset, POINT pt (8 bytes), uint32 fNC, uint32 fWide.
 */
export function parseCfHdropBuffer(buf: Buffer): string[] {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return []
  const pFiles = buf.readUInt32LE(0)
  const fWide = buf.readUInt32LE(16)
  if (pFiles < 20 || pFiles >= buf.length) return []

  const payload = buf.subarray(pFiles)
  const found: string[] = []

  if (fWide !== 0) {
    // UTF-16LE null-terminated strings ended by an empty string (double NUL).
    let offset = 0
    while (offset + 1 < payload.length && found.length < MAX_DROP_ENTRIES) {
      let end = offset
      while (end + 1 < payload.length) {
        if (payload[end] === 0 && payload[end + 1] === 0) break
        end += 2
      }
      if (end === offset) break
      const str = payload.subarray(offset, end).toString('utf16le')
      if (str) found.push(str)
      offset = end + 2
    }
  } else {
    // ANSI / UTF-8 null-terminated fallback.
    let offset = 0
    while (offset < payload.length && found.length < MAX_DROP_ENTRIES) {
      const end = payload.indexOf(0, offset)
      if (end === -1 || end === offset) break
      const str = payload.subarray(offset, end).toString('utf8')
      if (str) found.push(str)
      offset = end + 1
    }
  }

  return collectUniqueAbsolute(found)
}

/** Parses Windows FileNameW clipboard format (single UTF-16LE null-terminated path). */
export function parseFileNameWBuffer(buf: Buffer): string[] {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return []
  let end = 0
  while (end + 1 < buf.length) {
    if (buf[end] === 0 && buf[end + 1] === 0) break
    end += 2
  }
  if (end === 0) return []
  return collectUniqueAbsolute([buf.subarray(0, end).toString('utf16le')])
}

/** Parses text/uri-list containing file:// URIs (POSIX/Electron cross-platform fallback). */
export function parseUriListBuffer(buf: Buffer): string[] {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return []
  const text = buf.toString('utf8')
  const found: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !/^file:\/\//i.test(trimmed)) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') continue
      found.push(fileURLToPath(parsed))
    } catch {
      // Ignore malformed file URIs.
    }
    if (found.length >= MAX_DROP_ENTRIES) break
  }
  return collectUniqueAbsolute(found)
}

const CF_HDROP_TYPES = ['CF_HDROP', 'electron application/osclipboard;format="CF_HDROP"'] as const
const FILENAME_W_TYPES = ['FileNameW', 'electron application/osclipboard;format="FileNameW"'] as const

async function toBuffer(value: unknown): Promise<Buffer | null> {
  if (value instanceof Blob) {
    const buf = Buffer.from(await value.arrayBuffer())
    return buf.length > 0 ? buf : null
  }
  if (value instanceof Uint8Array) {
    const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    return buf.length > 0 ? buf : null
  }
  return null
}

async function readFirstMatchingFormat(
  item: ClipboardItemLike,
  candidates: readonly string[],
  parse: (buf: Buffer) => string[],
): Promise<string[]> {
  for (const type of item.types) {
    if (!candidates.includes(type)) continue
    try {
      const buf = await toBuffer(await item.getType(type))
      if (!buf) continue
      const parsed = parse(buf)
      if (parsed.length > 0) return parsed
    } catch {
      // Ignore unreadable clipboard format entries.
    }
  }
  return []
}

export async function readClipboardFilePaths(cb: AsyncClipboardReader): Promise<string[]> {
  let items: readonly ClipboardItemLike[]
  try {
    items = await cb.read()
  } catch {
    return []
  }

  for (const item of items) {
    const hdrop = await readFirstMatchingFormat(item, CF_HDROP_TYPES, parseCfHdropBuffer)
    if (hdrop.length > 0) return hdrop
  }

  for (const item of items) {
    const fileNameW = await readFirstMatchingFormat(item, FILENAME_W_TYPES, parseFileNameWBuffer)
    if (fileNameW.length > 0) return fileNameW
  }

  for (const item of items) {
    const uriList = await readFirstMatchingFormat(item, ['text/uri-list'], parseUriListBuffer)
    if (uriList.length > 0) return uriList
  }

  return []
}
