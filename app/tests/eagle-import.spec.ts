import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { focusDesktop, withInstalledDesktop } from './helpers/installed'

function fingerprint(root: string) {
  return ['', ...readdirSync(root, { recursive: true, encoding: 'utf8' })].sort().map(name => {
    const path = join(root, name)
    const stat = statSync(path, { bigint: true })
    return [name, stat.mtimeNs, stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null]
  })
}

test('117 · preview, confirmation, metadata, untouched source and snapshot', async () => {
  await withInstalledDesktop(async ({ app, page, dir, profile }) => {
    const root = join(dir, 'test.library')
    mkdirSync(root)
    writeFileSync(join(root, 'metadata.json'), JSON.stringify({
      folders: [{ id: 'a', name: 'Путешествия', children: [{ id: 'b', name: 'Камчатка', children: [] }] }],
      smartFolders: [{ id: 's', name: 'Избранные' }],
    }))
    for (let i = 1; i <= 6; i++) {
      const id = 'IMG' + i
      const name = 'Вулкан ' + i
      const folder = join(root, 'images', id + '.info')
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'metadata.json'), i === 6 ? '{' : JSON.stringify({
        id, name, ext: 'png', folders: ['b'], tags: ['Природа', 'Поход'], star: i,
        annotation: 'На рассвете ' + i, url: 'https://example.org/photo/' + i,
        modificationTime: 1700000000000, btime: 1600000000000, isDeleted: i === 5,
      }))
      await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 40 * i, g: 130, b: 180 } } })
        .png().toFile(join(folder, name + '.png'))
      writeFileSync(join(folder, name + '_thumbnail.png'), 'ignore')
    }
    const before = fingerprint(root)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, root)
    await focusDesktop(app)
    const el = (name: string) => page.getByTestId('eagle-' + name)
    const open = async () => {
      await page.keyboard.press('Control+k')
      await page.getByTestId('command-palette-input').fill('Eagle')
      await page.keyboard.press('Enter')
      await expect(el('preview')).toBeVisible()
    }
    await open()
    for (const [name, count] of Object.entries({ total: 6, folders: 2, ready: 4, tags: 2, deleted: 1, broken: 1 })) {
      await expect(el(name)).toHaveText(String(count))
    }
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(0)
    expect(fingerprint(root)).toEqual(before)
    await el('cancel').click()
    await open()
    await el('confirm').click()
    await expect(el('result')).toBeVisible()
    await expect(el('imported')).toHaveText('4')
    await expect(el('duplicates')).toHaveText('0')
    await expect(el('skipped')).toHaveText('1')
    await expect(el('errors')).toHaveText('1')
    await expect(el('smartFolders')).toHaveText('1')
    await el('dialog').screenshot({ path: test.info().outputPath('import.png') })
    await el('close').click()
    await expect(page.locator('[data-testid^="folder-row-"]').filter({ hasText: 'Путешествия' }).first()).toBeVisible()
    const items = await page.evaluate(async () => (await window.photoCrow.listAssets()).items)
    expect(items).toHaveLength(4)
    for (const item of items) {
      const i = Number(item.title.split(' ')[1])
      expect(i).toBeGreaterThanOrEqual(1)
      expect(i).toBeLessThanOrEqual(4)
      expect(item.relPath).toMatch(/^\d{4}\/\d{2}\//)
      expect(readFileSync(join(profile, 'Vault', item.relPath)))
        .toEqual(readFileSync(join(root, 'images', 'IMG' + i + '.info', 'Вулкан ' + i + '.png')))
      await page.locator('[data-testid="asset-card"][data-asset-id="' + item.id + '"]').click()
      const detail = page.getByTestId('inspector-detail')
      await expect(detail).toHaveAttribute('data-asset-id', item.id)
      await expect(detail.locator('.inspector-input').first()).toHaveValue('Вулкан ' + i)
      for (const text of ['Камчатка', 'Природа', 'Поход']) await expect(detail).toContainText(text)
      await expect(detail.locator('.star-btn-active')).toHaveCount(i)
      await expect(detail.locator('textarea')).toHaveValue('На рассвете ' + i)
      await expect(detail.locator('.source-url')).toHaveAttribute('title', 'https://example.org/photo/' + i)
    }
    await open()
    await el('confirm').click()
    await expect(el('duplicates')).toHaveText('4')
    await expect(el('imported')).toHaveText('0')
    await el('close').click()
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(4)
    const ro = await page.evaluate(async () => {
      const api = window.photoCrow
      const snap = await api.createSnapshot('manual')
      const entry = (await api.listVaults()).find(v => v.isActive)!
      const opened = await api.openReadOnlySnapshot(entry.id, snap.fileName)
      if (!opened.ok || !opened.snapshot.readOnly) throw Error('Cannot open snapshot')
      return opened.snapshot.sessionId
    })
    await expect(page.evaluate(id => window.photoCrow.previewEagle(id), ro)).rejects.toThrow(/READ_ONLY/)
    await expect(page.evaluate(id => window.photoCrow.importEagle(id, 'expired'), ro)).rejects.toThrow(/READ_ONLY/)
    expect(fingerprint(root)).toEqual(before)
  })
})

test('117 · panel in all themes, invalid token and cancelled plan', async () => {
  await withInstalledDesktop(async ({ app, page, dir }) => {
    const root = join(dir, 'empty.library')
    mkdirSync(join(root, 'images'), { recursive: true })
    writeFileSync(join(root, 'metadata.json'), JSON.stringify({ folders: [{ name: 'Empty', id: 'a' }] }))
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, root)
    await focusDesktop(app)
    for (const theme of ['dark', 'light', 'oled']) {
      await page.getByTestId('btn-settings').click()
      await page.getByTestId('settings-tab-appearance').click()
      await page.getByTestId('theme-' + theme).click()
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await page.keyboard.press('Escape')
      await page.getByTestId('btn-capture').click()
      await page.getByTestId('btn-import-eagle').click()
      await expect(page.getByTestId('eagle-preview')).toBeVisible()
      expect(await page.getByTestId('eagle-dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.getByTestId('eagle-cancel').click()
    }
    const session = await page.evaluate(async () => (await window.photoCrow.status()).sessionId)
    const plan = await page.evaluate(id => window.photoCrow.previewEagle(id), session)
    expect(plan).toMatchObject({ folders: 1, ready: 0 })
    await expect(page.evaluate(id => window.photoCrow.importEagle(id, 'bad'), session)).rejects.toThrow(/OP_CONFLICT/)
    await page.evaluate(id => window.photoCrow.cancelEagle(id), session)
    await expect(page.evaluate(([id, token]) => window.photoCrow.importEagle(id, token),
      [session, plan!.token])).rejects.toThrow(/OP_CONFLICT/)
  })
})
