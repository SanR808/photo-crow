import { call, ClipRejection } from './protocol.js'
import './sites.js'
import { api, local } from './background-storage.js'

// One extension tab owns a selection. Only W1 recovery fields for the current item
// survive a browser restart. URLs and the report stay in trusted session storage.
const session = api.storage.session
export const batchPage = api.runtime.getURL('batch.html')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const active = item => item.status === 'saving'
const queued = item => item.status === 'queued'
async function cancelled(runId) {
  return (await session.get('stopBatch')).stopBatch === runId
}

function verifyOwner(batch, sender, pair) {
  if (!batch || batch.tabId !== sender.tab?.id || batch.pairingId !== pair?.id) throw new Error('EXPIRED')
}

function resultOf({ outcome, errorCode }) {
  if (outcome === 'imported') return { status: 'saved' }
  if (['skipped', 'opened', 'source_added'].includes(outcome) ||
      (outcome === 'attention' && errorCode === 'DUPLICATE_SHA256')) {
    return { status: 'duplicate', error: outcome }
  }
  if (outcome === 'cancelled') return { status: 'cancelled' }
  if (outcome === 'failed') return { status: 'error', error: 'failed' }
  if (outcome === 'attention') return { status: 'error', error: 'attention', retryable: false }
  throw new Error('INVALID_RESPONSE')
}

function stopWaiting(batch) {
  for (const item of batch.items.filter(queued)) item.status = 'cancelled'
}

// This signal must bypass the delivery lock: the request it cancels can
// itself be holding the lock. Never take an operation ID from the caller.
export async function interruptBatch(sender, runId) {
  const { batch } = await session.get('batch')
  const { pair } = await local.get('pair')
  verifyOwner(batch, sender, pair)
  if (!batch.running || batch.runId !== runId) return
  await session.set({ stopBatch: runId })
  // A row may have entered clip/image since the ownership check.
  const { batch: latest } = await session.get('batch')
  if (!latest?.running || latest.runId !== runId) return
  verifyOwner(latest, sender, pair)
  const current = latest.items.find(active)
  if (!current) return
  const { vaultId, sessionId } = latest
  // A cancel may race the ticket exchange before the download is registered.
  for (const wait of [0, 100, 400, 1200]) {
    if (wait) await delay(wait)
    if ((await local.get('pending')).pending?.opId !== current.opId) break
    try {
      const result = await call(pair, 'clip/cancel', { vaultId, sessionId, opId: current.opId })
      if (result.cancelled) break
    } catch { break } // Stop the queue even when Desktop is unavailable.
  }
}

