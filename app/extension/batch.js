const api = globalThis.browser ?? globalThis.chrome
const $ = id => document.getElementById(id)
const text = (key, value) => globalThis.pcText(document.documentElement.lang, key, value)
const outcomes = {
  saved: 'saved', duplicate: 'batchDuplicate', cancelled: 'batchCancelled',
  error: 'batchError', saving: 'batchSaving', queued: 'queued'
}
const finished = ['saved', 'duplicate', 'error', 'cancelled']
const rows = []
let view
let busy = false
let cancellation

function translate(locale) {
  document.documentElement.lang = globalThis.pcLocale(locale)
  for (const element of document.querySelectorAll('[data-text]')) element.textContent = text(element.dataset.text)
  for (const choice of document.querySelectorAll('.rendition')) choice.setAttribute('aria-label', text('siteVersion', choice.dataset.name))
}

async function send(payload) {
  const reply = await api.runtime.sendMessage(payload)
  if (reply.error) {
    if (reply.locale) translate(reply.locale)
    throw new Error(reply.error)
  }
  return reply.result
}

// Render compact previews without Referer. The file extension is only a hint;
// Desktop independently fetches and validates the downloaded bytes.
function createRow(item, index) {
  const row = $('row').content.firstElementChild.cloneNode(true)
  const checkbox = row.querySelector('input')
  row.dataset.index = String(index)
  checkbox.id = 'pick-' + index
  checkbox.checked = item.status !== 'idle' || !view.runId
  checkbox.addEventListener('change', updateChoices)
  const url = new URL(item.url)
  const thumb = row.querySelector('.thumb')
  if (thumb) {
    thumb.addEventListener('error', () => thumb.classList.add('broken'), { once: true })
    thumb.src = item.url
  }
  function fileName(address) {
    const name = address.pathname.split('/').pop() || address.hostname
    try { return decodeURIComponent(name) } catch { return name }
  }
  const name = fileName(url)
  const format = row.querySelector('.format')
  function showFormat(address) {
    const ext = address.pathname.match(/\.(jpe?g|png|webp|gif|gifv|pnj|avif|bmp|tiff?|heic|heif|svg|ico|jxl)$/i)?.[1] ||
      (item.site && address.hostname === 'pbs.twimg.com' && address.searchParams.get('format'))
    if (ext) {
      delete format.dataset.text
      format.textContent = ext.toUpperCase()
    } else {
      format.dataset.text = 'batchFormatUnknown'
      format.textContent = text('batchFormatUnknown')
    }
  }
  const file = row.querySelector('.file')
  file.htmlFor = checkbox.id
  file.textContent = name
  file.title = url.origin + url.pathname
  row.querySelector('.host').textContent = url.host
  row.querySelector('.dimensions').textContent = item.width + ' × ' + item.height
  const version = row.querySelector('.version')
  let choice
  if (item.site) {
    const site = item.site
    const metadata = document.createElement('span')
    metadata.className = 'metadata'
    metadata.dir = 'auto'
    metadata.textContent = [site.title, site.author, new URL(site.pageUrl).pathname].filter(Boolean).join(' · ')
    file.parentNode.append(metadata)
    choice = document.createElement('select')
    choice.className = 'rendition'
    choice.dataset.name = name
    const versionKey = { original: 'siteOriginal', large: 'siteLarge', page: 'sitePageInfo' }
    for (const [value, key] of [['site', versionKey[site.version]], ['page', 'sitePage']]) {
      const option = new Option('', value)
      option.dataset.text = key
      choice.add(option)
    }
    choice.value = item.useSite ? 'site' : 'page'
    function showVersion() {
      const selected = choice.value === 'site'
      const address = selected ? new URL(site.url) : url
      showFormat(address)
      file.textContent = fileName(address)
      choice.dataset.name = file.textContent
      choice.setAttribute('aria-label', text('siteVersion', choice.dataset.name))
      file.title = address.origin + address.pathname
      row.querySelector('.host').textContent = address.host
      metadata.hidden = !selected
    }
    choice.addEventListener('change', showVersion)
    version.append(choice)
    showVersion()
  } else {
    version.dataset.text = item.version === 'currentSrc' ? 'batchCurrent' : 'batchSrc'
    showFormat(url)
  }
  $('items').append(row)
  return { row, checkbox, choice, index, size: Math.max(item.width, item.height) }
}

function selectable() {
  return rows.filter(({ row, checkbox }) => !row.hidden && !checkbox.disabled)
}

