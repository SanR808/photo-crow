import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { buildMediaFixture } from './helpers/media-fixture'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { focusDesktop, withInstalledDesktop } from './helpers/installed'
import { pairChrome, stubClipDownloads } from './helpers/chrome'

test('T2.1 · Wave 2 · paired Chrome popup follows the desktop locale on refresh', async () => {
  test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and an isolated build')
  await withInstalledDesktop(async ({ app, page, startChrome }) => {
    await page.getByTestId('btn-settings').waitFor()
    await page.evaluate(() => window.photoCrow.bridge('enable'))
    const { popup } = await startChrome()
    await focusDesktop(app)
    await pairChrome(page, popup)
    await page.getByTestId('btn-settings').click()
    for (const [locale, refresh] of [
      ['ja', '更新'], ['zh-CN', '刷新'], ['ko', '새로고침'], ['en', 'Refresh'], ['ru', 'Обновить'],
    ]) {
      await page.getByTestId('lang-' + locale).click()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await popup.click('#refresh')
      await expect(popup.locator('html')).toHaveAttribute('lang', locale)
      await expect(popup.locator('#refresh')).toHaveText(refresh)
      await expect(popup.locator('#connection')).toHaveAttribute('data-online', 'true')
    }
  })
})

test('W5! · WEB-03 · explicit installation, bad update, partial failure and saved video through F1', async ({}, info) => {
  const host = '93.184.216.34'
  const avif = await sharp({ create: { width: 30, height: 20, channels: 3, background: 'blue' } }).avif().toBuffer()
  await withInstalledDesktop(async ({ dir, app, page }) => {
    const { release, binary } = buildMediaFixture(dir)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, release)
    await focusDesktop(app)
    await page.getByTestId('btn-capture').click()
    await page.getByTestId('btn-capture-open-clipper-settings').click()
    const settings = page.getByTestId('media-tool')
    await settings.getByRole('button', { name: 'Установить из JSON…' }).click()
    await expect(settings).toContainText('Установлена версия 2026.12.01')
    writeFileSync(binary, 'unverified')
    await settings.getByRole('button', { name: 'Обновить из JSON…' }).click()
    await expect(settings.getByRole('alert')).toContainText('SHA-256')
    await expect(settings).toContainText('Установлена версия 2026.12.01')
    await settings.screenshot({ path: info.outputPath('tool-ru.png') })
    await page.getByTestId('settings-tab-general').click()
    await page.getByTestId('settings-modal').getByTestId('lang-en').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.getByTestId('settings-tab-clipper').click()
    await expect(settings).toContainText('Installed version 2026.12.01')
    await page.keyboard.press('Escape')
    await page.getByTestId('btn-capture').click()
    await page.getByRole('button', { name: 'Video & GIF' }).click()
    const form = page.getByTestId('capture')
    await form.locator('#capture-media').fill(`http://${host}/disguised.mp4\nhttp://${host}/flight.mp4\nhttp://localhost/file.gif`)
    await expect.poll(() => page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(0)
    await form.getByRole('button', { name: 'Download with yt-dlp' }).click()
    await expect(form.locator('li.status-ok')).toHaveText('Saved to Inbox')
    await expect(form.locator('li.status-err')).toHaveCount(2)
    await expect(form.locator('ol.media-results')).toHaveCSS('list-style-type', 'decimal')
    await form.screenshot({ path: info.outputPath('queue-en.png') })
    const assets = await page.evaluate(() => window.photoCrow.listAssets())
    expect(assets.total).toBe(1)
    expect(assets.items[0].mediaKind).toBe('video')
  }, app => stubClipDownloads(app, host, avif))
})

async function openSiteBatch(web: Page, popup: Page, url: string) {
  await web.goto(url)
  await popup.click('#refresh')
  await expect(popup.locator('#batch')).toBeEnabled()
  await web.bringToFront()
  const opened = web.context().waitForEvent('page', { timeout: 10000 })
  await popup.locator('#batch').evaluate(el => (el as HTMLElement).click())
  const batch = await opened
  await batch.waitForURL(/\/batch\.html/)
  await expect(batch.locator('#start')).toBeEnabled()
  return batch
}

test('W3! · WEB-01/02 · ArtStation metadata and explicit Pinterest fallback after 404', async ({}, info) => {
  test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and an isolated build')
  const project = 'https://www.artstation.com/artwork/Ab12'
  const large = 'https://cdna.artstation.com/p/assets/images/images/001/002/003/large/coast.png'
  const original = large.replace('/large/', '/ORIGINAL/')
  const pin = 'https://www.pinterest.com/pin/12345/'
  const thumb = 'https://i.pinimg.com/736x/ab/cd/ef/abcdef0123456789abcdef0123456789.png'
  const full = thumb.replace('/736x/', '/originals/')
  const png = (width: number) => sharp({ create: { width, height: 480, channels: 3, background: 'teal' } }).png().toBuffer()
  const preview = await png(736)
  const files = { [original]: (await png(1600)).toString('base64'), [thumb]: preview.toString('base64') }
  await withInstalledDesktop(async ({ app, page, startChrome }) => {
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(app)
    await page.evaluate(() => window.photoCrow.bridge('enable'))
    const { browser, popup } = await startChrome()
    await focusDesktop(app)
    await pairChrome(page, popup)
    const web = await browser.newPage()
    const requests = () => app.evaluate(() => Reflect.get(globalThis, 'siteRequests') as string[])
    await web.route('**/*', route => {
      const url = route.request().url()
      if (url === project + '?view=1' || url === pin + '?view=2') return route.fulfill({
        contentType: 'text/html', body: '<meta charset="utf-8"><meta name="author" content="A. Artist">' +
          '<meta property="og:title" content="Море">' + (url.startsWith(pin) ? '<img src="' + thumb + '">' :
            '<img src="' + large + '" data-original="' + original + '">'),
      })
      if (url === large || url === thumb) return route.fulfill({ contentType: 'image/png', body: preview })
      return route.abort()
    })
    async function collect(url: string) {
      const batch = await openSiteBatch(web, popup, url)
      await expect(batch.locator('.rendition')).toHaveValue('site')
      await expect(batch.locator('.dimensions')).toHaveText('736 × 480')
      return batch
    }
    const art = await collect(project + '?view=1')
    await expect(art.locator('.metadata')).toHaveText('Море · A. Artist · /artwork/Ab12')
    await expect(art.locator('.rendition option:checked')).toHaveText('Оригинал')
    await expect(art.locator('#hint')).toContainText('Со страницы')
    expect(await requests()).toEqual([])
    await art.screenshot({ path: info.outputPath('artstation-ru.png'), fullPage: true })
    await art.click('#start')
    await expect(art.locator('.item')).toHaveAttribute('data-status', 'saved')
    expect(await requests()).toEqual([original])
    const saved = await page.evaluate(async () => {
      const api = window.photoCrow
      return api.getAssetDetail((await api.listAssets()).items[0].id)
    })
    expect(saved).toMatchObject({ author: 'A. Artist', title: 'Море', width: 1600 })
    expect(saved!.sources.map(s => s.url).sort()).toEqual([project, original].sort())
    await art.close()
    await focusDesktop(app)
    await page.getByTestId('btn-settings').click()
    await page.getByTestId('settings-modal').getByTestId('lang-en').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    const pins = await collect(pin + '?view=2')
    await expect(pins.locator('.rendition option:checked')).toHaveText('Original')
    await expect(pins.locator('#hint')).toContainText('Page image')
    expect(await requests()).toEqual([original])
    await pins.click('#start')
    await expect(pins.locator('.reason')).toContainText('Download failed')
    await expect(pins.locator('#retry')).toBeEnabled()
    expect(await requests()).toEqual([original, full])
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(1)
    await pins.screenshot({ path: info.outputPath('pinterest-en.png'), fullPage: true })
    await pins.selectOption('.rendition', 'page')
    await expect(pins.locator('.metadata')).toBeHidden()
    await pins.click('#retry')
    await expect(pins.locator('.item')).toHaveAttribute('data-status', 'saved')
    expect(await requests()).toEqual([original, full, thumb])
    const fallback = await page.evaluate(async () => {
      const api = window.photoCrow
      return api.getAssetDetail((await api.listAssets()).items.find(i => i.width === 736)!.id)
    })
    expect(fallback!.sources.map(s => s.url).sort()).toEqual([pin, thumb].sort())
    console.log('W3.2 ArtStation RU: 736 -> 1600, title, author, page and original verified')
    console.log('W3.3 Pinterest EN: originals 404, one request, explicit page retry saved 736')
  }, fixtureDownloads(files, { [full]: 404 }))
})

