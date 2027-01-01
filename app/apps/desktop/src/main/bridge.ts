import { app, safeStorage } from 'electron'
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { join } from 'node:path'
import type { BridgeState, ClipContext, ClipRequest, ClipStatus } from '@photo-crow/shared-types'

export const extensionOrigin = 'chrome-extension://hfnincgekddnlmgaoflcjhbohkfbacgj'
const host = '127.0.0.1'
const rejectedBeforeImport = new Set(['VAULT_CHANGED','DOWNLOAD_FAILED','INVALID_REQUEST',
  'ADDRESS_DENIED','DOWNLOAD_LIMIT','DOWNLOAD_BUSY','DOWNLOAD_CANCELLED','DOWNLOAD_TIMEOUT','REDIRECT_LIMIT'])
const uuid = /^[\da-f]{8}-[\da-f]{4}-[47][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const hex = (bytes: number) => randomBytes(bytes).toString('hex')
// Firefox assigns each installed extension a profile-specific UUID.
const geckoOrigin = /^moz-extension:\/\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type Pair = { id: string; secret: string; origin?: string }
type Ticket = { binding: string; id: string; until: number }
type Dependencies = {
  context(folderIds?: string[]): Promise<ClipContext>
  clip(input: ClipRequest, pairingId: string): Promise<ClipStatus>
  status(vaultId: string, sessionId: string, opId: string, pairingId: string): Promise<ClipStatus>
  cancelClip?(vaultId: string, sessionId: string, opId: string, pairingId: string): Promise<{ cancelled: boolean }>
}

function hmac(secret: string, label: string) {
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(label).digest()
}

function openMessage(key: Buffer, aad: string, data: string) {
  const bytes = Buffer.from(data, 'base64')
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(aad))
  cipher.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8'))
}

