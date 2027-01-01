import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createBridge, extensionOrigin } from './bridge'

const profile = vi.hoisted(() => ({ path: '', secure:true }))
const fault = vi.hoisted(() => ({ writes:0, locked:false }))
vi.mock('node:fs', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (fault.writes && String(args[0]).includes('clip-bridge.json')) {
        fault.writes--
        throw new Error('EACCES')
      }
      fs.writeFileSync(...args)
    },
    unlinkSync: (path: Parameters<typeof fs.unlinkSync>[0]) => {
      if (fault.locked && String(path).endsWith('clip-bridge.json')) throw new Error('EBUSY')
      fs.unlinkSync(path)
    },
  }
})
vi.mock('electron', () => ({
  app: { getPath: () => profile.path, getVersion: () => '0.0.5' },
  safeStorage: {
    isEncryptionAvailable: () => profile.secure,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  },
}))

const scratch = resolve('.scratch')
const target = { name:'Synthetic', sessionId:randomUUID(), vaultId:randomUUID(), folders:[], tags:[] }
const context = vi.fn(async () => target)
const clip = vi.fn(async ({ opId }: {opId:string}) => ({ opId, outcome:'imported' as const }))
const cancelClip = vi.fn(async () => ({ cancelled: true }))
const status = vi.fn(async (_vaultId:string, _sessionId:string, opId:string) => ({ opId, outcome:'unknown' as const }))
let bridge: ReturnType<typeof createBridge>
let port: number

beforeEach(async () => {
  mkdirSync(scratch, { recursive:true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  profile.path = mkdtempSync(join(scratch,'web01-'))
  profile.secure = true
  bridge = createBridge({ context, clip, status, cancelClip })
  expect((await bridge.resume()).enabled).toBe(false)
  port = (await bridge.enable()).port!
  expect(port).toBeTruthy()
})
afterEach(() => {
  fault.writes = 0
  fault.locked = false
  vi.restoreAllMocks()
  vi.clearAllMocks()
  bridge.shutdown()
  if (dirname(realpathSync.native(profile.path)) === scratch && /^web01-\w{6}$/.test(basename(profile.path))) {
    rmSync(profile.path,{ recursive:true,maxRetries:5 })
  }
})

function http(method: string, path: string, headers: Record<string,string> = {}, body?: string) {
  return new Promise<{ status: number; body: string; cors?: string }>((ok,fail) => {
    const req = request({ method,host:'127.0.0.1', port, path:'/api/v1/' + path, headers,agent:false }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => ok({status:res.statusCode!,body:text,cors:res.headers['access-control-allow-origin']}))
    })
    req.once('error', fail)
    req.end(body)
  })
}

type Pairing = { id:string; secret:string }
async function make(pair:Pairing, path:string, input:unknown = {}, origin = extensionOrigin) {
  const nonce = randomBytes(16).toString('hex')
  const response = await http('GET', 'challenge?id=' + pair.id + '&nonce=' + nonce)
  expect(response.status).toBe(200)
  const challenge = JSON.parse(response.body)
  const binding = ['pc1',port,pair.id,nonce,challenge.token].join('|')
  const sign = (prefix:string) => createHmac('sha256',Buffer.from(pair.secret,'hex')).update(prefix + '|' + binding).digest()
  expect(challenge.proof === sign('desktop').toString('base64')).toBe(true)
  const key = sign('session')
  const post = path === 'pair' || path === 'clip/image' || path === 'clip/cancel' || path === 'clip/media-ytdlp'
  const method = post ? 'POST' : 'GET'
  const aad = method + '|/api/v1/' + path
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm',key,iv)
  cipher.setAAD(Buffer.from('request|' + aad))
  const data = Buffer.concat([iv,cipher.update(JSON.stringify(input),'utf8'),cipher.final(),cipher.getAuthTag()])
  return {
    send(tamper = false, route = path) {
      const bytes = Buffer.from(data)
      if (tamper) bytes[12] ^= 1
      const sealed = bytes.toString('base64')
      return post ? http(method,route,{ Origin:origin, 'Content-Type':'application/json', 'X-Ticket':challenge.token },JSON.stringify(sealed))
        : http(method,route,{ 'X-Photo-Crow':sealed, 'X-Ticket':challenge.token })
    },
    read(body: string, tamper = false) {
      const bytes = Buffer.from(JSON.parse(body),'base64')
      if (tamper) bytes[12] ^= 1
      const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12))
      cipher.setAAD(Buffer.from('response|' + aad))
      cipher.setAuthTag(bytes.subarray(-16))
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString('utf8'))
    },
  }
}

