import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, existsSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Locator } from 'playwright'
import sharp from 'sharp'
import { focusDesktop, importFiles, withInstalledDesktop } from './helpers/installed'

const saveScreenshots = process.env.PHOTO_CROW_KEEP_EVIDENCE === '1'
const evidenceDir = resolve('../docs/checks/076')

async function switchToEnglish(page: import('playwright').Page) {
  await page.getByTestId('btn-settings').click()
  const modal = page.getByTestId('settings-modal')
  await modal.getByTestId('lang-en').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await modal.getByRole('button', { name: 'Close window' }).click()
  await expect(modal).toHaveCount(0)
}

test('T2.1 / ERR-093 · Inspector describes Shift+→ in both languages', async () => {
  await withInstalledDesktop(async ({ page }) => {
    const description = page.locator('.inspector-empty dt:has-text("Shift+→") + dd')
    await expect(description).toBeVisible()
    await expect.soft(description).toHaveText('Выделить диапазон')
    await switchToEnglish(page)
    await expect(description).toHaveText('Select a range')
  })
})

test('T2.1 / ERR-093 · saving a duplicate copy clears the snapshot notice', async () => {
  await withInstalledDesktop(async ({ page, app }) => {
    await importFiles(page, app, [resolve('fixtures/plate.png')])
    const duplicate = await page.evaluate(() => window.photoCrow.importFiles())
    expect(duplicate?.attention).toBe(1)
    await page.getByTestId('btn-diagnostics').click()
    await page.getByTestId('diag-create-snapshot').click()
    await expect(page.getByTestId('diagnostics-modal')).toContainText('Оригиналы хранятся отдельно')
    await page.keyboard.press('Escape')
    const notice = page.getByTestId('notice-banner')
    await expect(notice).toContainText('Снимок базы создан')
    await page.getByTestId('btn-capture').click()
    const capture = page.getByTestId('capture')
    await capture.getByRole('button', { name: /Совпадения/ }).click()
    await capture.getByRole('button', { name: 'Сохранить копию' }).click()
    await expect(capture).toContainText('Нет совпадений')
    await page.keyboard.press('Escape')
    await expect(capture).toHaveCount(0)
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(2)
    await expect(notice).toHaveCount(0)
  })
})

test('T2.1 / ERR-093 · Lightbox history error follows the current language after closing', async () => {
  await withInstalledDesktop(async ({ page, app }) => {
    await importFiles(page, app, [resolve('fixtures/plate.png')])
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('crow:view-history')
      ipcMain.handle('crow:view-history', (_event, _session, action) => {
        if (action === 'record') throw Error('ERR-093')
        return { enabled: true, count: 0 }
      })
    })
    await page.getByTestId('asset-card').first().dblclick()
    await expect(page.getByTestId('lightbox')).toBeVisible()
    const alert = page.locator('.inline-alert[role="alert"]')
    await expect(alert).toContainText('Не удалось сохранить просмотр в локальной истории.')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('lightbox')).toHaveCount(0)
    await switchToEnglish(page)
    await expect(alert).toContainText('Could not save this view to local history.')
  })
})

test('T2.1 / ERR-093 · read-only snapshot title and tooltip preserve the vault name across locales', async () => {
  await withInstalledDesktop(async ({ page }) => {
    const title = page.locator('.titlebar-vault')
    await expect(title).toBeVisible()
    const name = await title.innerText()
    const snapshot = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    await page.getByTestId('btn-diagnostics').click()
    await page.getByTestId('diagnostics-modal').getByRole('listitem').filter({ hasText: snapshot.fileName })
      .getByRole('button', { name: 'Открыть только для чтения' }).click()
    await expect(page.getByTestId('readonly-banner')).toBeVisible()
    await expect(title).toHaveText(name + ' (только чтение)')
    await expect(title).toHaveAttribute('title', name + ' (только чтение)')
    await switchToEnglish(page)
    await expect(title).toHaveText(name + ' (read-only)')
    await expect(title).toHaveAttribute('title', name + ' (read-only)')
  })
})

async function snap(page: import('playwright').Page, name: string) {
  if (!saveScreenshots) return
  mkdirSync(evidenceDir, { recursive: true })
  await page.screenshot({ path: join(evidenceDir, name) })
}

