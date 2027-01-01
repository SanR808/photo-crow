import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { chromeTest, withFixture } from '../../../../tests/helpers/site-fixture'

it('ERR-101 · W3.2 · worker rejects downgrades even from ORIGINAL', () => {
  const pageUrl = 'https://www.artstation.com/artwork/Ab12'
  const original = 'https://cdna.artstation.com/p/assets/images/images/001/002/003/ORIGINAL/art.jpg'
  const large = original.replace('/ORIGINAL/', '/large/')
  const fourK = original.replace('/ORIGINAL/', '/4K/')
  const sites = runInNewContext(readFileSync('extension/sites.js', 'utf8') + '\npcSites', { URL })
  const adapter = sites.match(pageUrl)
  expect(adapter.validate(original, { url: large, pageUrl, version: 'large' })).toBeUndefined()
  expect(adapter.validate(original, { url: fourK, pageUrl, version: 'large' })).toBeUndefined()
  expect(adapter.validate(large, { url: original, pageUrl, version: 'original' })).toMatchObject({ url: original })
  expect(adapter.validate(large, { url: fourK, pageUrl, version: 'large' })).toMatchObject({ url: fourK })
})

chromeTest('ERR-101 · W3.2 · ArtStation MV3 keeps CDN path case and prioritizes ORIGINAL over 4K', async () => {
  const pageUrl = 'https://www.artstation.com/artwork/Ab12'
  const large = 'https://cdna.artstation.com/p/assets/images/images/001/002/003/large/art.jpg'
  const original = large.replace('/large/', '/ORIGINAL/')
  const fourK = large.replace('/large/', '/4K/')
  await withFixture(pageUrl, `<img src="${large}" data-full="${original}" data-original="${fourK}">`, [large], async (web, collect) => {
    expect((await collect()).items[0].site).toMatchObject({ url: original, version: 'original' })
    await web.locator('img').evaluate(el => el.removeAttribute('data-full'))
    expect((await collect()).items[0].site).toMatchObject({ url: fourK, version: 'large' })
  })
}, 45000)

chromeTest('W3.2 · WEB-01/02 · ArtStation MV3 project, untrusted original and changed markup', async () => {
  const pageUrl = 'https://www.artstation.com/artwork/Ab12'
  const large = 'https://cdna.artstation.com/p/assets/images/images/001/002/003/large/name.jpg?123'
  const original = large.replace('/large/', '/original/')
  const changed = 'https://cdna.artstation.com/new-layout/other.jpg'
  const other = large.replace('name.jpg', 'related.jpg')
  const second = large.replace('name.jpg', 'project.jpg')
  const html = `<img src="${large}" data-original="${original}"><img src="${changed}">
    <a href="/artwork/Other"><img src="${other}"></a><img src="${second}">`
  await withFixture(pageUrl + '?view=1', html, [large, changed, other, second], async (web, collect) => {
    const { items } = await collect()
    expect(items[0]).toMatchObject({ url: large, width: 800, height: 480, site: {
      url: original, version: 'original', author: 'A. Artist', title: 'Город & море', pageUrl,
    } })
    expect(items[1]).toMatchObject({ url: changed, version: 'src' })
    expect(items[1].site).toBeUndefined()
    expect(items[2].site).toBeUndefined()
    expect(items[3].site).toMatchObject({ url: second, version: 'large', pageUrl, author: 'A. Artist' })
    for (const invalid of ['http://127.0.0.1/original/name.jpg', 'file:///name.jpg',
      original.replace('.com/', '.com.invalid/'), original.replace('/003/', '/999/')]) {
      await web.evaluate(value => { document.images[0].dataset.original = value }, invalid)
      const [row] = (await collect()).items
      expect(row.url).toBe(large)
      if (row.site) expect(row.site.url).toBe(large)
    }
  })
}, 45000)

chromeTest('W3.3 · WEB-01/02 · Pinterest MV3 originals, lookalike host and changed markup', async () => {
  const pageUrl = 'https://www.pinterest.com/pin/12345/'
  const thumb = 'https://i.pinimg.com/736x/ab/cd/ef/abcdef0123456789abcdef0123456789.jpg'
  const changed = thumb.replace('/736x/', '/new-layout/')
  const lookalike = thumb.replace('.com/', '.com.invalid/')
  const other = thumb.replaceAll('ab', 'dc')
  const sources = [thumb, changed, lookalike, other]
  const html = '<meta property="og:image" content="' + thumb + '">' + sources.map(src => `<img src="${src}">`).join('')
  await withFixture(pageUrl + '?view=1', html, sources, async (web, collect) => {
    const { items } = await collect()
    expect(items[0]).toMatchObject({ url: thumb, width: 800, height: 480, site: {
      url: thumb.replace('/736x/', '/originals/'), version: 'original',
      author: 'A. Artist', title: 'Город & море', pageUrl,
    } })
    expect(items.slice(1).map(item => item.url)).toEqual([changed, lookalike, other])
    for (const item of items.slice(1)) expect(item.site).toBeUndefined()
    await web.locator('meta[property="og:image"]').evaluate(el => el.remove())
    expect((await collect()).items.every(item => !item.site)).toBe(true)
    await web.evaluate(() => { document.images[3].dataset.testId = 'pin-closeup-image' })
    const marked = (await collect()).items
    expect(marked[0].site).toBeUndefined()
    expect(marked[3].site?.url).toBe(other.replace('/736x/', '/originals/'))
  })
}, 45000)
