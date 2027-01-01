import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import sharp from 'sharp'
import { focusDesktop, importFiles, withInstalledDesktop } from './helpers/installed'

test('093 · small grid, fixed history, picks, Lightbox settings, stored preferences and extension path', async () => {
  await withInstalledDesktop(async ({ dir, page, app, restartDesktop }) => {
    await focusDesktop(app)
    const paths = await Promise.all(Array.from({ length: 22 }, async (_, i) => {
      const path = join(dir, i + '.png')
      await sharp({ create: { width: 900, height: 900, channels: 3,
        background: { r: 5 + i, g: 50, b: 130 } } }).png().toFile(path)
      return path
    }))
    await importFiles(page, app, paths)
    const el = (id: string) => page.getByTestId(id)
    await page.locator('.size-slider').press('Home')
    const card = el('asset-card').first()
    await expect(card.locator('img')).toHaveAttribute('src', /thumb\/sm\//)
    await card.hover()
    await expect(el('hover-preview')).toBeVisible()
    expect(await el('hover-preview').evaluate(c => (c as HTMLCanvasElement).width)).toBeGreaterThan(320)
    await el('nav-import-history').click()
    const history = el('import-history-modal')
    const list = history.locator('.history-item-list')
    await expect(list).toBeVisible()
    const footer = history.locator('.modal-actions')
    await expect(footer).toBeInViewport({ ratio: 1 })
    const before = await footer.boundingBox()
    expect(await list.evaluate(l => { l.scrollTop = l.scrollHeight; return l.scrollTop })).toBeGreaterThan(0)
    expect(await footer.boundingBox()).toEqual(before)
    await footer.getByRole('button').click()
    for (const id of ['quick-random', 'quick-old']) {
      await el(id).click()
      await expect(el(id)).toHaveAttribute('aria-pressed', 'true')
    }
    await card.dblclick()
    await expect(el('viewer-settings')).toBeVisible()
    await page.keyboard.press('Control+,')
    await expect(el('lightbox')).toHaveCount(0)
    await el('showReconcile').uncheck()
    await page.keyboard.press('Escape')
    await expect(el('btn-reconcile')).toHaveCount(0)
    await card.dblclick()
    await el('viewer-settings').click()
    await el('settings-tab-viewer').click()
    await el('whole-card-drag').uncheck()
    await el('settings-tab-appearance').click()
    await el('save-accent').click()
    await expect(page.locator('.saved-accent')).toHaveCount(1)
    await el('settings-tab-clipper').click()
    await app.evaluate(({ shell, clipboard }) => {
      const captured = { folder: '', path: '' }
      Object.assign(globalThis, { captured })
      shell.showItemInFolder = value => { captured.folder = value }
      clipboard.writeText = async value => { captured.path = value }
    })
    await el('btn-open-extension-folder').click()
    await el('copy-extension-path').click()
    await expect(el('copy-extension-path')).toHaveText('Путь скопирован')
    const result = await app.evaluate(() => Reflect.get(globalThis, 'captured'))
    expect(result.folder).toMatch(/extension$/)
    expect(result.path).toBe(result.folder)
    page = await restartDesktop()
    await expect(el('asset-card').first()).toBeVisible()
    await expect(el('btn-reconcile')).toHaveCount(0)
    expect(await page.evaluate(() => window.photoCrow.getPreferences())).toMatchObject({ wholeCardDrag: false })
    await el('btn-settings').click()
    await el('settings-tab-appearance').click()
    await page.locator('.saved-accent .btn-mini').click()
    await expect(page.locator('.saved-accent')).toHaveCount(0)
  })
})