test('T2.1 · live RU/EN switching, no horizontal overflow, and persistence across restart', async () => {
  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    await focusDesktop(desktop.app)

    // Open Settings via Ctrl+,
    await page.keyboard.press('Control+Comma')
    const modal = page.getByTestId('settings-modal')
    await expect(modal).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await expect(modal.getByRole('heading', { name: 'Настройки' })).toBeVisible()

    // Switch RU -> EN live
    await modal.getByTestId('lang-en').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(modal.getByRole('heading', { name: 'Settings' })).toBeVisible()
    await expect(page.getByTestId('btn-settings')).toContainText('Settings')
    await expect(page.getByRole('button', { name: 'Import files' }).first()).toBeVisible()
    await expect(page.getByTestId('nav-inbox')).toContainText('Inbox')
    await expect(page.getByTestId('nav-trash')).toContainText('Trash')
    await expect(page.getByTestId('sidebar-folders-card')).toContainText('Folders')
    await expect(page.getByTestId('sidebar-tags-card')).toContainText('Tags')

    await snap(page, 'settings-en-dark.png')
    await modal.getByRole('button', { name: 'Close window' }).click()
    await expect(modal).toHaveCount(0)

    // Command palette follows active locale and remains searchable in both RU/EN
    await page.keyboard.press('Control+KeyK')
    const palette = page.getByTestId('command-palette')
    await expect(palette).toBeVisible()
    await expect(palette.getByRole('heading', { name: 'Command palette' })).toBeVisible()
    await palette.getByTestId('command-palette-input').fill('settings')
    await expect(palette.getByTestId('cmd-open-settings')).toBeVisible()
    // First Escape clears <input type="search"> text in Chromium, second closes the dialog.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(palette).toHaveCount(0)

    // No horizontal overflow in main shell at 1280x820 and min 760x540
    for (const [w, h] of [[1280, 820], [760, 540]] as const) {
      await desktop.app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows()[0]
        win?.setContentSize(size[0], size[1])
      }, [w, h])
      await page.waitForTimeout(100)
      const overflow = await page.evaluate(() => ({
        docScroll: document.documentElement.scrollWidth,
        docClient: document.documentElement.clientWidth,
        titlebarScroll: document.querySelector('.window-titlebar')?.scrollWidth ?? 0,
        titlebarClient: document.querySelector('.window-titlebar')?.clientWidth ?? 0,
      }))
      expect(overflow.docScroll).toBeLessThanOrEqual(overflow.docClient + 1)
      expect(overflow.titlebarScroll).toBeLessThanOrEqual(overflow.titlebarClient + 1)
    }

    // Restore window size and verify persistence across restart
    await desktop.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 820)
    })
    page = await desktop.restartDesktop()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.getByTestId('btn-settings')).toContainText('Settings')

    // Switch back to RU and verify
    await page.getByTestId('btn-settings').click()
    await page.getByTestId('lang-ru').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')
    await expect(page.getByTestId('btn-settings')).toContainText('Настройки')
  })
})

test('T2.1 · Wave 2 live language, fonts, window geometry and persistent preferences', async () => {
  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    for (const [locale, name, title] of [
      ['ru', 'Русский', 'Настройки'], ['en', 'English', 'Settings'],
      ['ja', '日本語', '設定'], ['zh-CN', '简体中文', '设置'], ['ko', '한국어', '설정'],
    ] as const) {
      await page.getByTestId('btn-settings').click()
      const modal = page.getByTestId('settings-modal')
      const choice = modal.getByTestId('lang-' + locale)
      await expect(choice).toHaveText(name)
      await choice.click()
      await expect(choice).toHaveAttribute('aria-pressed', 'true')
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(modal.getByRole('heading', { name: title, exact: true })).toBeVisible()
      await expect(page.getByTestId('btn-settings')).toHaveAccessibleName(title)
      const session = await page.context().newCDPSession(page)
      await session.send('DOM.enable')
      await session.send('CSS.enable')
      const { root } = await session.send('DOM.getDocument')
      for (const [w, h] of [[760, 540], [1280, 820]]) {
        await desktop.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w, h])
        await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([w, h])
        const overflow = await page.evaluate(async () => {
          await document.fonts.ready
          const selectors = ['html', '.window-titlebar', '.titlebar-btn', '.settings-shell',
            '.settings-tablist', '.settings-tab', '.settings-panel', '.settings-choice-btn', '.settings-section']
          return [...document.querySelectorAll<HTMLElement>(selectors.join(','))].filter(el => {
            const rect = el.getBoundingClientRect()
            return rect.left < 0 || rect.right > innerWidth || el.scrollWidth > el.clientWidth + 1
              || (el.tagName === 'BUTTON' && el.scrollHeight > el.clientHeight + 1)
          }).map(el => el.className || el.tagName)
        })
        const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#settings-title' })
        const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
        console.log('PROBE_LANGUAGE', JSON.stringify({ locale, w, h, overflow, fonts }))
        expect.soft(overflow).toEqual([])
        expect(fonts.some(font => font.glyphCount > 0)).toBe(true)
      }
      await session.detach()
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      if (locale === 'ru' || locale === 'en') continue
      page = await desktop.restartDesktop()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(page.getByTestId('btn-settings')).toHaveAccessibleName(title)
      await page.getByTestId('btn-settings').click()
      await expect(page.getByTestId('lang-' + locale)).toHaveAttribute('aria-pressed', 'true')
      await page.keyboard.press('Escape')
    }
  })
})

