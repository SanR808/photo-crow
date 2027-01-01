import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { VaultRegistry } from './vaults'

const writable = { readOnly: false, busy: false }

function withProfile(check: (root: string, registry: VaultRegistry) => void) {
  const scratch = resolve(import.meta.dirname, '../../../../.scratch')
  mkdirSync(scratch, { recursive: true })
  const root = mkdtempSync(join(scratch, 'registry-remove-'))
  try {
    check(root, new VaultRegistry(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('forgets missing and existing inactive entries across restart without modifying their folders', () => {
  withProfile((root, registry) => {
    const active = registry.getActive()
    const missing = registry.register(join(root, 'missing'), 'Missing', 'missing')
    const existing = registry.register(join(root, 'existing'), 'Existing', 'existing')
    mkdirSync(existing.path)
    const file = join(existing.path, 'original.bin')
    const bytes = Buffer.from([0, 128, 255])
    writeFileSync(file, bytes)
    expect(registry.list()).toContainEqual(expect.objectContaining({ id: missing.id, exists: false }))
    expect(registry.removeVaultEntry(missing.id, writable)).toContainEqual(
      expect.objectContaining({ id: existing.id, exists: true }),
    )
    expect(new VaultRegistry(root).getById(missing.id)).toBeUndefined()
    expect(registry.removeVaultEntry(existing.id, writable)).toEqual([
      expect.objectContaining({ id: active.id, isActive: true }),
    ])
    expect(new VaultRegistry(root).listPaths()).toEqual([active.path])
    expect(existsSync(missing.path)).toBe(false)
    expect(readFileSync(file)).toEqual(bytes)
  })
})

it.each([
  { target: 'last', state: writable, code: 'HAS_ACTIVE_OP' },
  { target: 'active', state: writable, code: 'HAS_ACTIVE_OP' },
  { target: 'snapshot', state: { readOnly: true, busy: false }, code: 'READ_ONLY' },
  { target: 'switching', state: { readOnly: false, busy: true }, code: 'HAS_ACTIVE_OP' },
])('refuses removal ($target) without changing the registry', ({ target, state, code }) => {
  withProfile((root, registry) => {
    const active = registry.getActive()
    const other = target === 'last' ? undefined : registry.register(join(root, 'other'), 'Other', 'other')
    const id = target === 'active' || !other ? active.id : other.id
    const path = join(root, 'vaults.json')
    const before = readFileSync(path)
    const entries = registry.list()
    expect(() => registry.removeVaultEntry(id, state)).toThrow(expect.objectContaining({ code }))
    expect(readFileSync(path)).toEqual(before)
    expect(registry.list()).toEqual(entries)
  })
})

it.each([
  { portable: false, name: 'Новая папка' },
  { portable: true, name: 'Новая папка' },
  { portable: false, name: 'OLD' },
])('reopens a renamed Vault without duplicating it ($name, portable=$portable)', ({ portable, name }) => {
  const scratch = resolve(import.meta.dirname, '../../../../.scratch')
  mkdirSync(scratch, { recursive: true })
  const root = mkdtempSync(join(scratch, 'registry-rename-'))
  try {
    const profile = join(root, 'Data', 'Profile')
    const load = () => new VaultRegistry(profile, portable ? root : undefined)
    const registry = load()
    const snapshot = { vaultId: 'known', vaultName: 'Old' }
    const old = registry.register(join(root, 'Old'), snapshot.vaultName, snapshot.vaultId)
    mkdirSync(old.path)
    const target = join(root, name)
    renameSync(old.path, target)

    const candidate = registry.locateExisting(target, snapshot.vaultName, snapshot.vaultId)
    expect(candidate.id).toBe(old.id)
    expect(load().getById(old.id)).toMatchObject({ path: old.path, name: old.name })
    expect(() => registry.confirmOpen(candidate, { ...snapshot, vaultId: 'foreign' })).toThrow(/identity/)
    expect(registry.getById(old.id)).toEqual(old)

    registry.confirmOpen(candidate, snapshot)
    registry.setActive(candidate.id)
    const restarted = load()
    restarted.confirmOpen(restarted.getActive(), snapshot)
    const saved = load()
    expect(saved.getActive()).toMatchObject({ id: old.id, path: target, name })
    expect(saved.listPaths()).not.toContain(old.path)
    expect(saved.list().filter(v => v.vaultId === snapshot.vaultId)).toEqual([
      expect.objectContaining({ id: old.id, name, exists: true }),
    ])
    if (portable) {
      const data = JSON.parse(readFileSync(join(profile, 'vaults.json'), 'utf8'))
      expect(data.entries[1].portablePath).toBe(name)
      expect(data.entries[1]).not.toHaveProperty('path')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
