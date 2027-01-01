import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import type { ClipRequest, ClipStatus, TaxonomySnapshot, VaultSnapshot } from '@photo-crow/shared-types'
import { createClipping } from './clipping'

const url = 'https://media.example.invalid/image.png'
const ids = (): Pick<VaultSnapshot, 'vaultId' | 'sessionId'> => ({ vaultId: randomUUID(), sessionId: randomUUID() })

it('W1 · WEB-02 · six new folders and a requested pin outside the first 500 remain accessible', async () => {
  const folders = Array.from({ length: 510 }, (_, i) => ({
    id: randomUUID(), name: 'Folder ' + i, createdAt: i, parentId: null,
  }))
  const owner = {
    status: async () => ({ ...ids(), readOnly: false }) as VaultSnapshot,
    getTaxonomy: async () => ({ folders, tags: [] }) as unknown as TaxonomySnapshot,
    clipStatus: vi.fn(), importClip: vi.fn(),
  }
  const service = createClipping('', () => owner, vi.fn())
  const first = await service.context()
  expect(first.folders).toHaveLength(506)
  expect(first.moreFolders).toBe(true)
  expect(first.recentFolderIds).toEqual(folders.slice(-6).reverse().map(folder => folder.id))
  const expanded = await service.context([folders[501].id, folders[501].id, randomUUID()])
  expect(expanded.folders).toHaveLength(507)
  expect(expanded.folders.at(-1)?.id).toBe(folders[501].id)
})

it('W1 · WEB-02 · a read-only Vault cannot provide targets, accept a clip or retry an operation', async () => {
  const input = { ...ids(), url, opId: randomUUID() }
  const owner = {
    status: async () => ({ ...input, readOnly: true }) as unknown as VaultSnapshot,
    getTaxonomy: vi.fn(), clipStatus: vi.fn(), importClip: vi.fn(),
  }
  const download = vi.fn()
  const service = createClipping('', () => owner, vi.fn(), async () => {
    download()
    throw new Error('Unexpected download')
  })
  await expect(service.context()).rejects.toThrow(/VAULT_CHANGED|READ_ONLY/)
  await expect(service.status(input.vaultId, input.sessionId, input.opId, 'pair')).rejects.toThrow(/VAULT_CHANGED|READ_ONLY/)
  await expect(service.clip(input, 'pair')).rejects.toThrow(/VAULT_CHANGED|READ_ONLY/)
  for (const effect of [owner.getTaxonomy, owner.clipStatus, download, owner.importClip]) {
    expect(effect).not.toHaveBeenCalled()
  }
})

it('W1 · WEB-02 · reopening the same Vault during the download blocks both writers', async () => {
  const input = { ...ids(), url, opId: randomUUID() }
  const owner = (sessionId: string) => ({
    status: async () => ({ vaultId: input.vaultId, sessionId, readOnly: false }) as VaultSnapshot,
    getTaxonomy: vi.fn(),
    clipStatus: async (opId: string) => ({ opId, outcome: 'unknown' as const }),
    importClip: vi.fn(),
  })
  const first = owner(input.sessionId)
  const next = owner(randomUUID())
  let active = first
  const service = createClipping('', () => active, vi.fn(), async (_url, _temp, _signal, consume) => {
    active = next
    return consume('fixture')
  })
  await expect(service.clip(input, 'pair')).rejects.toThrow('VAULT_CHANGED')
  expect(active).toBe(next)
  expect(first.importClip).not.toHaveBeenCalled()
  expect(next.importClip).not.toHaveBeenCalled()
})