test('T2.2 · dark/light theme, OKLCH/HEX validation, sidebar contrast cards, custom titlebar, F11, and G2.3', async () => {
  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    await focusDesktop(desktop.app)

    // Import one fixture for viewer F11 and G2.3 checks
    await importFiles(page, desktop.app, [resolve('fixtures/plate.png')])
    await page.getByTestId('asset-card').first().click()

    // Check custom titlebar drag / no-drag separation
    const regions = await page.evaluate(() => {
      const bar = document.querySelector('.window-titlebar')
      const btn = document.querySelector('[data-testid="btn-settings"]')
      const csBar = bar ? getComputedStyle(bar) : null
      const csBtn = btn ? getComputedStyle(btn) : null
      return {
        barRegion: csBar?.getPropertyValue('-webkit-app-region') || '',
        btnRegion: csBtn?.getPropertyValue('-webkit-app-region') || '',
        barHeight: bar?.getBoundingClientRect().height ?? 0,
      }
    })
    expect(regions.barHeight).toBeGreaterThanOrEqual(30)
    expect(regions.barRegion).toContain('drag')
    expect(regions.btnRegion).toContain('no-drag')

    // Sidebar Folders/Tags contrast cards visually distinct from sidebar surface
    const darkColors = await page.evaluate(() => ({
      sidebar: getComputedStyle(document.querySelector('.app-sidebar')!).backgroundColor,
      foldersCard: getComputedStyle(document.querySelector('[data-testid="sidebar-folders-card"]')!).backgroundColor,
      tagsCard: getComputedStyle(document.querySelector('[data-testid="sidebar-tags-card"]')!).backgroundColor,
    }))
    expect(darkColors.foldersCard).not.toBe(darkColors.sidebar)
    expect(darkColors.tagsCard).not.toBe(darkColors.sidebar)
    await snap(page, 'workspace-dark.png')

    // Open Settings -> Appearance tab
    await page.getByTestId('btn-settings').click()
    const modal = page.getByTestId('settings-modal')
    await modal.getByTestId('settings-tab-appearance').click()
    await expect(modal.getByTestId('settings-panel-appearance')).toBeVisible()

    // Switch Dark -> Light
    await modal.getByTestId('theme-light').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    const lightColors = await page.evaluate(() => ({
      sidebar: getComputedStyle(document.querySelector('.app-sidebar')!).backgroundColor,
      foldersCard: getComputedStyle(document.querySelector('[data-testid="sidebar-folders-card"]')!).backgroundColor,
      canvas: getComputedStyle(document.body).backgroundColor,
    }))
    expect(lightColors.foldersCard).not.toBe(lightColors.sidebar)
    expect(lightColors.canvas).not.toBe(darkColors.sidebar)

    // Validate valid HEX, valid OKLCH, out-of-gamut OKLCH, and invalid inputs
    const accentInput = modal.getByTestId('accent-input')
    const applyBtn = modal.getByTestId('accent-apply')

    await accentInput.fill('#E87A64')
    await applyBtn.click()
    await expect(modal.getByTestId('accent-error')).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase())).toBe('#E87A64')

    await accentInput.fill('oklch(72% 0.16 145)')
    await applyBtn.click()
    await expect(modal.getByTestId('accent-error')).toHaveCount(0)
    const greenHex = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase())
    expect(greenHex).toMatch(/^#[0-9A-F]{6}$/)
    expect(greenHex).not.toBe('#E87A64')

    await accentInput.fill('oklch(70% 0.35 150)')
    await applyBtn.click()
    await expect(modal.getByTestId('accent-gamut-note')).toBeVisible()

    const beforeBadAccent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase())
    for (const bad of ['not-a-color', 'oklch(200% -1 NaN)', '#123;background:red']) {
      await accentInput.fill(bad)
      await applyBtn.click()
      await expect(modal.getByTestId('accent-error')).toBeVisible()
      const currentAccent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase())
      expect(currentAccent).toBe(beforeBadAccent)
    }

    // IPC direct validation rejects unknown keys and invalid accent formats
    await expect(page.evaluate(() => window.photoCrow.setPreferences({ unknown: true } as unknown as Record<string, unknown>))).rejects.toThrow(/IPC_INVALID_ARGS/)
    await expect(page.evaluate(() => window.photoCrow.setPreferences({ accentHex: 'oklch(0.5 0.1 200)' }))).rejects.toThrow(/IPC_INVALID_ARGS/)
    await expect(page.evaluate(() => window.photoCrow.setPreferences({ theme: 'sepia' as 'dark' }))).rejects.toThrow(/IPC_INVALID_ARGS/)

    // Set clean coral accent for screenshot and restart check
    await modal.getByTestId('accent-preset-coral').click()
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase())).toBe('#E87A64')
    await page.waitForTimeout(200)
    await snap(page, 'settings-light-coral.png')

    await modal.getByRole('button', { name: 'Закрыть окно' }).click()
    await expect(modal).toHaveCount(0)
    await snap(page, 'workspace-light-coral.png')

    // Restart and confirm light theme + coral accent persist
    page = await desktop.restartDesktop()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase())).toBe('#E87A64')

    // F11 fullscreen entry/exit with custom titlebar (ERR-073 regression check)
    await focusDesktop(desktop.app)
    await page.getByTestId('asset-card').first().click()
    await page.keyboard.press('Shift+f')
    const lightbox = page.getByTestId('lightbox')
    await expect(lightbox).toBeVisible()
    await page.waitForTimeout(200)
    await page.keyboard.press('F11')
    await page.waitForTimeout(200)
    await expect(lightbox).toBeVisible()

    // Compact viewer G2.3 toggle & clean restore
    const boundsBefore = await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
    await lightbox.getByTestId('viewer-compact').click()
    await expect(lightbox).toHaveAttribute('data-compact', 'true')
    await lightbox.getByTestId('viewer-compact').click()
    await expect(lightbox).toHaveAttribute('data-compact', 'false')
    const boundsAfter = await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
    expect(Math.abs(boundsAfter.width - boundsBefore.width)).toBeLessThanOrEqual(4)
    expect(Math.abs(boundsAfter.height - boundsBefore.height)).toBeLessThanOrEqual(4)
    await lightbox.getByTestId('viewer-close').click()
    await expect(lightbox).toHaveCount(0)
  })
})

