import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, posix, relative } from 'node:path'

const invalid = /[\p{Cc}\p{Cs}<>:"\\|?*]/u
const nameInvalid = /[\p{Cc}\p{Cs}<>:"/\\|?*]/gu
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu

export function pathKey(rel: string): string {
  return rel.normalize('NFC').toLowerCase().normalize('NFC')
}

function shorten(text: string, maxChars: number, maxBytes: number): string {
  let result = ''
  for (const char of text) {
    maxBytes -= Buffer.byteLength(char)
    if (--maxChars < 0 || maxBytes < 0) break
    result += char
  }
  return result.replace(/[. ]+$/, '')
}

export function safeName(rawName: string, n = 1): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid name index')
  let clean = rawName.normalize('NFC').replace(nameInvalid, '_').replace(/[. ]+$/, '')
  if (device.test(clean)) clean = '_' + clean
  const extension = posix.extname(clean)
  const suffix = (n > 1 ? '-' + n : '') + shorten(extension, 32, 64)
  let stem = shorten(clean.slice(0, clean.length - extension.length), 120, 255 - Buffer.byteLength(suffix))
  if (!stem) stem = '_'
  if (device.test(stem + suffix)) {
    stem = shorten('_' + stem, 120, 255 - Buffer.byteLength(suffix)) || '_'
  }
  return stem + suffix
}

// This is a boundary check, not a grant. It preserves on-disk spelling and
// permits a missing tail for creation. Readers must also check the open handle.
export function safePath(root: string, rel: string): string {
  const parts = rel.split('/')
  if (!isAbsolute(root) || parts.some(part => !part || invalid.test(part) ||
      device.test(part) || /[. ]$/.test(part) || Buffer.byteLength(part) > 255)) {
    throw new Error('Invalid Vault path')
  }
  if (!lstatSync(root).isDirectory() || relative(root, realpathSync.native(root))) {
    throw new Error('Indirect Vault root')
  }
  const target = join(root, ...parts)
  if (target.length > 32760) throw new Error('Path too long')
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const st = lstatSync(current, { bigint: true, throwIfNoEntry: false })
    if (!st) break
    if (st.isSymbolicLink() || (!st.isDirectory() && !(current === target && st.isFile())) ||
        relative(current, realpathSync.native(current))) {
      throw new Error('Indirect or invalid Vault path')
    }
  }
  return target
}
