import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FOLDER_COLORS, FOLDER_ICONS, type FolderStyle } from '@photo-crow/shared-types'
import { createFolderStyleHandlers } from './folder-styles'
import { parseFolderStyleArgs } from './ipc'

const first = { vaultId: randomUUID(), sessionId: randomUUID(), readOnly: false }
const second = { vaultId: randomUUID(), sessionId: randomUUID(), readOnly: false }
const session = first.sessionId
const folder = randomUUID()
const child = randomUUID()
const games: FolderStyle = { iconId: 'games', colorHex: FOLDER_COLORS.blue }
const portrait: FolderStyle = { iconId: 'portrait', colorHex: null }
const reset: FolderStyle = { iconId: 'default', colorHex: null }

describe('118 · folder style IPC', () => {
  it('accepts the complete icon and color palette, including independent defaults', () => {
    for (const iconId of FOLDER_ICONS) {
      for (const colorHex of Object.values(FOLDER_COLORS)) {
        const args = [session, folder, { iconId, colorHex }]
        expect(parseFolderStyleArgs(args)).toEqual(args)
      }
    }
  })

  it('rejects extra arguments, unknown icons, arbitrary CSS and client-supplied paths or vaults', () => {
    for (const args of [
      [session, folder], [session, folder, games, first.vaultId], ['session', folder, games],
      [session, '__proto__', games], [session, folder, null], [session, folder, [games]],
      [session, folder, { iconId: 'games' }], [session, folder, { colorHex: null }],
      [session, folder, { ...games, iconId: 'constructor' }], [session, folder, { ...games, iconId: '<svg/>' }],
      [session, folder, { ...games, colorHex: 'url(x)' }], [session, folder, { ...games, colorHex: '#123456' }],
      [session, folder, { ...games, path: '../x' }], [session, folder, { ...games, vaultId: second.vaultId }],
    ]) expect(() => parseFolderStyleArgs(args)).toThrow('IPC_INVALID_ARGS')
  })
})

describe('118 · folder-styles-v1.json', () => {
  let dir: string
  let path: string
  let active: typeof first | null
  let live: Set<string>
  const handlers = () => createFolderStyleHandlers(dir, () => active, async () => live)

  beforeEach(() => {
    const scratch = resolve('.scratch')
    mkdirSync(scratch, { recursive: true })
    dir = mkdtempSync(join(scratch, 'folder-styles-'))
    path = join(dir, 'folder-styles-v1.json')
    active = first
    live = new Set([folder, child])
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('merges concurrent edits, persists across restart and isolates identical folder IDs by vault', async () => {
    const store = handlers()
    expect(store.get([session])).toEqual({})
    expect(readdirSync(dir)).toEqual([])
    await Promise.all([store.set([session, folder, games]), store.set([session, child, portrait])])
    expect(handlers().get([session])).toEqual({ [folder]: games, [child]: portrait })
    active = second
    expect(store.get([second.sessionId])).toEqual({})
    expect(() => store.get([session])).toThrow('IPC_DENIED')
    expect(() => store.get([second.sessionId, first.vaultId])).toThrow('IPC_INVALID_ARGS')
    await store.set([second.sessionId, folder, portrait])
    active = first
    await store.set([session, folder, reset])
    expect(handlers().get([session])).toEqual({ [child]: portrait })
    await store.set([session, child, reset])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      version: 1, vaults: { [second.vaultId]: { [folder]: portrait } },
    })
    expect(readdirSync(dir)).toEqual(['folder-styles-v1.json'])
  })

  it('shows saved styles in a snapshot but refuses edits and resets', async () => {
    const store = handlers()
    await store.set([session, folder, games])
    const before = readFileSync(path)
    active = { ...first, readOnly: true, sessionId: randomUUID() }
    expect(store.get([active.sessionId])).toEqual({ [folder]: games })
    for (const style of [portrait, reset]) {
      await expect(store.set([active.sessionId, folder, style])).rejects.toThrow('READ_ONLY')
    }
    expect(readFileSync(path)).toEqual(before)
  })

  it('rechecks session, vault and snapshot status after awaiting the catalog', async () => {
    const store = handlers()
    for (const next of [null, second, { ...first, vaultId: second.vaultId }, { ...first, readOnly: true }]) {
      active = first
      const saving = store.set([session, folder, games])
      active = next
      await expect(saving).rejects.toThrow(next?.readOnly ? 'READ_ONLY' : 'IPC_DENIED')
    }
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses a deleted folder without disrupting edits to live folders', async () => {
    const store = handlers()
    await store.set([session, folder, games])
    live.delete(folder)
    await expect(store.set([session, folder, portrait])).rejects.toThrow('IPC_DENIED')
    await store.set([session, child, portrait])
    expect(store.get([session])[child]).toEqual(portrait)
  })

  it('preserves malformed data, including corruption in another vault', async () => {
    const store = handlers()
    for (const raw of [
      '{', '{"version":2,"vaults":{}}', '{"version":1,"vaults":{"__proto__":{}}}',
      JSON.stringify({ version: 1, vaults: { [first.vaultId]: { bad: games } } }),
      JSON.stringify({ version: 1, vaults: { [second.vaultId]: { [folder]: { ...games, colorHex: 'red' } } } }),
    ]) {
      writeFileSync(path, raw)
      expect(() => store.get([session])).toThrow('FOLDER_STYLES_UNAVAILABLE')
      await expect(store.set([session, folder, games])).rejects.toThrow('FOLDER_STYLES_UNAVAILABLE')
      expect(readFileSync(path, 'utf8')).toBe(raw)
    }
  })

  it('refuses linked files without altering their contents', async () => {
    const store = handlers()
    const raw = '{"version":1,"vaults":{}}'
    writeFileSync(path, raw)
    linkSync(path, join(dir, 'linked.json'))
    expect(() => store.get([session])).toThrow('FOLDER_STYLES_UNAVAILABLE')
    await expect(store.set([session, folder, games])).rejects.toThrow('FOLDER_STYLES_UNAVAILABLE')
    expect(readFileSync(path, 'utf8')).toBe(raw)
  })
})