function sealMessage(key: Buffer, aad: string, value: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad))
  return Buffer.concat([iv, cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

function validClip(input: ClipRequest) {
  if (!input || typeof input !== 'object') return false
  const fields = ['vaultId','sessionId','opId','url','pageUrl','author','title','folderIds','tagIds']
  if (Object.keys(input).some(k => !fields.includes(k))) return false
  if (![input.vaultId,input.sessionId,input.opId].every(id => typeof id === 'string' && uuid.test(id))) return false
  for (const url of [input.url, ...(input.pageUrl === undefined ? [] : [input.pageUrl])]) {
    if (typeof url !== 'string' || url.length > 8192 || !URL.canParse(url)) return false
    const u = new URL(url)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return false
  }
  for (const s of [input.title, input.author]) if (s !== undefined && (typeof s !== 'string' || s.length > 1024)) return false
  return [input.folderIds, input.tagIds].every(ids => ids === undefined ||
    (Array.isArray(ids) && ids.length <= 100 && ids.every(id => typeof id === 'string' && uuid.test(id))))
}

async function readMessage(req: IncomingMessage) {
  if (req.method === 'GET') return String(req.headers['x-photo-crow'] ?? '')
  if (req.headers['content-type'] !== 'application/json') throw new Error('INVALID_REQUEST')
  let body = ''
  for await (const bytes of req) {
    if (body.length + bytes.length > 65536) throw new Error('INVALID_REQUEST')
    body += bytes.toString('ascii')
  }
  const data = JSON.parse(body)
  if (typeof data !== 'string') throw new Error('INVALID_REQUEST')
  return data
}

// One pairing per desktop profile. Challenges are one-use, memory-only and
// port-bound. There is no reusable access token in HTTP headers, URLs or logs.
export function createBridge(deps: Dependencies) {
  const profile = join(app.getPath('userData'), 'clip-bridge.json')
  const revoking = profile + '.revoking'
  let server: Server | undefined
  let port: number | null = null
  let pair: Pair | undefined
  let pending: { code: string; until: number } | undefined
  let error: string | undefined
  const tickets = new Map<string, Ticket>()
  let revision = 0

  function state(): BridgeState {
    if (pending && pending.until <= Date.now()) pending = undefined
    return { enabled: port !== null, port, paired: !!pair || error === 'REVOKE_FAILED',
      ...(pending ? { code: pending.code } : {}), ...(error ? { error } : {}) }
  }

  function secure() {
    return safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  }

  function persist(enabled: boolean, value: Pair | undefined) {
    if (value && !secure()) throw new Error('BRIDGE_STORAGE')
    const sealed = value ? safeStorage.encryptString(JSON.stringify(value)).toString('base64') : null
    const temp = profile + '.' + hex(8) + '.tmp'
    writeFileSync(temp, JSON.stringify({ enabled, sealed }), { flag: 'wx', flush: true, mode: 0o600 })
    try { renameSync(temp, profile) }
    catch (e) {
      try { unlinkSync(temp) } catch { /* Preserve the original storage failure. */ }
      throw e
    }
  }

  function invalidate() {
    tickets.clear()
    pending = undefined
    revision++
  }

  function shutdown() {
    invalidate()
    port = null
    server?.close()
    server?.closeAllConnections()
    server = undefined
  }

  function secretFor(id: string) {
    if (id === 'new') return pending && pending.until > Date.now() ? pending.code : undefined
    return pair?.id === id ? pair.secret : undefined
  }

  async function route(req: IncomingMessage, res: ServerResponse, bound: number) {
    const reply = (status: number, data?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      res.end(data === undefined ? '' : JSON.stringify(data))
    }
    const { origin } = req.headers
    const allowedOrigin = pair
      ? origin === (pair.origin ?? extensionOrigin)
      : origin === extensionOrigin || (!!pending && pending.until > Date.now() && !!origin && geckoOrigin.test(origin))
    if (port !== bound || req.socket.remoteAddress !== host || req.headers.host !== host + ':' + port ||
        req.headersDistinct.host?.length !== 1 || (origin !== undefined && (req.headersDistinct.origin?.length !== 1 || !allowedOrigin))) return reply(403)
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
    if (req.method === 'OPTIONS') {
      if (!origin) return reply(403)
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Photo-Crow, X-Ticket')
      return reply(204)
    }
    const path = req.url ?? ''
    const get = req.method === 'GET'
    if (!get && (req.method !== 'POST' || !origin)) return reply(403)
    if (get && path === '/api/v1/health') return reply(200, { ok: true, app: 'Photo Crow', version: app.getVersion() })
    if (get && path.startsWith('/api/v1/challenge?')) {
      const params = new URLSearchParams(path.slice(path.indexOf('?') + 1))
      const id = params.get('id') ?? ''
      const nonce = params.get('nonce') ?? ''
      const secret = secretFor(id)
      if (!secret || !/^[a-f0-9]{32}$/.test(nonce)) return reply(401)
      const now = Date.now()
      for (const [token, ticket] of tickets) if (ticket.until <= now) tickets.delete(token)
      if (tickets.size >= 128) return reply(429)
      const token = hex(16)
      const binding = ['pc1', bound, id, nonce, token].join('|')
      tickets.set(token, { id, binding, until: now + 15000 })
      return reply(200, { token, proof: hmac(secret, 'desktop|' + binding).toString('base64') })
    }
    const token = String(req.headers['x-ticket'] ?? '')
    const ticket = tickets.get(token)
    if (!ticket) return reply(401)
    tickets.delete(token)
    const epoch = revision
    const secret = secretFor(ticket.id)
    if (!secret || ticket.until <= Date.now()) return reply(401)
    const key = hmac(secret, 'session|' + ticket.binding)
    const aad = req.method + '|' + path
    let input
    try {
      const data = await readMessage(req)
      if (epoch !== revision || ticket.until <= Date.now() || !secretFor(ticket.id)) return reply(401)
      input = openMessage(key, 'request|' + aad, data)
    } catch { return reply(401) }

    const answer = (value: unknown) => reply(200, sealMessage(key, 'response|' + aad, value))
    if (ticket.id === 'new') {
      if (get || path !== '/api/v1/pair' || !pending || pair) return reply(403)
      const next = { id: randomUUID(), secret: hex(32) }
      try { persist(true, { ...next, origin }) } catch { return answer({ error: 'BRIDGE_STORAGE' }) }
      pair = { ...next, origin }
      invalidate()
      return answer({ result: next })
    }

    let result: ClipContext | ClipStatus | { cancelled: boolean }
    try {
      if (get && path === '/api/v1/context') {
        const ids = input?.folderIds
        if (ids !== undefined && (!Array.isArray(ids) || ids.length > 13 ||
            ids.some(id => typeof id !== 'string' || !uuid.test(id)))) return answer({ error: 'INVALID_REQUEST' })
        result = await deps.context(ids)
      } else if (get && path.startsWith('/api/v1/operations/') && uuid.test(path.slice(19)) &&
          uuid.test(input?.vaultId) && uuid.test(input?.sessionId)) {
        result = await deps.status(input.vaultId, input.sessionId, path.slice(19), ticket.id)
      } else if (!get && path === '/api/v1/clip/image') {
        if (!validClip(input)) return answer({ error:'INVALID_REQUEST', rejected:true })
        result = await deps.clip(input, ticket.id)
      } else if (!get && path === '/api/v1/clip/cancel' && deps.cancelClip) {
        if (!input || Object.keys(input).length !== 3 ||
            ![input.vaultId, input.sessionId, input.opId].every(id => typeof id === 'string' && uuid.test(id))) {
          return answer({ error: 'INVALID_REQUEST' })
        }
        result = await deps.cancelClip(input.vaultId, input.sessionId, input.opId, ticket.id)
      } else return answer({ error: 'INVALID_REQUEST' })
    } catch (e) {
      if (epoch !== revision) return reply(401)
      const message = e instanceof Error ? e.message : ''
      if (!get && path === '/api/v1/clip/image' && rejectedBeforeImport.has(message))
        return answer({ error: message, rejected: true })
      return answer({ error: ['VAULT_CHANGED','READ_ONLY','OP_CONFLICT','DOWNLOAD_TIMEOUT'].includes(message)
        ? message : 'UNAVAILABLE' })
    }
    if (epoch !== revision) return reply(401)
    return answer({ result })
  }

  async function start() {
    if (!secure()) { error = 'BRIDGE_STORAGE'; return state() }
    if (port !== null) return state()
    error = undefined
    const epoch = ++revision
    for (let p = 41595; p <= 41604; p++) {
      const listener = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
        void route(req, res, p).catch(() => res.destroy())
      })
      listener.maxConnections = 32
      const ok = await new Promise<boolean>(resolve => {
        listener.once('error', () => resolve(false))
        listener.listen({ host, port: p, exclusive: true }, () => resolve(true))
      })
      if (epoch !== revision) { listener.close(); return state() }
      if (!ok) continue
      port = p
      server = listener
      return state()
    }
    error = 'BRIDGE_PORTS'
    return state()
  }

  return {
    state, shutdown,
    async resume() {
      if (existsSync(revoking)) { error = 'REVOKE_FAILED'; return state() }
      if (!existsSync(profile)) return state()
      try {
        const data = JSON.parse(readFileSync(profile, 'utf8'))
        if (data.sealed) {
          if (!secure()) throw new Error()
          const value = JSON.parse(safeStorage.decryptString(Buffer.from(data.sealed, 'base64')))
          if (!uuid.test(value.id) || !/^[a-f0-9]{64}$/.test(value.secret)) throw new Error()
          if (value.origin !== undefined && value.origin !== extensionOrigin &&
              (typeof value.origin !== 'string' || !geckoOrigin.test(value.origin))) throw new Error()
          pair = value
        }
        return data.enabled === true ? await start() : state()
      } catch { error = 'BRIDGE_STORAGE'; return state() }
    },
    async enable() {
      if (error === 'REVOKE_FAILED') return state()
      if (!secure()) { error = 'BRIDGE_STORAGE'; return state() }
      try { persist(true, pair) } catch { error = 'BRIDGE_STORAGE'; return state() }
      return start()
    },
    async disable() {
      shutdown()
      if (error === 'REVOKE_FAILED') return state()
      error = undefined
      try { persist(false, pair) } catch { error = 'BRIDGE_STORAGE' }
      return state()
    },
    async pair() {
      if (!pair && port !== null) {
        invalidate()
        pending = { code: hex(16), until: Date.now() + 120000 }
      }
      return state()
    },
    async revoke() {
      invalidate()
      pair = undefined
      try {
        try { persist(port !== null, undefined) } catch {
          shutdown()
          // Retry transient failures with autostart disabled. If the directory
          // is full, removing our dedicated pairing file may still succeed.
          try { persist(false, undefined) } catch (e) {
            try { unlinkSync(profile) } catch (failure) {
              if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') throw e
            }
          }
        }
        if (existsSync(revoking)) rmdirSync(revoking)
        error = undefined
      } catch {
        shutdown()
        // If the old file is locked, block automatic resume across restarts.
        try { mkdirSync(revoking) } catch { /* No durable change can be promised. */ }
        error = 'REVOKE_FAILED'
      }
      return state()
    },
  }
}
