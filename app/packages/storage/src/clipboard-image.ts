import { lstatSync } from 'node:fs'
import { open } from 'node:fs/promises'
import type Database from 'better-sqlite3'
import sharp from 'sharp'
import { MAX_INPUT_PIXELS } from './media-probe'
import { pathKey, safePath } from './path'

const MAX_CLIPBOARD_IMAGE_BYTES = 256 * 1024 * 1024
const SUPPORTED_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'])

export type ClipboardImagePayload =
  | { ok: true; png: Uint8Array }
  | { ok: false; reason: 'UNSUPPORTED_MEDIA' | 'FILE_UNAVAILABLE' | 'DECODE_FAILED' }

type Row = {
  id: string
  status: string
  is_trashed: number
  media_kind: string
  mime_type: string
  ext: string
  rel_path: string
  rel_path_raw: string
  rel_path_ci: string
  file_size: number
}

function isPrivateRel(rel: string): boolean {
  return /^\.photocrow(?:\/|$)/i.test(rel)
}

/**
 * Safely reads a verified image original from the Vault and encodes an upright
 * PNG buffer suitable for native OS clipboard writes (including WebP/AVIF/GIF first frame).
 * Read-only: works in both writable Vaults and READ_ONLY snapshots.
 */
export async function renderClipboardImage(
  root: string,
  db: Database.Database,
  currentSessionId: string,
  sessionId: string,
  assetId: string,
): Promise<ClipboardImagePayload> {
  if (!db.open || !sessionId || sessionId !== currentSessionId) {
    return { ok: false, reason: 'FILE_UNAVAILABLE' }
  }

  const row = db
    .prepare(
      `SELECT id, status, is_trashed, media_kind, mime_type, ext, rel_path, rel_path_raw, rel_path_ci, file_size
       FROM assets WHERE id = ?`,
    )
    .get(assetId) as Row | undefined

  if (!row || row.status === 'missing' || row.is_trashed === 1) {
    return { ok: false, reason: 'FILE_UNAVAILABLE' }
  }
  if (
    isPrivateRel(row.rel_path) ||
    isPrivateRel(row.rel_path_raw) ||
    isPrivateRel(row.rel_path_ci) ||
    row.rel_path_ci !== pathKey(row.rel_path) ||
    row.rel_path_ci !== pathKey(row.rel_path_raw)
  ) {
    return { ok: false, reason: 'FILE_UNAVAILABLE' }
  }

  const ext = row.ext.toLowerCase()
  if ((row.media_kind !== 'image' && row.media_kind !== 'animation') || !SUPPORTED_EXTS.has(ext)) {
    return { ok: false, reason: 'UNSUPPORTED_MEDIA' }
  }

  let abs: string
  try {
    abs = safePath(root, row.rel_path_raw)
  } catch {
    return { ok: false, reason: 'FILE_UNAVAILABLE' }
  }

  let input: Buffer
  try {
    const before = lstatSync(abs, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) {
      return { ok: false, reason: 'FILE_UNAVAILABLE' }
    }
    if (
      before.size <= 0n ||
      before.size > BigInt(MAX_CLIPBOARD_IMAGE_BYTES) ||
      before.size !== BigInt(row.file_size)
    ) {
      return { ok: false, reason: 'FILE_UNAVAILABLE' }
    }
    const fh = await open(abs, 'r')
    try {
      const opened = await fh.stat({ bigint: true })
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        opened.size !== before.size ||
        opened.mtimeNs !== before.mtimeNs
      ) {
        return { ok: false, reason: 'FILE_UNAVAILABLE' }
      }
      input = await fh.readFile()
      if (BigInt(input.length) !== opened.size) {
        return { ok: false, reason: 'FILE_UNAVAILABLE' }
      }
    } finally {
      await fh.close()
    }
  } catch {
    return { ok: false, reason: 'FILE_UNAVAILABLE' }
  }

  try {
    const pngBuf = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .png()
      .toBuffer()
    if (pngBuf.length === 0) return { ok: false, reason: 'DECODE_FAILED' }
    return { ok: true, png: new Uint8Array(pngBuf.buffer, pngBuf.byteOffset, pngBuf.byteLength) }
  } catch {
    return { ok: false, reason: 'DECODE_FAILED' }
  }
}