function fixtureDownloads(files: Record<string, string>, failures: Record<string, number>) {
  return async (app: ElectronApplication) => {
    // Replace DNS and HTTPS in this disposable application process. No live
    // server or browser credentials. Unexpected hosts/paths fail closed.
    await app.evaluate((_, { files, failures }) => {
      const dns = process.getBuiltinModule('node:dns/promises') as typeof import('node:dns/promises')
      const https = process.getBuiltinModule('node:https') as typeof import('node:https')
      const stream = process.getBuiltinModule('node:stream') as typeof import('node:stream')
      const requests: string[] = []
      Reflect.set(globalThis, 'siteRequests', requests)
      const address = '93.184.216.34'
      const hosts = new Set([...Object.keys(files), ...Object.keys(failures)].map(url => new URL(url).hostname))
      dns.lookup = (async (host: string) => {
        if (!hosts.has(host)) throw Error('Unexpected DNS')
        return [{ address, family: 4 }]
      }) as unknown as typeof dns.lookup
      https.get = ((url: URL, options: import('node:https').RequestOptions, receive: (response: unknown) => void) => {
        if (Object.keys(options.headers ?? {}).some(key => !/^accept(-encoding)?$/i.test(key))) throw Error('Unexpected header')
        requests.push(url.href)
        const statusCode = failures[url.href] ?? 200
        const bytes = statusCode === 200 ? Buffer.from(files[url.href], 'base64') : Buffer.alloc(0)
        const response = Object.assign(stream.Readable.from([bytes]), {
          statusCode, socket: { remoteAddress: address },
          headers: { 'content-type': url.pathname.endsWith('.jpg') ? 'image/jpeg' : 'image/png', 'content-length': String(bytes.length) },
        })
        queueMicrotask(() => receive(response))
        return Object.assign(new stream.PassThrough(), { setTimeout() { return this } })
      }) as unknown as typeof https.get
      const modules = process.getBuiltinModule('node:module') as typeof import('node:module')
      modules.syncBuiltinESMExports()
    }, { files, failures })
  }
}