test('T2.2 · UX 104 custom canvas and panels, contrast, Windows overlay, restart and reset', async () => {
  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    const byId = (id: string) => page.getByTestId(id)
    const appearance = async () => {
      await byId('btn-settings').click()
      await byId('settings-tab-appearance').click()
    }
    const surfaces = async (canvas: string, panel: string) => {
      await expect(page.locator('.app-shell')).toHaveCSS('background-color', canvas)
      for (const selector of ['.window-titlebar', '.app-header', '.app-sidebar', '.app-inspector']) {
        await expect(page.locator(selector)).toHaveCSS('background-color', panel)
      }
      const ratios = await page.evaluate(() => {
        const ctx = document.createElement('canvas').getContext('2d')!
        const style = (selector: string) => getComputedStyle(document.querySelector(selector)!)
        const contrast = (background: string, foreground: string) => {
          const paint = (css: string) => {
            ctx.fillStyle = css
            ctx.fillRect(0, 0, 1, 1)
            const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
              const x = byte / 255
              return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
            })
            return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
          }
          const ratio = paint(background) / paint(foreground)
          return Math.max(ratio, 1 / ratio)
        }
        const bg = style('.app-shell').backgroundColor
        const panel = style('.app-inspector')
        const card = style('[data-testid="sidebar-folders-card"]').backgroundColor
        return {
          canvas: contrast(bg, style('.state-text').color),
          card: contrast(style('.app-sidebar').backgroundColor, card),
          folders: contrast(card, style('[data-testid="sidebar-folders-card"] .sidebar-section-title').color),
          inspector: contrast(panel.backgroundColor, style('.inspector-empty-title').color),
          vault: contrast(style('.window-titlebar').backgroundColor, style('.titlebar-vault').color),
          border: contrast(panel.backgroundColor, panel.borderLeftColor),
        }
      })
      console.log('UX104_CONTRAST', { canvas, panel, ratios })
      expect(ratios.canvas).toBeGreaterThanOrEqual(4.5)
      expect(ratios.card).toBeGreaterThan(1)
      expect(ratios.folders).toBeGreaterThanOrEqual(4.5)
      expect(ratios.inspector).toBeGreaterThanOrEqual(4.5)
      expect(ratios.vault).toBeGreaterThanOrEqual(4.5)
      expect(ratios.border).toBeGreaterThanOrEqual(3)
    }

    // Observe calls on the isolated BrowserWindow while still applying each native change.
    const overlays = process.platform === 'win32' && await desktop.app.evaluateHandle(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      const apply = win.setTitleBarOverlay.bind(win)
      const changes: Electron.TitleBarOverlayOptions[] = []
      win.setTitleBarOverlay = options => {
        apply(options)
        changes.push(options)
      }
      return changes
    })
    await appearance()
    await byId('accent-preset-coral').click()
    await byId('canvas-input').fill('#123')
    await byId('canvas-apply').click()
    await byId('panel-input').fill('oklch(100% 0 0)')
    await byId('panel-apply').click()
    await surfaces('rgb(17, 34, 51)', 'rgb(255, 255, 255)')
    await byId('canvas-input').fill('#000;background:red')
    await byId('canvas-apply').click()
    await expect(byId('canvas-error')).toBeVisible()
    await expect(page.evaluate(() => window.photoCrow.setPreferences({ panelHex: 'red' }))).rejects.toThrow(/IPC_INVALID_ARGS/)
    await expect(page.evaluate(() => window.photoCrow.setPreferences({ canvasHex: '#12345678' }))).rejects.toThrow(/IPC_INVALID_ARGS/)
    const profile = () => JSON.parse(readFileSync(join(desktop.profile, 'ui-preferences-v1.json'), 'utf8'))
    expect(profile()).toMatchObject({ canvasHex: '#112233', panelHex: '#FFFFFF' })
    await byId('canvas-native-picker').fill('#fafafa')
    await expect(page.locator('.app-shell')).toHaveCSS('background-color', 'rgb(250, 250, 250)')
    await byId('panel-native-picker').fill('#111111')
    await surfaces('rgb(250, 250, 250)', 'rgb(17, 17, 17)')
    if (overlays) {
      const calls = await overlays.jsonValue()
      expect(calls).toContainEqual(expect.objectContaining({ color: '#FFFFFF', symbolColor: '#000000' }))
      expect(calls.at(-1)).toMatchObject({ color: '#111111', symbolColor: '#FFFFFF' })
    }
    expect(profile()).toMatchObject({ canvasHex: '#FAFAFA', panelHex: '#111111', accentHex: '#E87A64' })
    page = await desktop.restartDesktop()
    await surfaces('rgb(250, 250, 250)', 'rgb(17, 17, 17)')
    await appearance()
    await byId('theme-oled').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'oled')
    await surfaces('rgb(250, 250, 250)', 'rgb(17, 17, 17)')
    await byId('reset-theme-colors').click()
    await expect(page.locator('.app-shell')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
    await expect(page.locator('.window-titlebar')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
    await expect(page.locator('.app-sidebar')).toHaveCSS('background-color', 'rgb(16, 16, 18)')
    expect(profile()).toMatchObject({ canvasHex: null, panelHex: null, theme: 'oled', accentHex: '#E87A64' })
  })
})