it('W1 · WEB-02 · simultaneous deliveries share one import only for the same pair and request', async () => {
  const target = ids()
  const input = { ...target, url, opId: randomUUID() }
  const result = { opId: input.opId, assetId: randomUUID(), outcome: 'imported' as const }
  const owner = {
    status: async () => ({ ...target, readOnly: false }) as VaultSnapshot,
    getTaxonomy: vi.fn(),
    clipStatus: async (opId: string) => ({ opId, outcome: 'unknown' as const }),
    importClip: vi.fn(async () => result),
  }
  const service = createClipping('', () => owner, vi.fn(), async (_url, _temp, _signal, consume) => consume('fixture'))
  const first = service.clip(input, 'pair')
  const repeat = service.clip(input, 'pair')
  await Promise.all([
    expect(service.clip(input, 'other')).rejects.toThrow('OP_CONFLICT'),
    expect(service.clip({ ...input, title: 'Other' }, 'pair')).rejects.toThrow('OP_CONFLICT'),
    expect(first).resolves.toEqual(result),
    expect(repeat).resolves.toEqual(result),
  ])
  expect(owner.importClip).toHaveBeenCalledTimes(1)
})

const workerPath = '../../../../extension/worker.js'
const protocolPath = '../../../../extension/protocol.js'
const id = 'hfnincgekddnlmgaoflcjhbohkfbacgj'
const getURL = (path: string) => 'chrome-extension://' + id + '/' + path
const popup = { id, url: getURL('popup.html') }
const web = { id, url: 'https://page.example.invalid/gallery', frameId: 0, tab: { id: 17 }, documentId: randomUUID() }
type Sender = typeof popup | typeof web
type Reply = { error?: string; result?: { token?: string; folders?: { name: string }[]; outcome?: string; fallback?: boolean } }
type Listener = (message: object, sender: Sender, respond: (reply: Reply) => void) => boolean

// Use copies on both boundaries. A restarted worker must recover from Chrome
// storage, not from mutations of references retained by a test double.
function storage(data: Record<string, unknown> = {}) {
  return {
    setAccessLevel: vi.fn(),
    async get(keys: string | string[] | null = null) {
      const names = keys === null ? Object.keys(data) : [keys].flat()
      return structuredClone(Object.fromEntries(names.filter(k => k in data).map(k => [k, data[k]])))
    },
    async set(values: object) { Object.assign(data, structuredClone(values)) },
    async remove(keys: string | string[]) { for (const key of [keys].flat()) delete data[key] },
    async clear() { for (const key of Object.keys(data)) delete data[key] },
  }
}

async function worker() {
  vi.useFakeTimers()
  vi.stubGlobal('pcText', undefined)
  const local = storage({ pair: { id: randomUUID(), secret: 'a'.repeat(64) } })
  const session = storage()
  let listener: Listener
  const event = () => ({ addListener: vi.fn() })
  vi.stubGlobal('chrome', {
    storage: { local, session },
    runtime: { id, getURL, onInstalled: event(), onMessage: { addListener(fn: Listener) { listener = fn } } },
    contextMenus: { create: vi.fn(), removeAll: vi.fn(), update: vi.fn(), onClicked: event() },
    action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn(), getBadgeText: vi.fn() },
    tabs: { onRemoved: event() },
  })
  vi.stubGlobal('navigator', { locks: { request: (_name: string, fn: () => unknown) => fn() } })
  const context = { ...ids(), name: 'Synthetic', locale: 'ru', folders: [{ id: randomUUID(), name: 'Pinned' }], tags: [] }
  const save = { action: 'save', opId: randomUUID(), vaultId: context.vaultId, sessionId: context.sessionId, name: context.name, url }
  const post = vi.fn(async ({ opId }: ClipRequest): Promise<ClipStatus> => ({ opId, outcome: 'imported' }))
  const lookup = vi.fn(async (opId: string): Promise<ClipStatus> => ({ opId, outcome: 'unknown' }))
  const call = vi.fn(async (_pair: unknown, path: string, input: ClipRequest) => {
    if (path === 'context') return structuredClone(context)
    if (path === 'clip/image') return post(structuredClone(input))
    if (path.startsWith('operations/')) return lookup(path.slice('operations/'.length))
    throw new Error('Unexpected route')
  })
  vi.doMock(protocolPath, () => ({ call, ClipRejection: class extends Error {} }))
  async function reload() {
    vi.clearAllTimers()
    vi.resetModules()
    await import(/* @vite-ignore */ workerPath)
  }
  await reload()
  function send(message: object, sender: Sender = popup) {
    return new Promise<Reply>(resolve => {
      if (!listener(structuredClone(message), sender, resolve)) resolve({ error: 'IGNORED' })
    })
  }
  return { context, send, post, lookup, reload, save, session, local }
}