for (const site of ['X', 'Pixiv'] as const) {
  const x = site === 'X'
  test(`W4.${x ? 1 : 2} · WEB-01/02 · ${site} metadata, 403/404 and explicit retry`, async ({}, info) => {
    test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and an isolated build')
    const source = x ? 'https://x.com/artist/status/123' : 'https://www.pixiv.net/en/artworks/456'
    const title = x ? 'Ночной город' : 'Cloud study'
    const author = x ? '@artist' : 'A. Artist'
    const pages = [0, 1, 2].map(i => x
      ? `https://pbs.twimg.com/media/PhotoCrow${i}?format=png&name=small`
      : `https://i.pximg.net/img-master/img/2025/01/02/03/04/05/456_p${i}_master1200.jpg`)
    const originals = pages.map(url => x ? url.replace('name=small', 'name=orig')
      : url.replace('/img-master/', '/img-original/').replace('_master1200.jpg', '.png'))
    const body = x
      ? `<article data-testid="tweet"><div data-testid="tweetText">${title}</div>` +
        pages.map((url, i) => `<a href="/artist/status/123/photo/${i + 1}"><div data-testid="tweetPhoto"><img src="${url}"></div></a>`).join('') + '</article>'
      : `<main><a href="/en/users/7">${author}</a><h1>${title}</h1></main>` +
        pages.map((url, i) => `<img src="${url}" data-original="${originals[i]}">`).join('')
    const image = (width: number) => sharp({ create: { width, height: 480, channels: 3, background: 'teal' } })
    const previews = await Promise.all(pages.map((_, i) => {
      const preview = image(736 + i)
      return (x ? preview.png() : preview.jpeg()).toBuffer()
    }))
    const files = { [originals[0]]: (await image(1600).png().toBuffer()).toString('base64'),
      [pages[1]]: previews[1].toString('base64'), [pages[2]]: previews[2].toString('base64') }
    const failures = { [originals[1]]: 403, [originals[2]]: 404 }
    if (!x) failures[pages[2]] = 403 // The browser could display it, but Desktop has no credentials.
    await withInstalledDesktop(async ({ app, page, startChrome }) => {
      await page.getByTestId('btn-capture').waitFor()
      await focusDesktop(app)
      await page.evaluate(() => window.photoCrow.bridge('enable'))
      const { browser, popup } = await startChrome()
      await focusDesktop(app)
      await pairChrome(page, popup)
      if (!x) {
        await page.getByTestId('btn-settings').click()
        await page.getByTestId('settings-modal').getByTestId('lang-en').click()
        await expect(page.locator('html')).toHaveAttribute('lang', 'en')
      }
      const requests = () => app.evaluate(() => Reflect.get(globalThis, 'siteRequests') as string[])
      const web = await browser.newPage()
      const loaded: string[] = []
      await web.route('**/*', route => {
        const url = route.request().url()
        if (url === source + '?view=1') return route.fulfill({
          contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">' + body,
        })
        loaded.push(url)
        const i = pages.indexOf(url)
        return i < 0 ? route.abort() : route.fulfill({ contentType: x ? 'image/png' : 'image/jpeg', body: previews[i] })
      })
      const batch = await openSiteBatch(web, popup, source + '?view=1')
      const rows = batch.locator('.item')
      await expect(rows).toHaveCount(3)
      await expect(rows.locator('.metadata')).toHaveText(pages.map(() => [title, author, new URL(source).pathname].join(' · ')))
      await expect(rows.locator('.rendition option:checked')).toHaveText(pages.map(() => x ? 'Оригинал' : 'Original'))
      await expect(rows.locator('.format')).toHaveText(['PNG', 'PNG', 'PNG'])
      if (!x) await expect(rows.first().locator('.file')).toHaveText('456_p0.png')
      expect(await requests()).toEqual([])
      await batch.click('#start')
      await expect(batch.locator('#retry')).toBeEnabled()
      await expect(rows.first()).toHaveAttribute('data-status', 'saved')
      for (const index of [1, 2]) {
        const row = rows.nth(index)
        await expect(row).toHaveAttribute('data-status', 'error')
        await expect(row.locator('.reason')).toContainText(x ? 'Не удалось загрузить' : 'Download failed')
        await expect(row.locator('.reason')).toContainText(x ? 'Со страницы' : 'Page image')
        await expect(row.locator('.rendition')).toHaveValue('site')
      }
      expect(await requests()).toEqual(originals)
      const assets = () => page.evaluate(async () => {
        const api = window.photoCrow
        return Promise.all((await api.listAssets()).items.map(i => api.getAssetDetail(i.id)))
      })
      const saved = await assets()
      expect(saved).toHaveLength(1)
      expect(saved[0]).toMatchObject({ title, author, width: 1600 })
      expect(saved[0]!.sources.map(s => s.url).sort()).toEqual([source, originals[0]].sort())
      await batch.screenshot({ path: info.outputPath(x ? 'x-ru.png' : 'pixiv-en.png'), fullPage: true })
      for (const index of [1, 2]) {
        await rows.nth(index).locator('.rendition').selectOption('page')
        await expect(rows.nth(index).locator('.metadata')).toBeHidden()
      }
      expect(await requests()).toEqual(originals)
      await batch.click('#retry')
      await expect(rows.nth(1)).toHaveAttribute('data-status', 'saved')
      await expect(rows.nth(2)).toHaveAttribute('data-status', x ? 'saved' : 'error')
      if (!x) {
        await expect(batch.locator('#retry')).toBeEnabled()
        await expect(rows.nth(2).locator('.reason')).toContainText('import it manually')
        await expect(rows.nth(2).locator('.format')).toHaveText('JPG')
        await expect(rows.nth(2).locator('.file')).toHaveText('456_p2_master1200.jpg')
      }
      expect(await requests()).toEqual([...originals, pages[1], pages[2]])
      expect(loaded.sort()).toEqual([...pages].sort())
      const result = await assets()
      expect(result).toHaveLength(x ? 3 : 2)
      for (const index of x ? [1, 2] : [1]) {
        const fallback = result.find(i => i?.width === 736 + index)!
        expect(fallback.sources.map(s => s.url).sort()).toEqual([source, pages[index]].sort())
        expect(fallback.author).not.toBe(author)
        expect(fallback.title).not.toBe(title)
      }
      console.log(`${site} original saved with metadata, 403/404 rejected, explicit retries: ${x ? '200/200' : '200/403'}`)
    }, fixtureDownloads(files, failures))
  })
}

