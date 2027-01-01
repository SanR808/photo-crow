import './i18n.js'
import { call, ClipRejection } from './protocol.js'
import { batchPage, createBatch, interruptBatch } from './queue.js'
import { api, local, trusted, gecko } from './background-storage.js'

const menus = api.menus ?? api.contextMenus
const session = api.storage.session
const menu = 'photo-crow-inbox'
const popup = api.runtime.getURL('popup.html')
const lock = fn => navigator.locks.request(menu, fn)
const BADGE_CLEAR_MS = 3500
const MAX_FOLDERS = 6
const initialLocale = globalThis.pcLocale(api.i18n?.getUILanguage())
const t = key => globalThis.pcText(locale, key)
let locale = initialLocale
let badgeTimer = null
let badgeSeq = 0

async function badge(text, title, color = '#875110') {
  if (badgeTimer !== null) {
    clearTimeout(badgeTimer)
    badgeTimer = null
  }
  const seq = ++badgeSeq
  await api.action.setBadgeBackgroundColor({ color })
  await api.action.setBadgeText({ text })
  await api.action.setTitle({ title: t(title) })
  return seq
}

api.runtime.onInstalled.addListener(async () => {
  await trusted
  const saved = await local.get('locale')
  await menus.removeAll()
  menus.create({
    id: menu, title: globalThis.pcText(saved.locale || initialLocale, 'menuTitle'), contexts: ['image', 'video', 'link'],
    documentUrlPatterns: ['https://*/*', 'http://*/*']
  })
})

function publicLink(value) {
  if (typeof value !== 'string' || value.length > 4096 || !URL.canParse(value)) return ''
  const u = new URL(value)
  return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? value : ''
}

menus.onClicked.addListener(async info => {
  if (info.menuItemId !== menu) return
  await lock(async () => {
    await trusted
    const state = await local.get(['pending', 'locale'])
    locale = state.locale || initialLocale
    if (state.pending) return badge('…', 'PENDING')
    const url = publicLink(info.srcUrl || info.linkUrl)
    await session.set({ draft: { url, pageUrl: publicLink(info.pageUrl) } })
    await local.remove(['outcome', 'fallback'])
    await badge(url ? '→' : '!', url ? 'confirmVault' : 'linkRequired')
  })
  try { await api.action.openPopup() } catch { await api.tabs.create({ url: popup }) }
})

// Only IDs persist. Labels always come from this authenticated Vault, including
// the path of nested folders with the same display name.
const folderKey = vaultId => 'folders:' + vaultId
async function loadContext(pair, selected) {
  let context = await call(pair, 'context')
  if (context.readOnly) throw new Error('READ_ONLY')
  const language = context.locale || 'ru'
  if (language !== locale) {
    locale = language
    await local.set({ locale })
    try { await menus.update(menu, { title: t('menuTitle') }) } catch { /* Installing the menu. */ }
  }
  const key = folderKey(context.vaultId)
  const saved = (await local.get(key))[key] || { pinned: [], recent: [] }
  // A pinned folder can move beyond the first 500. Verify IDs that were
  // omitted before treating them as deleted, including the current choice.
  if (context.moreFolders) {
    const ids = new Set(context.folders.map(folder => folder.id))
    const folderIds = [...new Set([...saved.pinned, ...saved.recent, selected])].filter(id => id && !ids.has(id))
    if (folderIds.length) {
      const expanded = await call(pair, 'context', { folderIds })
      assertTarget(expanded, context)
      context = expanded
    }
  }
  const byId = new Map(context.folders.map(folder => [folder.id, folder]))
  const pinned = saved.pinned.filter(id => byId.has(id))
  const recent = saved.recent.filter(id => byId.has(id))
  if (pinned.length !== saved.pinned.length || recent.length !== saved.recent.length) {
    await local.set({ [key]: { pinned, recent } })
  }
  const quick = [...new Set([...pinned, ...recent, ...(context.recentFolderIds || [])])]
    .filter(id => byId.has(id)).slice(0, MAX_FOLDERS)
  context.folders = context.folders.map(({ id, name, parentId }) => {
    const seen = new Set([id])
    while (byId.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = byId.get(parentId)
      name = parent.name + ' / ' + name
      parentId = parent.parentId
    }
    return { id, name }
  })
  return { context, pinned, recent, quick, key }
}

function assertTarget(context, expected) {
  if (context.vaultId !== expected.vaultId || context.sessionId !== expected.sessionId) {
    throw new Error('VAULT_CHANGED')
  }
}

async function rememberFolder(vaultId, folderId) {
  const key = folderKey(vaultId)
  const saved = (await local.get(key))[key] || { pinned: [], recent: [] }
  await local.set({ [key]: { pinned: saved.pinned, recent: [...new Set([folderId, ...saved.recent])].slice(0, MAX_FOLDERS) } })
}

