import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import type { ClipRequest, ClipStatus } from '@photo-crow/shared-types'

const workerPath = '../../../../extension/worker.js'
const protocolPath = '../../../../extension/protocol.js'
const id = 'hfnincgekddnlmgaoflcjhbohkfbacgj'
const getURL = (path: string) => 'chrome-extension://' + id + '/' + path
const popup = { id, url: getURL('popup.html'), frameId: 0, tab: { id: 11 } }
const tab = { ...popup, url: getURL('batch.html'), tab: { id: 12 } }
const page = { ...popup, url: 'https://gallery.example.invalid/', tab: { id: 13 }, documentId: randomUUID() }
const candidate = (i: number) => ({ url: page.url + i + '.jpg', width: 400, height: 200, version: 'src' })
type Reply = { error?: string; result?: { runId: string; running: boolean; items: {status: string; url: string}[] } }
type Listener = (message: object, sender: typeof tab, respond: (reply: Reply) => void) => boolean

function store(data: Record<string, unknown> = {}) {
  return {
    data, setAccessLevel: vi.fn(),
    async get(keys: string | string[]) {
      return structuredClone(Object.fromEntries([keys].flat().map(key => [key, data[key]])))
    },
    async set(values: object) { Object.assign(data, structuredClone(values)) },
    async remove(keys: string | string[]) { for (const k of [keys].flat()) delete data[k] },
  }
}

async function fixture() {
  const pair = { id: randomUUID() }
  const local = store({ pair })
  const session = store()
  let listener: Listener
  let close: (tabId: number) => Promise<void>
  const event = () => ({ addListener: vi.fn() })
  const scan = { pageUrl: page.url, items: [candidate(1), candidate(2), candidate(3)] }
  const tabs = {
    sendMessage: vi.fn(async () => structuredClone(scan)), create: vi.fn(async () => tab.tab),
    onRemoved: { addListener(fn: typeof close) { close = fn } },
  }
  vi.stubGlobal('chrome', {
    storage: { local, session }, tabs,
    runtime: { id, getURL, onInstalled: event(), onMessage: { addListener(fn: Listener) { listener = fn } } },
    contextMenus: { update: vi.fn(), onClicked: event() },
    action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn() },
  })
  vi.stubGlobal('pcText', undefined)
  const folderId = randomUUID()
  const target = { vaultId: randomUUID(), sessionId: randomUUID() }
  const context = { ...target, readOnly: false, locale: 'en', name: 'Library', folders: [{ id: folderId, name: 'A' }] }
  const post = vi.fn(async ({ opId }: ClipRequest): Promise<ClipStatus> => ({ opId, outcome: 'imported' }))
  const cancel = vi.fn(async (_input: ClipRequest) => ({ cancelled: true }))
  const lookup = vi.fn(async (opId: string): Promise<ClipStatus> => ({ opId, outcome: 'unknown' }))
  const call = vi.fn(async (_pair: unknown, path: string, input: ClipRequest) => {
    if (path === 'context') return structuredClone(context)
    if (path === 'clip/image') return post(structuredClone(input))
    if (path === 'clip/cancel') return cancel(input)
    if (path.startsWith('operations/')) return lookup(path.slice('operations/'.length))
    throw new Error('Unexpected route')
  })
  vi.doMock(protocolPath, () => ({ call, ClipRejection: class extends Error {} }))
  async function reload() {
    vi.resetModules()
    await import(/* @vite-ignore */ workerPath)
  }
  await reload()
  function send(message: object, sender = tab) {
    return new Promise<Reply>(resolve => {
      if (!listener(structuredClone(message), sender, resolve)) resolve({ error: 'IGNORED' })
    })
  }
  const open = { action: 'batchOpen', ...target, tabId: page.tab.id, folderId }
  const start = { action: 'batchStart', runId: '', indices: [0, 1, 2], folderId }
  const step = (runId: string) => send({ action: 'batchStep', runId })
  return { send, open, start, step, scan, context, reload, lookup, post, cancel, local, session, tabs,
    removeTab: () => close(tab.tab.id) }
}

afterEach(() => {
  vi.doUnmock(protocolPath)
  vi.unstubAllGlobals()
})