export function createBatch({ loadContext, assertTarget, publicLink, rememberFolder }) {
  async function open(message, pair) {
    if (!Number.isInteger(message.tabId)) throw new Error('BATCH_PAGE')
    const { context, quick } = await loadContext(pair, message.folderId)
    assertTarget(context, message)
    const scan = await api.tabs.sendMessage(message.tabId, { action: 'collectImages' }, { frameId: 0 })
      .catch(() => null)
    if (!publicLink(scan?.pageUrl) || !Array.isArray(scan.items)) throw new Error('BATCH_PAGE')
    if (scan.items.length > 100) throw new Error('BATCH_LIMIT')
    const seen = new Set()
    const items = []
    const adapter = globalThis.pcSites.match(scan.pageUrl)
    let blocked = scan.blocked === true
    for (const row of scan.items) {
      const { url, width, height, version } = row ?? {}
      if (!publicLink(url) || seen.has(url) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
          width <= 0 || height <= 0 || Math.max(width, height) < 400) continue
      if (adapter && !adapter.allowImage(new URL(url))) { blocked = true; continue }
      const site = adapter?.validate(url, row.site)
      if (site && seen.has(site.url)) continue
      seen.add(url)
      if (site) seen.add(site.url)
      items.push({ url, width, height, version: version === 'currentSrc' ? version : 'src',
        site, useSite: !!site, status: 'idle' })
    }
    if (!items.length) throw new Error(blocked ? 'BATCH_RESTRICTED' : 'BATCH_EMPTY')
    const { vaultId, sessionId, name, locale } = context
    const rank = new Map(quick.map((id, index) => [id, index]))
    const folders = [...context.folders].sort((a, b) =>
      (rank.get(a.id) ?? quick.length) - (rank.get(b.id) ?? quick.length))
    const folderId = folders.some(f => f.id === message.folderId) ? message.folderId : ''
    const tab = await api.tabs.create({ url: batchPage })
    await session.set({ batch: {
      tabId: tab.id, pairingId: pair.id, vaultId, sessionId, name, locale, folders, folderId,
      pageUrl: adapter?.pageUrl ?? scan.pageUrl, items, truncated: !!scan.truncated, running: false, runId: '',
      fallback: !!message.folderId && !folderId
    } })
  }

  async function start(batch, pair, { indices, siteIndices = [], folderId, runId }) {
    if (batch.running) throw new Error('BATCH_BUSY')
    if (runId !== batch.runId) throw new Error('EXPIRED')
    if (!Array.isArray(indices) || !indices.length || indices.length > batch.items.length ||
        new Set(indices).size !== indices.length || (folderId !== '' && !batch.folders.some(f => f.id === folderId))) {
      throw new Error('INVALID_REQUEST')
    }
    if (!Array.isArray(siteIndices) || siteIndices.length > indices.length || new Set(siteIndices).size !== siteIndices.length ||
        siteIndices.some(index => !indices.includes(index) || !batch.items[index]?.site)) throw new Error('INVALID_REQUEST')
    for (const index of indices) {
      const row = batch.items[index]
      if (!Number.isInteger(index) || !row || row.retryable === false ||
          !['idle', 'error', 'cancelled'].includes(row.status)) throw new Error('INVALID_REQUEST')
    }
    const { context } = await loadContext(pair, folderId)
    assertTarget(context, batch)
    for (const index of indices) {
      const item = batch.items[index]
      item.useSite = siteIndices.includes(index)
      Object.assign(item, { status: 'queued', opId: crypto.randomUUID(), error: null, fallback: false, observedPending: false })
    }
    Object.assign(batch, { folderId, fallback: false, running: true, runId: crypto.randomUUID(), total: indices.length, locale: context.locale })
  }

  async function deliver(batch, item, pair, pending) {
    const { vaultId, sessionId, pageUrl, folderId, name } = batch
    const { opId, url } = item
    const recovering = active(item)
    if (pending && pending.opId !== opId) throw new Error('PENDING')
    const { context } = await loadContext(pair, folderId)
    assertTarget(context, batch)
    batch.locale = context.locale
    let status
    if (!recovering) {
      if (await cancelled(batch.runId)) { item.status = 'cancelled'; return }
      if (folderId && !context.folders.some(f => f.id === folderId)) {
        batch.folderId = ''
        batch.folders = batch.folders.filter(f => f.id !== folderId)
        batch.fallback = true
      }
      item.fallback = batch.fallback
      const input = { opId, vaultId, sessionId, url, pageUrl: item.site?.pageUrl ?? pageUrl }
      if (item.useSite) {
        const site = item.site
        input.url = site.url
        if (site.author) input.author = site.author
        if (site.title) input.title = site.title
      }
      if (folderId && !item.fallback) input.folderIds = [folderId]
      item.status = 'saving'
      item.started = Date.now()
      await session.set({ batch, input })
      await local.set({ pending: { opId, vaultId, sessionId, name, pairingId: pair.id,
        folderId: input.folderIds?.[0], fallback: item.fallback }, outcome: 'pending', fallback: item.fallback })
      if (await cancelled(batch.runId)) { item.status = 'cancelled'; return }
      try {
        status = await call(pair, 'clip/image', input)
      } catch (error) {
        if (error instanceof ClipRejection) {
          if (error.message === 'DOWNLOAD_CANCELLED') item.status = 'cancelled'
          else Object.assign(item, { status: 'error', error: error.message })
          return
        }
        // A missing reply is not a rejection. Query before allowing any retry.
      }
    }
    if (!status) {
      if (recovering) await delay(450)
      status = await call(pair, 'operations/' + opId, { vaultId, sessionId })
    }
    if (status.opId !== opId) throw new Error('OP_CONFLICT')
    if (status.outcome === 'pending' && Date.now() - item.started < 135000) {
      item.observedPending = true
      return
    }
    // Downloads longer than the 22 s client deadline are monitored by ID.
    // Once observed in this session, a job disappearing without a file_ops
    // entry ended before dispatch. There is no committed asset to replay.
    if (status.outcome === 'unknown' && item.observedPending) {
      if (await cancelled(batch.runId)) item.status = 'cancelled'
      else Object.assign(item, { status: 'error', error: 'DOWNLOAD_FAILED' })
      return
    }
    Object.assign(item, resultOf(status))
    if (!item.fallback && folderId && ['imported', 'source_added'].includes(status.outcome)) {
      await rememberFolder(vaultId, folderId)
    }
  }

  return async function batchCommand(message, sender, pair, pending) {
    const { batch } = await session.get('batch')
    if (message.action === 'batchOpen') {
      if (!pair) throw new Error('DENIED')
      if (pending) throw new Error('PENDING')
      if (batch?.running) throw new Error('BATCH_BUSY')
      return open(message, pair)
    }
    verifyOwner(batch, sender, pair)
    if (message.action === 'batchView') {
      // A worker may have stopped after persisting a result but before
      // clearing its recovery entry. Never clear a different W1 operation.
      await releaseFinished(batch, pending)
      return batch
    }
    if (message.action === 'batchStart') {
      if (pending) throw new Error('PENDING')
      await start(batch, pair, message)
    } else {
      if (!batch.running || batch.runId !== message.runId) return batch
      if (await cancelled(batch.runId)) stopWaiting(batch)
      const item = batch.items.find(active) || batch.items.find(queued)
      if (item && message.action === 'batchStep') {
        try {
          await deliver(batch, item, pair, pending)
        } catch (error) {
          if (active(item)) {
            Object.assign(item, { status: 'error', error: 'BATCH_INTERRUPTED', retryable: false })
          } else if (queued(item)) {
            Object.assign(item, { status: 'error', error: error.message || 'FAILED' })
          }
          stopWaiting(batch)
        }
      }
      if (await cancelled(batch.runId)) stopWaiting(batch)
      batch.running = batch.items.some(row => queued(row) || active(row))
    }
    await session.set({ batch })
    // Persist the report before releasing the W1 recovery entry.
    await releaseFinished(batch, (await local.get('pending')).pending)
    return batch
  }

  async function releaseFinished(batch, current) {
    if (current && batch.items.some(i => i.opId === current.opId && !active(i) && i.error !== 'BATCH_INTERRUPTED')) {
      await local.remove(['pending', 'outcome', 'fallback'])
      await session.remove('input')
    }
  }
}
