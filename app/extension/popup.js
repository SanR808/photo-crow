const api = globalThis.browser ?? globalThis.chrome
const $ = id => document.getElementById(id)
let view = {}
let busy = false
let locale = globalThis.pcLocale(api.i18n?.getUILanguage())
const text = (key, value) => globalThis.pcText(locale, key, value)

function translate(language) {
  locale = globalThis.pcLocale(language)
  document.documentElement.lang = locale
  for (const el of document.querySelectorAll('[data-text]')) el.textContent = text(el.dataset.text)
}

function status(message, error = false) {
  $('status').textContent = message
  $('status').dataset.error = String(error)
}

function choices(id, items, previous) {
  const select = $(id)
  select.replaceChildren(new Option(text(id === 'folder' ? 'inbox' : 'noTag'), ''))
  for (const item of items) select.add(new Option(item.name, item.id, false, item.id === previous))
}

function isPinned() {
  return view.pinned?.includes($('folder').value) === true
}

function updateFolder() {
  const folder = $('folder')
  folder.title = folder.selectedOptions[0]?.textContent || ''
  $('pin').value = text(isPinned() ? 'unpin' : 'pin')
  $('pin').disabled = busy || !folder.value
  $('submit').textContent = text(folder.value ? 'saveFolder' : 'saveInbox')
}

function updateSource() {
  const page = view.draft?.url === $('url').value ? view.draft?.pageUrl : ''
  $('page').hidden = !page
  $('page').textContent = page ? text('source', new URL(page).hostname) : ''
}

function render(next, action, issue) {
  const { context, pending, paired, draft, outcome, error } = next
  const previous = view.context
  const sameSession = context && previous && context.vaultId === previous.vaultId &&
    context.sessionId === previous.sessionId
  const folder = sameSession ? $('folder').value : ''
  const tag = sameSession ? $('tag').value : ''
  const originalVault = action === 'check' ? view.pending?.vaultId : previous?.vaultId
  const completed = (action === 'save' || action === 'check') && !pending && outcome && !issue
  view = next
  translate(context?.locale ?? view.locale)
  const online = !!context || error === 'READ_ONLY'
  $('connection').dataset.online = String(online)
  $('connection').textContent = text(online ? 'connected' : paired ? 'offline' : 'unpaired')
  $('pair').hidden = paired
  $('forget').hidden = !paired
  $('target').hidden = !context
  $('pending').hidden = !pending
  $('save').hidden = !context || !!pending
  $('batch').hidden = !context || !!pending
  if (paired) $('code').value = ''
  if (completed || action === 'clear' || action === 'forget') $('save').reset()
  $('vault').textContent = context?.name ?? ''
  choices('folder', context?.folders ?? [], completed ? '' : folder)
  choices('tag', context?.tags ?? [], completed ? '' : tag)
  $('destination').textContent = pending ? text('destination', pending.name) : ''
  const canRetry = pending && context && pending.sessionId === context.sessionId && pending.vaultId === context.vaultId
  $('check').textContent = text(outcome === 'unknown' && canRetry ? 'retry' : 'check')
  if (draft && !$('url').value) $('url').value = draft.url
  updateSource()

  const problem = issue || error
  if (problem) return status(text(problem === 'VAULT_CHANGED' && !pending ? 'vaultReset' : problem), true)
  if (pending && context && pending.vaultId !== context.vaultId) return status(text('VAULT_CHANGED'), true)
  if (pending && outcome === 'unknown' && !canRetry) return status(text('expiredRetry'), true)
  if (completed && context && originalVault !== context.vaultId) return status(text('VAULT_CHANGED'), true)
  if (completed || pending) {
    const message = text(outcome || 'pending')
    return status(view.fallback ? message + ' ' + text('fallback') : message, outcome === 'failed')
  }
  if (draft && !draft.url) return status(text('INVALID_REQUEST'), true)
  if (previous && context && !sameSession) return status(text('vaultReset'), true)
  if (folder && !$('folder').value) return status(text('fallback'), true)
  if (action === 'pin') return status(text(isPinned() ? 'pinned' : 'unpinned'))
  status('')
}

async function send(payload) {
  const response = await api.runtime.sendMessage(payload)
  if (response.error) throw new Error(response.error)
  return response.result
}

async function run(payload) {
  if (busy) return
  busy = true
  const controls = document.querySelectorAll('button, input, select')
  for (const control of controls) control.disabled = true
  status(text(payload?.action === 'save' ? 'queued' : 'checking'))
  try {
    let issue
    if (payload) {
      try {
        if (payload.action === 'batchOpen') {
          const [tab] = await api.tabs.query({ active: true, currentWindow: true })
          if (!Number.isInteger(tab?.id)) throw new Error('BATCH_PAGE')
          payload.tabId = tab.id
        }
        await send(payload)
      } catch (e) { issue = e.message || 'FAILED' }
    }
    render(await send({ action: 'view' }), payload?.action, issue)
  } catch {
    // Keep any typed link, but never leave the previous target actionable.
    render({ paired: view.paired, pending: view.pending, locale }, null, 'disconnected')
  } finally {
    busy = false
    for (const control of controls) control.disabled = false
    updateFolder()
  }
}

$('url').oninput = () => {
  updateSource()
  status('')
}
$('folder').onchange = () => {
  updateFolder()
  status('')
}
$('pin').onclick = () => {
  const { vaultId, sessionId } = view.context
  void run({ action: 'pin', vaultId, sessionId, folderId: $('folder').value, pinned: !isPinned() })
}
$('pair').onsubmit = event => {
  event.preventDefault()
  void run({ action: 'pair', code: $('code').value })
}
$('save').onsubmit = event => {
  event.preventDefault()
  if (busy || !view.context || view.pending) return
  const { vaultId, sessionId, name } = view.context
  void run({
    action: 'save', opId: crypto.randomUUID(), vaultId, sessionId, name,
    url: $('url').value, title: $('title').value.trim(), author: $('author').value.trim(),
    folderId: $('folder').value, tagId: $('tag').value
  })
}
$('refresh').onclick = () => run()
$('batch').onclick = () => {
  if (!view.context || view.pending) return
  const { vaultId, sessionId } = view.context
  void run({ action: 'batchOpen', vaultId, sessionId, folderId: $('folder').value })
}
$('check').onclick = () => run({
  action: 'check', opId: view.pending.opId,
  retry: view.outcome === 'unknown' && view.pending.sessionId === view.context?.sessionId
})
$('clear').onclick = () => {
  if (confirm(text('clearConfirm'))) void run({ action: 'clear', opId: view.pending.opId })
}
$('forget').onclick = () => {
  if (confirm(text('forgetConfirm'))) void run({ action: 'forget' })
}
translate(locale)
void run()