async function remember(status, pending) {
  if (status.opId !== pending.opId) throw new Error('OP_CONFLICT')
  const { outcome } = status
  const terminal = ['imported', 'source_added', 'skipped', 'opened', 'cancelled', 'failed'].includes(outcome)
  if (!terminal && !['unknown', 'pending', 'attention'].includes(outcome)) throw new Error('INVALID_RESPONSE')
  const success = ['imported', 'source_added'].includes(outcome)
  const update = { pending: terminal ? null : pending, outcome }
  if (success && pending.folderId) await rememberFolder(pending.vaultId, pending.folderId)
  await local.set(update)
  if (terminal) await session.remove(['input', 'draft'])
  const seq = await badge(success ? '✓' : terminal ? '' : '…', success ? 'saved' : 'appTitle', success ? '#1f6748' : '#875110')
  if (success && badgeSeq === seq) {
    badgeTimer = setTimeout(() => {
      badgeTimer = null
      if (badgeSeq === seq) void badge('', 'appTitle').catch(() => {})
    }, BADGE_CLEAR_MS)
  }
  return { outcome, fallback: !!pending.fallback, locale }
}

async function submit(pair, input, record) {
  let status
  try {
    status = await call(pair, 'clip/image', input)
  } catch (error) {
    if (error instanceof ClipRejection) {
      // An authenticated refusal before dispatch leaves the draft editable.
      await local.remove(['pending', 'outcome', 'fallback'])
      await session.remove('input')
    }
    throw error
  }
  return remember(status, record)
}

// Both UI entry points take the same lock, refresh the active target and
// persist the pending operation before the first POST. Never retarget a retry.
async function save(pair, request) {
  const { opId, vaultId, sessionId, folderId, pageUrl, title, author, tagId } = request
  const url = publicLink(request.url?.trim())
  if (!url || typeof opId !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(opId)) {
    throw new Error('INVALID_REQUEST')
  }
  const { sent = [] } = await local.get('sent')
  if (sent.includes(opId)) throw new Error('OP_CONFLICT')
  const { context } = await loadContext(pair, folderId)
  assertTarget(context, request)
  const input = { opId, vaultId, sessionId, url }
  if (pageUrl) input.pageUrl = pageUrl
  if (title) input.title = title
  if (author) input.author = author
  if (tagId) input.tagIds = [tagId]
  const fallback = !!folderId && !context.folders.some(folder => folder.id === folderId)
  if (folderId && !fallback) input.folderIds = [folderId]
  const pending = { vaultId, sessionId, opId, pairingId: pair.id, name: context.name, folderId: input.folderIds?.[0], fallback }
  await session.set({ input })
  // Bounded replay guard for duplicated extension messages. The durable,
  // authoritative operation log remains in the original Vault.
  await local.set({ pending, outcome: 'pending', fallback, sent: [opId, ...sent.slice(0, 31)] })
  await badge('…', 'queued')
  return submit(pair, input, pending)
}

const quickKey = tabId => 'quick:' + tabId
api.tabs.onRemoved?.addListener(tabId => lock(async () => {
  await session.remove(quickKey(tabId))
  const { batch } = await session.get('batch')
  if (batch?.tabId === tabId) await session.remove(['batch', 'stopBatch'])
}))

async function quickCommand(message, sender, pair, pending) {
  const key = quickKey(sender.tab.id)
  if (message.action === 'quickOpen') {
    await session.remove(key)
    if (pending) throw new Error('PENDING')
    const url = publicLink(message.url)
    if (!url) throw new Error('INVALID_REQUEST')
    const { context, quick } = await loadContext(pair)
    const { vaultId, sessionId, name } = context
    const token = crypto.randomUUID()
    await session.set({ [key]: {
      token, documentId: sender.documentId, pairingId: pair.id, expires: Date.now() + 120000,
      vaultId, sessionId, url, pageUrl: sender.url, quick
    } })
    const folders = quick.map(id => ({ name: context.folders.find(folder => folder.id === id).name }))
    return { token, name, locale, folders }
  }

  const choice = (await session.get(key))[key]
  if (!choice || choice.token !== message.token || choice.pairingId !== pair.id ||
      choice.documentId !== sender.documentId) throw new Error('EXPIRED')
  await session.remove(key)
  if (message.action === 'quickCancel') return
  if (pending) throw new Error('PENDING')
  if (choice.expires <= Date.now() || sender.url !== choice.pageUrl) throw new Error('EXPIRED')
  const { index } = message
  if (!Number.isInteger(index) || index < -1 || index >= choice.quick.length) throw new Error('INVALID_REQUEST')
  // The index is resolved against the originally displayed IDs, never against
  // the current order. The page cannot provide IDs, URLs or metadata here.
  return save(pair, { ...choice, opId: crypto.randomUUID(), folderId: choice.quick[index] })
}

const batchCommand = createBatch({ loadContext, assertTarget, publicLink, rememberFolder })

