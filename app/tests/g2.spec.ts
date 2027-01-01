import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { focusDesktop, importFiles, withInstalledDesktop } from './helpers/installed'

async function fixtures(dir: string, count: number) {
  return Promise.all(Array.from({ length: count }, async (_, index) => {
    const path = join(dir, `reference-${index}.png`)
    await sharp({ create: {
      width: [360, 640, 960][index % 3], height: 640, channels: 3, background: { r: 32 + 10 * index, g: 96, b: 160 },
    } }).png().toFile(path)
    return path
  }))
}

function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

async function sideButton(page: Page, button: 3 | 4) {
  await page.evaluate(button => {
    for (const type of ['mousedown', 'mouseup', 'auxclick']) {
      window.dispatchEvent(new MouseEvent(type, { button, bubbles: true, cancelable: true }))
    }
  }, button)
}

test('G2.1 · compare three originals, link, split and re-link pan and zoom', async ({}, info) => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const items = await importFiles(page, app, await fixtures(dir, 3))
    const cards = page.getByTestId('asset-card')
    await cards.first().click()
    await cards.nth(1).click({ modifiers: ['Control'] })
    await cards.nth(2).click({ modifiers: ['Control'] })
    await page.keyboard.press('F11')
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(true)
    await expect(page.getByTestId('lightbox')).toHaveCount(0)
    await page.keyboard.press('F11')
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
    await page.keyboard.press('c')
    const stages = page.getByTestId('compare-stage')
    const images = page.getByTestId('compare-image')
    const sync = page.getByTestId('compare-sync')
    await expect(sync).toHaveAttribute('aria-pressed', 'false')
    await stages.nth(1).click()
    for (const key of ['h', 'v', 'g']) await page.keyboard.press(key)
    await expect(images.nth(1)).toHaveCSS('filter', 'grayscale(1)')
    await expect(images.first()).toHaveCSS('filter', 'none')
    expect(await images.nth(1).evaluate(el => el.style.transform)).toContain('scale(-1, -1)')
    for (const key of ['h', 'v', 'g']) await page.keyboard.press(key)
    await sync.click()
    await expect(sync).toHaveAttribute('aria-pressed', 'true')
    await expect(stages).toHaveCount(3)
    for (let i = 0; i < 3; i++) {
      await expect(stages.nth(i)).toHaveAttribute('data-ready', 'true')
      await expect(images.nth(i)).toHaveAttribute('src', /^crow-media:\/\/asset\//)
    }
    expect(await stages.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-asset-id')).sort()))
      .toEqual(items.map(item => item.id).sort())
    const bounds = () => images.evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return { x, y, width, height }
    }))
    const zoom = async (index: number) => {
      const before = await bounds()
      const rect = (await stages.nth(index).boundingBox())!
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
      await page.mouse.wheel(0, -240)
      await expect.poll(async () => (await bounds())[index].width).toBeGreaterThan(before[index].width)
    }
    const pan = async (index: number) => {
      const before = await bounds()
      const rect = (await stages.nth(index).boundingBox())!
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 24, y + 18, { steps: 4 })
      await page.mouse.up()
      await expect.poll(async () => Math.round((await bounds())[index].x - before[index].x)).toBe(24)
    }
    const initial = await bounds()
    await zoom(0)
    const enlarged = await bounds()
    const ratio = enlarged[0].width / initial[0].width
    await pan(0)
    const linked = await bounds()
    for (let i = 0; i < 3; i++) {
      expect(enlarged[i].width / initial[i].width).toBeCloseTo(ratio, 2)
      expect((linked[i].x - enlarged[i].x) / linked[i].width).toBeCloseTo(24 / linked[0].width, 2)
      expect((linked[i].y - enlarged[i].y) / linked[i].height).toBeCloseTo(18 / linked[0].height, 2)
    }
    await sync.click()
    await expect(sync).toHaveAttribute('aria-pressed', 'false')
    await zoom(1)
    await pan(1)
    const separate = await bounds()
    expect(separate[0]).toEqual(linked[0])
    expect(separate[2]).toEqual(linked[2])
    await sync.click()
    await expect(sync).toHaveAttribute('aria-pressed', 'true')
    const relinked = await bounds()
    for (let i = 0; i < 3; i++) {
      expect(relinked[i].width / initial[i].width).toBeCloseTo(separate[1].width / initial[1].width, 2)
    }
    await page.screenshot({ path: info.outputPath('compare.png') })
    await page.getByTestId('compare-fit').click()
    await expect.poll(bounds).toEqual(initial)
    await page.keyboard.press('g')
    for (let i = 0; i < 3; i++) await expect(images.nth(i)).toHaveCSS('filter', 'grayscale(1)')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('compare')).toHaveCount(0)
    await expect(page.locator('[data-testid="asset-card"][aria-selected="true"]')).toHaveCount(3)
    for (const item of items) {
      expect(sha256(join(profile, 'Vault', item.relPath))).toBe(sha256(join(dir, item.fileName)))
    }
    console.log({ linkedZoom: ratio, linkedPan: [24, 18], separatePane: 2, hashesMatched: items.length })
  })
})

