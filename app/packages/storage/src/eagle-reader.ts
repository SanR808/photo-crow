import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { opendir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EaglePreview } from '@photo-crow/shared-types'
import { type TreeStamp, fileIdentity, isExternalTreeEntry } from './files'
import { normalizeTagName } from './fts'
import { isCandidateImageExt } from './media-probe'

export type EagleItem = {
  sourcePath: string
  treeStamp: TreeStamp
  title: string
  tags: string[]
  folders: string[]
  rating: number
  notes: string
  sourceUrl: string | null
}

export type EaglePlan = {
  preview: EaglePreview
  folders: { id: string; name: string; parentId: string | null; description: string }[]
  items: EagleItem[]
}

const MiB = 1024 * 1024
const big = { bigint: true } as const
const invalid = () => Object.assign(new Error('Invalid Eagle library'), { code: 'INVALID_EAGLE' })

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}

function list(value: unknown): unknown[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw invalid()
  return value
}

// JSON escapes can represent NUL and unpaired surrogates even in valid UTF-8.
// Reject them before SQLite normalization or binding can change their meaning.
function catalogText(text: string) {
  if (/[\0\p{Cs}]/u.test(text)) throw invalid()
  return text.normalize('NFC')
}

function segment(value: unknown): string {
  // Also reject NTFS streams, DOS devices and ambiguous trailing dots/spaces.
  if (typeof value !== 'string' || !value || value.length > 255 ||
    /[\p{Cc}\p{Cs}<>:"/\\|?*]|[. ]$/u.test(value) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value)) throw invalid()
  return value
}

function titleStem(value: unknown): string {
  // Eagle stores the base name separately from ext; trailing dots/spaces before ".ext"
  // (e.g. "Зачем....png") are valid on Windows once joined with the extension.
  if (typeof value !== 'string' || !value || value.length > 255 ||
    value === '.' || value === '..' ||
    /[\p{Cc}\p{Cs}<>:"/\\|?*]/u.test(value) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value)) throw invalid()
  return value
}

function within(base: string, path: string) {
  const rel = relative(base, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function directory(path: string, parents: string[]) {
  const stat = lstatSync(path, big)
  if (!stat.isDirectory() || relative(path, realpathSync.native(path)) ||
    !isExternalTreeEntry(path, parents) ||
    lstatSync(join(path, '.photocrow'), { throwIfNoEntry: false })) throw invalid()
  return [fileIdentity(stat), ...parents]
}

function stamp(path: string, directories: string[]): TreeStamp {
  const st = lstatSync(path, big)
  if (!st.isFile() || st.nlink !== 1n || relative(path, realpathSync.native(path)) ||
    !isExternalTreeEntry(path, directories)) throw invalid()
  const { dev, ino, size, mtimeNs, ctimeNs } = st
  return { dev, ino, size, mtimeNs, ctimeNs, directories }
}

function metadata(dir: string, directories: string[], limit: number, budget: { remaining: number }) {
  const path = join(dir, 'metadata.json')
  const before = stamp(path, directories)
  if (before.size > limit) throw invalid()
  budget.remaining -= Number(before.size)
  if (budget.remaining < 0) throw invalid()
  // Check the open handle before reading. Never allocate from a changed file size.
  const fd = openSync(path, 'r')
  try {
    const check = () => {
      const st = fstatSync(fd, big)
      if (fileIdentity(st) !== fileIdentity(before) || st.size !== before.size ||
        st.ctimeNs !== before.ctimeNs || st.mtimeNs !== before.mtimeNs ||
        !isExternalTreeEntry(path, directories)) throw invalid()
    }
    check()
    const bytes = Buffer.alloc(Number(before.size))
    for (let pos = 0; pos < bytes.length;) {
      const n = readSync(fd, bytes, pos, bytes.length - pos, pos)
      if (!n) throw invalid()
      pos += n
    }
    check()
    return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  } finally {
    closeSync(fd)
  }
}

function sourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw.length > 2048 || !/^https?:\/\/[^/?#\s]/i.test(raw) || /[\p{Cc}\p{Cs}\\]/u.test(raw)) return null
  try {
    const url = new URL(raw)
    return url.hostname && !url.username && !url.password ? raw : null
  } catch {
    return null
  }
}

export async function readEagle(vaultRoot: string, library: string, cancelled: () => boolean): Promise<EaglePlan> {
  const checkCancel = () => {
    if (cancelled()) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' })
  }
  checkCancel()
  const root = resolve(library)
  const vault = realpathSync.native(vaultRoot)
  if (!isAbsolute(library) || !/\.library$/i.test(root) || within(vault, root) || within(root, vault)) throw invalid()
  const budget = { remaining: 256 * MiB }
  const folders: EaglePlan['folders'] = []
  const folderIds = new Set<string>()
  const images = join(root, 'images')
  let imageDirs: string[]
  let smartFolders: number
  try {
    const roots = directory(root, [])
    const data = metadata(root, roots, 16 * MiB, budget)
    function visit(nodes: unknown[], parentId: string | null, depth: number) {
      for (const node of nodes) {
        if (depth > 32 || folders.length >= 50_000) throw invalid()
        const { id, name, description, children } = record(node)
        if (typeof id !== 'string' || !id || id.length > 255 || folderIds.has(id) ||
          typeof name !== 'string' || !name.trim() || [...name.trim().normalize('NFC')].length > 120) throw invalid()
        folderIds.add(id)
        folders.push({ id, name: catalogText(name.trim()), parentId,
          description: typeof description === 'string' ? catalogText(description) : '' })
        visit(list(children), id, depth + 1)
      }
    }
    visit(list(data.folders), null, 1)
    smartFolders = Array.isArray(data.smartFolders) ? data.smartFolders.length : data.smartFolders ? 1 : 0
    imageDirs = directory(images, roots)
  } catch {
    throw invalid()
  }

  const preview: EaglePreview = {
    total: 0, ready: 0, folders: folders.length, tags: 0, deleted: 0, unsupported: 0, broken: 0, smartFolders,
  }
  const items: EagleItem[] = []
  const tagKeys = new Set<string>()
  for await (const entry of await opendir(images)) {
    checkCancel()
    if (!/\.info$/i.test(entry.name)) continue
    if (++preview.total > 100_000) throw invalid()
    try {
      const dir = join(images, segment(entry.name))
      const directories = directory(dir, imageDirs)
      const data = metadata(dir, directories, MiB, budget)
      if (data.isDeleted === true) { preview.deleted++; continue }
      if (data.id !== entry.name.slice(0, -5)) throw invalid()
      const title = titleStem(data.name)
      const ext = segment(data.ext)
      if (!/^[a-z0-9]+$/i.test(ext) || /_thumbnail$/i.test(title)) throw invalid()
      const file = segment(title + '.' + ext)
      if (!isCandidateImageExt(file)) { preview.unsupported++; continue }
      const sourcePath = join(dir, file)
      const treeStamp = stamp(sourcePath, directories)
      const tags = new Map<string, string>()
      const rawTags = list(data.tags)
      const rawFolders = list(data.folders)
      if (rawTags.length > 10_000 || rawFolders.length > 10_000) throw invalid()
      for (const tag of rawTags) {
        if (typeof tag !== 'string' || !tag.trim()) continue
        const { name, nameNorm } = normalizeTagName(catalogText(tag))
        if (!tags.has(nameNorm)) tags.set(nameNorm, name)
      }
      const ids = rawFolders.filter((id): id is string => typeof id === 'string' && folderIds.has(id))
      const notes = typeof data.annotation === 'string' ? catalogText(data.annotation) : ''
      if (notes.length > 50_000) throw invalid()
      const star = data.star
      const rating = typeof star === 'number' && Number.isInteger(star) && star >= 0 && star <= 5 ? star : 0
      items.push({ sourcePath, treeStamp, title: title.normalize('NFC'), tags: [...tags.values()],
        folders: [...new Set(ids)], rating, notes, sourceUrl: sourceUrl(data.url) })
      for (const key of tags.keys()) tagKeys.add(key)
    } catch {
      if (budget.remaining < 0) throw invalid()
      preview.broken++
    }
  }
  checkCancel()
  // Keep the winner of a duplicate-content pair stable even when readdir order changes.
  items.sort((a, b) => a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0)
  preview.ready = items.length
  preview.tags = tagKeys.size
  return { preview, folders, items }
}
