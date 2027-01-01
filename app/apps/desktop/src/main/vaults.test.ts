import { cpSync, lstatSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { VaultRegistry } from './vaults'
import { openVault } from '../../../../packages/storage/src/index'

const scratch = resolve(import.meta.dirname, '../../../../.scratch')
const dirs: string[] = []

function makeTempDir(prefix: string): string {
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('VaultRegistry (P1.2)', () => {
  function fixture() {
    const dir = makeTempDir('portable-registry-')
    const root = join(dir, 'Photo Crow')
    const profile = join(root, 'Data', 'Profile')
    const file = join(profile, 'vaults.json')
    mkdirSync(root)
    const registry = new VaultRegistry(profile, root)
    return { dir, root, profile, file, registry }
  }

  it('ERR-097 keeps the original folder on registry refusal and rolls back a late non-empty folder', () => {
    const { root, file, registry } = fixture()
    const dir = join(root, 'Empty')
    mkdirSync(dir)
    const inode = lstatSync(dir).ino
    const link = join(root, 'other-name')
    linkSync(file, link)
    expect(() => registry.prepareCreation(dir, 'Empty')).toThrow()
    expect(lstatSync(dir).ino).toBe(inode)
    rmSync(link)
    writeFileSync(join(dir, 'late'), 'keep')
    expect(() => registry.prepareCreation(dir, 'Empty')).toThrow()
    expect(registry.byPath(dir)).toBeUndefined()
    expect(readFileSync(join(dir, 'late'), 'utf8')).toBe('keep')
  })

  it('relocates the default Vault and adjacent libraries even if the original tree still exists', () => {
    const { dir, root, file, registry } = fixture()
    const initial = registry.getActive()
    registry.updateMeta(initial.id, { vaultId: 'default', lastWalCheckpointOk: false })
    const other = registry.register(join(root, 'Мои рисунки', 'Art'), 'Art', 'other')
    const outside = registry.register(join(dir, 'Photo Crow Archive'), 'Archive', 'external')
    registry.setActive(other.id)
    for (const path of registry.listPaths()) mkdirSync(path, { recursive: true })

    const data = JSON.parse(readFileSync(file, 'utf8'))
    expect(data.entries[0].portablePath).toBe('Data/Profile/Vault')
    expect(data.entries[1].portablePath).toBe('Мои рисунки/Art')
    expect(data.entries[0]).not.toHaveProperty('path')
    expect(data.entries[1]).not.toHaveProperty('path')
    expect(data.entries[2].path).toBe(outside.path)
    expect(data.entries[2]).not.toHaveProperty('portablePath')

    const copy = join(dir, 'Копия')
    cpSync(root, copy, { recursive: true })
    const moved = new VaultRegistry(join(copy, 'Data', 'Profile'), copy)
    expect(moved.getActive()).toMatchObject({ id: other.id, vaultId: 'other', path: join(copy, 'Мои рисунки', 'Art') })
    expect(moved.getById(initial.id)).toMatchObject({
      path: join(copy, 'Data', 'Profile', 'Vault'), vaultId: 'default', lastWalCheckpointOk: false,
    })
    expect(moved.getById(outside.id)?.path).toBe(outside.path)
    expect(moved.byPath(other.path)).toBeUndefined()
    expect(() => moved.updateMeta(other.id, { vaultId: 'foreign' })).toThrow(/identity/)
    moved.setActive(initial.id)
    expect(new VaultRegistry(join(copy, 'Data', 'Profile'), copy).getActive().id).toBe(initial.id)
    expect(new VaultRegistry(join(root, 'Data', 'Profile'), root).getActive().id).toBe(other.id)
  })

  it('does not persist an unverified library or reopen it with a missing identity', () => {
    const { root, profile, registry, file } = fixture()
    const pending = registry.register(join(root, 'Pending'), 'Pending')
    expect(new VaultRegistry(profile, root).getById(pending.id)).toBeUndefined()
    registry.updateMeta(pending.id, { vaultId: 'known' })
    expect(new VaultRegistry(profile, root).getById(pending.id)?.vaultId).toBe('known')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    saved.entries[1].vaultId = null
    writeFileSync(file, JSON.stringify(saved))
    expect(() => new VaultRegistry(profile, root)).toThrow()
  })

  it('P1.2 · ERR-096 rejects conflicting paths before loading or committing a registry', () => {
    const { root, profile, file, registry } = fixture()
    const active = registry.getActive()
    registry.updateMeta(active.id, { vaultId: 'first' })
    const other = registry.register(join(root, 'Art'), 'Art', 'second')
    const before = readFileSync(file, 'utf8')
    expect(() => registry.updateMeta(other.id, { path: active.path })).toThrow('INVALID_PORTABLE_VAULT_REGISTRY')
    expect(registry.getById(other.id)).toEqual(other)
    expect(readFileSync(file, 'utf8')).toBe(before)
    const data = JSON.parse(before)
    const original = data.entries[0].portablePath
    for (const path of process.platform === 'win32' ? [original, original.toUpperCase()] : [original]) {
      data.entries[1].portablePath = path
      const raw = JSON.stringify(data)
      writeFileSync(file, raw)
      expect(() => new VaultRegistry(profile, root)).toThrow('INVALID_PORTABLE_VAULT_REGISTRY')
      expect(readFileSync(file, 'utf8')).toBe(raw)
    }
  })

  it('keeps the installed profile format absolute', () => {
    const profile = makeTempDir('installed-registry-')
    const registry = new VaultRegistry(profile)
    const saved = JSON.parse(readFileSync(join(profile, 'vaults.json'), 'utf8'))
    expect(saved).toEqual({ version: 1, activeId: registry.getActive().id, entries: [registry.getActive()] })
    expect(saved.entries[0].path).toBe(join(profile, 'Vault'))
  })

  it('rejects ambiguous, absolute or escaping portable records without overwriting the registry', () => {
    const { root, profile, file } = fixture()
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    const original = saved.entries[0]
    for (const portablePath of ['../outside', 'a/../b', 'a\\..\\b', '/Vault', 'C:/Vault', '', 'app.asar/Vault']) {
      saved.entries[0] = { ...original, portablePath }
      const raw = JSON.stringify(saved)
      writeFileSync(file, raw)
      expect(() => new VaultRegistry(profile, root)).toThrow()
      expect(readFileSync(file, 'utf8')).toBe(raw)
    }
    saved.entries[0] = { ...original, path: join(root, 'other') }
    writeFileSync(file, JSON.stringify(saved))
    expect(() => new VaultRegistry(profile, root)).toThrow()
    delete saved.entries[0].portablePath
    saved.entries[0].path = 'Vault'
    writeFileSync(file, JSON.stringify(saved))
    expect(() => new VaultRegistry(profile, root)).toThrow()
    saved.entries[0] = { ...original, vaultId: 42 }
    writeFileSync(file, JSON.stringify(saved))
    expect(() => new VaultRegistry(profile, root)).toThrow()
  })

  it('does not follow a junction inserted after loading or on the next launch', () => {
    const { dir, root, profile, registry } = fixture()
    const candidate = registry.register(join(root, 'art', 'Vault'), 'Art', 'other')
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(root, 'art'), 'junction')
    expect(() => registry.getById(candidate.id)).toThrow()
    expect(() => registry.register(join(root, 'art', 'new'), 'Other')).toThrow()
    expect(() => new VaultRegistry(profile, root)).toThrow()
  })

  it('refuses a redirected profile or a registry with another hard link', () => {
    const { dir, root, profile, file, registry } = fixture()
    const alias = join(root, 'alias')
    symlinkSync(profile, alias, 'junction')
    expect(() => new VaultRegistry(alias, root)).toThrow()
    expect(() => new VaultRegistry(dir, root)).toThrow()
    const saved = readFileSync(file, 'utf8')
    const active = registry.getActive()
    linkSync(file, join(dir, 'copy.json'))
    expect(() => new VaultRegistry(profile, root)).toThrow()
    expect(() => registry.updateMeta(active.id, { name: 'changed' })).toThrow()
    expect(registry.getActive()).toEqual(active)
    expect(readFileSync(file, 'utf8')).toBe(saved)
  })
})

describe('VaultRegistry (MEDIUM-7)', () => {
  it('keeps the previous identity and path until the new location is verified', () => {
    const dir = makeTempDir('registry-')
    const registry = new VaultRegistry(dir)
    const active = registry.getActive()
    registry.updateMeta(active.id, { vaultId: 'known', lastWalCheckpointOk: false })
    const candidate = registry.locateExisting(join(dir, 'moved'), 'A', 'known')
    expect(candidate.id).toBe(active.id)
    expect(registry.getActive().path).toBe(active.path)
    expect(() => registry.register(active.path, 'B', 'different')).toThrow(/identity/)
    expect(() => registry.updateMeta(active.id, { vaultId: 'different' })).toThrow(/identity/)
    expect(new VaultRegistry(dir).getActive()).toMatchObject({ vaultId: 'known', lastWalCheckpointOk: false })
  })
  it('refuses removing the currently active Vault entry and allows removing inactive entries', () => {
    const userData = makeTempDir('vaults-')
    const reg = new VaultRegistry(userData)
    const active = reg.getActive()
    const second = reg.register(join(userData, 'Second'), 'Second Vault')

    expect(() => reg.remove(active.id)).toThrowError(/active/i)
    expect(reg.list()).toHaveLength(2)

    const remaining = reg.remove(second.id)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].id).toBe(active.id)
    expect(remaining[0].isActive).toBe(true)
  })

  it('ERR-041: safeListSnapshots marks foreign vault snapshots unverified when expectedVaultId is passed', () => {
    const dir = makeTempDir('reg-snaps-')
    const vaultA = openVault(join(dir, 'VaultA'))
    const vaultB = openVault(join(dir, 'VaultB'))
    const snapA = vaultA.createSnapshot('manual')
    const snapB = vaultB.createSnapshot('daily')
    const idA = vaultA.vaultId
    vaultA.close()
    vaultB.close()

    const reg = new VaultRegistry(join(dir, 'userData'))
    expect(reg.listPaths().length).toBeGreaterThanOrEqual(1)
    const snapsA = reg.safeListSnapshots(join(dir, 'VaultA'), idA)
    expect(snapsA.find(s => s.fileName === snapA.fileName)?.verified).toBe(true)

    const snapsBAsA = reg.safeListSnapshots(join(dir, 'VaultB'), idA)
    expect(snapsBAsA.find(s => s.fileName === snapB.fileName)?.verified).toBe(false)
  })
})