function readWindowState(app: ElectronApplication) {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return {
      bounds: win.getBounds(), minimum: win.getMinimumSize(), maximized: win.isMaximized(),
      pinned: win.isAlwaysOnTop(), focused: win.isFocused(),
    }
  })
}

test('UX 104 · G2.1/G2.3 · pin six references, resize, unpin and close to the grid', async ({}, info) => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    await importFiles(page, app, await fixtures(dir, 18))
    await focusDesktop(app)
    const windowState = () => readWindowState(app)
    const normal = await windowState()
    expect(normal.pinned).toBe(false)
    const grid = page.locator('.grid-scroll')
    const cards = page.getByTestId('asset-card')
    await cards.first().click()
    for (let i = 1; i < 6; i++) await cards.nth(i).click({ modifiers: ['Control'] })
    await grid.focus()
    const position = await grid.evaluate(el => {
      el.scrollTop = 230
      return el.scrollTop
    })
    expect(position).toBeGreaterThan(0)
    await page.keyboard.press('c')
    const toggle = page.getByTestId('compare-compact')
    const stages = page.getByTestId('compare-stage')
    await expect(stages).toHaveCount(6)
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => (await windowState()).pinned).toBe(true)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({
      x: 32, y: 32, width: 400, height: 300,
    }))
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(400)
    for (let i = 0; i < 6; i++) {
      await expect(stages.nth(i)).toHaveAttribute('data-ready', 'true')
      await expect(stages.nth(i)).toBeInViewport({ ratio: 1 })
    }
    await expect(toggle).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('compare-close')).toBeInViewport({ ratio: 1 })
    await page.getByTestId('compare-sync').click()
    await page.screenshot({ path: info.outputPath('compare-compact.png') })
    await toggle.click()
    await expect.poll(windowState).toEqual(normal)
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByTestId('compare-sync')).toHaveAttribute('aria-pressed', 'true')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect.poll(windowState).toEqual(normal)
    await expect(grid).toBeFocused()
    await expect.poll(() => grid.evaluate(el => el.scrollTop)).toBeCloseTo(position, 0)
    await expect(page.locator('[data-testid="asset-card"][aria-selected="true"]')).toHaveCount(6)

    // An existing OS-level pin must survive the end of the compact session.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setAlwaysOnTop(true))
    await page.keyboard.press('c')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await sideButton(page, 3)
    await expect(grid).toBeFocused()
    await expect.poll(windowState).toEqual({ ...normal, pinned: true })
  })
})