test('T2.2 / ERR-107 · thumbnail, unavailable and trashed labels and both sides of active navigation', async () => {
  await withInstalledDesktop(async ({ page, app, dir, profile }) => {
    const paths = []
    for (const background of ['black', 'white', 'red', 'blue']) {
      const file = join(dir, background + '.png')
      await sharp({ create: { width: 600, height: 450, channels: 3, background } }).png().toFile(file)
      paths.push(file)
    }
    const assets = await importFiles(page, app, paths)
    const asset = (name: string) => assets.find(a => a.fileName === name + '.png')!
    await page.evaluate(id => window.photoCrow.trashAssets([id]), asset('blue').id)
    renameSync(join(profile, 'Vault', asset('red').relPath), join(dir, 'held.png'))
    await page.evaluate(() => window.photoCrow.reconcile('quick'))

    function luminance(r: number, g: number, b: number) {
      const linear = (x: number) => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
      return 0.2126 * linear(r / 255) + 0.7152 * linear(g / 255) + 0.0722 * linear(b / 255) + 0.05
    }
    const ratio = (a: number, b: number) => Math.max(a / b, b / a)
    const color = async (el: Locator, property: 'color' | 'backgroundColor' = 'color') => {
      const css = await el.evaluate((node, key) => getComputedStyle(node)[key], property)
      expect(css).toMatch(/^rgb\(\d+, \d+, \d+\)$/)
      const [r, g, b] = css.match(/\d+/g)!.map(Number)
      return luminance(r, g, b)
    }
    // Remove only the glyphs. Even the brightest part of a white image under
    // the gradient must be readable. Do not count antialiasing as background.
    const overArtwork = async (label: Locator) => {
      await expect(label).toBeVisible()
      const fg = await color(label)
      // The renderer CSP blocks injected stylesheets.
      await label.evaluate(el => { el.style.color = 'transparent' })
      await expect(label).toHaveCSS('color', 'rgba(0, 0, 0, 0)')
      const png = await label.screenshot()
      await label.evaluate(el => { el.style.removeProperty('color') })
      const pixels = await sharp(png).removeAlpha().raw().toBuffer()
      let min = Infinity
      for (let i = 0; i < pixels.length; i += 3) {
        min = Math.min(min, ratio(fg, luminance(pixels[i], pixels[i + 1], pixels[i + 2])))
      }
      return min
    }
    const stateLabels = async (parent: Locator, selectors: string[]) => {
      await expect(parent).toBeVisible()
      const bg = await color(parent, 'backgroundColor')
      return Promise.all(selectors.map(async selector => ratio(bg, await color(parent.locator(selector)))))
    }

    for (const theme of ['dark', 'light', 'oled'] as const) {
      for (const [canvasHex, panelHex, accentHex] of [
        [null, null, '#8AB4F8'], ['#FAFAFA', '#FFFFFF', '#8AB4F8'], ['#FFFFFF', '#101010', '#000000'],
        ['#000000', '#777777', '#FFFFFF'],
      ] as const) {
        const prefs = { theme, canvasHex, panelHex, accentHex }
        await page.evaluate(patch => window.photoCrow.setPreferences(patch), prefs)
        await page.reload()
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        await page.getByTestId('nav-all').click()
        const text: number[] = []
        for (const name of ['black', 'white']) {
          const card = page.locator('[data-asset-id="' + asset(name).id + '"]')
          await expect(card.locator('.card-img-loaded')).toHaveCSS('opacity', '1')
          await card.click()
          await page.mouse.move(5, 5)
          await expect(card.locator('.card-caption')).toHaveCSS('opacity', '1')
          text.push(await overArtwork(card.locator('.card-filename')), await overArtwork(card.locator('.card-dims')))
        }
        // Sample the actual border and inset, including translucent theme tints.
        const nav = page.locator('.sidebar-nav-btn-active').first()
        await expect(nav).toHaveCSS('border-left-width', '3px')
        const png = await nav.screenshot({ scale: 'css' })
        const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true })
        const at = (x: number) => {
          const i = (Math.floor(info.height / 2) * info.width + x) * 3
          return luminance(data[i], data[i + 1], data[i + 2])
        }
        const border = [ratio(at(1), at(6)), ratio(at(1), await color(page.locator('.app-sidebar'), 'backgroundColor'))]
        text.push(...await stateLabels(page.locator('.card-missing'), ['.card-missing-name', '.card-missing-badge']))
        await page.getByTestId('nav-trash').click()
        await page.mouse.move(5, 5)
        text.push(...await stateLabels(page.locator('.masonry-card-trashed'),
          ['.card-missing-name', '.card-trashed-badge', '.card-trashed-meta']))
        console.log('ERR-107', JSON.stringify({ prefs, text, border }))
        expect.soft(Math.min(...text), JSON.stringify(prefs)).toBeGreaterThanOrEqual(4.5)
        expect.soft(Math.min(...border), JSON.stringify(prefs)).toBeGreaterThanOrEqual(3)
      }
    }
  })
})