async function command(message, sender) {
  await trusted
  const state = await local.get(['pair', 'pending', 'locale', 'outcome', 'fallback'])
  const { pair, pending } = state
  locale = state.locale || initialLocale
  if (sender.url === batchPage || (sender.url === popup && message.action === 'batchOpen')) {
    return batchCommand(message, sender, pair, pending)
  }
  if (sender.url !== popup) {
    if (!pair) throw new Error('DENIED')
    return quickCommand(message, sender, pair, pending)
  }
  if (message.action === 'forget') {
    await local.clear()
    await session.clear()
    locale = initialLocale
    await menus.update(menu, { title: t('menuTitle') })
    await badge('', 'appTitle')
    return
  }
  if (message.action === 'pair' && !pair) {
    const secret = message.code.trim().replaceAll('-', '').toLowerCase()
    if (!/^[a-f0-9]{32}$/.test(secret)) throw new Error('INVALID_CODE')
    const credentials = await call({ id: 'new', secret }, 'pair')
    await local.set({ pair: credentials })
    return
  }
  if (message.action === 'clear' && pending && pending.opId === message.opId) {
    await local.remove(['pending', 'outcome', 'fallback'])
    await session.remove(['input', 'draft'])
    await badge('', 'appTitle')
    return
  }
  if (message.action === 'view') {
    const { draft } = await session.get('draft')
    const { outcome, fallback } = state
    if (!pending && !draft && ['imported', 'source_added'].includes(outcome) && badgeTimer === null) {
      if ((await api.action.getBadgeText?.({})) === '✓') await badge('', 'appTitle')
    }
    const view = { paired: !!pair, draft, pending, outcome, fallback }
    if (pair) {
      try {
        const { context, pinned } = await loadContext(pair)
        view.context = context
        view.pinned = pinned
      } catch (e) { view.error = e.message }
    }
    return { ...view, locale }
  }
  if (!pair) throw new Error('DENIED')
  if (message.action === 'pin') {
    const { context, pinned, recent, key } = await loadContext(pair, message.folderId)
    assertTarget(context, message)
    const { folderId } = message
    if (!context.folders.some(folder => folder.id === folderId)) throw new Error('EXPIRED')
    const next = pinned.filter(id => id !== folderId)
    if (message.pinned) next.unshift(folderId)
    if (next.length > MAX_FOLDERS) throw new Error('PIN_LIMIT')
    await local.set({ [key]: { pinned: next, recent } })
    return
  }
  if (message.action === 'save' && !pending) {
    // Return the last acknowledgement on exact redelivery, even if the
    // worker slept. Keep neither the form nor its digest on disk.
    const { draft, receipt } = await session.get(['draft', 'receipt'])
    const bytes = new TextEncoder().encode(JSON.stringify(message))
    const signature = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toString()
    if (receipt?.signature === signature) {
      assertTarget(await call(pair, 'context'), message)
      return receipt.result
    }
    const result = await save(pair, { ...message, pageUrl: draft?.url === message.url.trim() ? draft.pageUrl : undefined })
    if (!['attention', 'pending', 'unknown'].includes(result.outcome)) await session.set({ receipt: { signature, result } })
    return result
  }
  if (message.action === 'check' && pending && pending.pairingId === pair.id && pending.opId === message.opId) {
    const { context: { vaultId, sessionId } } = await loadContext(pair)
    if (vaultId !== pending.vaultId) throw new Error('VAULT_CHANGED')
    const status = await call(pair, 'operations/' + pending.opId, { vaultId, sessionId })
    if (status.opId !== pending.opId) throw new Error('OP_CONFLICT')
    if (status.outcome !== 'unknown' || !message.retry) return remember(status, pending)
    // A reopened Vault (including a clone with the same UUID) can report
    // the original outcome, but must never receive an unknown old operation.
    assertTarget({ vaultId, sessionId }, pending)
    const { input } = await session.get('input')
    if (input?.opId !== pending.opId || input.vaultId !== vaultId || input.sessionId !== sessionId) throw new Error('INPUT_GONE')
    return submit(pair, input, pending)
  }
  throw new Error(pending ? 'PENDING' : 'INVALID_REQUEST')
}

api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== api.runtime.id) return false
  const batch = sender.url === batchPage
  if (batch && (sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
      !['batchView', 'batchStart', 'batchStep', 'batchCancel'].includes(message?.action))) return false
  const web = !batch && sender.url !== popup
  // Older Gecko senders lack documentId. Only the isolated script knows
  // this per-document nonce. Keep the browser tab, frame, URL and token checks.
  if (web && gecko && !sender.documentId && typeof message?.documentNonce === 'string' &&
      /^[a-f0-9]{32}$/.test(message.documentNonce)) {
    sender = { ...sender, documentId: message.documentNonce }
  }
  if (web && (!publicLink(sender.url) || sender.frameId !== 0 || !sender.documentId ||
      !Number.isInteger(sender.tab?.id) || !['quickOpen', 'quickSave', 'quickCancel'].includes(message?.action))) return false
  ;(async () => {
    try {
      if (batch && message.action === 'batchCancel') await interruptBatch(sender, message.runId)
      respond({ result: await lock(() => command(message, sender)) })
    }
    catch (e) {
      if ((!web && !batch) || message.action === 'quickSave') await badge('!', 'checkStatus')
      const error = web && !/^[A-Z_]+$/.test(e.message) ? 'FAILED' : e.message
      respond({ error, locale })
    }
  })()
  return true
})
