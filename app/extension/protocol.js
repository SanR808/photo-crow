const utf8 = new TextEncoder()
const unbase = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const fromHex = s => Uint8Array.from(s.match(/../g), part => parseInt(part, 16))

// Only the authenticated reply to a clip POST can establish that no operation
// was accepted. An exception from fetch with the same text proves nothing.
export class ClipRejection extends Error {}
const definitive = new Set([
  'ADDRESS_DENIED', 'INVALID_REQUEST', 'DOWNLOAD_LIMIT', 'REDIRECT_LIMIT',
  'DOWNLOAD_BUSY', 'DOWNLOAD_FAILED', 'DOWNLOAD_CANCELLED', 'DOWNLOAD_TIMEOUT', 'VAULT_CHANGED'
])

async function read(port, path, options = {}, timeout = 1500, limit = 2048) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
    ...options, cache: 'no-store', credentials: 'omit', redirect: 'error',
    referrerPolicy: globalThis.location?.protocol === 'moz-extension:' ? 'strict-origin' : 'no-referrer',
    signal: AbortSignal.timeout(timeout)
  })
  if (!response.ok) throw new Error('DENIED')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    limit -= value.length
    if (limit < 0) {
      await reader.cancel()
      throw new Error('INVALID_RESPONSE')
    }
    text += decoder.decode(value, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}

async function authenticate(port, id, secret) {
  const info = await read(port, 'health')
  if (info.app !== 'Photo Crow' || info.ok !== true) throw new Error('OFFLINE')
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const { token, proof } = await read(port, 'challenge?id=' + encodeURIComponent(id) + '&nonce=' + nonce)
  if (!/^[a-f0-9]{32}$/.test(token)) throw new Error('DENIED')
  const binding = ['pc1', port, id, nonce, token].join('|')
  const hmac = await crypto.subtle.importKey('raw', fromHex(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify','sign'])
  if (!await crypto.subtle.verify('HMAC', hmac, unbase(proof), utf8.encode('desktop|' + binding))) throw new Error('DENIED')
  const raw = await crypto.subtle.sign('HMAC', hmac, utf8.encode('session|' + binding))
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt','decrypt'])
  return { port, token, key }
}

// Authenticate anew for each command. A port left behind by an earlier
// desktop instance sees only discovery and public challenge fields.
export async function call(pair, path, input = {}) {
  let ticket
  try {
    ticket = await Promise.any(Array.from({ length: 10 }, (_, i) => authenticate(41595 + i, pair.id, pair.secret)))
  } catch (e) {
    throw new Error(e.errors?.some(err => err.message === 'DENIED') ? 'DENIED' : 'OFFLINE')
  }
  const { port, token, key } = ticket
  const post = path === 'pair' || path === 'clip/image' || path === 'clip/cancel'
  const method = post ? 'POST' : 'GET'
  const aad = method + '|/api/v1/' + path
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const body = await crypto.subtle.encrypt({ name:'AES-GCM', iv, additionalData:utf8.encode('request|' + aad) },
    key, utf8.encode(JSON.stringify(input)))
  const data = btoa(String.fromCharCode(...iv, ...new Uint8Array(body)))
  const headers = { 'X-Ticket': token }
  if (post) headers['Content-Type'] = 'application/json'
  else headers['X-Photo-Crow'] = data
  const sealed = await read(port, path, { method, headers, ...(post ? { body: JSON.stringify(data) } : {}) }, 22000, 2**22)
  const message = unbase(sealed)
  const bytes = await crypto.subtle.decrypt({
    name:'AES-GCM', iv: message.subarray(0,12), additionalData:utf8.encode('response|' + aad)
  }, key, message.subarray(12))
  const response = JSON.parse(new TextDecoder().decode(bytes))
  if (path === 'clip/image' && response.rejected === true && definitive.has(response.error)) {
    throw new ClipRejection(response.error)
  }
  if (response.error) throw new Error(response.error)
  return response.result
}
