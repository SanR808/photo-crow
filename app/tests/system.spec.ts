import { expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import sharp from 'sharp'
import { withTestProfile } from './helpers/profiles'

const viewerURL = 'app://ui/standalone.html'
const desktopURL = 'app://ui/index.html'
const exe = () => {
  if (!process.env.PHOTO_CROW_EXE) throw Error('Set PHOTO_CROW_EXE to the isolated Photo Crow build')
  return process.env.PHOTO_CROW_EXE
}
const profileArg = (profile: string) => '--user-data-dir=' + profile
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

async function image(dir: string, width: number) {
  const file = join(dir, 'Тест ' + width + '.png')
  await sharp({ create: { width, height: 200, channels: 3, background: '#387fbb' } }).png().toFile(file)
  return file
}

const processes = new WeakMap<ElectronApplication, ReturnType<ElectronApplication['process']>>()
async function launch(profile: string, args: string[], run: (desktop: ElectronApplication, page: Page) => Promise<void>) {
  const desktop = await _electron.launch({ executablePath: exe(), args: [profileArg(profile), ...args] })
  const child = desktop.process()
  processes.set(desktop, child)
  try {
    expect(await desktop.evaluate(({ app }) => app.isPackaged && app.getPath('userData'))).toBe(profile)
    await run(desktop, await desktop.firstWindow())
  } finally {
    if (child.exitCode === null) await desktop.close()
  }
}

// Exercise the real Windows single-instance lock, argument quoting and secondary process exit.
async function view(profile: string, ...args: string[]) {
  await promisify(execFile)(exe(), [profileArg(profile), '--view', ...args], { windowsHide: true, timeout: 10_000 })
}

async function pixels(page: Page, width: number) {
  await expect(page).toHaveURL(viewerURL)
  await expect(page.locator('#image')).toHaveJSProperty('naturalWidth', width)
  await expect(page.locator('#image')).toBeVisible()
}

async function storage(desktop: ElectronApplication) {
  return desktop.evaluate(({ app }) => app.getAppMetrics()
    .filter(m => m.name === 'Photo Crow Storage' || m.serviceName === 'Photo Crow Storage').map(m => m.pid))
}

async function exited(desktop: ElectronApplication) {
  await expect.poll(() => processes.get(desktop)?.exitCode, { timeout: 15_000 }).toBe(0)
}

function noVault(profile: string) {
  expect(existsSync(join(profile, 'Vault'))).toBe(false)
  expect(existsSync(join(profile, 'vaults.json'))).toBe(false)
}

test('R1.1 · cold --view reads one image, zooms and pans, Esc exits without opening storage', async ({}, info) => {
  await withTestProfile(async ({ profile, dir }) => {
    const file = join(dir, 'Тест 960.png')
    writeFileSync(file, readFileSync('fixtures/plate.png'))
    const before = digest(file)
    await launch(profile, ['--view', file], async (desktop, page) => {
      await pixels(page, 960)
      expect(desktop.windows()).toHaveLength(1)
      expect(await storage(desktop)).toEqual([])
      noVault(profile)
      await expect(page.locator('#save')).toBeHidden()
      expect(await page.evaluate(() => ['photoCrow', 'require', 'process'].filter(key => key in window))).toEqual([])
      expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain(file)
      const zoom = page.locator('#zoom')
      const original = await zoom.textContent()
      await page.mouse.move(300, 200)
      await page.mouse.wheel(0, -120)
      await expect(zoom).not.toHaveText(original!)
      const wheel = await zoom.textContent()
      await page.keyboard.press('=')
      await expect(zoom).not.toHaveText(wheel!)
      const x = () => page.locator('#image').evaluate(el => el.getBoundingClientRect().x)
      const start = await x()
      await page.mouse.down()
      await page.mouse.move(360, 220, { steps: 4 })
      await page.mouse.up()
      await expect.poll(x).toBeGreaterThan(start + 20)
      await page.keyboard.press('0')
      await expect(zoom).toHaveText(original!)
      await page.screenshot({ path: info.outputPath('viewer-ru.png') })
      await page.keyboard.down('Escape')
      await exited(desktop)
    })
    noVault(profile)
    expect(digest(file)).toBe(before)
  })
})

test('R1.1 · standalone stays isolated until normal launch, and revokes save on a live switch to snapshot', async () => {
  await withTestProfile(async ({ profile, dir }) => {
    const file = await image(dir, 350)
    await launch(profile, ['--view', file], async (desktop, viewer) => {
      await pixels(viewer, 350)
      await view(profile, join(dir, 'missing.png'))
      await view(profile, await image(dir, 390))
      await pixels(viewer, 390)
      noVault(profile)
      const opened = desktop.waitForEvent('window')
      await promisify(execFile)(exe(), [profileArg(profile)], { windowsHide: true, timeout: 10_000 })
      const main = await opened
      await expect(main).toHaveURL(desktopURL)
      await main.evaluate(() => window.photoCrow.status())
      await expect(viewer.locator('#save')).toBeVisible()
      await main.evaluate(async () => {
        const api = window.photoCrow
        await api.setPreferences({ locale: 'en' })
        const snapshot = await api.createSnapshot('manual')
        const entry = (await api.listVaults()).find(v => v.isActive)!
        if (!(await api.openReadOnlySnapshot(entry.id, snapshot.fileName)).ok) throw Error('Snapshot unavailable')
      })
      await expect(viewer.locator('html')).toHaveAttribute('lang', 'en')
      await expect(viewer.locator('#save')).toBeHidden()
      await pixels(viewer, 390)
      expect(await main.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(0)
    })
  })
})

test('R1.1 · invalid cold --view never falls back to Desktop or creates a Vault', async () => {
  await withTestProfile(async ({ profile, dir }) => {
    const file = await image(dir, 350)
    const bad = join(dir, 'broken.png')
    const unsupported = join(dir, 'image.txt')
    const folder = join(dir, 'folder.png')
    mkdirSync(folder)
    writeFileSync(bad, 'not a bitmap')
    writeFileSync(unsupported, readFileSync(file))
    for (const args of [[], [join(dir, 'missing.jpg')], [folder], [bad], [unsupported], [file, bad]]) {
      await view(profile, ...args)
      noVault(profile)
    }
  })
})

test('R1.1 · --hidden accepts second-instance --view in one window, guards Inbox and snapshot', async ({}, info) => {
  await withTestProfile(async ({ profile, dir }) => {
    const first = await image(dir, 310)
    const next = await image(dir, 420)
    await launch(profile, ['--hidden'], async (desktop, main) => {
      await expect(main).toHaveURL(desktopURL)
      const visible = () => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
        .filter(w => w.isVisible()).map(w => w.webContents.getURL()))
      expect(await visible()).toEqual([])
      const session = await main.evaluate(() => window.photoCrow.status())
      const owners = await storage(desktop)
      expect(owners).toHaveLength(1)
      const count = () => main.evaluate(async () => (await window.photoCrow.listAssets()).total)
      const open = async (file: string, width: number) => {
        const pending = desktop.waitForEvent('window')
        await view(profile, file)
        const page = await pending
        await pixels(page, width)
        await expect.poll(visible).toEqual([viewerURL])
        return page
      }
      const page = await open(first, 310)
      await expect(page.locator('#save')).toHaveText('Сохранить в Ворону')
      await page.screenshot({ path: info.outputPath('inbox-ru.png') })
      await page.locator('#save').evaluate((el: HTMLButtonElement) => el.click())
      expect(await count()).toBe(0)
      writeFileSync(first, readFileSync(next))
      await page.locator('#save').click()
      await expect(page.locator('#status')).toContainText('Не удалось сохранить в Inbox')
      await expect(page.locator('#save')).toBeEnabled()
      expect(await count()).toBe(0)
      await view(profile, next)
      await pixels(page, 420)
      expect(desktop.windows()).toHaveLength(2)
      expect(await storage(desktop)).toEqual(owners)
      expect((await main.evaluate(() => window.photoCrow.status())).sessionId).toBe(session.sessionId)
      expect(await count()).toBe(0)
      await page.locator('#save').click()
      await expect(page.locator('#save')).toHaveText('Сохранено')
      const saved = await main.evaluate(() => window.photoCrow.listAssets())
      expect(saved.total).toBe(1)
      expect(saved.items[0]).toMatchObject({ reviewedAt: null, sha256: digest(next) })
      await page.mouse.dblclick(300, 200)
      await expect.poll(() => page.isClosed()).toBe(true)
      expect(await visible()).toEqual([])
      // ERR-094 · the same file in a new viewer must create exactly one review request.
      const queued = () => main.evaluate(async () => (await window.photoCrow.listDuplicates()).length)
      expect(await queued()).toBe(0)
      const duplicate = await open(next, 420)
      const button = duplicate.locator('#save')
      await button.click()
      await expect(duplicate.locator('#status')).toHaveText('Файл отправлен на разбор дублей')
      await expect(button).toBeDisabled()
      expect(await queued()).toBe(1)
      await button.click({ force: true })
      await expect(button).toBeDisabled()
      expect(await queued()).toBe(1)
      expect(await count()).toBe(1)
      await duplicate.mouse.dblclick(300, 200)
      await expect.poll(() => duplicate.isClosed()).toBe(true)
      await main.evaluate(async () => {
        const api = window.photoCrow
        const snapshot = await api.createSnapshot('manual')
        const entry = (await api.listVaults()).find(v => v.isActive)!
        const result = await api.openReadOnlySnapshot(entry.id, snapshot.fileName)
        if (!result.ok || !result.snapshot.readOnly) throw Error('Snapshot unavailable')
        await api.setPreferences({ locale: 'en' })
      })
      const snapshot = await open(next, 420)
      await expect(snapshot.locator('html')).toHaveAttribute('lang', 'en')
      await expect(snapshot.locator('#save')).toBeHidden()
      await snapshot.screenshot({ path: info.outputPath('snapshot-en.png') })
      const cdp = await desktop.context().newCDPSession(snapshot)
      for (const type of ['mousePressed', 'mouseReleased'] as const) {
        await cdp.send('Input.dispatchMouseEvent', { type, button: 'back', clickCount: 1, x: 300, y: 200 })
      }
      await expect.poll(() => snapshot.isClosed()).toBe(true)
      expect(await visible()).toEqual([])
    })
  })
})

test('R1.1 · T2 RU/EN, close to tray, reopen, Quit drains storage and checkpoints WAL', async ({}, info) => {
  await withTestProfile(async ({ profile, dir }) => {
    await launch(profile, [], async (desktop, main) => {
      await expect(main).toHaveURL(desktopURL)
      await main.evaluate(() => window.photoCrow.status())
      const menu = await desktop.evaluateHandle(({ Tray, app }) => {
        const state = { items: [] as Electron.MenuItem[], loginWrites: 0 }
        app.setLoginItemSettings = () => { state.loginWrites++ }
        const original = Tray.prototype.setContextMenu
        Tray.prototype.setContextMenu = function (menu) {
          state.items = menu?.items.filter(item => item.type !== 'separator') ?? []
          original.call(this, menu)
        }
        return state
      })
      const labels = () => menu.evaluate(state => state.items.map(item => item.label))
      await main.getByTestId('btn-settings').click()
      const modal = main.getByTestId('settings-modal')
      const tray = modal.getByTestId('pref-close-to-tray')
      const login = modal.getByTestId('pref-launch-at-login')
      await expect(tray).not.toBeChecked()
      await expect(login).not.toBeChecked()
      await expect(modal).toContainText('Сворачивать в системный трей при закрытии окна')
      await expect(modal).toContainText('Запускать свёрнутым в трей при старте Windows')
      await modal.screenshot({ path: info.outputPath('settings-ru.png') })
      await tray.check()
      await expect.poll(labels).toEqual(['Открыть Photo Crow', 'Выход'])
      await login.check()
      const preferences = () => main.evaluate(() => window.photoCrow.getPreferences())
      await expect.poll(preferences).toMatchObject({ closeToTray: true, launchAtLogin: true })
      await modal.getByTestId('lang-en').click()
      await expect.poll(labels).toEqual(['Open Photo Crow', 'Quit'])
      await expect(modal).toContainText('Minimize to the system tray when closing the window')
      await expect(modal).toContainText('Start minimized to the system tray when Windows starts')
      await modal.screenshot({ path: info.outputPath('settings-en.png') })
      await login.uncheck()
      await expect.poll(preferences).toMatchObject({ closeToTray: true, launchAtLogin: false })
      expect(await menu.evaluate(state => state.loginWrites)).toBe(0)
      await main.keyboard.press('Escape')
      const owners = await storage(desktop)
      expect(owners).toHaveLength(1)
      const close = () => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
      const visible = () => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())
      await close()
      await expect.poll(visible).toBe(false)
      expect(await storage(desktop)).toEqual(owners)
      await menu.evaluate(state => state.items[0].click())
      await expect.poll(visible).toBe(true)
      await close()
      await expect.poll(visible).toBe(false)
      const pending = desktop.waitForEvent('window')
      await view(profile, await image(dir, 380))
      const viewer = await pending
      await pixels(viewer, 380)
      await expect(viewer.locator('#save')).toHaveText('Save to Photo Crow')
      const pids = await desktop.evaluate(({ app }) => app.getAppMetrics().map(m => m.pid))
      await menu.evaluate(state => { setTimeout(() => state.items[1].click(), 0) })
      await exited(desktop)
      await expect.poll(() => pids.filter(pid => {
        try { process.kill(pid, 0); return true }
        catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
      })).toEqual([])
    })
    const registry = join(profile, 'vaults.json')
    expect(JSON.parse(readFileSync(registry, 'utf8')).entries[0].lastWalCheckpointOk).toBe(true)
    const db = join(profile, 'Vault', '.photocrow', 'library.db')
    const stamp = () => [registry, db].map(file => [digest(file), statSync(file, { bigint: true }).mtimeNs])
    const before = stamp()
    await launch(profile, ['--view', await image(dir, 360)], async (desktop, page) => {
      await pixels(page, 360)
      await expect(page.locator('#save')).toBeHidden()
      expect(await storage(desktop)).toEqual([])
      expect(stamp()).toEqual(before)
      await page.keyboard.down('Escape')
      await exited(desktop)
    })
    expect(stamp()).toEqual(before)
  })
})