afterEach(() => {
  vi.doUnmock(protocolPath)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('W1 · WEB-02 · duplicate popup delivery before and after worker restart reuses one operation', async () => {
  const { send, save, post, reload, local } = await worker()
  expect((await send(save)).error).toBeUndefined()
  expect((await send(save)).result?.outcome).toBe('imported')
  await reload()
  expect((await send(save)).result?.outcome).toBe('imported')
  expect((await send({ ...save, url: url + '?changed' })).error).toBe('OP_CONFLICT')
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0]).toMatchObject({ opId: save.opId, url })
  expect(JSON.stringify(await local.get())).not.toContain(url)
  // A new user action on the same URL is independent of a replay.
  expect((await send({ ...save, opId: randomUUID() })).error).toBeUndefined()
  expect(post).toHaveBeenCalledTimes(2)
})

it('W1 · WEB-02 · uncertain delivery waits for status and retries only the original input after unknown', async () => {
  const { send, save, post, lookup, reload } = await worker()
  post.mockRejectedValueOnce(new Error('OFFLINE'))
  expect((await send(save)).error).toBeTruthy()
  await reload()
  await send(save)
  expect(post).toHaveBeenCalledTimes(1)
  const retry = { action: 'check', opId: save.opId, retry: true }
  lookup.mockRejectedValueOnce(new Error('OFFLINE'))
  expect((await send(retry)).error).toBeTruthy()
  expect(lookup).toHaveBeenCalledWith(save.opId)
  expect(post).toHaveBeenCalledTimes(1)
  await send({ ...retry, retry: false })
  expect(post).toHaveBeenCalledTimes(1)
  lookup.mockClear()
  expect((await send(retry)).error).toBeUndefined()
  expect(lookup).toHaveBeenCalledWith(save.opId)
  expect(post).toHaveBeenCalledTimes(2)
  expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[1])
  expect(post.mock.calls[1][0]).toEqual(post.mock.calls[0][0])
})

it('W1 · WEB-02 · same Vault ID in a new session permits status but cannot replay an unknown operation', async () => {
  const { send, save, post, lookup, context } = await worker()
  post.mockRejectedValueOnce(new Error('OFFLINE'))
  expect((await send(save)).error).toBeTruthy()
  context.sessionId = randomUUID()
  const check = { action: 'check', opId: save.opId, retry: true }
  expect((await send(check)).error).toBe('VAULT_CHANGED')
  lookup.mockResolvedValueOnce({ opId: save.opId, outcome: 'imported' })
  expect((await send(check)).result?.outcome).toBe('imported')
  expect(lookup).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenCalledTimes(1)
})

it('W1 · WEB-02 · unknown after browser exit cannot replay a missing URL or replace it with a new one', async () => {
  const { send, save, post, lookup, reload, session } = await worker()
  post.mockRejectedValueOnce(new Error('OFFLINE'))
  expect((await send(save)).error).toBeTruthy()
  await session.clear()
  await reload()
  const answer = await send({ action: 'check', opId: save.opId, retry: true, url: url + '?other' })
  expect(lookup).toHaveBeenCalledWith(save.opId)
  expect(answer.error).toBe('INPUT_GONE')
  expect(post).toHaveBeenCalledTimes(1)
})