// Real application, safeStorage, worker, HTTP bridge, data process and SQLite.
// Only the remote server response is simulated. No external image request is sent.
test('WEB-01/02 · installed app and Chrome preserve pairing and attach a second source to one card', async () => {
  test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and the installed build')
  test.setTimeout(110000)
  const host = '93.184.216.34'
  const first = 'http://' + host + '/one.png'
  const next = 'http://' + host + '/two.png'

  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(desktop.app)
    expect(await page.evaluate(async () => (await window.photoCrow.bridge('state')).enabled)).toBe(false)
    expect(await page.evaluate(async () => (await window.photoCrow.bridge('enable')).enabled)).toBe(true)
    let { browser, popup } = await desktop.startChrome()
    await focusDesktop(desktop.app)
    await pairChrome(page, popup)
    expect(await page.evaluate(async () => (await window.photoCrow.bridge('state')).paired)).toBe(true)
    async function expectRejectedSave(url: string, message: string) {
      await popup.fill('#url', url)
      await popup.click('#save button')
      await expect(popup.locator('#status')).toContainText(message)
      await expect(popup.locator('#pending')).toBeHidden()
      await expect(popup.locator('#save button')).toBeVisible()
      await expect(popup.locator('#save button')).toBeEnabled()
      await expect(popup.locator('#url')).toHaveValue(url)
      const released = await popup.evaluate(async () => {
        const { local, session } = Reflect.get(globalThis, 'chrome').storage
        const { pending, outcome } = await local.get(['pending','outcome'])
        const { input } = await session.get('input')
        return !pending && !outcome && !input
      })
      expect(released).toBe(true)
    }
    await expectRejectedSave('http://127.0.0.1:9999/test.png', 'Недоступный адрес')
    expect((await page.evaluate(() => window.photoCrow.listAssets())).total).toBe(0)
    await focusDesktop(desktop.app)
    await page.evaluate(url => {
      const data = new DataTransfer()
      data.setData('text/plain', url)
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData:data, bubbles:true, cancelable:true }))
    }, first)
    const capture = page.getByTestId('capture')
    await expect(capture.locator('#capture-url')).toHaveValue(first)
    await capture.getByRole('button', { name:'Сохранить в Inbox' }).click()
    await expect(capture).toBeHidden({ timeout:15000 })
    const initial = await page.evaluate(async () => ({ assetId:(await window.photoCrow.listAssets()).items[0]?.id }))
    expect(!!initial.assetId).toBe(true)
    page = await desktop.restartDesktop()
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(desktop.app)
    expect(await page.evaluate(async () => (await window.photoCrow.bridge('state')).paired)).toBe(true)
    // The open popup still targets the earlier session. Its rejected save
    // must refresh the library and allow a new submission without "forget".
    await expectRejectedSave(next, 'Библиотека изменилась')
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)
    await popup.fill('#url', next)
    await popup.click('#save button')
    await popup.waitForSelector('#check:enabled')
    const choices = await page.evaluate(() => window.photoCrow.listDuplicates())
    expect(choices.length).toBe(1)
    expect(choices[0].matches.some(item => item.id === initial.assetId && item.available)).toBe(true)
    await focusDesktop(desktop.app)
    await page.getByTestId('notice-banner').getByRole('button', { name:'Разобрать' }).click()
    const review = page.getByTestId('capture')
    await review.getByRole('button', { name:'Добавить источник' }).click()
    await expect(review.getByText('Источник добавлен.', { exact:true })).toBeVisible()
    await popup.click('#check')
    await expect(popup.locator('#status')).toContainText('Источник добавлен')
    const detail = await page.evaluate(id => window.photoCrow.getAssetDetail(id), initial.assetId!)
    expect((await page.evaluate(() => window.photoCrow.listAssets())).total).toBe(1)
    expect(detail?.sources.length).toBe(2)
    expect(detail?.sources.some(s => s.url === first)).toBe(true)
    expect(detail?.sources.some(s => s.url === next)).toBe(true)
    // Lose the reply after the real SQLite commit. Restart both profiles and
    // exercise status first, then a deliberately repeated POST with the same ID.
    const movie = 'http://' + host + '/flight.mp4'
    await browser.serviceWorkers()[0].evaluate(() => {
      const original = globalThis.fetch.bind(globalThis)
      globalThis.fetch = async (input, init) => {
        const response = await original(input, init)
        if (String(input).endsWith('/clip/image') && response.ok) {
          await response.arrayBuffer()
          throw new Error('Lost response')
        }
        return response
      }
    })
    await popup.fill('#url', movie)
    await popup.click('#save button')
    await expect(popup.locator('#status')).toContainText('Ответ не получен')
    await expect(popup.locator('#pending')).toBeVisible()
    const originalOp = await popup.evaluate(async () => {
      const { local, session } = Reflect.get(globalThis, 'chrome').storage
      const { pending } = await local.get('pending')
      const { input } = await session.get('input')
      return pending?.opId === input?.opId ? pending?.opId as string | undefined : undefined
    })
    expect(!!originalOp).toBe(true)
    // A transport failure can have exactly the text of a Desktop rejection.
    // A failed status check must not discard the original operation either.
    await browser.serviceWorkers()[0].evaluate(() => {
      const original = globalThis.fetch.bind(globalThis)
      globalThis.fetch = async (input, init) => {
        if (String(input).includes('/operations/')) throw new Error('VAULT_CHANGED')
        return original(input, init)
      }
    })
    await popup.click('#check')
    await expect(popup.locator('#status')).toContainText('Библиотека изменилась')
    await expect(popup.locator('#pending')).toBeVisible()
    const movieId = await page.evaluate(async () =>
      (await window.photoCrow.listAssets()).items.find(item => item.mediaKind === 'video')?.id)
    expect(!!movieId).toBe(true)
    await desktop.stopChrome()
    page = await desktop.restartDesktop()
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(desktop.app)
    const restarted = await desktop.startChrome()
    browser = restarted.browser
    popup = restarted.popup
    const opId = await popup.evaluate(async () => {
      const { pending } = await Reflect.get(globalThis, 'chrome').storage.local.get('pending')
      return pending.opId as string
    })
    expect(opId).toBe(originalOp)
    await popup.click('#check')
    await expect(popup.locator('#status')).toContainText('Сохранено')
    const same = await popup.evaluate(async ({ movie, movieId, opId }) => {
      const path = './protocol.js'
      const { call } = await import(path)
      const { pair } = await Reflect.get(globalThis, 'chrome').storage.local.get('pair')
      const { vaultId, sessionId } = await call(pair, 'context')
      const answer = await call(pair, 'clip/image', { url: movie, opId, vaultId, sessionId })
      return answer.assetId === movieId && answer.outcome === 'imported'
    }, { movie, movieId, opId })
    expect(same).toBe(true)
    expect((await page.evaluate(() => window.photoCrow.listAssets())).total).toBe(2)
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)
    await focusDesktop(desktop.app)
    await page.evaluate(() => window.photoCrow.bridge('revoke'))
    await popup.click('#refresh')
    await expect(popup.locator('#status')).toContainText('доступ')
    await expect(popup.locator('#save')).toBeHidden()
    console.log({ chrome:browser.browser()!.version(), pairedAfterRestart:true, addressDeniedReleased:true,
      staleSessionReleased:true, imageCards:1, sources:2, lostVideoReply:true, failedStatusRetained:true,
      sameId:same, videoCards:1, revoked:true })
  }, app => stubClipDownloads(app, host))
})