async function pair() {
  const code = (await bridge.pair()).code!
  const req = await make({ id:'new', secret:code }, 'pair')
  const res = await req.send()
  expect(res.status).toBe(200)
  expect((await req.send()).status).toBe(401)
  expect(bridge.state().code === undefined).toBe(true)
  return req.read(res.body).result as Pairing
}

it('WEB-01 limits public discovery and rejects wrong Host, unknown Origin and missing authorization', async () => {
  const health = await http('GET','health')
  expect(JSON.parse(health.body)).toEqual({ ok:true, app:'Photo Crow', version:'0.0.5' })
  expect((await http('GET','health',{ Host:'localhost:' + port })).status).toBe(403)
  expect((await http('GET','health',{ Origin:'https://example.invalid' })).status).toBe(403)
  expect((await http('POST','pair',{ Origin:'null' })).status).toBe(403)
  expect((await http('POST','clip/image')).status).toBe(403)
  expect((await http('GET','context')).status).toBe(401)
  expect((await http('OPTIONS','clip/image',{ Origin:extensionOrigin }))).toMatchObject({ status:204, cors:extensionOrigin })
  expect(context).not.toHaveBeenCalled()
  expect(clip).not.toHaveBeenCalled()
})

it('W5.1 · WEB-03 · even a paired extension cannot start a media tool', async () => {
  const request = await make(await pair(), 'clip/media-ytdlp', {
    vaultId: target.vaultId, sessionId: target.sessionId, opId: randomUUID(), url: 'https://media.invalid/file.mp4',
  })
  expect(request.read((await request.send()).body)).toEqual({ error: 'INVALID_REQUEST' })
  expect(clip).not.toHaveBeenCalled()
})

it('W1 · WEB-01 · only bounded UUID lists can supplement the folder window', async () => {
  const credentials = await pair()
  for (const folderIds of ['folder', ['invalid'], Array.from({length: 14}, () => randomUUID())]) {
    const req = await make(credentials, 'context', { folderIds })
    expect(req.read((await req.send()).body)).toEqual({ error:'INVALID_REQUEST' })
  }
  expect(context).not.toHaveBeenCalled()
  const folderIds = Array.from({length: 13}, () => randomUUID())
  const valid = await make(credentials, 'context', { folderIds })
  expect(valid.read((await valid.send()).body).result).toEqual(target)
  expect(context).toHaveBeenCalledWith(folderIds)
})

it('WEB-01 authenticates both directions, binds method and path, consumes tickets on first use', async () => {
  const credentials = await pair()
  const payload = { vaultId:target.vaultId, sessionId:target.sessionId, opId:randomUUID(), url:'https://example.invalid/image.png' }
  const broken = await make(credentials, 'clip/image', payload)
  expect((await broken.send(true)).status).toBe(401)
  expect((await broken.send()).status).toBe(401)
  expect(clip).not.toHaveBeenCalled()
  const wrong = await make(credentials, 'context')
  expect((await wrong.send(false,'operations/' + payload.opId)).status).toBe(401)
  const req = await make(credentials,'context')
  const res = await req.send()
  expect(res.status).toBe(200)
  expect(res.body.includes(target.vaultId)).toBe(false)
  expect(req.read(res.body).result).toEqual(target)
  expect(() => req.read(res.body,true)).toThrow()
  expect((await req.send()).status).toBe(401)
  expect(context).toHaveBeenCalledTimes(1)
})

it('WEB-01 expired code, expired grant and revoked pairing cannot authorize subsequent requests', async () => {
  const old = (await bridge.pair()).code!
  const now = Date.now()
  const time = vi.spyOn(Date,'now').mockReturnValue(now + 121000)
  expect((await http('GET','challenge?id=new&nonce=' + randomBytes(16).toString('hex'))).status).toBe(401)
  expect(bridge.state().code === old).toBe(false)
  const credentials = await pair()
  const stale = await make(credentials, 'context')
  time.mockReturnValue(now + 137000)
  expect((await stale.send()).status).toBe(401)
  const revoked = await make(credentials, 'context')
  await bridge.revoke()
  expect((await revoked.send()).status).toBe(401)
  expect(context).not.toHaveBeenCalled()
})

