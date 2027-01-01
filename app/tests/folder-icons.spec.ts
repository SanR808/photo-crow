import { expect, test } from '@playwright/test'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { focusDesktop, withInstalledDesktop } from './helpers/installed'

test('118 · folder icons and colors survive restart, follow themes and stay read-only in snapshots', async () => {
  await withInstalledDesktop(async desktop => {
    const ids = await desktop.page.evaluate(async () => {
      const api = window.photoCrow
      const games = await api.createFolder({ name: 'Игры' })
      const landscape = await api.createFolder({ name: 'Пейзажи', parentId: games.id })
      const portrait = await api.createFolder({ name: 'Персонажи', parentId: games.id })
      await api.createFolder({ name: 'Эскизы' })
      return { games: games.id, landscape: landscape.id, portrait: portrait.id }
    })
    await desktop.page.reload()
    await focusDesktop(desktop.app)
    const presets = [
      ['games', 'blue', '#659DFF'],
      ['landscape', 'teal', '#33C3BA'],
      ['portrait', 'coral', '#FA746F'],
    ] as const
    const trigger = (id: string) => desktop.page.getByTestId('folder-row-' + id).locator('.folder-style-trigger')
    const checkTree = async () => {
      const colors = new Set<string>()
      for (const [icon, , hex] of presets) {
        const button = trigger(ids[icon])
        await expect(button).toHaveAttribute('data-icon', icon)
        await expect(button).toHaveAttribute('data-color', hex)
        const svg = button.locator('svg')
        await expect(svg).toBeVisible()
        const ink = await svg.evaluate(el => {
          const luminance = (rgb: string) => {
            const [r, g, b] = rgb.match(/\d+/g)!.map(n => Number(n) / 255)
              .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
            return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
          }
          const color = getComputedStyle(el).color
          const bg = getComputedStyle(el.closest('.sidebar-section-card')!).backgroundColor
          const ratio = luminance(color) / luminance(bg)
          return { color, contrast: Math.max(ratio, 1 / ratio) }
        })
        expect(ink.contrast).toBeGreaterThanOrEqual(3)
        colors.add(ink.color)
      }
      expect(colors.size).toBe(3)
    }
    for (const [icon, color, hex] of presets) {
      const button = trigger(ids[icon])
      await expect(button).toHaveAttribute('data-icon', 'default')
      await button.click()
      await desktop.page.getByTestId('folder-icon-' + icon).click()
      await expect(button).toHaveAttribute('data-icon', icon)
      await desktop.page.getByTestId('folder-color-' + color).click()
      await expect(button).toHaveAttribute('data-color', hex)
      await desktop.page.keyboard.press('Escape')
      await expect(desktop.page.getByTestId('folder-style-reset')).toBeHidden()
    }
    await checkTree()
    const page = await desktop.restartDesktop()
    await focusDesktop(desktop.app)
    await checkTree()
    await page.getByTestId('sidebar-folders-card').screenshot({
      path: test.info().outputPath('folders.png'),
    })
    for (const theme of ['dark', 'light', 'oled']) {
      await page.getByTestId('btn-settings').click()
      await page.getByTestId('settings-tab-appearance').click()
      await page.getByTestId('theme-' + theme).click()
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('settings-modal')).toBeHidden()
      await checkTree()
      expect(await page.locator('.app-sidebar').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    }

    await page.evaluate(() => window.photoCrow.setPreferences({ panelHex: '#659DFF' }))
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-custom-panel', '')
    await checkTree()

    await trigger(ids.portrait).click()
    const popup = page.locator('.folder-style-popup')
    await expect(popup.locator('.folder-icon-grid svg')).toHaveCount(26)
    await expect(popup.locator('.folder-color-grid button')).toHaveCount(10)
    await popup.screenshot({ path: test.info().outputPath('palette.png') })
    await page.getByTestId('folder-style-reset').click()
    await expect(trigger(ids.portrait)).toHaveAttribute('data-icon', 'default')
    await expect(trigger(ids.portrait)).toHaveAttribute('data-color', '')
    if (await page.getByTestId('folder-style-reset').isVisible()) await page.keyboard.press('Escape')
    const path = join(desktop.profile, 'folder-styles-v1.json')
    const before = readFileSync(path)
    const modified = statSync(path, { bigint: true }).mtimeNs
    const snapshot = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    await page.getByTestId('btn-diagnostics').click()
    await page.getByTestId('diagnostics-modal').getByRole('listitem').filter({ hasText: snapshot.fileName })
      .getByRole('button', { name: 'Открыть только для чтения' }).click()
    await expect(page.getByTestId('readonly-banner')).toBeVisible()
    await expect(trigger(ids.games)).toBeDisabled()
    await expect(trigger(ids.games)).toHaveAttribute('data-icon', 'games')
    await expect(trigger(ids.landscape)).toHaveAttribute('data-color', '#33C3BA')
    await expect(trigger(ids.portrait)).toHaveAttribute('data-icon', 'default')
    await expect(page.evaluate(async folderId => {
      const api = window.photoCrow
      return api.setFolderStyle((await api.status()).sessionId, folderId, { iconId: 'games', colorHex: null })
    }, ids.portrait)).rejects.toThrow(/READ_ONLY/)
    expect(readFileSync(path)).toEqual(before)
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(modified)
  })
})