test('ERR-061 / WEB-02 · deleting selected folder or tag while Chrome popup is open commits surviving links', async () => {
  test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and the installed build')
  test.setTimeout(110000)
  const host = '93.184.216.34'

  await withInstalledDesktop(async desktop => {
    const page = desktop.page
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(desktop.app)
    expect(await page.evaluate(async () => (await window.photoCrow.bridge('enable')).enabled)).toBe(true)
    const { popup } = await desktop.startChrome()
    await focusDesktop(desktop.app)
    await pairChrome(page, popup)

    const taxonomy = await page.evaluate(async () => ({
      keepFolder: await window.photoCrow.createFolder({ name: 'KeepFolder' }),
      delFolder: await window.photoCrow.createFolder({ name: 'GoneFolder' }),
      keepTag: await window.photoCrow.createTag('KeepTag'),
      delTag: await window.photoCrow.createTag('GoneTag'),
      delFolderDup: await window.photoCrow.createFolder({ name: 'DupGoneFolder' }),
      delTagDup: await window.photoCrow.createTag('DupGoneTag'),
    }))
    const { keepFolder, delFolder, keepTag, delTag, delFolderDup, delTagDup } = taxonomy

    async function openDetails() {
      const isOpen = await popup.locator('#save details').evaluate(el => (el as HTMLDetailsElement).open)
      if (!isOpen) await popup.locator('#save summary').click()
    }

    async function hasPending() {
      return popup.evaluate(async () => {
        const { pending } = await Reflect.get(globalThis, 'chrome').storage.local.get('pending')
        return !!pending
      })
    }

    await popup.click('#refresh')
    await popup.waitForSelector('#save:not([hidden]) button:enabled')

    // Case 1: folder deleted while tag survives (direct PNG)
    await openDetails()
    await popup.selectOption('#folder', delFolder.id)
    await popup.selectOption('#tag', keepTag.id)
    await popup.fill('#url', 'http://' + host + '/stale-folder.png')
    await page.evaluate(id => window.photoCrow.deleteFolder(id), delFolder.id)
    await popup.click('#save button')
    await expect(popup.locator('#status')).toContainText('Сохранено')
    await expect(popup.locator('#pending')).toBeHidden()
    await expect(popup.locator('#save button')).toBeVisible()
    await expect(popup.locator('#save button')).toBeEnabled()
    expect(await hasPending()).toBe(false)
    expect(await popup.locator('#folder option').evaluateAll((opts, id) =>
      opts.some(o => (o as HTMLOptionElement).value === id), delFolder.id)).toBe(false)
    const assets1 = await page.evaluate(() => window.photoCrow.listAssets())
    expect(assets1.total).toBe(1)
    const detail1 = await page.evaluate(id => window.photoCrow.getAssetDetail(id), assets1.items[0].id)
    expect(detail1?.folderIds).toEqual([])
    expect(detail1?.tags.map(t => t.id)).toEqual([keepTag.id])

    // Case 2: tag deleted while folder survives (direct video with distinct SHA-256)
    await openDetails()
    await popup.selectOption('#folder', keepFolder.id)
    await popup.selectOption('#tag', delTag.id)
    await popup.fill('#url', 'http://' + host + '/flight.mp4')
    await page.evaluate(id => window.photoCrow.deleteTag(id), delTag.id)
    await popup.click('#save button')
    await expect(popup.locator('#status')).toContainText('Сохранено')
    await expect(popup.locator('#pending')).toBeHidden()
    await expect(popup.locator('#save button')).toBeVisible()
    await expect(popup.locator('#save button')).toBeEnabled()
    expect(await hasPending()).toBe(false)
    expect(await popup.locator('#tag option').evaluateAll((opts, id) =>
      opts.some(o => (o as HTMLOptionElement).value === id), delTag.id)).toBe(false)
    const assets2 = await page.evaluate(() => window.photoCrow.listAssets())
    expect(assets2.total).toBe(2)
    const video = assets2.items.find(item => item.mediaKind === 'video')!
    expect(!!video).toBe(true)
    const detail2 = await page.evaluate(id => window.photoCrow.getAssetDetail(id), video.id)
    expect(detail2?.folderIds).toEqual([keepFolder.id])
    expect(detail2?.tags).toEqual([])

    // Case 3: both folder and tag deleted on a duplicate SHA-256 (plate.png)
    await openDetails()
    await popup.selectOption('#folder', delFolderDup.id)
    await popup.selectOption('#tag', delTagDup.id)
    await popup.fill('#url', 'http://' + host + '/stale-dup.png')
    await page.evaluate(({ fid, tid }) => Promise.all([
      window.photoCrow.deleteFolder(fid),
      window.photoCrow.deleteTag(tid),
    ]), { fid: delFolderDup.id, tid: delTagDup.id })
    await popup.click('#save button')
    await expect(popup.locator('#status')).toContainText('Нужен ваш выбор')
    await expect(popup.locator('#pending')).toBeVisible()
    await expect(popup.locator('#check')).toBeEnabled()
    const dups = await page.evaluate(() => window.photoCrow.listDuplicates())
    expect(dups).toHaveLength(1)
    const resolved = await page.evaluate(opId => window.photoCrow.resolveDuplicate({ opId, action: 'copy' }), dups[0].opId)
    expect(resolved.outcome).toBe('imported')
    await popup.click('#check')
    await expect(popup.locator('#status')).toContainText('Сохранено')
    await expect(popup.locator('#pending')).toBeHidden()
    await expect(popup.locator('#save button')).toBeVisible()
    await expect(popup.locator('#save button')).toBeEnabled()
    const assets3 = await page.evaluate(() => window.photoCrow.listAssets())
    expect(assets3.total).toBe(3)
    const detail3 = await page.evaluate(id => window.photoCrow.getAssetDetail(id), resolved.assetId!)
    expect(detail3?.folderIds).toEqual([])
    expect(detail3?.tags).toEqual([])

    // Final invariants: deleted taxonomy was never recreated, no duplicates or conflicts remain
    const finalTax = await page.evaluate(() => window.photoCrow.getTaxonomy())
    expect(finalTax.folders.map(f => f.id)).toEqual([keepFolder.id])
    expect(finalTax.tags.map(t => t.id)).toEqual([keepTag.id])
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toEqual([])
    expect(await page.evaluate(() => window.photoCrow.listConflicts())).toEqual([])
    console.log('PROBE_ERR061_CHROME', JSON.stringify({ ok: true, assetCount: 3 }))
  }, app => stubClipDownloads(app, host))
})