it.each([1,2])('ERR-057 · revoke survives restart after %i failed writes', async failures => {
  const old = await pair()
  const file = join(profile.path,'clip-bridge.json')
  fault.writes = failures
  expect(await bridge.revoke()).toMatchObject({ paired:false, enabled:false })
  expect(fault.writes).toBe(0)
  if (existsSync(file)) expect(JSON.parse(readFileSync(file,'utf8')).sealed).toBeNull()
  bridge.shutdown()
  bridge = createBridge({ context, clip, status })
  expect(await bridge.resume()).toMatchObject({ paired:false, enabled:false })
  port = (await bridge.enable()).port!
  const challenge = 'challenge?id=' + old.id + '&nonce=' + randomBytes(16).toString('hex')
  expect((await http('GET',challenge)).status).toBe(401)
  await pair()
  expect((await http('GET',challenge)).status).toBe(401)
})

it('ERR-057 · a locked pairing file requires retry and prevents automatic resume', async () => {
  const old = await pair()
  fault.writes = 2
  fault.locked = true
  const failed = { enabled:false, paired:true, error:'REVOKE_FAILED' }
  expect(await bridge.revoke()).toMatchObject(failed)
  expect(await bridge.enable()).toMatchObject(failed)
  bridge.shutdown()
  bridge = createBridge({ context, clip, status })
  expect(await bridge.resume()).toMatchObject(failed)
  expect(await bridge.enable()).toMatchObject(failed)
  fault.locked = false
  expect(await bridge.revoke()).toEqual({ enabled:false, paired:false, port:null })
  bridge = createBridge({ context, clip, status })
  expect(await bridge.resume()).toEqual({ enabled:false, paired:false, port:null })
  port = (await bridge.enable()).port!
  expect((await http('GET','challenge?id=' + old.id + '&nonce=' + randomBytes(16).toString('hex'))).status).toBe(401)
})

it('W2.3 · WEB-01 · cancellation requires a signed POST with exactly three operation identifiers', async () => {
  const credentials = await pair()
  const payload = { vaultId: target.vaultId, sessionId: target.sessionId, opId: randomUUID() }
  expect((await http('POST', 'clip/cancel')).status).toBe(403)
  expect((await http('POST', 'clip/cancel', { Origin: extensionOrigin })).status).toBe(401)
  const wrongRoute = await make(credentials, 'clip/image', payload)
  expect((await wrongRoute.send(false, 'clip/cancel')).status).toBe(401)
  for (const input of [null, {}, { ...payload, pairingId: credentials.id }, { ...payload, opId: [payload.opId] },
    { ...payload, vaultId: 'invalid' }, { ...payload, sessionId: null }]) {
    const req = await make(credentials, 'clip/cancel', input)
    expect(req.read((await req.send()).body)).toEqual({ error: 'INVALID_REQUEST' })
  }
  expect(cancelClip).not.toHaveBeenCalled()
  const valid = await make(credentials, 'clip/cancel', payload)
  expect(valid.read((await valid.send()).body)).toEqual({ result: { cancelled: true } })
  expect((await valid.send()).status).toBe(401)
  expect(cancelClip).toHaveBeenCalledExactlyOnceWith(payload.vaultId, payload.sessionId, payload.opId, credentials.id)
  expect(clip).not.toHaveBeenCalled()
})