it('W2.1/2 · WEB-01 · only the owning extension tab can select bounded, distinct HTTP(S) candidates', async () => {
  const { scan, send, open, start, tabs, local, post } = await fixture()
  scan.items = Array.from({ length: 101 }, (_, i) => candidate(i))
  expect((await send(open, page)).error).toBe('IGNORED')
  expect((await send(open, popup)).error).toBe('BATCH_LIMIT')
  scan.items = [
    { ...candidate(1), width: 399 }, { ...candidate(2), url: 'file:///file' },
    { ...candidate(3), url: page.url + 'a'.repeat(4096) }, { ...candidate(4), url: 'https://a:b@site.invalid/x' },
  ]
  expect((await send(open, popup)).error).toBe('BATCH_EMPTY')
  scan.items.push(candidate(5), candidate(5), { ...candidate(6), width: 1, height: 400 })
  await send(open, popup)
  expect(tabs.sendMessage).toHaveBeenCalledWith(page.tab.id, { action: 'collectImages' }, { frameId: 0 })
  expect((await send({ action: 'batchView' })).result?.items.map(i => i.url)).toEqual([candidate(5).url, candidate(6).url])
  expect((await send(start, page)).error).toBe('IGNORED')
  expect((await send(start, { ...tab, tab: page.tab })).error).toBe('EXPIRED')
  expect((await send({ action: 'forget' })).error).toBe('IGNORED')
  expect((await send({ ...start, indices: [1, 1] })).error).toBe('INVALID_REQUEST')
  expect((await send({ ...start, indices: [0], folderId: randomUUID() })).error).toBe('INVALID_REQUEST')
  expect(JSON.stringify(local.data)).not.toContain(page.url)
  expect(post).not.toHaveBeenCalled()
})

it('W2 · WEB-02 · deleted folder falls back to Inbox, then session switch stops the queue', async () => {
  const { send, open, start, step, context, post } = await fixture()
  await send(open, popup)
  context.readOnly = true
  expect((await send(start)).error).toBe('READ_ONLY')
  context.readOnly = false
  const runId = (await send(start)).result!.runId
  context.folders = []
  const first = await step(runId)
  expect(first.result).toMatchObject({ folderId: '', fallback: true, folders: [] })
  expect(first.result?.items[0]).toMatchObject({ status: 'saved', fallback: true })
  expect(post.mock.calls[0][0].folderIds).toBeUndefined()
  context.sessionId = randomUUID()
  const stopped = (await step(runId)).result!
  expect(stopped.running).toBe(false)
  expect(stopped.items[1]).toMatchObject({ status: 'error', error: 'VAULT_CHANGED' })
  expect(stopped.items[2].status).toBe('cancelled')
  expect(post).toHaveBeenCalledTimes(1)
})

it('W2.3 · WEB-02 · lost reply, worker restart, duplicate message and stale cancel do not replay a saved row', async () => {
  const { send, open, start, step, post, lookup, reload, local, session, removeTab } = await fixture()
  await send(open, popup)
  const runId = (await send(start)).result!.runId
  post.mockRejectedValueOnce(new Error('lost'))
  lookup.mockImplementationOnce(async opId => ({ opId, outcome: 'pending' }))
    .mockImplementationOnce(async opId => ({ opId, outcome: 'imported' }))
  expect((await step(runId)).result?.items[0].status).toBe('saving')
  expect(JSON.stringify(local.data)).not.toContain(page.url)
  await reload()
  expect((await step(runId)).result?.items[0].status).toBe('saved')
  expect(lookup.mock.calls.map(([opId]) => opId)).toEqual(Array(2).fill(post.mock.calls[0][0].opId))
  const stopped = await send({ action: 'batchCancel', runId })
  expect(stopped.result?.items.map(i => i.status)).toEqual(['saved', 'cancelled', 'cancelled'])
  await step(runId)
  expect((await send(start)).error).toBe('EXPIRED')
  expect((await send({ ...start, runId })).error).toBe('INVALID_REQUEST')
  const retry = (await send({ ...start, runId, indices: [1] })).result!
  await send({ action: 'batchCancel', runId })
  const result = await step(retry.runId)
  expect(result.result?.items.map(i => i.status)).toEqual(['saved', 'saved', 'cancelled'])
  expect(post.mock.calls.map(([input]) => input.url)).toEqual([candidate(1).url, candidate(2).url])
  expect(local.data.pending).toBeUndefined()
  await removeTab()
  expect(session.data.batch).toBeUndefined()
})

