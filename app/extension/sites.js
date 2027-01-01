// Shared by the isolated content script and the MV3 worker. The registry is
// packaged with the extension. Adapters have no network or storage callbacks.
;(() => {
  function https(value) {
    if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\//i.test(value) ||
        /[\s\\\p{Cc}]/u.test(value) || !URL.canParse(value)) return
    const url = new URL(value)
    if (!url.username && !url.password && !url.port && url.href.length <= 4096) return url
  }

  function label(value) {
    if (typeof value !== 'string') return
    const clean = value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim()
    return clean.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '') || undefined
  }

  function metadata(doc) {
    const meta = selector => doc.querySelector(selector)?.content
    return {
      title: label(meta('meta[property="og:title"]')) || label(doc.querySelector('h1')?.textContent) || label(doc.title),
      author: label(meta('meta[name="author"]')) || label(doc.querySelector('[rel="author"], [itemprop="author"]')?.textContent) ||
        label(meta('meta[name="twitter:creator"]')),
      cover: meta('meta[property="og:image"]'),
    }
  }

  // A page match alone says nothing about avatars, other projects or ads.
  // Require the same asset ID and filename for every proposed rendition.
  function artFile(url) {
    if (!url || !/^cdn[a-z]?\.artstation\.com$/.test(url.hostname) || url.hash ||
        (url.search && !/^\?\d+$/.test(url.search))) return
    const parts = url.pathname.match(/^\/p\/assets\/images\/images\/((?:\d+\/){3})(small|medium|large|4k|original)\/([^/]+\.(?:jpe?g|png|webp|gif|avif))$/i)
    if (!parts || /%2f|%5c/i.test(parts[3])) return
    return { id: parts[1] + parts[3], size: parts[2].toLowerCase() }
  }

  const artStation = {
    matches: page => /^(?:www\.)?artstation\.com$/.test(page.hostname) && /^\/artwork\/[\w-]+\/?$/.test(page.pathname),
    version(loaded, target) {
      const from = artFile(loaded)
      const to = artFile(target)
      if (!from || !to || from.id !== to.id) return
      const sizes = ['small', 'medium', 'large', '4k', 'original']
      if (sizes.indexOf(to.size) < Math.max(2, sizes.indexOf(from.size))) return
      return to.size === 'original' ? 'original' : 'large'
    },
    extract(image, loaded, info, page) {
      if (!artFile(loaded)) return
      const link = https(image.closest('a[href]')?.href)
      if (link && /^\/artwork\//.test(link.pathname) &&
          (!this.matches(link) || link.pathname.split('/')[2] !== page.pathname.split('/')[2])) return
      const hints = [image.dataset.original, image.dataset.full, link?.href,
        image.src, info.cover, ...image.srcset.slice(0, 16384).split(',').map(part => part.trim().split(/\s/)[0])]
      let best = this.version(loaded, loaded) && loaded
      for (const value of hints) {
        const target = https(value)
        const version = this.version(loaded, target)
        if (version === 'original') return target
        if (version && (!best || artFile(target).size === '4k')) best = target
      }
      return best
    },
  }

  function pinOriginal(url) {
    if (url?.hostname !== 'i.pinimg.com' || url.search || url.hash ||
        !/^\/(?:\d{2,4}x(?:\d{2,4})?(?:_RS)?|originals)\/(?:[\da-f]{2}\/){3}[\da-f]{32}\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname)) return
    const original = new URL(url)
    original.pathname = url.pathname.replace(/^\/[^/]+\//, '/originals/')
    return original
  }

  const pinterest = {
    matches: page => /^(?:(?:[a-z]{2}|www|m)\.)?pinterest\.com$/.test(page.hostname) &&
      /^\/pin\/\d+\/?$/.test(page.pathname),
    version(loaded, target) {
      if (target && pinOriginal(loaded)?.href === target.href) return 'original'
    },
    prepare(doc, info) {
      if (info.cover) return pinOriginal(https(info.cover))?.href
      const main = doc.querySelector('[data-test-id="pin-closeup-image"] img, img[data-test-id="pin-closeup-image"]')
      if (main) return pinOriginal(https(main.currentSrc || main.src))?.href
      // A single unambiguous asset may appear in multiple sizes. If several
      // pins are present, do not infer ownership from their document order.
      let only
      for (const image of doc.images) {
        const url = pinOriginal(https(image.currentSrc || image.src))
        if (!url) continue
        if (only && only !== url.href) return
        only = url.href
      }
      return only
    },
    extract(image, loaded, info, page) {
      const original = pinOriginal(loaded)
      if (!original) return
      // Don't attribute related pins to the current author.
      const link = https(image.closest('a[href]')?.href)
      if (link && /^\/pin\//.test(link.pathname) &&
          (!this.matches(link) || link.pathname.split('/')[2] !== page.pathname.split('/')[2])) return
      if (original.href !== info.primary) return
      return original
    },
  }

  function xPost(page) {
    if (page && /^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/.test(page.hostname)) {
      return page.pathname.match(/^\/([a-z0-9_]{1,15})\/status\/(\d+)(?:\/photo\/[1-4])?\/?$/i)
    }
  }

  function xOriginal(url) {
    if (url?.hostname !== 'pbs.twimg.com' || url.hash) return
    const media = url.pathname.match(/^\/media\/[\w-]+(?:\.(jpg|jpeg|png|webp))?$/i)
    if (!media) return
    const params = url.searchParams
    const format = params.get('format')
    const name = params.get('name')
    if ((!media[1] && !format) || (format !== null && (!/^(jpg|jpeg|png|webp)$/.test(format) ||
        (media[1] && media[1] !== format))) ||
        (name !== null && !/^(?:thumb|small|medium|large|orig|\d{1,5}x\d{1,5})$/.test(name)) ||
        params.size !== Number(format !== null) + Number(name !== null)) return
    const original = new URL(url)
    original.searchParams.set('name', 'orig')
    return original
  }

  const twitter = {
    matches: page => !!xPost(page),
    version(loaded, target) {
      if (target && xOriginal(loaded)?.href === target.href) return 'original'
    },
    author: page => '@' + xPost(page)[1],
    prepare(doc, info, page) {
      const [, handle, id] = xPost(page)
      const samePost = link => {
        const post = xPost(https(link?.href))
        return post && post[1].toLowerCase() === handle.toLowerCase() && post[2] === id
      }
      const cover = xOriginal(https(info.cover))?.href
      const articles = [...doc.querySelectorAll('article')]
      // A quote can link to this post from inside a different author's reply.
      const own = (node, selector) => [...node.querySelectorAll(selector)].filter(el =>
        el.closest('article') === node && !el.closest('div[role="link"]'))
      const article = articles.find(node => {
        const permalink = own(node, 'time')[0]?.closest('a[href]')
        if (permalink) return samePost(permalink)
        return own(node, 'a[href*="/photo/"]').some(samePost)
      })
      const text = article ? own(article, '[data-testid="tweetText"]')[0] :
        !articles.length && doc.querySelector('[data-testid="tweetText"]')
      info.title = label(text?.textContent) ||
        label(doc.querySelector('meta[property="og:description"]')?.content) || info.title
      return { article, samePost, cover, hasArticles: !!articles.length }
    },
    extract(image, loaded, info) {
      const original = xOriginal(loaded)
      if (!original) return
      const { article, samePost, cover, hasArticles } = info.primary
      const link = image.closest('a[href]')
      if (link && !samePost(link)) return
      if (image.closest('div[role="link"]') || (hasArticles && (!article || image.closest('article') !== article))) return
      if (link || original.href === cover || (article && image.closest('[data-testid="tweetPhoto"]')) ||
          (!hasArticles && !cover && image.ownerDocument.images.length === 1)) return original
    },
  }

  function pixivId(page, section) {
    if (page && /^(?:www\.)?pixiv\.net$/.test(page.hostname)) {
      const parts = page.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(artworks|users)\/(\d+)\/?$/i)
      if (parts && parts[1].toLowerCase() === section) return parts[2]
    }
  }

  function pixivWork(page) {
    return pixivId(page, 'artworks')
  }

  function pixivFile(url) {
    if (url?.hostname !== 'i.pximg.net' || url.search || url.hash) return
    const file = url.pathname.match(/^\/(?:c\/[\w,-]+\/)?(img-master|img-original)\/img\/((?:\d{4}\/)(?:\d{2}\/){5}(\d+)_p\d+)(_(?:master|square|custom)\d+)?\.(?:jpe?g|png|gif|webp)$/)
    if (!file) return
    const original = file[1] === 'img-original'
    if (original ? file[4] || !url.pathname.startsWith('/img-original/') : !file[4]) return
    return { id: file[2], work: file[3], original }
  }

  const pixiv = {
    matches: page => !!pixivWork(page),
    version(loaded, target, page) {
      const from = pixivFile(loaded)
      const to = pixivFile(target)
      if (!from || !to || from.work !== pixivWork(page) || from.id !== to.id) return
      if (loaded.href === target.href) return from.original ? 'original' : 'page'
      if (!from.original && to.original) return 'original'
    },
    prepare(doc, info) {
      info.title = label(doc.querySelector('h1')?.textContent) || info.title
      if (info.author) return
      let profile
      for (const link of doc.querySelectorAll('main a[href*="/users/" i], figcaption a[href*="/users/" i]')) {
        if (!pixivId(https(link.href), 'users')) continue
        if (profile) return
        profile = link
      }
      info.author = label(profile?.textContent)
    },
    extract(image, loaded, info, page) {
      if (!this.version(loaded, loaded, page)) return
      const link = https(image.closest('a[href]')?.href)
      if (link?.pathname.includes('/artworks/') && pixivWork(link) !== pixivWork(page)) return
      // A JPEG preview does not tell us the extension of the original.
      for (const value of [image.dataset.original, image.dataset.full, link?.href, image.src, info.cover]) {
        const target = https(value)
        if (this.version(loaded, target, page) === 'original') return target
      }
      return loaded
    },
  }

  // matches(page), optional prepare(doc, info, page), extract(img, loaded, info, page)
  // -> URL and version(loaded, target, page) -> 'original' | 'large' | 'page' | undefined.
  // The worker repeats matches and version without needing access to the DOM.
  const adapters = [artStation, pinterest, twitter, pixiv]
  function match(pageUrl) {
    const page = https(pageUrl)
    const adapter = page && adapters.find(entry => entry.matches(page))
    if (!adapter) return
    const source = page.origin + page.pathname
    function validate(url, candidate) {
      if (candidate?.pageUrl !== source) return
      const target = https(candidate.url)
      const version = adapter.version(https(url), target, page)
      if (!version || version !== candidate.version) return
      return { url: target.href, version, pageUrl: source, title: label(candidate.title),
        author: adapter.author?.(page) || label(candidate.author) }
    }
    function scan(doc) {
      const info = metadata(doc)
      info.primary = adapter.prepare?.(doc, info, page)
      info.author = adapter.author?.(page) || info.author
      return (image, url) => {
        const loaded = https(url)
        const target = loaded && adapter.extract(image, loaded, info, page)
        const version = target && adapter.version(loaded, target, page)
        if (version) return { url: target.href, version, pageUrl: source, title: info.title, author: info.author }
      }
    }
    // Don't turn signed CDN URLs into generic W2 rows on these pages.
    function allowImage(url) {
      if (!url.search && !url.hash) return true
      if (adapter === pixiv && /(^|\.)pximg\.net$/.test(url.hostname)) return false
      if (adapter === twitter && /(^|\.)twimg\.com$/.test(url.hostname)) return !!xOriginal(url)
      return true
    }
    return { validate, scan, allowImage, pageUrl: adapter === twitter || adapter === pixiv ? source : pageUrl }
  }
  globalThis.pcSites = { match }
})()
