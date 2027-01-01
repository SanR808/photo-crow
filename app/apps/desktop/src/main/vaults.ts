import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SnapshotEntry, VaultListEntry } from '@photo-crow/shared-types'
import { listSnapshots } from '../../../../packages/storage/src/backup'
import { pathKey, safePath } from '../../../../packages/storage/src/path'

export type VaultRegistryEntry = {
  id: string
  path: string
  name: string
  vaultId: string | null
  lastWalCheckpointOk?: boolean | null
  lastOpenedAt: number
}

type RegistryData = {
  version: 1
  activeId: string
  entries: VaultRegistryEntry[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_VAULT_NAME = 'Основная библиотека'

function normalizePath(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? pathKey(abs) : abs
}

function directoryExists(p: string): boolean {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

function invalidRegistry(): never {
  throw new Error('INVALID_PORTABLE_VAULT_REGISTRY')
}

function requireUniquePaths(entries: VaultRegistryEntry[]): void {
  const paths = new Set(entries.map(entry => normalizePath(entry.path)))
  if (paths.size !== entries.length) invalidRegistry()
}

function requireAbsolute(path: string): void {
  // On Windows a leading backslash alone inherits the current drive.
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:\\[^:]*$/i.test(path)) ||
      path.includes('\0') || resolve(path) !== path) invalidRegistry()
}

function portableTarget(root: string, rel: string): string {
  if (/\.asar(?:\/|$)/i.test(rel)) invalidRegistry()
  return safePath(root, rel)
}

export class VaultRegistry {
  private readonly filePath: string
  private readonly legacyRoot: string
  private data: RegistryData

  constructor(userDataDir: string, private readonly portableRoot?: string) {
    if (portableRoot !== undefined) {
      requireAbsolute(portableRoot)
      requireAbsolute(userDataDir)
    }
    this.filePath = join(userDataDir, 'vaults.json')
    this.legacyRoot = join(userDataDir, 'Vault')
    this.data = this.load()
  }

  // Only the disk representation may be relative. Never infer relocation from
  // a missing drive, a common prefix or the existence of the old installation.
  private portablePath(path: string): string | undefined {
    if (!this.portableRoot) return undefined
    requireAbsolute(path)
    const rel = relative(this.portableRoot, path)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return undefined
    const portablePath = rel.split(sep).join('/')
    portableTarget(this.portableRoot, portablePath)
    return portablePath
  }

  private checkedPath(path: string): string {
    this.portablePath(path)
    return resolve(path)
  }

  private checkRegistryFile(): void {
    if (!this.portableRoot) return
    if (!this.portablePath(this.filePath)) invalidRegistry()
    const st = lstatSync(this.filePath, { throwIfNoEntry: false })
    if (st && (!st.isFile() || st.nlink !== 1)) invalidRegistry()
  }

  private readPath(rec: { path?: unknown; portablePath?: unknown }): string | undefined {
    if (this.portableRoot && 'portablePath' in rec) {
      if ('path' in rec || typeof rec.portablePath !== 'string') invalidRegistry()
      return portableTarget(this.portableRoot, rec.portablePath)
    }
    if (typeof rec.path !== 'string' || !rec.path.trim()) return undefined
    if (this.portablePath(rec.path)) invalidRegistry()
    return resolve(rec.path)
  }

  private createDefaultData(): RegistryData {
    const id = randomUUID()
    return {
      version: 1,
      activeId: id,
      entries: [
        {
          id,
          path: this.checkedPath(this.legacyRoot),
          name: DEFAULT_VAULT_NAME,
          vaultId: null,
          lastOpenedAt: Date.now(),
        },
      ],
    }
  }

  private load(): RegistryData {
    let raw: string
    this.checkRegistryFile()
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined
      if (this.portableRoot && code !== 'ENOENT') throw err
      const initial = this.createDefaultData()
      if (code === 'ENOENT') {
        this.persist(initial)
      }
      return initial
    }

    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (this.portableRoot) invalidRegistry()
        return this.createDefaultData()
      }
      const obj = parsed as Partial<RegistryData>
      if (this.portableRoot && (obj.version !== 1 || !Array.isArray(obj.entries))) invalidRegistry()
      if (!Array.isArray(obj.entries)) return this.createDefaultData()
      const entries: VaultRegistryEntry[] = []
      const seenIds = new Set<string>()
      for (const item of obj.entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Partial<VaultRegistryEntry>
        if (this.portableRoot && rec.vaultId !== null && (typeof rec.vaultId !== 'string' || !rec.vaultId.trim())) {
          invalidRegistry()
        }
        const path = this.readPath(rec)
        if (this.portableRoot && rec.vaultId === null && path !== this.legacyRoot) invalidRegistry()
        if (
          typeof rec.id !== 'string' ||
          !UUID_RE.test(rec.id) ||
          seenIds.has(rec.id) ||
          !path ||
          typeof rec.name !== 'string' ||
          !rec.name.trim()
        ) {
          continue
        }
        seenIds.add(rec.id)
        entries.push({
          id: rec.id,
          path,
          name: rec.name.trim(),
          vaultId: typeof rec.vaultId === 'string' && rec.vaultId ? rec.vaultId : null,
          lastWalCheckpointOk: typeof rec.lastWalCheckpointOk === 'boolean' ? rec.lastWalCheckpointOk : null,
          lastOpenedAt:
            typeof rec.lastOpenedAt === 'number' && Number.isSafeInteger(rec.lastOpenedAt) && rec.lastOpenedAt >= 0
              ? rec.lastOpenedAt
              : 0,
        })
      }
      // Never replace a damaged portable registry with a new default Vault.
      if (this.portableRoot) requireUniquePaths(entries)
      if (this.portableRoot && (entries.length !== obj.entries.length || !obj.activeId || !seenIds.has(obj.activeId))) {
        invalidRegistry()
      }
      if (entries.length === 0) {
        return this.createDefaultData()
      }
      const activeId =
        typeof obj.activeId === 'string' && entries.some(e => e.id === obj.activeId)
          ? obj.activeId
          : entries[0].id
      return { version: 1, activeId, entries }
    } catch (err) {
      if (this.portableRoot) throw err
      return this.createDefaultData()
    }
  }

  private persist(data: RegistryData): void {
    if (this.portableRoot) requireUniquePaths(data.entries)
    // Creation registers a provisional path before the owner returns its identity.
    // Never reopen that unverified path after an interrupted portable launch.
    const entries = this.portableRoot ? data.entries.filter(e => e.vaultId || e.path === this.legacyRoot).map(({ path, ...entry }) => {
      const portablePath = this.portablePath(path)
      return portablePath ? { ...entry, portablePath } : { ...entry, path }
    }) : data.entries
    if (this.portableRoot && !entries.some(e => e.id === data.activeId)) invalidRegistry()
    this.checkRegistryFile()
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    const tmpPath = join(dir, `.vaults.json.${process.pid}.${randomUUID()}.tmp`)
    writeFileSync(tmpPath, JSON.stringify({ ...data, entries }, null, 2), { encoding: 'utf8', flag: 'wx', flush: true })
    renameSync(tmpPath, this.filePath)
    this.data = data
  }

  private saveEntry(entry: VaultRegistryEntry, activeId = this.data.activeId): VaultRegistryEntry {
    const entries = [...this.data.entries]
    const index = entries.findIndex(e => e.id === entry.id)
    if (index === -1) entries.push(entry)
    else entries[index] = entry
    this.persist({ version: 1, activeId, entries })
    return { ...entry }
  }

  list(): VaultListEntry[] {
    return this.data.entries.map(entry => ({
      id: entry.id,
      name: entry.name,
      vaultId: entry.vaultId,
      isActive: entry.id === this.data.activeId,
      lastOpenedAt: entry.lastOpenedAt,
      exists: directoryExists(this.checkedPath(entry.path)),
    }))
  }

  getActive(): VaultRegistryEntry {
    const found = this.data.entries.find(e => e.id === this.data.activeId)
    if (found) return { ...found, path: this.checkedPath(found.path) }
    const fallback = this.data.entries[0]
    if (fallback) {
      this.persist({ ...this.data, activeId: fallback.id })
      return { ...fallback }
    }
    this.persist(this.createDefaultData())
    return { ...this.data.entries[0] }
  }

  getById(id: string): VaultRegistryEntry | undefined {
    const found = this.data.entries.find(e => e.id === id)
    return found ? { ...found, path: this.checkedPath(found.path) } : undefined
  }

  byPath(path: string): VaultRegistryEntry | undefined {
    const key = normalizePath(this.checkedPath(path))
    const match = this.data.entries.find(e => normalizePath(e.path) === key)
    return match && { ...match, path: this.checkedPath(match.path) }
  }

  // Keep the old location until the new owner has verified both manifest and database.
  locateExisting(path: string, name: string, vaultId: string): VaultRegistryEntry {
    const registered = this.byPath(path)
    const target = resolve(path)
    // Windows can match the old path even after a case-only rename.
    if (registered && (registered.vaultId !== vaultId || basename(registered.path) === basename(target))) {
      return registered
    }
    const moved = registered ?? this.data.entries.find(e => e.vaultId === vaultId && !directoryExists(this.checkedPath(e.path)))
    if (!moved) return this.register(path, name, vaultId)
    return { ...moved, path: target, name: basename(target).trim() || moved.name }
  }

  confirmOpen(entry: VaultRegistryEntry, snapshot: { vaultId: string; vaultName: string }): void {
    // The manifest retains the original name even after a folder rename.
    this.updateMeta(entry.id, {
      path: entry.path,
      vaultId: snapshot.vaultId,
      name: entry.vaultId ? entry.name : snapshot.vaultName,
      lastOpenedAt: Date.now(),
    })
  }

  prepareCreation(dir: string, name: string): VaultRegistryEntry {
    // Register first so a registry refusal leaves the selected directory intact.
    const existing = this.byPath(dir)
    const entry = this.register(dir, name)
    try {
      rmdirSync(dir) // Only an empty directory can yield to exclusive Vault creation.
      return entry
    } catch (error) {
      if (!existing) this.remove(entry.id)
      throw error
    }
  }

  register(vaultPath: string, name: string, vaultId?: string | null): VaultRegistryEntry {
    const resolvedPath = this.checkedPath(vaultPath)
    const key = normalizePath(resolvedPath)
    const trimmedName = name.trim() || DEFAULT_VAULT_NAME
    const existing = this.data.entries.find(e => normalizePath(e.path) === key)
    if (existing) {
      if (existing.vaultId && vaultId !== undefined && vaultId !== existing.vaultId) {
        throw new Error('Registered Vault identity mismatch')
      }
      return this.saveEntry({ ...existing, name: trimmedName, vaultId: vaultId === undefined ? existing.vaultId : vaultId })
    }
    const entry: VaultRegistryEntry = {
      id: randomUUID(),
      path: resolvedPath,
      name: trimmedName,
      vaultId: vaultId ?? null,
      lastOpenedAt: Date.now(),
    }
    return this.saveEntry(entry)
  }

  updateMeta(
    id: string,
    patch: { name?: string; vaultId?: string | null; lastOpenedAt?: number; path?: string; lastWalCheckpointOk?: boolean },
  ): VaultRegistryEntry | undefined {
    const entry = this.getById(id)
    if (!entry) return undefined
    if (entry.vaultId && patch.vaultId !== undefined && entry.vaultId !== patch.vaultId) {
      throw new Error('Registered Vault identity mismatch')
    }
    if (patch.path) entry.path = this.checkedPath(patch.path)
    if (patch.lastWalCheckpointOk !== undefined) entry.lastWalCheckpointOk = patch.lastWalCheckpointOk
    if (patch.name !== undefined && patch.name.trim()) entry.name = patch.name.trim()
    if (patch.vaultId !== undefined) entry.vaultId = patch.vaultId
    if (patch.lastOpenedAt !== undefined) entry.lastOpenedAt = patch.lastOpenedAt
    return this.saveEntry(entry)
  }

  setActive(id: string): VaultRegistryEntry {
    const entry = this.data.entries.find(e => e.id === id)
    if (!entry) {
      throw Object.assign(new Error('Vault entry not found'), { code: 'NOT_FOUND' })
    }
    return this.saveEntry({ ...entry, lastOpenedAt: Date.now() }, entry.id)
  }

  // Main supplies the session state, never the renderer. During a switch the
  // target is already being opened but is not yet the registry's activeId.
  removeVaultEntry(id: string, state: { readOnly: boolean; busy: boolean }): VaultListEntry[] {
    if (state.readOnly) throw Object.assign(new Error('READ_ONLY'), { code: 'READ_ONLY' })
    if (state.busy) throw Object.assign(new Error('HAS_ACTIVE_OP'), { code: 'HAS_ACTIVE_OP' })
    return this.remove(id)
  }

  // Also used internally to roll back provisional registrations.
  remove(id: string): VaultListEntry[] {
    if (!this.data.entries.some(e => e.id === id)) return this.list()
    if (this.data.activeId === id || this.data.entries.length <= 1) {
      throw Object.assign(new Error('Cannot remove the active Vault'), { code: 'HAS_ACTIVE_OP' })
    }
    this.persist({ ...this.data, entries: this.data.entries.filter(e => e.id !== id) })
    return this.list()
  }

  listPaths(): string[] {
    return this.data.entries.map(entry => this.checkedPath(entry.path))
  }

  safeListSnapshots(vaultRoot: string, expectedVaultId?: string): SnapshotEntry[] {
    try {
      return listSnapshots(this.checkedPath(vaultRoot), expectedVaultId)
    } catch {
      return []
    }
  }
}