function updateChoices() {
  const filter = $('threshold')
  const valid = filter.validity.valid
  $('minimum').hidden = valid
  const threshold = valid ? filter.valueAsNumber : Number(filter.min)
  for (const { row, size, index, checkbox, choice } of rows) {
    const item = view.items[index]
    row.hidden = size < threshold
    checkbox.disabled = busy || item.retryable === false || ['saved', 'duplicate'].includes(item.status)
    if (choice) choice.disabled = checkbox.disabled
  }
  $('empty').hidden = rows.some(({ row }) => !row.hidden)
  const available = selectable()
  const selected = available.filter(({ checkbox }) => checkbox.checked)
  $('all').disabled = !available.length
  $('all').checked = !!available.length && selected.length === available.length
  $('all').indeterminate = !!selected.length && selected.length < available.length
  $('threshold').disabled = $('folder').disabled = busy
  const fresh = ({ row }) => row.dataset.status === 'idle'
  const retry = ({ row }) => ['error', 'cancelled'].includes(row.dataset.status)
  const hasRetries = available.some(retry)
  $('start').hidden = busy || (!available.some(fresh) && !!view.runId)
  $('start').disabled = !valid || !selected.some(fresh)
  $('start').textContent = text(hasRetries ? 'batchSaveNew' : 'batchSave')
  $('retry').hidden = !hasRetries
  $('retry').disabled = !valid || !selected.some(retry)
  $('cancel').hidden = !view.running
  $('cancel').disabled = !!cancellation
  $('cancel').textContent = text(cancellation ? 'batchStopping' : 'batchStop')
  $('progress').hidden = !view.running
  if (!view.running) $('count').textContent = available.length
    ? text('batchSelected', selected.length + ' / ' + available.length)
    : ''
}

function render(next) {
  view = next
  if (!rows.length) {
    $('page').textContent = new URL(view.pageUrl).hostname
    $('vault').textContent = $('vault').title = view.name
    $('limit').hidden = !view.truncated
    if (view.items.some(item => item.site)) $('hint').dataset.text = 'siteHint'
    rows.push(...view.items.map(createRow))
    document.querySelector('main').hidden = false
  }
  const folder = $('folder')
  if (folder.length !== view.folders.length + 1 || document.documentElement.lang !== view.locale) {
    translate(view.locale)
    folder.replaceChildren(new Option(text('inbox'), ''), ...view.folders.map(({ id, name }) => new Option(name, id)))
  }
  folder.value = view.folderId
  if (view.fallback) $('status').textContent = text('fallback')
  const counts = new Map(finished.map(key => [key, 0]))
  for (const { row, checkbox, index } of rows) {
    const item = view.items[index]
    if (counts.has(item.status)) counts.set(item.status, counts.get(item.status) + 1)
    if (item.status === 'saved' || item.status === 'duplicate') checkbox.checked = false
    row.dataset.status = item.status
    row.querySelector('.outcome').textContent = item.status === 'idle' ? '' : text(outcomes[item.status])
    const error = item.error === 'DOWNLOAD_FAILED' && item.site
      ? (item.useSite && item.site.url !== item.url ? 'siteRetry' : 'siteDenied') : item.error
    row.querySelector('.reason').textContent = [
      error && text(error), item.fallback && text('fallback')
    ].filter(Boolean).join(' ')
  }
  $('summary').textContent = [...counts].filter(([, n]) => n)
    .map(([key, n]) => text(outcomes[key]) + ' ' + n).join(' · ')
  if (view.running) {
    const { total } = view
    const done = total - view.items.filter(i => i.status === 'queued' || i.status === 'saving').length
    $('progress').max = total
    $('progress').value = done
    $('count').textContent = text('batchProgress', done + ' / ' + total)
  }
  updateChoices()
}

// One step per request keeps the tab responsive to Cancel. The worker owns
// progress and binds the run to this tab, even across a reload.
async function run(payload) {
  if (busy) return
  busy = true
  $('status').textContent = ''
  if (view) updateChoices()
  try {
    render(await send(payload))
    const { runId } = view
    while (view.running) {
      if (!view.items.some(item => item.status === 'saving')) {
        const first = rows.find(({ row }) => row.dataset.status === 'queued')
        if (first) {
          first.row.dataset.status = 'saving'
          first.row.querySelector('.outcome').textContent = text('batchSaving')
        }
      }
      let next = await send({ action: 'batchStep', runId })
      if (cancellation) {
        await cancellation
        cancellation = null
        next = await send({ action: 'batchView' })
      }
      if (next.runId !== runId) throw new Error('EXPIRED')
      render(next)
    }
  } catch (error) {
    $('status').textContent = text(error.message) + (view?.running ? ' ' + text('batchReload') : '')
    $('status').scrollIntoView({ block: 'nearest' })
  } finally {
    busy = false
    if (view && !view.running) updateChoices()
  }
}

function start(retry) {
  const selection = selectable().filter(({ row, checkbox }) => checkbox.checked &&
    (retry ? ['error', 'cancelled'].includes(row.dataset.status) : row.dataset.status === 'idle'))
  const indices = selection.map(item => item.index)
  const siteIndices = selection.filter(item => item.choice?.value === 'site').map(item => item.index)
  if (indices.length) void run({ action: 'batchStart', runId: view.runId, indices, siteIndices, folderId: $('folder').value })
}

$('all').addEventListener('change', () => {
  for (const { checkbox } of selectable()) checkbox.checked = $('all').checked
  updateChoices()
})
$('threshold').addEventListener('input', updateChoices)
$('start').addEventListener('click', () => start(false))
$('retry').addEventListener('click', () => start(true))
$('cancel').addEventListener('click', () => {
  if (!view.running || cancellation) return
  cancellation = send({ action: 'batchCancel', runId: view.runId }).catch(error => {
    $('status').textContent = text(error.message)
  })
  updateChoices()
})
translate(api.i18n.getUILanguage())
void run({ action: 'batchView' })