// CDP inspects the closed shadow tree for assertions. All gestures and
// confirmations use real browser input, with no test hooks in the extension.
test('W1! · WEB-01/02 · Alt + RMB, drag, pins, expired targets, Vault switch and read-only snapshot', async ({}, info) => {
  test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and an isolated build')
  test.setTimeout(110000)
  const host = '93.184.216.34'
  const url = 'http://' + host + '/one.png'
  const gallery = 'http://gallery.example.invalid/album'
  await withInstalledDesktop(async ({ app, page, dir, startChrome }) => {
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(app)
    const originalEntry = await page.getByTestId('vault-switcher').inputValue()
    const original = await page.evaluate(async () => {
      const folders = []
      for (let i = 1; i <= 8; i++) folders.push(await window.photoCrow.createFolder({ name: 'Folder ' + i }))
      await window.photoCrow.bridge('enable')
      return { folders, vault: await window.photoCrow.status() }
    })
    const { browser, popup } = await startChrome()
    await focusDesktop(app)
    await pairChrome(page, popup)
    await popup.selectOption('#folder', original.folders[0].id)
    await popup.click('#pin')
    await expect(popup.locator('#pin')).toHaveValue('Открепить')
    await page.getByTestId('btn-settings').click()
    const settings = page.getByTestId('settings-modal')
    await settings.getByTestId('lang-en').click()
    await settings.getByTestId('settings-tab-clipper').click()
    await expect(settings.getByTestId('settings-panel-clipper')).toContainText('Hold Alt')
    await popup.click('#refresh')
    await expect(popup.locator('#connection')).toHaveText('Connected')
    await expect(popup.locator('#pin')).toHaveValue('Unpin')
    await popup.locator('body').screenshot({ path: info.outputPath('popup-en.png') })

    const web = await browser.newPage()
    const cdp = await browser.newCDPSession(web)
    await cdp.send('DOM.enable')
    await web.setViewportSize({ width: 860, height: 600 })
    await web.route('**/*', route => {
      if (route.request().url() === gallery) return route.fulfill({ contentType: 'text/html',
        body: '<body style="background:#eee"><img width="280" height="220" src="' + url +
          '"><p>Sample gallery</p><script>document.oncontextmenu = e => { document.body.dataset.menu = String(!e.defaultPrevented); e.preventDefault() }</script>' })
      if (route.request().resourceType() === 'image') return route.fulfill({ path: resolve('fixtures/plate.png') })
      return route.abort()
    })
    await web.goto(gallery)
    const img = web.locator('img')
    const hostElement = web.locator('[data-photo-crow]')
    async function overlay() {
      const { nodes } = await cdp.send('DOM.getFlattenedDocument', { depth: -1, pierce: true })
      const panel = nodes.find(n => n.attributes?.includes('popover'))
      return panel ? (await cdp.send('DOM.getOuterHTML', { nodeId: panel.nodeId })).outerHTML : ''
    }
    async function alt() {
      await img.click({ button: 'right', modifiers: ['Alt'] })
      await expect(hostElement).toHaveCount(1)
    }
    async function target(index: number) {
      const { nodes } = await cdp.send('DOM.getFlattenedDocument', { depth: -1, pierce: true })
      const node = nodes.find(n => n.attributes?.includes('data-index') && n.attributes.includes(String(index)))
      expect(node).toBeDefined()
      const { model: { content } } = await cdp.send('DOM.getBoxModel', { nodeId: node!.nodeId })
      return [(content[0] + content[4]) / 2, (content[1] + content[5]) / 2] as const
    }
    const count = () => page.evaluate(async () => (await window.photoCrow.listAssets()).total)
    await img.click({ button: 'right' })
    await expect(web.locator('body')).toHaveAttribute('data-menu', 'true')
    await web.locator('p').click({ button: 'right', modifiers: ['Alt'] })
    await img.dispatchEvent('contextmenu', { button: 2, altKey: true, bubbles: true, cancelable: true })
    await expect(hostElement).toHaveCount(0)
    await alt()
    await expect.poll(overlay).toContain('Save to Photo Crow')
    await expect.poll(overlay).toContain('Folder 1')
    expect((await overlay()).match(/data-index=/g)).toHaveLength(7)
    expect(await hostElement.evaluate(el => el.shadowRoot === null && el.textContent === '')).toBe(true)
    await web.keyboard.press('Enter')
    expect(await count()).toBe(0)
    await web.screenshot({ path: info.outputPath('overlay-en.png') })
    await web.mouse.click(...await target(0))
    await expect.poll(overlay).toContain('Saved.')
    const detail = await page.evaluate(async () => {
      const api = window.photoCrow
      return api.getAssetDetail((await api.listAssets()).items[0].id)
    })
    expect(detail?.folderIds).toEqual([original.folders[0].id])
    expect(detail?.sources.map(source => source.url)).toEqual(expect.arrayContaining([url, gallery]))
    expect(await count()).toBe(1)

    // The page can render a local URL through the fixture route, but the
    // desktop downloader must still refuse it before opening a connection.
    await img.evaluate(async el => {
      const image = el as HTMLImageElement
      image.src = 'http://127.0.0.1/blocked.png'
      await image.decode()
    })
    await alt()
    await expect.poll(overlay).toContain('Folder 1')
    await web.mouse.click(...await target(-1))
    await expect.poll(overlay).toContain('Address blocked')
    expect(await count()).toBe(1)
    await img.evaluate(async (el, src) => {
      const image = el as HTMLImageElement
      image.src = src
      await image.decode()
    }, url)
    await settings.getByTestId('settings-tab-general').click()
    await settings.getByTestId('lang-ru').click()
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
    await alt()
    await expect.poll(overlay).toContain('Сохранить в Photo Crow')
    await expect.poll(overlay).toContain('Folder 1')
    await web.screenshot({ path: info.outputPath('overlay-ru.png') })
    const other = join(dir, 'Second')
    mkdirSync(other)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, other)
    expect((await page.evaluate(() => window.photoCrow.createVault()))?.ok).toBe(true)
    await web.mouse.click(...await target(0))
    await expect.poll(overlay).toContain('Библиотека изменилась')
    expect(await count()).toBe(0)
    await popup.click('#refresh')
    await expect(popup.locator('#vault')).toHaveText('Second')
    await expect(popup.locator('#folder')).toHaveValue('')
    await expect(popup.locator('#folder option')).toHaveCount(1)
    await web.keyboard.press('Escape')
    await expect(hostElement).toHaveCount(0)

    const removed = await page.evaluate(() => window.photoCrow.createFolder({ name: 'Temporary' }))
    await popup.click('#refresh')
    await popup.selectOption('#folder', removed.id)
    await popup.click('#pin')
    await expect(popup.locator('#pin')).toHaveValue('Открепить')
    await img.hover()
    await web.mouse.down()
    await web.mouse.move(310, 220, { steps: 8 })
    await expect.poll(overlay).toContain('Temporary')
    await page.evaluate(id => window.photoCrow.deleteFolder(id), removed.id)
    const [x, y] = await target(0)
    await web.mouse.move(x, y, { steps: 12 })
    await web.mouse.move(x + 1, y)
    await web.mouse.up()
    await expect.poll(overlay).toContain('Выбран Inbox')
    expect(await count()).toBe(1)
    expect(await page.evaluate(async () => {
      const api = window.photoCrow
      return (await api.getAssetDetail((await api.listAssets()).items[0].id))?.folderIds
    })).toEqual([])
    await popup.click('#refresh')
    await expect(popup.locator('#folder')).toHaveValue('')
    await alt()
    await expect.poll(overlay).toContain('Inbox')
    expect((await overlay()).match(/data-index=/g)).toHaveLength(1)
    await web.keyboard.press('Escape')

    expect((await page.evaluate(id => window.photoCrow.switchVault(id), originalEntry)).ok).toBe(true)
    await page.reload()
    await page.getByTestId('btn-diagnostics').waitFor()
    await alt()
    await expect.poll(overlay).toContain('Folder 1')
    const snapshot = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    await page.getByTestId('btn-diagnostics').click()
    await page.getByTestId('diagnostics-modal').getByRole('listitem').filter({ hasText: snapshot.fileName })
      .getByRole('button', { name: 'Открыть только для чтения' }).click()
    await expect(page.getByTestId('readonly-banner')).toBeVisible()
    await web.mouse.click(...await target(-1))
    await expect.poll(overlay).toContain('только для чтения')
    await popup.click('#refresh')
    await expect(popup.locator('#status')).toContainText('только для чтения')
    await expect(popup.locator('#save')).toBeHidden()
    const snap = await page.evaluate(() => window.photoCrow.status())
    expect(snap.readOnly).toBe(true)
    expect(snap.vaultId).toBe(original.vault.vaultId)
    const refused = await popup.evaluate(async fields => {
      const path = './protocol.js'
      const { call } = await import(path)
      const { pair } = await Reflect.get(globalThis, 'chrome').storage.local.get('pair')
      try { await call(pair, 'clip/image', { ...fields, opId: crypto.randomUUID() }) }
      catch (e) { return (e as Error).message }
    }, { url, vaultId: snap.vaultId, sessionId: snap.sessionId })
    expect(refused).toBe('VAULT_CHANGED')
    expect((await page.evaluate(id => window.photoCrow.switchVault(id), originalEntry)).ok).toBe(true)
    expect(await count()).toBe(1)
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)
    console.log('W1', { chrome: browser.browser()!.version(), quickTargets: 7, folderCards: 1,
      inboxCards: 1, protectedSnapshot: true, blockedStaleVault: true, ordinaryMenu: true })
  }, app => stubClipDownloads(app, host))
})