test('T2.3 & Settings · dual optical vector icons, keyboard tab nav, Clipper relocation, and T1 view history', async () => {
  await withInstalledDesktop(async desktop => {
    const page = desktop.page
    await focusDesktop(desktop.app)

    // Verify generated icon files on disk
    const icoPath = resolve('../design/icons/photo-crow.ico')
    expect(existsSync(icoPath)).toBe(true)
    const ico = readFileSync(icoPath)
    expect(ico.readUInt16LE(4)).toBe(7)

    // Titlebar renders small optical SVG variant (not Electron atom or JPEG logo)
    const titlebarVariant = await page.locator('.window-titlebar svg[data-icon-variant]').getAttribute('data-icon-variant')
    expect(titlebarVariant).toBe('small')

    // Open Settings and check keyboard tab navigation (ArrowRight across all 5 tabs)
    await page.getByTestId('btn-settings').click()
    const modal = page.getByTestId('settings-modal')
    await expect(modal).toBeVisible()

    await modal.getByTestId('settings-tab-general').focus()
    await page.keyboard.press('ArrowRight')
    await expect(modal.getByTestId('settings-panel-appearance')).toBeVisible()

    // Appearance shows both optical variants (small <= 32, full > 32)
    const previewVariants = await modal.getByTestId('settings-icon-preview').locator('svg[data-icon-variant]').evaluateAll(
      els => els.map(el => el.getAttribute('data-icon-variant')),
    )
    expect(previewVariants).toEqual(['small', 'full'])

    await page.keyboard.press('ArrowRight')
    await expect(modal.getByTestId('settings-panel-shortcuts')).toBeVisible()

    await page.keyboard.press('ArrowRight')
    await expect(modal.getByTestId('settings-panel-viewer')).toBeVisible()
    await expect(modal.getByTestId('settings-views-enabled')).toBeVisible()
    await modal.getByTestId('viewer-default-bg-gray').click()
    await modal.getByTestId('pref-hover-preview').click()

    await modal.getByTestId('settings-tab-viewer').focus()
    await page.keyboard.press('ArrowRight')
    await expect(modal.getByTestId('settings-panel-clipper')).toBeVisible()
    await expect(modal.getByTestId('clipper-status-pill')).toBeVisible()
    await expect(modal.getByTestId('btn-open-extension-folder')).toBeVisible()
    await snap(page, 'settings-clipper.png')

    // Clipper enable -> pair -> disable flow inside Settings
    await modal.getByTestId('btn-clipper-enable').click()
    await expect(modal.getByTestId('btn-clipper-pair')).toBeVisible()
    await modal.getByTestId('btn-clipper-pair').click()
    await expect(modal.getByTestId('pair-code')).toBeVisible()
    await modal.getByTestId('btn-clipper-disable').click()
    await expect(modal.getByTestId('btn-clipper-enable')).toBeVisible()

    // CaptureDialog links straight to Settings -> Clipper (no inline Chrome tab)
    await modal.getByRole('button', { name: 'Закрыть окно' }).click()
    await page.getByTestId('btn-capture').click()
    const capture = page.getByTestId('capture')
    await expect(capture.getByRole('button', { name: 'Chrome', exact: true })).toHaveCount(0)
    await capture.getByTestId('btn-capture-open-clipper-settings').click()
    await expect(page.getByTestId('settings-panel-clipper')).toBeVisible()
  })
})