it('ERR-056 · only definite refusals of a save have an authenticated rejection flag', async () => {
  const credentials = await pair()
  const payload = { vaultId:target.vaultId, sessionId:target.sessionId, opId:randomUUID(), url:'https://example.invalid/a.png' }
  for (const code of ['ADDRESS_DENIED','VAULT_CHANGED','DOWNLOAD_FAILED','DOWNLOAD_TIMEOUT','DOWNLOAD_CANCELLED','UNAVAILABLE','OP_CONFLICT']) {
    clip.mockRejectedValueOnce(new Error(code))
    const req = await make(credentials,'clip/image',payload)
    const definite = !['UNAVAILABLE','OP_CONFLICT'].includes(code)
    expect(req.read((await req.send()).body)).toEqual({ error:code, ...(definite ? { rejected:true } : {}) })
  }
  status.mockRejectedValueOnce(new Error('VAULT_CHANGED'))
  const check = await make(credentials,'operations/' + payload.opId,payload)
  expect(check.read((await check.send()).body)).toEqual({ error:'VAULT_CHANGED' })
})

it('WEB-01 opt-out survives restart, unavailable protected storage fails closed', async () => {
  await pair()
  await bridge.disable()
  bridge = createBridge({ context, clip, status })
  expect(await bridge.resume()).toMatchObject({ enabled:false, paired:true, port:null })
  profile.secure = false
  expect(await bridge.enable()).toMatchObject({ enabled:false, error:'BRIDGE_STORAGE' })
})

it('065 · extension worker auto-clears ✓ badge after 3500ms without overwriting newer badge', async () => {
  vi.useFakeTimers()
  const origChrome = (globalThis as { chrome?: unknown }).chrome
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const localData: Record<string, unknown> = {
    pair: { id: 'p1', secret: 'a'.repeat(32) },
  }
  const sessionData: Record<string, unknown> = {}
  let messageListener: ((message: unknown, sender: { id: string; url: string }, respond: (r: unknown) => void) => boolean) | null = null
  let badgeText = ''
  const setBadgeText = vi.fn(async ({ text }: { text: string }) => { badgeText = text })
  const setBadgeBackgroundColor = vi.fn(async () => {})
  const setTitle = vi.fn(async () => {})
  const getBadgeText = vi.fn(async () => badgeText)
  const mockCall = vi.fn(async (_pair: unknown, route: string, input?: { opId?: string }) => {
    if (route === 'clip/image') return { opId: input?.opId, outcome: 'imported' }
    if (route === 'context') return { vaultId: 'v1', sessionId: 's1', name: 'Test', folders: [], tags: [] }
    return {}
  })
  const getStore = (store: Record<string, unknown>) => async (keys?: string | string[] | null) => {
    if (!keys) return { ...store }
    const list = Array.isArray(keys) ? keys : [keys]
    const out: Record<string, unknown> = {}
    for (const k of list) out[k] = store[k]
    return out
  }
  const makeArea = (store: Record<string, unknown>) => ({
    setAccessLevel: vi.fn(async () => {}),
    get: vi.fn(getStore(store)),
    set: vi.fn(async (obj: Record<string, unknown>) => { Object.assign(store, obj) }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k]
    }),
    clear: vi.fn(async () => { for (const k of Object.keys(store)) delete store[k] }),
  })
  const mockChrome = {
    storage: { local: makeArea(localData), session: makeArea(sessionData) },
    runtime: {
      id: 'ext-test-id',
      getURL: (p: string) => `chrome-extension://ext-test-id/${p}`,
      onInstalled: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn((fn: typeof messageListener) => { messageListener = fn }) },
    },
    contextMenus: { removeAll: vi.fn(async () => {}), create: vi.fn(), onClicked: { addListener: vi.fn() } },
    action: { setBadgeBackgroundColor, setBadgeText, setTitle, getBadgeText, openPopup: vi.fn(async () => {}) },
    tabs: { create: vi.fn(async () => {}) },
  }
  const workerPath = '../../../../extension/worker.js'
  const protocolPath = '../../../../extension/protocol.js'
  const send = (message: Record<string, unknown>) =>
    new Promise<{ result?: unknown; error?: string }>(resolveResp => {
      messageListener!(message, { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/popup.html' }, r => resolveResp(r as { result?: unknown; error?: string }))
    })
  try {
    ;(globalThis as { chrome?: unknown }).chrome = mockChrome
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks: { request: (_name: string, fn: () => unknown) => fn() } },
    })
    vi.resetModules()
    vi.doMock(protocolPath, () => ({ call: mockCall, ClipRejection: class ClipRejection extends Error {} }))
    await import(/* @vite-ignore */ workerPath)
    expect(messageListener).toBeTypeOf('function')

    // (a) Successful clip sets ✓ and clears it to '' after 3500ms.
    const res1 = await send({ action: 'save', opId:randomUUID(), url: 'https://example.invalid/1.png', vaultId: 'v1', sessionId: 's1', name: 'Test' })
    expect(res1.error).toBeUndefined()
    expect(badgeText).toBe('✓')
    await vi.advanceTimersByTimeAsync(3499)
    expect(badgeText).toBe('✓')
    await vi.advanceTimersByTimeAsync(1)
    expect(badgeText).toBe('')

    // (b) If a newer badge ('!') is set before 3500ms, the old timer must NOT overwrite it.
    const res2 = await send({ action: 'save', opId:randomUUID(), url: 'https://example.invalid/2.png', vaultId: 'v1', sessionId: 's1', name: 'Test' })
    expect(res2.error).toBeUndefined()
    expect(badgeText).toBe('✓')
    await vi.advanceTimersByTimeAsync(1000)
    mockCall.mockRejectedValueOnce(new Error('OFFLINE'))
    const resErr = await send({ action: 'save', opId:randomUUID(), url: 'https://example.invalid/3.png', vaultId: 'v1', sessionId: 's1', name: 'Test' })
    expect(resErr.error).toBe('OFFLINE')
    expect(badgeText).toBe('!')
    await vi.advanceTimersByTimeAsync(5000)
    expect(badgeText).toBe('!')
  } finally {
    vi.doUnmock(protocolPath)
    vi.useRealTimers()
    if (origChrome === undefined) delete (globalThis as { chrome?: unknown }).chrome
    else (globalThis as { chrome?: unknown }).chrome = origChrome
    if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator)
  }
})

