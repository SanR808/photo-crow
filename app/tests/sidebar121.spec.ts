import { expect, test } from '@playwright/test'
import { withInstalledDesktop } from './helpers/installed'

test('121 · status text and indicator follow the toolbar with AA contrast', async () => {
  await withInstalledDesktop(async ({ page }) => {
    for (const theme of ['dark', 'light', 'oled'] as const) {
      for (const panelHex of [null, '#0000FF', '#FFFFFF', '#777777']) {
        await page.evaluate(patch => window.photoCrow.setPreferences(patch), { theme, panelHex, canvasHex: '#F1F1F1' })
        await page.reload()
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        const bar = page.locator('.status-bar')
        await expect(bar).toBeVisible()
        const readings = await bar.evaluate(el => {
          const style = getComputedStyle(el)
          const luminance = (rgb: string) => {
            const [r, g, b] = rgb.match(/\d+/g)!.map(n => Number(n) / 255)
              .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
            return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
          }
          const background = style.backgroundColor
          const foreground = [style.color, getComputedStyle(el.querySelector('.status-pill')!).color,
            getComputedStyle(el.querySelector('.status-dot')!).backgroundColor]
          return {
            background, toolbar: getComputedStyle(document.querySelector('.app-header')!).backgroundColor,
            ratios: foreground.map(ink => {
              const ratio = luminance(ink) / luminance(background)
              return Math.max(ratio, 1 / ratio)
            }),
          }
        })
        expect(readings.background).toBe(readings.toolbar)
        if (panelHex === '#0000FF') expect(readings.background).toBe('rgb(0, 0, 255)')
        if (panelHex === '#FFFFFF') expect(readings.background).toBe('rgb(255, 255, 255)')
        console.log('121 status', theme, panelHex, readings.ratios)
        expect(Math.min(...readings.ratios)).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})

test('121 · tag sections remember folds and reveal matches temporarily', async () => {
  await withInstalledDesktop(async ({ page, app }) => {
    const id = await page.evaluate(async () => {
      const api = window.photoCrow
      const group = await api.createTagGroup('Лес')
      const tag = await api.createTag('Ёж')
      await api.setTagGroup(tag.id, group.id)
      await api.createTag('Ель')
      await api.createTagGroup('Пустая группа')
      return group.id
    })
    await page.reload()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(760, 540))
    const card = page.getByTestId('sidebar-tags-card')
    const group = card.locator('[data-tag-group-id="' + id + '"]')
    const ungrouped = card.getByTestId('ungrouped-tags')
    const first = group.getByTestId('tag-group-toggle')
    const second = ungrouped.getByTestId('tag-group-toggle')
    const hedgehog = group.getByTestId('sidebar-tag-Ёж')
    const spruce = ungrouped.getByTestId('sidebar-tag-Ель')
    await expect(hedgehog).toBeVisible()
    await expect(first).toHaveAccessibleName('Свернуть Лес')
    await first.click()
    await expect(first).toHaveAttribute('aria-expanded', 'false')
    await expect(hedgehog).toBeHidden()
    await expect(spruce).toBeVisible()
    await second.click()
    await page.reload()
    await expect(first).toHaveAttribute('aria-expanded', 'false')
    await expect(second).toHaveAttribute('aria-expanded', 'false')
    await expect(spruce).toBeHidden()
    const filter = card.getByRole('searchbox')
    await filter.fill('е')
    await expect(hedgehog).toBeVisible()
    await expect(spruce).toBeVisible()
    await expect(second).toHaveAttribute('aria-expanded', 'true')
    await expect(card.getByText('Пустая группа')).toBeHidden()
    await first.click()
    await expect(hedgehog).toBeHidden()
    await filter.fill('ЕЖ')
    await expect(hedgehog).toBeVisible()
    await expect(ungrouped).toBeHidden()
    await filter.fill('')
    await expect(first).toHaveAccessibleName('Раскрыть Лес')
    await expect(hedgehog).toBeHidden()
    await expect(second).toHaveAccessibleName('Раскрыть Без группы')
    await expect(spruce).toBeHidden()
    await second.press('Enter')
    await expect(spruce).toBeVisible()
    expect(await page.locator('.app-sidebar').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  })
})
