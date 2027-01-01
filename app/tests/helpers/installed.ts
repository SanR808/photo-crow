import { expect } from '@playwright/test'
import { _electron, chromium, type BrowserContext, type ElectronApplication, type Page } from 'playwright'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { withTestProfile, type TestProfile } from './profiles'

type InstalledDesktop = TestProfile & {
  readonly app: ElectronApplication
  readonly page: Page
  restartDesktop(): Promise<Page>
  startChrome(): Promise<{ browser: BrowserContext; popup: Page }>
  stopChrome(): Promise<void>
}

export async function withInstalledDesktop<T>(
  run: (desktop: InstalledDesktop) => Promise<T>,
  onLaunch?: (app: ElectronApplication) => Promise<void>,
): Promise<T> {
  const executablePath = process.env.PHOTO_CROW_EXE
  if (!executablePath) throw Error('Set PHOTO_CROW_EXE to the installed executable')
  return withTestProfile(async ({ dir, profile }) => {
    const errors: string[] = []
    let app: ElectronApplication | undefined
    let page: Page
    let browser: BrowserContext | undefined

    async function launch() {
      expect(realpathSync.native(profile)).toBe(profile)
      app = await _electron.launch({ executablePath, args: ['--user-data-dir=' + profile] })
      expect(await app.evaluate(({ app }) => app.isPackaged && app.getPath('userData'))).toBe(profile)
      page = await app.firstWindow()
      page.on('pageerror', e => errors.push(e.message))
      await page.waitForURL('app://ui/index.html')
      await onLaunch?.(app)
      await page.evaluate(() => window.photoCrow.status())
      return page
    }

    async function stopChrome() {
      await browser?.close()
      browser = undefined
    }

    async function startChrome() {
      if (process.env.PHOTO_CROW_CHROME !== '1') throw Error('Chrome tests require PHOTO_CROW_CHROME=1')
      if (browser) throw Error('Call stopChrome() before reopening the browser profile')
      const chromeProfile = join(dir, 'browser')
      mkdirSync(chromeProfile, { recursive: true })
      expect(realpathSync.native(chromeProfile)).toBe(chromeProfile)
      browser = await chromium.launchPersistentContext(chromeProfile, {
        executablePath: join(process.env.ProgramFiles!, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        headless: true, ignoreDefaultArgs: ['--disable-extensions'],
        args: ['--enable-unsafe-extension-debugging', '--disable-background-networking', '--no-first-run', '--disable-sync'],
      })
      const cdp = await browser.browser()!.newBrowserCDPSession()
      const { id } = await cdp.send('Extensions.loadUnpacked', { path: resolve('extension') })
      const popup = await browser.newPage()
      popup.setDefaultTimeout(15000)
      await popup.goto('chrome-extension://' + id + '/popup.html')
      await popup.waitForSelector('#refresh:enabled')
      return { browser, popup }
    }

    try {
      await launch()
      const result = await run({
        dir, profile, startChrome, stopChrome,
        get app() {
          if (!app) throw Error('Desktop is restarting')
          return app
        },
        get page() { return page },
        async restartDesktop() {
          await app?.close()
          app = undefined
          return launch()
        },
      })
      expect(errors).toEqual([])
      return result
    } finally {
      try { await stopChrome() }
      finally { await app?.close() }
    }
  })
}

export async function focusDesktop(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus())
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true)
}

// A single batch of distinct fixtures in a fresh library.
export async function importFiles(page: Page, app: ElectronApplication, paths: string[]) {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, paths)
  await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
  await expect.poll(() => page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(paths.length)
  return page.evaluate(async () => (await window.photoCrow.listAssets()).items)
}