it('W1 · WEB-01 · content has no popup privileges, and a quick choice is bound to a top-level document and tab', async () => {
  const { send, post, save, context } = await worker()
  for (const sender of [web, { ...popup, id: 'foreign' }]) {
    for (const message of [{ action: 'view' }, save, { action: 'forget' }]) {
      expect((await send(message, sender)).error).toBeTruthy()
    }
  }
  const open = { action: 'quickOpen', url }
  const { result } = await send(open, web)
  expect(result?.token).toBeTruthy()
  expect(JSON.stringify(result)).not.toContain(context.vaultId)
  expect(JSON.stringify(result)).not.toContain(context.sessionId)
  const choose = { action: 'quickSave', token: result!.token, index: -1 }
  for (const sender of [{ ...web, frameId: 1 }, { ...web, tab: { id: 18 } }, { ...web, documentId: randomUUID() }]) {
    expect((await send(choose, sender)).error).toBeTruthy()
  }
  expect(post).not.toHaveBeenCalled()
  const fresh = (await send(open, web)).result!
  const confirmed = { ...choose, token: fresh.token }
  expect((await send(confirmed, web)).result?.outcome).toBe('imported')
  await send(confirmed, web)
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0]).toMatchObject({ url, pageUrl: web.url, vaultId: context.vaultId })
})

it('W1 · WEB-02 · recent targets, pinned order, deletion, isolation and expired quick gestures', async () => {
  const { context, send, save, post } = await worker()
  const folders = Array.from({ length: 7 }, (_, i) => ({ id: randomUUID(), name: 'F' + i }))
  context.folders = folders
  const pin = { action: 'pin', vaultId: context.vaultId, sessionId: context.sessionId, pinned: true }
  for (const folder of folders.slice(0, 6)) expect((await send({ ...pin, folderId: folder.id })).error).toBeUndefined()
  expect((await send({ ...pin, folderId: folders[6].id })).error).toBe('PIN_LIMIT')
  await send({ ...pin, folderId: folders[0].id, pinned: false })
  await send({ ...save, folderId: folders[6].id })
  const open = () => send({ action: 'quickOpen', url }, web)
  const full = (await open()).result!
  expect(full.folders?.map(f => f.name)).toEqual(['F5', 'F4', 'F3', 'F2', 'F1', 'F6'])
  context.folders.pop()
  const updated = (await open()).result!
  expect(updated.folders).toHaveLength(5)
  await vi.advanceTimersByTimeAsync(120001)
  const choose = { action: 'quickSave', index: -1, token: updated.token }
  expect((await send(choose, web)).error).toBe('EXPIRED')
  const another = (await open()).result!
  await send({ action: 'quickCancel', token: another.token }, web)
  expect((await send({ ...choose, token: another.token }, web)).error).toBe('EXPIRED')
  Object.assign(context, ids()) // same folder UUIDs, different Vault
  expect((await open()).result?.folders).toEqual([])
  expect(post).toHaveBeenCalledTimes(1)
})

it('W1 · WEB-02 · a stale quick choice cannot cross sessions or target a different folder by index', async () => {
  const { send, post, context } = await worker()
  const pin = { action: 'pin', vaultId: context.vaultId, sessionId: context.sessionId, pinned: true }
  const original = context.folders[0]
  const replacement = { id: randomUUID(), name: 'Other' }
  context.folders.push(replacement)
  for (const folder of [original, replacement]) {
    expect((await send({ ...pin, folderId: folder.id })).error).toBeUndefined()
  }
  const open = { action: 'quickOpen', url }
  const first = (await send(open, web)).result!
  expect(first.folders).toHaveLength(2)
  context.sessionId = randomUUID()
  expect((await send({ action: 'quickSave', token: first.token, index: 0 }, web)).error).toBeTruthy()
  expect(post).not.toHaveBeenCalled()
  const second = (await send(open, web)).result!
  const selected = second.folders![0]
  context.folders = context.folders.filter(folder => folder.name !== selected.name)
  const answer = await send({ action: 'quickSave', token: second.token, index: 0 }, web)
  expect(answer.result).toMatchObject({ outcome: 'imported', fallback: true })
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0].folderIds ?? []).toEqual([])
})