test('W2! · WEB-02 · select page images, cancel an active download, retry only failures and block snapshots', async ({}, info) => {
  test.skip(process.env.PHOTO_CROW_CHROME !== '1', 'Requires local Chrome and an isolated build')
  test.setTimeout(110000)
  const host = '93.184.216.34'
  const gallery = 'http://gallery.example.invalid/batch'
  const png = (width: number, height: number, background: string) =>
    sharp({ create: { width, height, channels: 3, background } }).png().toBuffer()
  const small = await png(399, 399, 'gray')
  const first = await png(400, 260, 'green')
  const portrait = await png(240, 400, 'orange')
  const last = await png(800, 500, 'blue')
  const files: Record<string, Buffer> = {
    '/small.png': small, '/first.png': first, '/duplicate.png': first,
    '/missing.png': last, '/timeout.png': last, '/broken.png': last,
    '/limit.png': last, '/blocked.png': last, '/slow.png': portrait,
    '/last.png': last, '/unselected': last,
  }
  await withInstalledDesktop(async ({ app, page, startChrome }) => {
    await page.getByTestId('btn-capture').waitFor()
    await focusDesktop(app)
    const entry = await page.getByTestId('vault-switcher').inputValue()
    const folder = await page.evaluate(async () => {
      await window.photoCrow.bridge('enable')
      return window.photoCrow.createFolder({ name: 'Gallery' })
    })
    const { browser, popup } = await startChrome()
    await focusDesktop(app)
    await pairChrome(page, popup)
    await popup.selectOption('#folder', folder.id)
    const web = await browser.newPage()
    await web.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.href === gallery) {
        const images = Object.keys(files).map(path => {
          const src = 'http://' + (path === '/blocked.png' ? '127.0.0.1' : host) + path
          return path === '/first.png'
            ? '<img src="http://' + host + '/small.png" srcset="' + src + ' 1x">'
            : '<img src="' + src + '">'
        })
        return route.fulfill({ contentType: 'text/html', body: '<style>img{width:50px}</style>' +
          images.join('') + images[1] + '<img src="data:image/png;base64,' + last.toString('base64') + '">' })
      }
      if (files[url.pathname]) return route.fulfill({ contentType: 'image/png', body: files[url.pathname] })
      return route.abort()
    })
    await web.goto(gallery)
    const requests = () => app.evaluate(() => Reflect.get(globalThis, 'batchRequests') as string[])
    const count = () => page.evaluate(async () => (await window.photoCrow.listAssets()).total)
    async function openBatch(lang: string) {
      await popup.click('#refresh')
      await expect(popup.locator('#batch')).toBeEnabled()
      // popup.html is a background test tab. Keep the source active as in a Chrome action popup.
      await web.bringToFront()
      const opened = browser.waitForEvent('page', { timeout: 10000 })
      await popup.locator('#batch').evaluate(el => (el as HTMLElement).click())
      const tab = await opened
      await tab.waitForURL(/\/batch\.html/)
      await expect(tab.locator('#start')).toBeEnabled()
      await expect(tab.locator('html')).toHaveAttribute('lang', lang)
      return tab
    }
    const batch = await openBatch('ru')
    const rows = batch.locator('#items .item')
    const row = (file: string) => rows.filter({ has: batch.locator('.file', { hasText: file }) })
    await expect(rows).toHaveCount(10) // no 399 px, second copy of currentSrc, or inline data
    await expect(row('small.png')).toHaveCount(0)
    await expect(row('first.png').locator('.dimensions')).toHaveText('400 × 260')
    await expect(row('first.png').locator('.version')).toHaveText('Выбор браузера')
    await expect(row('first.png').locator('.format')).toHaveText('PNG')
    await expect(row('slow.png').locator('.dimensions')).toHaveText('240 × 400')
    await expect(row('slow.png').locator('.version')).toHaveText('Из src')
    await expect(batch.locator('#folder')).toHaveValue(folder.id)
    await batch.fill('#threshold', '401')
    await expect(row('first.png')).toBeHidden()
    await expect(row('slow.png')).toBeHidden()
    await expect(row('last.png')).toBeVisible()
    await batch.fill('#threshold', '400')
    await expect(row('first.png')).toBeVisible()
    await batch.locator('#all').check()
    await expect(row('unselected').locator('.format')).toHaveText('Формат неизвестен')
    await row('unselected').locator('input[type=checkbox]').uncheck()
    expect(await requests()).toEqual([])
    await batch.evaluate(() => window.scrollTo(0, 0))
    await batch.screenshot({ path: info.outputPath('batch-ru.png'), fullPage: true })
    await batch.click('#start')
    await expect.poll(requests, { timeout: 20000 }).toContain('/slow.png')
    await batch.click('#cancel')
    const states = () => rows.evaluateAll(items => items.map(item => item.getAttribute('data-status')))
    const partial = ['saved', 'duplicate', 'error', 'error', 'error', 'error', 'error']
    await expect.poll(states).toEqual([...partial, 'cancelled', 'cancelled', 'idle'])
    await expect(row('timeout.png')).toContainText('Истекло время')
    await expect(row('blocked.png')).toContainText('Недоступный адрес')
    await expect(row('limit.png')).toContainText('500')
    expect(await requests()).not.toContain('/last.png')
    expect(await count()).toBe(1)
    await batch.screenshot({ path: info.outputPath('batch-cancelled.png'), fullPage: true })
    await batch.click('#retry')
    await expect.poll(states, { timeout: 20000 }).toEqual([...partial, 'saved', 'saved', 'idle'])
    await batch.reload()
    await expect.poll(states).toEqual([...partial, 'saved', 'saved', 'idle'])
    await expect(batch.locator('#summary')).toContainText('Сохранено 3')
    await expect(batch.locator('#summary')).toContainText('Дубль 1')
    await expect(batch.locator('#summary')).toContainText('Ошибка 5')
    await batch.screenshot({ path: info.outputPath('batch-result.png'), fullPage: true })
    const received = await requests()
    expect(received.filter(url => url === '/first.png' || url === '/duplicate.png')).toEqual(['/first.png', '/duplicate.png'])
    expect(received).not.toContain('/unselected')
    expect(received).not.toContain('/small.png')
    expect(received.filter(url => url === '/slow.png')).toHaveLength(2)
    const assets = await page.evaluate(async () => {
      const api = window.photoCrow
      return Promise.all((await api.listAssets()).items.map(item => api.getAssetDetail(item.id)))
    })
    expect(assets).toHaveLength(3)
    for (const asset of assets) {
      expect(asset?.folderIds).toEqual([folder.id])
      expect(asset?.sources.map(source => source.url)).toContain(gallery)
    }
    const duplicates = await page.evaluate(() => window.photoCrow.listDuplicates())
    expect(duplicates).toHaveLength(1)
    await page.evaluate(opId => window.photoCrow.resolveDuplicate({ opId, action: 'skip' }), duplicates[0].opId)
    await batch.close()

    await focusDesktop(app)
    await page.getByTestId('btn-settings').click()
    const settings = page.getByTestId('settings-modal')
    await settings.getByTestId('lang-en').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await popup.selectOption('#folder', '')
    const english = await openBatch('en')
    await expect(english.locator('#folder')).toHaveValue('')
    await expect(english.locator('#items')).toContainText('Browser choice')
    await expect(english.locator('#items')).toContainText('From src')
    await expect(english.locator('#items')).toContainText('Unknown format')
    await english.screenshot({ path: info.outputPath('batch-en.png'), fullPage: true })
    await settings.getByTestId('lang-ru').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
    const snapshot = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    await page.getByTestId('btn-diagnostics').click()
    await page.getByTestId('diagnostics-modal').getByRole('listitem').filter({ hasText: snapshot.fileName })
      .getByRole('button', { name: 'Открыть только для чтения' }).click()
    await expect(page.getByTestId('readonly-banner')).toBeVisible()
    await english.click('#start')
    await expect(english.locator('#status')).toContainText(/read-only|только для чтения/)
    expect(await requests()).toEqual(received)
    expect((await page.evaluate(id => window.photoCrow.switchVault(id), entry)).ok).toBe(true)
    expect(await count()).toBe(3)
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)
    console.log('W2', { chrome: browser.browser()!.version(), candidates: 10, saved: 3, duplicate: 1,
      failed: 5, cancelledBeforeRetry: 2, unselected: 1, protectedSnapshot: true })
  }, async app => {
    await stubClipDownloads(app, host)
    // Only change the response from the fixture host. The full downloader,
    // stream quota, AbortSignal and extension-to-Desktop cancellation stay real.
    await app.evaluate((_, { host, data }) => {
      const http = process.getBuiltinModule('node:http') as typeof import('node:http')
      const stream = process.getBuiltinModule('node:stream') as typeof import('node:stream')
      const original = http.get
      const requests: string[] = []
      Reflect.set(globalThis, 'batchRequests', requests)
      http.get = ((url: URL, options: import('node:http').RequestOptions, receive: (response: unknown) => void) => {
        if (url.hostname !== host) return original(url, options, receive)
        const path = url.pathname
        const stall = path === '/slow.png' && !requests.includes(path)
        requests.push(path)
        const request = Object.assign(new stream.PassThrough(), {
          setTimeout(_ms: number, timeout: () => void) {
            if (path === '/timeout.png') queueMicrotask(timeout)
            return this
          },
        })
        if (path !== '/timeout.png') {
          const bytes = Buffer.from(data[path], 'base64')
          const length = path === '/limit.png' ? 500000001 : bytes.length
          const body = path === '/broken.png' ? bytes.subarray(0, 8) : bytes
          const response = Object.assign(stall ? new stream.PassThrough() : stream.Readable.from([body]), {
            statusCode: path === '/missing.png' ? 404 : 200,
            socket: { remoteAddress: host },
            headers: { 'content-type': 'image/png', 'content-length': String(length) },
          })
          queueMicrotask(() => receive(response))
        }
        return request
      }) as unknown as typeof http.get
      const nodeModule = process.getBuiltinModule('node:module') as typeof import('node:module')
      nodeModule.syncBuiltinESMExports()
    }, { host, data: Object.fromEntries(Object.entries(files).map(([key, bytes]) => [key, bytes.toString('base64')])) })
  })
})
