// Isolated world, top frame only. The worker owns the URL, Vault/session,
// folder IDs and operation ID. The page never supplies a destination.
;(() => {
  if (window !== top || !/^https?:$/.test(location.protocol)) return

  const api = globalThis.browser ?? globalThis.chrome
  // getRandomValues is also available on ordinary HTTP pages.
  const documentNonce = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('')
  const text = globalThis.pcText
  let current

  // Take a snapshot only when the extension asks. Never probe a guessed
  // original or re-fetch the image with the user's page credentials.
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== api.runtime.id || message?.action !== 'collectImages') return
    const items = []
    const seen = new Set()
    let truncated = false
    let blocked = false
    let extract
    const adapter = globalThis.pcSites.match(location.href)
    try { extract = adapter?.scan(document) }
    catch { /* Unknown markup leaves ordinary W2 capture available. */ }
    for (const image of document.images) {
      const { naturalWidth: width, naturalHeight: height, currentSrc, src } = image
      if (!image.complete || !width || !height || Math.max(width, height) < 400) continue
      const url = currentSrc || src
      if (!url || url.length > 4096 || seen.has(url) || !URL.canParse(url)) continue
      const source = new URL(url)
      if (!/^https?:$/.test(source.protocol) || source.username || source.password) continue
      if (adapter && !adapter.allowImage(source)) { blocked = true; continue }
      if (items.length === 100) { truncated = true; break }
      let site
      try { site = extract?.(image, url) } catch { /* Fall back for this image only. */ }
      if (site && seen.has(site.url)) continue
      seen.add(url)
      if (site) seen.add(site.url)
      items.push({ url, width, height, version: currentSrc && (currentSrc !== src || image.srcset) ? 'currentSrc' : 'src', site })
    }
    respond({ pageUrl: adapter?.pageUrl ?? location.href, items, truncated, blocked })
  })

  function parseImageURL(node) {
    if (!(node instanceof HTMLImageElement)) return
    const url = node.currentSrc || (node.getAttribute('src')?.trim() && node.src)
    if (!url || url.length > 4096 || !URL.canParse(url)) return
    const source = new URL(url)
    if (/^https?:$/.test(source.protocol) && !source.username && !source.password) return source
  }

  function imageURL(event) {
    if (!event.isTrusted || !api.runtime?.id) return
    for (const node of event.composedPath()) {
      const source = parseImageURL(node)
      if (source) return source
    }
    if (typeof document.elementsFromPoint === 'function' &&
        Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      for (const el of document.elementsFromPoint(event.clientX, event.clientY)) {
        if (el.hasAttribute?.('data-photo-crow')) continue
        const source = parseImageURL(el)
        if (source) return source
      }
    }
  }

  function node(tag, label = '') {
    const el = document.createElement(tag)
    el.textContent = label
    return el
  }

  async function request(message) {
    try { return await api.runtime.sendMessage({ ...message, documentNonce }) || { error: 'FAILED' } }
    catch { return { error: 'FAILED' } }
  }

  async function open(source, dragging, x) {
    current?.close()
    const host = node('div')
    host.setAttribute('data-photo-crow', '')
    const root = host.attachShadow({ mode: 'closed' })
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(`
      :host { all: initial !important; display: contents !important }
      section::backdrop { pointer-events: none; background: none }
      * { box-sizing: border-box }
      section {
        position: fixed; inset: 12px 12px auto auto; margin: 0; padding: 14px;
        width: min(312px, 100vw - 24px); max-height: calc(100dvh - 24px);
        overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere;
        border: 1px solid #545257; border-radius: 14px; color-scheme: dark;
        background: #1b1b20; color: #f6f4f0; box-shadow: 0 12px 40px #0006;
        font: 14px/1.4 "Segoe UI", sans-serif; direction: ltr; user-select: none
      }
      .left { inset: 12px auto auto 12px }
      h2 { font-size: 15px; margin: 0 32px 3px 0 }
      small { display: block; margin-right: 32px; color: #c9c6cb }
      p { margin: 10px 0 0 }
      [role=status]:empty { display: none }
      .error { color: #ffb398 }
      button {
        display: block; width: 100%; padding: 8px 10px; margin-top: 5px;
        background: #302f35; color: inherit; font: inherit; text-align: left;
        border: 0; border-radius: 7px; cursor: pointer; overflow-wrap: anywhere
      }
      button:first-child { background: #f4c987; color: #221706; font-weight: 600; margin-top: 10px }
      button:hover, button:focus-visible, button.over { outline: 2px solid #eec380; outline-offset: 1px }
      .close {
        position: absolute; top: 8px; right: 8px; margin: 0; padding: 0; width: 28px;
        height: 28px; font-size: 20px; text-align: center; background: transparent
      }
    `)
    root.adoptedStyleSheets = [sheet]
    let locale
    const panel = node('section')
    panel.popover = 'manual'
    panel.tabIndex = -1
    if (x > innerWidth / 2) panel.className = 'left'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-labelledby', 'title vault')
    const title = node('h2')
    title.id = 'title'
    const vault = node('p')
    vault.id = 'vault'
    vault.dir = 'auto'
    const targets = node('div')
    const status = node('p', text(locale, 'checking'))
    status.setAttribute('role', 'status')
    const dismiss = node('button', '×')
    dismiss.className = 'close'
    function translate(language) {
      locale = language || locale
      title.textContent = text(locale, dragging ? 'quickDrop' : 'quickTitle')
      dismiss.setAttribute('aria-label', text(locale, 'close'))
    }
    translate()
    panel.append(title, node('small', source.hostname), vault, targets, status, dismiss)
    root.append(panel)
    const previous = document.activeElement
    document.documentElement.append(host)
    panel.showPopover()
    // Enter must not confirm a destination as the async list arrives.
    if (!dragging) panel.focus({ preventScroll: true })

    const lifetime = new AbortController()
    const options = { capture: true, signal: lifetime.signal }
    let token
    const visible = () => current?.close === close && host.parentNode === document.documentElement &&
      panel.matches(':popover-open') && panel.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    const detached = new MutationObserver(() => { if (!visible()) close() })
    detached.observe(document.documentElement, { childList: true })
    function close() {
      // A late quickOpen may return after another gesture replaced this one.
      if (token) void request({ action: 'quickCancel', token })
      token = undefined
      if (current?.close !== close) return
      current = undefined
      detached.disconnect()
      lifetime.abort()
      const restoreFocus = document.activeElement === host
      host.remove()
      if (restoreFocus && previous?.isConnected) previous.focus?.({ preventScroll: true })
    }
    current = { close }
    dismiss.onclick = event => { if (event.isTrusted) close() }
    window.addEventListener('pagehide', close, options)
    window.addEventListener('dragend', event => { if (dragging && event.isTrusted) close() }, options)
    window.addEventListener('pointerdown', event => {
      if (event.isTrusted && event.target !== host) close()
    }, options)
    window.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Escape') {
        if (!dragging) {
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        close()
      }
    }, options)

    function fail(error) {
      status.className = 'error'
      status.textContent = text(locale, error === 'VAULT_CHANGED' ? 'vaultReset' : error)
    }
    const { result, error, locale: language } = await request({ action: 'quickOpen', url: source.href })
    token = result?.token
    if (!visible()) return close()
    translate(result?.locale || language)
    if (error || !token) return fail(error || 'FAILED')
    status.textContent = ''
    vault.textContent = result.name
    async function save(event, index) {
      if (!event.isTrusted || !token || !visible() || dragging !== (event.type === 'drop')) return
      event.preventDefault()
      event.stopPropagation()
      const message = { action: 'quickSave', token, index }
      token = undefined
      dragging = false
      if (root.activeElement === event.currentTarget) dismiss.focus({ preventScroll: true })
      targets.replaceChildren()
      status.textContent = text(locale, 'queued')
      const reply = await request(message)
      if (!visible()) return close()
      translate(reply.result?.locale || reply.locale)
      if (reply.error) return fail(reply.error)
      const { fallback, outcome } = reply.result
      status.textContent = (fallback ? text(locale, 'fallback') + ' ' : '') + text(locale, outcome)
      if (['imported', 'source_added'].includes(outcome)) setTimeout(close, 3500)
    }
    function addTarget(name, index) {
      const button = node('button', name)
      button.dir = 'auto'
      button.dataset.index = String(index)
      button.onclick = event => save(event, index)
      button.ondragover = event => {
        if (!event.isTrusted || !dragging || !visible()) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'copy'
        button.classList.add('over')
      }
      button.ondragleave = () => button.classList.remove('over')
      button.ondrop = event => save(event, index)
      targets.append(button)
    }
    addTarget(text(locale, 'inbox'), -1)
    result.folders.forEach(({ name }, index) => addTarget(name, index))
  }

  let suppressAltKeyup = false

  window.addEventListener('contextmenu', event => {
    if (!event.altKey || event.button !== 2) return
    const source = imageURL(event)
    if (!source) return
    suppressAltKeyup = true
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    void open(source, false, event.clientX)
  }, true)

  window.addEventListener('keyup', event => {
    if (suppressAltKeyup && event.key === 'Alt') {
      suppressAltKeyup = false
      event.preventDefault()
    }
  }, true)

  window.addEventListener('dragstart', event => {
    const source = imageURL(event)
    if (!source) return
    // Let the site's own dragstart handler cancel first. Never read drop data.
    if (!event.defaultPrevented) void open(source, true, event.clientX)
  })
})()