it('W2.3 · WEB-02 · a long download ending before import releases the next item after a status check', async () => {
  const { send, open, start, step, post, lookup, local } = await fixture()
  await send(open, popup)
  const runId = (await send({ ...start, indices: [0, 1] })).result!.runId
  post.mockRejectedValueOnce(new Error('lost'))
  lookup.mockImplementationOnce(async opId => ({ opId, outcome: 'pending' }))
  expect((await step(runId)).result?.items[0].status).toBe('saving')
  expect((await step(runId)).result?.items[0]).toMatchObject({ status: 'error', error: 'DOWNLOAD_FAILED' })
  expect(local.data.pending).toBeUndefined()
  expect((await step(runId)).result?.items[1].status).toBe('saved')
  expect(post).toHaveBeenCalledTimes(2)
})

it('ERR-099 · W2.3 · WEB-02 · delivery starts between reading the queue and persisting stopBatch', async () => {
  const { send, open, start, step, post, cancel, session, local } = await fixture()
  await send(open, popup)
  const runId = (await send(start)).result!.runId
  const write = session.set
  let delivery!: Promise<Reply>
  let finish!: () => void
  const started = new Promise<void>(resolve => {
    post.mockImplementationOnce(({ opId }) => new Promise(done => {
      finish = () => done({ opId, outcome: cancel.mock.calls.length ? 'cancelled' : 'imported' })
      resolve()
    }))
  })
  session.set = async values => {
    if ('stopBatch' in values) {
      delivery = step(runId)
      await started
    }
    await write(values)
  }
  const stopping = send({ action: 'batchCancel', runId })
  await started
  try {
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith({
      vaultId: open.vaultId, sessionId: open.sessionId, opId: post.mock.calls[0][0].opId,
    }))
  } finally {
    finish()
    await stopping
  }
  expect((await delivery).result?.items.map(item => item.status)).toEqual(Array(3).fill('cancelled'))
  expect(local.data.pending).toBeUndefined()
})

it.each([true, false])('ERR-100 · W2.3 · WEB-02 · W1 recovery retains current Inbox fallback=%s and prevents a blind retry', async fallback => {
  const { send, open, start, step, post, lookup, local, context, reload } = await fixture()
  await send(open, popup)
  const runId = (await send(start)).result!.runId
  if (fallback) context.folders = []
  local.data.fallback = !fallback
  post.mockRejectedValueOnce(new Error('lost'))
  lookup.mockRejectedValueOnce(new Error('OFFLINE'))
  const result = await step(runId)
  expect(result.result?.items[0]).toMatchObject({ status: 'error', error: 'BATCH_INTERRUPTED', retryable: false })
  expect(local.data.pending).toMatchObject({ opId: post.mock.calls[0][0].opId, fallback })
  await reload()
  expect((await send({ action: 'view' }, popup)).result).toMatchObject({ fallback })
  expect((await send({ ...start, runId })).error).toBe('PENDING')
  expect(post).toHaveBeenCalledTimes(1)
})

it('ERR-100 · W2.3 · WEB-02 · a completed batch row clears the W1 fallback flag', async () => {
  const { send, open, start, step, local, context } = await fixture()
  await send(open, popup)
  const runId = (await send(start)).result!.runId
  context.folders = []
  local.data.fallback = true
  expect((await step(runId)).result?.items[0]).toMatchObject({ status: 'saved', fallback: true })
  expect(local.data.fallback).toBeUndefined()
})

