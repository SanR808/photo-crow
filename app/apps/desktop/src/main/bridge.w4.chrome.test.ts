import { expect } from 'vitest'
import { chromeTest, withFixture } from '../../../../tests/helpers/site-fixture'

chromeTest('W4.1 · WEB-01 · X MV3 associates only the current post, excludes quotes and private parameters', async () => {
  const pageUrl = 'https://x.com/Artist/status/123/photo/1'
  const src = 'https://pbs.twimg.com/media/Art_42?format=jpg&name=small'
  const sources = ['Reply', 'Art_42', 'Quote', 'Other', 'Private'].map(id => src.replace('Art_42', id))
  sources[4] += '&extra=omit'
  const html = `
    <article><a href="/other/status/12"><time></time></a><div data-testid="tweetText">Reply</div>
      <a href="/Artist/status/123/photo/1"><img src="${sources[0]}"></a></article>
    <article data-testid="tweet"><a href="/artist/status/123"><time></time></a>
      <div data-testid="tweetText">Ice &amp; <span>sun</span></div>
      <a href="/artist/status/123/photo/1"><img src="${src}"></a>
      <div role="link"><div data-testid="tweetPhoto"><img src="${sources[2]}"></div></div>
      <a href="/else/status/234/photo/1"><img src="${sources[3]}"></a>
      <img src="${sources[4]}">
    </article>`
  await withFixture(pageUrl + '?view=1', html, sources, async (web, collect) => {
    const snapshot = await collect()
    expect(snapshot.pageUrl).toBe(pageUrl)
    expect(snapshot.blocked).toBe(true)
    expect(snapshot.items.map(i => i.url)).toEqual(sources.slice(0, 4))
    expect(snapshot.items.filter(i => i.site)).toEqual([expect.objectContaining({ url: src, site: {
      url: src.replace('small', 'orig'), version: 'original', author: '@Artist', title: 'Ice & sun', pageUrl,
    } })])
    await web.locator('article').last().locator('time').evaluate(time => time.closest('a')!.href = '/else/status/2')
    expect((await collect()).items.every(i => !i.site)).toBe(true)
  })
}, 45000)

chromeTest('W4.1 · WEB-01 · Twitter legacy host, extension and Open Graph description', async () => {
  const pageUrl = 'https://twitter.com/user/status/42'
  const src = 'https://pbs.twimg.com/media/Pic-1.png'
  await withFixture(pageUrl, `<meta property="og:description" content="Garden"><img src="${src}">`,
    [src], async (_, collect) => {
      expect((await collect()).items[0].site).toEqual({
        url: src + '?name=orig', pageUrl, author: '@user', title: 'Garden', version: 'original',
      })
    })
}, 45000)

chromeTest('W4.2 · WEB-01 · Pixiv MV3 verifies work, timestamp and page number without guessing the original', async () => {
  const pageUrl = 'https://www.pixiv.net/en/artworks/456'
  const preview = 'https://i.pximg.net/c/1200x1200_90/img-master/img/2025/01/02/03/04/05/456_p0_master1200.jpg'
  const original = 'https://i.pximg.net/img-original/img/2025/01/02/03/04/05/456_p0.png'
  const next = preview.replace('_p0', '_p1')
  const related = preview.replace('456_', '789_')
  const sources = [preview, next, related]
  const html = `<header><a href="/users/3">Viewer</a></header><main><h1>海</h1><a href="/users/7">Painter</a>
    <a href="${original}"><img src="${preview}"></a>
    <img src="${next}" data-original="${original}"><img src="${related}"></main>`
  await withFixture(pageUrl + '?view=1', html, sources, async (web, collect) => {
    await web.locator('meta[name=author]').evaluate(el => el.remove())
    const { items } = await collect()
    expect(items[0].site).toEqual({ url: original, pageUrl, author: 'Painter', title: '海', version: 'original' })
    expect(items[1].site).toEqual({ url: next, pageUrl, author: 'Painter', title: '海', version: 'page' })
    expect(items[2].site).toBeUndefined()
    for (const target of [original.replace('/05/', '/06/'), original.replace('456_', '789_'),
      original.replace('.net/', '.net.invalid/'), original + '?extra=omit', 'http://localhost/img.png']) {
      await web.evaluate(value => document.images[0].closest('a')!.href = value, target)
      expect((await collect()).items[0].site).toMatchObject({ url: preview, version: 'page' })
    }
    await web.evaluate(() => document.images[0].closest('a')!.href = '/artworks/789')
    expect((await collect()).items[0].site).toBeUndefined()
  })
}, 45000)

chromeTest('ERR-102 · W4.2 · Pixiv MV3 accepts only an unambiguous localized profile', async () => {
  const pageUrl = 'https://www.pixiv.net/en/artworks/456'
  const src = 'https://i.pximg.net/img-original/img/2025/01/02/03/04/05/456_p0.png'
  const html = `<main><a href="/en/users/7">PainterEN</a><img src="${src}"></main>`
  await withFixture(pageUrl, html, [src], async (web, collect) => {
    const profile = web.locator('main a').first()
    expect((await collect()).items[0].site).toMatchObject({ author: 'A. Artist' })
    await web.locator('meta[name=author]').evaluate(el => el.remove())
    for (const path of ['/en/users/7', '/zh-TW/users/7/', 'https://pixiv.net/ja/users/7']) {
      await profile.evaluate((el, href) => el.setAttribute('href', href), path)
      expect((await collect()).items[0].site).toMatchObject({ author: 'PainterEN' })
    }
    await profile.evaluate(el => el.insertAdjacentHTML('afterend', '<a href="/users/8">Other</a>'))
    expect((await collect()).items[0].site).not.toHaveProperty('author')
    await web.locator('main a').last().evaluate(el => el.remove())
    for (const path of ['https://pixiv.net.invalid/en/users/7', '/en/users/abc', '/en/users/7/bookmarks']) {
      await profile.evaluate((el, href) => el.setAttribute('href', href), path)
      expect((await collect()).items[0].site).not.toHaveProperty('author')
    }
  })
}, 45000)

chromeTest('W4.2 · WEB-02 · Pixiv protected CDN parameters never enter the snapshot', async () => {
  const pageUrl = 'https://www.pixiv.net/artworks/456'
  const src = 'https://i.pximg.net/img-original/img/2025/01/02/03/04/05/456_p0.png?extra=omit'
  await withFixture(pageUrl + '?view=1', `<img src="${src}">`, [src], async (_, collect) => {
    expect(await collect()).toEqual({ pageUrl, items: [], blocked: true, truncated: false })
  })
}, 45000)