test('ERR-091 · T2.1 · sidebar buttons stay inside the scrollport at both window sizes', async () => {
  await withInstalledDesktop(async ({ app, page }) => {
    async function check(locale: 'ru' | 'en' | 'ja' | 'zh-CN' | 'ko', folder?: string) {
      if (await page.locator('html').getAttribute('lang') !== locale) {
        await page.keyboard.press('Control+Comma')
        await page.getByTestId('lang-' + locale).click()
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('settings-modal')).toHaveCount(0)
      }
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      for (const [w, h] of [[760, 540], [1280, 820]]) {
        await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w, h])
        await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([w, h])
        if (folder) {
          const row = page.getByTestId('folder-row-' + folder)
          await row.locator('.sidebar-item-label').hover()
          await expect(row.locator('.sidebar-row-actions button:visible')).toHaveCount(5)
        }
        const bounds = await page.locator('.app-sidebar').evaluate(panel => {
          panel.scrollLeft = 0
          const left = panel.getBoundingClientRect().left + panel.clientLeft
          const buttons = Array.from(panel.querySelectorAll('button')).filter(b => b.offsetWidth)
          const clipped = buttons.filter(b => {
            const r = b.getBoundingClientRect()
            return r.left < left || r.right > left + panel.clientWidth || b.scrollWidth > b.clientWidth
          }).map(b => b.textContent)
          return { width: panel.clientWidth, scroll: panel.scrollWidth, count: buttons.length, clipped }
        })
        console.log('PROBE_SIDEBAR', JSON.stringify({ locale, w, h, ...bounds }))
        expect(bounds.count).toBeGreaterThan(10)
        expect.soft(bounds.clipped).toEqual([])
        expect.soft(bounds.scroll).toBe(bounds.width)
      }
    }
    const languages = ['ru', 'en', 'ja', 'zh-CN', 'ko'] as const
    for (const language of languages) await check(language)
    const folder = await page.evaluate(async () => {
      let parentId: string | null = null
      for (let i = 0; i < 6; i++) {
        parentId = (await window.photoCrow.createFolder({ name: 'Long folder name ' + i, parentId })).id
      }
      return parentId!
    })
    await page.reload()
    for (const language of languages) await check(language, folder)
  })
})