it('W1 · content.js finds <img> under transparent overlays via elementsFromPoint and suppresses Alt+contextmenu', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const vm = await import('node:vm')
  const source = readFileSync(resolve(import.meta.dirname, '../../../../extension/content.js'), 'utf8')

  class FakeImage {
    currentSrc: string
    src: string
    constructor(u: string) {
      this.currentSrc = u
      this.src = u
    }
    getAttribute(name: string) { return name === 'src' ? this.src : null }
    hasAttribute() { return false }
  }
  const overlay = { hasAttribute: () => false }
  const hiddenImg = new FakeImage('https://64.media.tumblr.com/hash/s1280x1920/art.pnj')
  const listeners = new Map<string, Array<(e: unknown) => void>>()
  const sendMessage = vi.fn(async () => ({ error: 'OFF' }))
  const elementsFromPoint = vi.fn(() => [overlay, hiddenImg])

  const makeEl = (tag: string) => {
    const el: Record<string, unknown> = {
      tag,
      dataset: {},
      classList: { add() {}, remove() {} },
      setAttribute() {},
      append() {},
      replaceChildren() {},
      focus() {},
      remove() {},
      showPopover() {},
      matches: () => true,
      checkVisibility: () => true,
      parentNode: null as unknown,
      attachShadow() { return { adoptedStyleSheets: [], append() {}, activeElement: null } },
    }
    return el
  }
  const docEl = { append(child: Record<string, unknown>) { child.parentNode = docEl } }
  const sandbox: Record<string, unknown> = {
    location: { protocol: 'https:', href: 'https://www.tumblr.com/post/1' },
    innerWidth: 1200,
    crypto: globalThis.crypto,
    URL,
    HTMLImageElement: FakeImage,
    CSSStyleSheet: class { replaceSync() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    setTimeout,
    pcText: (_l: string, k: string) => k,
    pcSites: { match: () => null },
    chrome: { runtime: { id: 'ext-id', onMessage: { addListener() {} }, sendMessage } },
    document: {
      documentElement: docEl,
      activeElement: null,
      images: [],
      createElement: makeEl,
      elementsFromPoint,
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
  }
  sandbox.window = sandbox
  sandbox.top = sandbox
  sandbox.globalThis = sandbox

  vm.runInNewContext(source, sandbox)

  const preventDefault = vi.fn()
  const stopPropagation = vi.fn()
  const stopImmediatePropagation = vi.fn()
  // Plain right-click without Alt must pass through untouched.
  for (const fn of listeners.get('contextmenu') ?? []) {
    fn({
      isTrusted: true, altKey: false, button: 2, clientX: 100, clientY: 120,
      composedPath: () => [overlay], preventDefault, stopPropagation, stopImmediatePropagation,
    })
  }
  expect(preventDefault).not.toHaveBeenCalled()
  expect(sendMessage).not.toHaveBeenCalled()

  // Alt+Right-click over transparent overlay pierces via elementsFromPoint.
  for (const fn of listeners.get('contextmenu') ?? []) {
    fn({
      isTrusted: true, altKey: true, button: 2, clientX: 100, clientY: 120,
      composedPath: () => [overlay], preventDefault, stopPropagation, stopImmediatePropagation,
    })
  }
  expect(elementsFromPoint).toHaveBeenCalledWith(100, 120)
  expect(preventDefault).toHaveBeenCalledTimes(1)
  expect(stopPropagation).toHaveBeenCalledTimes(1)
  expect(stopImmediatePropagation).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    action: 'quickOpen',
    url: 'https://64.media.tumblr.com/hash/s1280x1920/art.pnj',
  }))

  // Releasing Alt after Alt+Right-click suppresses browser menu focus hijack.
  const keyupPrevent = vi.fn()
  for (const fn of listeners.get('keyup') ?? []) {
    fn({ key: 'Alt', preventDefault: keyupPrevent })
  }
  expect(keyupPrevent).toHaveBeenCalledTimes(1)
})
