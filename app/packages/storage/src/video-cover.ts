import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import sharp from 'sharp'
import { isQueryUuid, type VideoFrameRequest } from '@photo-crow/shared-types'
import { privatePath } from './ownership'
import { safePath } from './path'
import { thumbShard } from './thumbs'
import type { openCoreVault } from './vault'

const maxSide = 1024
const maxBytes = 4 * maxSide * maxSide

function readCover(root: string, name: string) {
  const path = privatePath(root, name)
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!file || file.size < 4n || file.size > maxBytes) return null
  const fd = openSync(path, 'r')
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== file.dev || opened.ino !== file.ino || opened.nlink !== 1n ||
        !opened.isFile() || opened.size !== file.size) throw Error('Unsafe cover')
    const bytes = Buffer.alloc(Number(opened.size))
    if (readSync(fd, bytes) !== bytes.length || bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null
    return bytes
  } finally {
    closeSync(fd)
  }
}

function publish(root: string, directory: string, name: string, jpeg: Buffer) {
  mkdirSync(safePath(root, '.photocrow/' + directory), { recursive: true })
  const temp = directory + '/' + randomUUID() + '.tmp'
  const fd = openSync(privatePath(root, temp), 'wx')
  try {
    try {
      writeFileSync(fd, jpeg)
    } finally {
      closeSync(fd)
    }
    renameSync(privatePath(root, temp), privatePath(root, name))
  } catch (error) {
    try { unlinkSync(privatePath(root, temp)) } catch { /* removed or unsafe */ }
    throw error
  }
}

export function createVideoFrameService(core: ReturnType<typeof openCoreVault>) {
  const conflict = core.db.prepare(`SELECT 1 FROM fs_conflicts WHERE resolved_at IS NULL AND
    (json_extract(candidates_json,'$.assetId')=? OR ? IN (SELECT value FROM json_each(candidates_json,'$.assetIds')))`)
  let encoding = false
  return async (session: string, request: VideoFrameRequest) => {
    const { assetId, contentRev, action, width, height, pixels } = request
    if (!isQueryUuid(assetId)) throw Error('Invalid video id')
    function authorize() {
      const grant = core.authorizeAsset(session, assetId, contentRev, 'original')
      const gifCover = grant.mime === 'image/gif' && (action === 'read' || action === 'cover')
      if ((!gifCover && !grant.mime.startsWith('video/')) || conflict.get(assetId, assetId)) throw Error('Frame unavailable')
      return grant
    }
    const source = authorize()
    if (action === 'copy') return null
    const directory = 'covers/' + thumbShard(assetId)
    const name = directory + '/' + assetId + '-' + contentRev + '.jpg'
    if (action === 'read') return readCover(core.root, name)
    if (action !== 'cover' || !width || !height || !Number.isInteger(width) || !Number.isInteger(height) ||
        width < 1 || height < 1 || width > maxSide || height > maxSide ||
        !(pixels instanceof Uint8Array) || pixels.byteLength !== width * height * 4) throw Error('Invalid cover frame')
    if (encoding) throw Error('Video cover busy')
    encoding = true
    try {
      const jpeg = await sharp(Buffer.from(pixels), { raw: { width, height, channels: 4 } })
        .jpeg({ quality: 90 }).toBuffer()
      // The original, session or catalog may have changed during compression.
      if (!isDeepStrictEqual(source, authorize())) throw Error('Video changed')
      publish(core.root, directory, name, jpeg)
      return jpeg
    } finally {
      encoding = false
    }
  }
}