test('ERR-090 · T2.1 · dialogs, controls and inspector follow RU → EN → restart → RU', async () => {
  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    await importFiles(page, desktop.app, [resolve('fixtures/plate.png')])
    const vaultName = await page.evaluate(async () => (await window.photoCrow.status()).vaultName)
    const switchTo = async (locale: 'ru' | 'en') => {
      await page.keyboard.press('Control+Comma')
      await page.getByTestId('lang-' + locale).click()
      await expect.poll(() => page.evaluate(async () => (await window.photoCrow.getPreferences()).locale)).toBe(locale)
      await page.keyboard.press('Escape')
    }
    const probe = async (en: boolean) => {
      const byId = (id: string) => page.getByTestId(id)
      const dialog = page.locator('dialog[open]')
      const close = async () => {
        await expect(dialog).toBeVisible()
        if (en) {
          const labels = await dialog.evaluate(el => [(el as HTMLElement).innerText, ...Array.from(
            el.querySelectorAll('[title],[placeholder],[aria-label],option'),
            n => [n.getAttribute('title'), n.getAttribute('placeholder'), n.getAttribute('aria-label'),
              n.tagName === 'OPTION' ? n.textContent : ''].join(' '))].join(' '))
          // The persisted library name is user data even when created by default.
          expect.soft(labels.replaceAll(vaultName, '')).not.toMatch(/[а-яё]/i)
        }
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
      }
      await byId('btn-discovery').click()
      await expect.soft(byId('layout-masonry')).toHaveText(en ? 'Masonry' : 'Мозаика')
      await close()
      await byId('btn-more-filters').click()
      await byId('advanced-add').click()
      await expect.soft(byId('advanced-field').locator('option').first()).toHaveText(en ? 'File size, bytes' : 'Размер файла, байт')
      await expect.soft(byId('filters-apply')).toHaveText(en ? 'Apply' : 'Применить')
      await close()
      for (const id of ['btn-search-history', 'btn-save-smart', 'btn-folder-jump', 'btn-create-tag-group',
        'btn-diagnostics', 'nav-import-history']) {
        await byId(id).click()
        await close()
      }
      await byId('asset-card').first().click()
      await expect.soft(byId('repeat-tag')).toHaveText(en ? 'No tag selected yet' : 'Тег ещё не выбран')
      await expect.soft(byId('repeat-folder')).toHaveText(en ? 'No folder selected yet' : 'Папка ещё не выбрана')
      await page.keyboard.press('Escape')
    }
    await switchTo('en')
    await probe(true)
    page = await desktop.restartDesktop()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await probe(true)
    await switchTo('ru')
    await probe(false)
  })
})

test('T2.2 · 094 OLED, extreme accents, Gecko hint and restart', async () => {
  await withInstalledDesktop(async desktop => {
    let page = desktop.page
    await page.getByTestId('btn-settings').click()
    await page.getByTestId('settings-tab-appearance').click()
    const oled = page.getByTestId('theme-oled')
    await expect(oled).toContainText('Чисто чёрная (OLED)')
    await oled.click()
    await expect(oled).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.window-titlebar')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
    for (const color of ['#000000', '#FFFFFF', 'oklch(48% 0.21 282)']) {
      await page.getByTestId('accent-input').fill(color)
      await page.getByTestId('accent-apply').click()
      await expect(page.getByTestId('accent-error')).toHaveCount(0)
      await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--accent').toUpperCase()))
        .toMatch(color.startsWith('#') ? new RegExp('^' + color + '$') : /^#(?!FFFFFF|000000)[A-F0-9]{6}$/)
      await expect(oled).not.toHaveCSS('border-top-color', 'rgb(0, 0, 0)')
    }
    if (process.env.PHOTO_CROW_OLED_EVIDENCE === '1') {
      await oled.scrollIntoViewIfNeeded()
      await page.getByTestId('settings-modal').screenshot({ path: '../docs/checks/094/oled.png' })
    }
    await page.getByTestId('settings-tab-clipper').click()
    await expect(page.getByTestId('settings-panel-clipper')).toContainText('photo-crow.xpi')
    const prefs = JSON.parse(readFileSync(join(desktop.profile, 'ui-preferences-v1.json'), 'utf8'))
    expect(prefs.theme).toBe('oled')
    page = await desktop.restartDesktop()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'oled')
    await expect(page.locator('.window-titlebar')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe('rgb(0, 0, 0)')
    const sidebar = await page.locator('.app-sidebar').evaluate(el => getComputedStyle(el).backgroundColor)
    for (const id of ['sidebar-folders-card', 'sidebar-tags-card']) {
      await expect(page.getByTestId(id)).not.toHaveCSS('background-color', sidebar)
    }
  })
})
