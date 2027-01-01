import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, parse, relative, sep } from 'node:path'
import type { ViewedStamp } from '../../../../packages/storage/src/files'
import { imageFormat, probeImageBuffer } from '../../../../packages/storage/src/media-probe'

const MAX_VIEW_BYTES = 64 * 1024 * 1024
const suffixes = new Map([
  ['.png', 'png'], ['.jpg', 'jpg'], ['.jpeg', 'jpg'], ['.jfif', 'jpg'],
  ['.webp', 'webp'], ['.gif', 'gif'], ['.avif', 'avif'],
])

export type ViewedFile = { path: string; bytes: Buffer; mime: string; stamp: ViewedStamp }

function denied(): never { throw new Error('FILE_UNAVAILABLE') }

export async function readViewedFile(path: string): Promise<ViewedFile> {
  const expected = suffixes.get(extname(path).toLowerCase())
  const root = parse(path).root
  if (!expected || !isAbsolute(path) || /^[\\/]{2}/.test(path) ||
      (process.platform === 'win32' && !/^[a-z]:\\$/i.test(root))) denied()
  // No device names, streams, archive redirection or links (including junction parents).
  let current = root
  const components = path.slice(root.length).split(sep)
  for (const name of components) {
    if (!name || /[:\x00-\x1f\\/]|[. ]$|\.asar$/i.test(name) ||
        /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) denied()
    current += name
    if (current !== path && !(await lstat(current)).isDirectory()) denied()
    current += sep
  }
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > MAX_VIEW_BYTES ||
      relative(path, await realpath(path))) denied()
  const { dev, ino, size, ctimeNs, mtimeNs } = before
  function check(st: typeof before) {
    if (!st.isFile() || st.nlink !== 1n || st.dev !== dev || st.ino !== ino ||
        st.size !== size || st.ctimeNs !== ctimeNs || st.mtimeNs !== mtimeNs) denied()
  }
  const file = await open(path, 'r')
  const bytes = Buffer.alloc(Number(size))
  try {
    check(await file.stat({ bigint: true }))
    for (let offset = 0; offset < bytes.length;) {
      const result = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!result.bytesRead) denied()
      offset += result.bytesRead
    }
    check(await file.stat({ bigint: true }))
    check(await lstat(path, { bigint: true }))
    if (relative(path, await realpath(path))) denied()
  } finally {
    await file.close()
  }
  if (imageFormat(bytes) !== expected) denied()
  const { mimeType: mime } = await probeImageBuffer(bytes)
  const viewedSha256 = createHash('sha256').update(bytes).digest('hex')
  return { path, bytes, mime, stamp: { dev, ino, size, ctimeNs, mtimeNs, directories: [], viewedSha256 } }
}
