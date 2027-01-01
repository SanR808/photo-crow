import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { expect, it } from 'vitest'

export const chromeTest = it.skipIf(process.env.PHOTO_CROW_WEB_CHROME !== '1')
type Scan = { pageUrl: string, blocked: boolean, items: Array<{ url: string, site?: { url: string } }> }

// Exercise the installed content script in its isolated world. Use the extension's
// own tab to request the snapshot. No pairing or running Desktop is required.
export async function withFixture(pageUrl: string, images: string, sources: string[],
  check: (web: Page, collect: () => Promise<Scan>) => Promise<void>) {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const dir = mkdtempSync(join(scratch, 'site-test-'))
  let browser: BrowserContext | undefined
  try {
    browser = await chromium.launchPersistentContext(dir, {
      executablePath: join(process.env.ProgramFiles!, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      headless: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-unsafe-extension-debugging', '--disable-background-networking', '--no-first-run',
        '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'],
    })
    const cdp = await browser.browser()!.newBrowserCDPSession()
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: resolve('extension') })
    const popup = await browser.newPage()
    await popup.goto('chrome-extension://' + id + '/popup.html')
    const web = await browser.newPage()
    const requests: string[] = []
    await web.route('**/*', route => {
      const url = route.request().url()
      if (url === pageUrl) return route.fulfill({ contentType: 'text/html', body: `
        <!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
        <meta name="author" content="A. Artist"><meta property="og:title" content="Город &amp; море">
        <body>${images}</body>` })
      requests.push(url)
      if (!sources.includes(url)) return route.abort()
      return route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="480"/>' })
    })
    await web.goto(pageUrl)
    await web.bringToFront()
    await check(web, () => popup.evaluate(async () => {
      const { tabs } = Reflect.get(globalThis, 'chrome')
      const [tab] = await tabs.query({ active: true, currentWindow: true })
      return tabs.sendMessage(tab.id, { action: 'collectImages' }, { frameId: 0 })
    }))
    // No HEAD, prefetch or other request to discover whether the original exists.
    expect(requests.sort()).toEqual([...sources].sort())
  } finally {
    await browser?.close()
    if (dirname(realpathSync.native(dir)) === scratch && /^site-test-\w{6}$/.test(basename(dir))) {
      rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 200 })
    }
  }
}