it('WEB-01 · Gecko binds only the authenticated profile and restores it on restart', async () => {
  const origin = 'moz-extension://' + randomUUID()
  const probe = (Origin: string) => http('OPTIONS', 'pair', { Origin })
  expect((await probe(origin)).status).toBe(403)
  const code = (await bridge.pair()).code!
  for (const invalid of [origin + '/', origin + ':80', origin + '.invalid', 'moz-extension://null']) {
    expect((await probe(invalid)).status).toBe(403)
  }
  expect(await probe(origin)).toMatchObject({ status:204, cors:origin })
  const request = await make({ id:'new', secret:code }, 'pair', {}, origin)
  const response = await request.send()
  expect(response.status).toBe(200)
  const creds = request.read(response.body).result
  expect(Object.keys(creds).sort()).toEqual(['id', 'secret'])
  bridge.shutdown()
  bridge = createBridge({ context, clip, status, cancelClip })
  port = (await bridge.resume()).port!
  expect(await probe(origin)).toMatchObject({ status:204, cors:origin })
  for (const other of ['moz-extension://' + randomUUID(), extensionOrigin]) {
    expect((await probe(other)).status).toBe(403)
    expect((await http('POST', 'clip/image', { Origin:other })).status).toBe(403)
  }
  const read = await make(creds, 'context', {}, origin)
  expect((await read.send()).status).toBe(200)
  const save = await make(creds, 'clip/image', {
    vaultId: target.vaultId, sessionId: target.sessionId, opId: randomUUID(), url: 'https://example.invalid/photo.png'
  }, origin)
  expect((await save.send()).status).toBe(200)
  expect(clip).toHaveBeenCalledOnce()
  await bridge.revoke()
  expect((await probe(origin)).status).toBe(403)
})

it('WEB-01 · a legacy sealed pairing without origin remains Chrome-only', async () => {
  const creds = await pair()
  bridge.shutdown()
  const sealed = Buffer.from(JSON.stringify(creds)).toString('base64')
  writeFileSync(join(profile.path, 'clip-bridge.json'), JSON.stringify({ enabled:true, sealed }))
  bridge = createBridge({ context, clip, status, cancelClip })
  const restored = await bridge.resume()
  expect(restored.paired).toBe(true)
  port = restored.port!
  expect((await http('OPTIONS', 'pair', { Origin:extensionOrigin })).status).toBe(204)
  expect((await http('OPTIONS', 'pair', { Origin:'moz-extension://' + randomUUID() })).status).toBe(403)
})