test('G2.3 · compact window, grid position, Mouse4 and Mouse5 with folder history priority', async ({}, info) => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const items = await importFiles(page, app, await fixtures(dir, 18))
    await focusDesktop(app)
    const windowState = () => readWindowState(app)
    const normal = await windowState()
    expect(normal.pinned).toBe(false)
    const grid = page.locator('.grid-scroll')
    const viewer = page.getByTestId('lightbox')
    const stage = page.getByTestId('viewer-stage')
    const cards = page.getByTestId('asset-card')
    const scroll = () => grid.evaluate(el => el.scrollTop)
    await cards.first().click()
    await grid.focus()
    await grid.evaluate(el => { el.scrollTop = 230 })
    await expect.poll(scroll).toBeGreaterThan(0)
    const position = await scroll()
    await page.keyboard.press('Space')
    await expect(stage).toHaveAttribute('data-ready', 'true')
    const first = await viewer.getAttribute('data-asset-id')
    await page.keyboard.press('ArrowRight')
    await expect(viewer).not.toHaveAttribute('data-asset-id', first!)
    await expect(stage).toHaveAttribute('data-ready', 'true')
    const last = await viewer.getAttribute('data-asset-id')
    await sideButton(page, 3)
    await expect(viewer).toHaveCount(0)
    await expect(grid).toBeFocused()
    await sideButton(page, 4)
    await expect(viewer).toHaveAttribute('data-asset-id', last!)
    await expect(stage).toHaveAttribute('data-ready', 'true')
    await page.getByTestId('viewer-compact').click()
    await expect.poll(async () => (await windowState()).pinned).toBe(true)
    const compact = await windowState()
    expect(compact.bounds.width).toBeLessThan(normal.bounds.width)
    expect(compact.bounds.height).toBeLessThan(normal.bounds.height)
    await page.screenshot({ path: info.outputPath('compact.png') })
    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect.poll(windowState).toEqual(normal)
    await expect(grid).toBeFocused()
    await expect.poll(scroll).toBeCloseTo(position, 0)
    const asset = items.find(item => item.id === last)!
    const digest = sha256(join(profile, 'Vault', asset.relPath))
    expect(digest).toBe(sha256(join(dir, asset.fileName)))
    console.log({ normal, compact, position, restored: await scroll(), sha256: digest })

    // No forward step left. Open the active selection and round-trip a maximized window.
    await sideButton(page, 4)
    await expect(viewer).toHaveAttribute('data-asset-id', first!)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize())
    await expect.poll(async () => (await windowState()).maximized).toBe(true)
    const maximized = await windowState()
    const toggle = page.getByTestId('viewer-compact')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => (await windowState()).maximized).toBe(false)
    await toggle.click()
    await expect.poll(windowState).toEqual(maximized)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].unmaximize())
    await expect.poll(windowState).toEqual(normal)
    await page.keyboard.press('Escape')
    await expect(grid).toBeFocused()

    const [a, b] = await page.evaluate(async id => {
      const api = window.photoCrow
      const a = await api.createFolder({ name: 'A', parentId: null })
      const b = await api.createFolder({ name: 'B', parentId: null })
      await api.setAssetsFolder([id], a.id, true)
      return [a.id, b.id]
    }, asset.id)
    await page.reload()
    const folder = (id: string) => page.getByTestId('folder-row-' + id).locator('.sidebar-item-btn')
    await folder(a).click()
    await expect(cards).toHaveCount(1)
    await folder(b).click()
    await expect(cards).toHaveCount(0)
    await sideButton(page, 3)
    await expect(folder(a)).toHaveAttribute('aria-current', 'page')
    await cards.first().dblclick()
    await expect(viewer).toHaveAttribute('data-asset-id', asset.id)
    await sideButton(page, 3)
    await expect(grid).toBeFocused()
    await sideButton(page, 4)
    await expect(folder(b)).toHaveAttribute('aria-current', 'page')
    await expect(viewer).toHaveCount(0)
  })
})

test('ERR-092 · G2.1 · Mouse4 respects preferences in Compare and Lightbox, Mouse5 stays inert', async () => {
  await withInstalledDesktop(async ({ app, page }) => {
    await importFiles(page, app, ['plate.png', 'flight.mp4'].map(name => join(process.cwd(), 'fixtures', name)))
    const cards = page.getByTestId('asset-card')
    const compare = page.getByTestId('compare')
    const viewer = page.getByTestId('lightbox')
    for (const enabled of [false, true]) {
      await page.keyboard.press('Control+Comma')
      await page.getByTestId('settings-tab-viewer').click()
      await page.getByTestId('pref-mouse-back-viewer').setChecked(enabled)
      await expect.poll(() => page.evaluate(async () => (await window.photoCrow.getPreferences()).mouseBackClosesViewer)).toBe(enabled)
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('settings-modal')).toHaveCount(0)
      // Opening and closing the viewer preserves the previous multi-selection.
      await page.keyboard.press('Escape')
      await expect(page.locator('[data-testid="asset-card"][aria-selected="true"]')).toHaveCount(0)
      await cards.first().click()
      await cards.nth(1).click({ modifiers: ['Control'] })
      await page.getByTestId('compare-selected').click()
      await expect(compare).toBeVisible()
      await sideButton(page, 4)
      await expect(compare).toBeVisible()
      await sideButton(page, 3)
      if (!enabled) {
        await expect(compare).toBeVisible()
        await page.keyboard.press('Escape')
      }
      await expect(compare).toHaveCount(0)
      await cards.first().dblclick()
      await expect(viewer).toBeVisible()
      await sideButton(page, 3)
      if (!enabled) {
        await expect(viewer).toBeVisible()
        await page.keyboard.press('Escape')
      }
      await expect(viewer).toHaveCount(0)
    }
  })
})