it('W3.1 · WEB-01 · worker rechecks the site, file identity, page and selected indices before delivery', async () => {
  const { send, open, start, step, scan, post, local } = await fixture()
  const pageUrl = 'https://www.pinterest.com/pin/12345/'
  const thumb = 'https://i.pinimg.com/736x/ab/cd/ef/abcdef0123456789abcdef0123456789.png'
  const url = thumb.replace('/736x/', '/originals/')
  const site = { url, pageUrl, version: 'original', author: 'A\nB', title: 'T'.repeat(300) }
  const row = { ...candidate(1), url: thumb, site }
  const choose = { ...start, indices: [0], siteIndices: [0] }
  for (const bad of [
    { url: 'file:///image' }, { url: 'http://127.0.0.1/pin.png' }, { url: url.replace('i.', 'a:b@i.') },
    { url: url.replace('i.', 'i.fake.') }, { url: url.replace('com/', 'com:8080/') },
    { url: url.replace('ab/', 'aa/') }, { url: url + '?x=' + 'x'.repeat(4096) },
    { pageUrl: pageUrl + 'other' }, { pageUrl: 'http://localhost/' }, { version: 'large' },
  ]) {
    scan.pageUrl = pageUrl
    const forged = { ...row, site: { ...site, ...bad } }
    scan.items = [forged]
    await send(open, popup)
    expect((await send(choose)).error).toBe('INVALID_REQUEST')
    expect((await send({ action: 'batchView' })).result?.items[0]).toMatchObject({ url: thumb, useSite: false })
  }
  scan.pageUrl = 'https://www.pinterest.com.invalid/pin/12345/'
  scan.items = [row]
  await send(open, popup)
  expect((await send(choose)).error).toBe('INVALID_REQUEST')
  scan.pageUrl = pageUrl + '?view=1'
  scan.items = [row, { ...row, url: thumb.replace('736x', '564x') }, candidate(2)]
  await send(open, popup)
  expect((await send({ action: 'batchView' })).result?.items).toHaveLength(2)
  expect((await send({ ...choose, siteIndices: [1] })).error).toBe('INVALID_REQUEST')
  expect((await send(choose, page)).error).toBe('IGNORED')
  expect(post).not.toHaveBeenCalled()
  const runId = (await send({ ...choose, url: 'http://localhost/' })).result!.runId
  await step(runId)
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0]).toMatchObject({ url, pageUrl, author: 'A B', title: 'T'.repeat(256) })
  expect(JSON.stringify(local.data)).not.toContain('pinimg')
})

it.each([
  {
    id: 'W4.1', pageUrl: 'https://x.com/artist/status/123',
    loaded: 'https://pbs.twimg.com/media/Test?format=jpg&name=small',
    url: 'https://pbs.twimg.com/media/Test?format=jpg&name=orig',
    invalid: ['https://pbs.twimg.com/media/Other?format=jpg&name=orig',
      'https://pbs.twimg.com/media/Test?format=png&name=orig', 'https://pbs.twimg.com/media/Test?format=jpg&name=large'],
  },
  {
    id: 'W4.2', pageUrl: 'https://www.pixiv.net/artworks/42',
    loaded: 'https://i.pximg.net/img-master/img/2025/01/02/03/04/05/42_p1_master1200.jpg',
    url: 'https://i.pximg.net/img-original/img/2025/01/02/03/04/05/42_p1.png',
    invalid: ['https://i.pximg.net/img-original/img/2025/01/02/03/04/05/42_p0.png',
      'https://i.pximg.net/img-original/img/2025/01/02/03/04/05/43_p1.png',
      'https://i.pximg.net/img-original/img/2025/01/02/03/04/06/42_p1.png'],
  },
])('$id · WEB-01/02 · worker validates media identity, strips page parameters and rejects restricted rows',
  async ({ id, pageUrl, loaded, url, invalid }) => {
    const { scan, send, open, start, step, post, session } = await fixture()
    const choose = { ...start, indices: [0], siteIndices: [0] }
    const site = { url, pageUrl, version: 'original', author: 'Painter', title: 'Light' }
    const row = { ...candidate(1), url: loaded, site }
    scan.pageUrl = pageUrl + '?view=omit#omit'
    scan.items = [{ ...row, url: loaded + (loaded.includes('?') ? '&' : '?') + 'extra=omit' }]
    expect((await send(open, popup)).error).toBe('BATCH_RESTRICTED')
    for (const bad of [...invalid, url + (url.includes('?') ? '&' : '?') + 'extra=omit',
      url.replace('https:', 'http:'), url.replace('//', '//a:b@'), url.replace('/img-', ':8080/img-').replace('/media/', ':8080/media/'),
      url.replace(/(net|com)\//, '$1.invalid/')]) {
      const forged = { ...row, site: { ...site, url: bad } }
      scan.items = [forged]
      await send(open, popup)
      expect((await send(choose)).error).toBe('INVALID_REQUEST')
    }
    if (id === 'W4.2') {
      scan.pageUrl = pageUrl + '1'
      const forged = { ...row, site: { ...site, pageUrl: scan.pageUrl } }
      scan.items = [forged]
      await send(open, popup)
      expect((await send(choose)).error).toBe('INVALID_REQUEST')
      scan.pageUrl = pageUrl + '?view=omit'
    }
    expect(post).not.toHaveBeenCalled()
    scan.items = [row]
    await send(open, popup)
    expect(JSON.stringify(session.data)).not.toContain('omit')
    const runId = (await send(choose)).result!.runId
    await step(runId)
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][0]).toMatchObject({ url, pageUrl, author: id === 'W4.1' ? '@artist' : 'Painter', title: 'Light' })
  })
