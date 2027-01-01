import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { importFiles, withInstalledDesktop } from './helpers/installed'
import { generateSinglePng } from './test-images'

async function classifyFirst(page: Page, app: ElectronApplication, dir: string) {
  const files = await Promise.all([1, 2, 3, 4].map(i => generateSinglePng(join(dir, `d1-${i}.png`), i)))
  await importFiles(page, app, files.map(file => file.path))
  const cards = page.getByTestId('asset-card')
  await expect(cards).toHaveCount(4)
  const ids = await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-asset-id')!))
  await cards.first().click()
  await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', ids[0])
  const grid = page.locator('.grid-scroll')
  await grid.press('f')
  const folder = page.getByRole('searchbox', { name: 'Поиск папки' })
  await folder.fill('Лес')
  await folder.press('Enter')
  await expect(folder).toBeHidden()
  await grid.press('t')
  const tag = page.getByRole('textbox', { name: 'Поиск или новый тег' })
  await tag.fill('Свет')
  await tag.press('Enter')
  await expect(tag).toHaveValue('')
  await tag.press('Escape')
  await expect(tag).toBeHidden()
  const repeatTag = page.getByTestId('repeat-tag')
  const repeatFolder = page.getByTestId('repeat-folder')
  await expect(repeatTag).toBeEnabled()
  await expect(repeatFolder).toBeEnabled()
  const { folders, tags } = await page.evaluate(() => window.photoCrow.getTaxonomy())
  const folderId = folders.find(f => f.name === 'Лес')!.id
  const tagId = tags.find(t => t.name === 'Свет')!.id
  const members = () => page.evaluate(async ({ ids, tagId, folderId }) => {
    const rows = await Promise.all(ids.map(id => window.photoCrow.getAssetDetail(id)))
    return {
      tags: rows.filter(row => row!.tags.some(tag => tag.id === tagId)).map(row => row!.id),
      folders: rows.filter(row => row!.folderIds.includes(folderId)).map(row => row!.id),
    }
  }, { ids, tagId, folderId })
  expect(await members()).toEqual({ tags: [ids[0]], folders: [ids[0]] })
  return { ids, folderId, tagId, grid, cards, members, repeatTag, repeatFolder }
}

test('D1.1–D1.3 · repeat tag and folder on a changed selection, one Undo each, deleted targets', async ({}, info) => {
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const { ids, folderId, grid, cards, members, repeatTag, repeatFolder } = await classifyFirst(page, app, dir)
    const [first, second, third] = ids
    // Keep one existing link in the selection and one untouched card outside it.
    await cards.nth(1).click({ modifiers: ['Control'] })
    await cards.nth(2).click({ modifiers: ['Control'] })
    await expect(page.getByTestId('inspector-multi')).toContainText('Выбрано работ: 3')
    await page.screenshot({ path: info.outputPath('repeat.png') })
    const history = () => page.evaluate(() => window.photoCrow.getUndoState())
    const depth = (await history()).undoCount
    const selected = [first, second, third]
    const tagCount = page.getByTestId('sidebar-tag-Свет').locator('.sidebar-count')
    const folderCount = page.getByTestId(`folder-row-${folderId}`).locator('.sidebar-count')
    await repeatTag.click()
    await expect(tagCount).toHaveText('3')
    await expect.poll(members).toEqual({ tags: selected, folders: [first] })
    await repeatTag.click()
    await expect(page.getByTestId('notice-banner')).toContainText('Новых связей нет')
    await expect.poll(history).toMatchObject({ undoCount: depth + 1 })
    await repeatFolder.click()
    await expect(folderCount).toHaveText('3')
    await expect.poll(members).toEqual({ tags: selected, folders: selected })
    await expect.poll(history).toMatchObject({ undoCount: depth + 2 })
    await grid.press('Control+z')
    await expect(folderCount).toHaveText('1')
    await expect.poll(members).toEqual({ tags: selected, folders: [first] })
    await grid.press('Control+z')
    await expect(tagCount).toHaveText('1')
    await expect.poll(members).toEqual({ tags: [first], folders: [first] })
    await expect.poll(history).toMatchObject({ undoCount: depth, redoCount: 2 })

    await grid.press('Escape')
    await expect(page.getByTestId('inspector-multi')).toBeHidden()
    await cards.nth(1).click()
    await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', second)
    await expect(repeatTag).toBeEnabled()
    await expect(repeatFolder).toBeEnabled()
    const dialog = page.locator('dialog.modal-dialog[open]')
    await page.getByTestId('sidebar-tag-Свет').hover()
    await page.getByRole('button', { name: 'Удалить тег Свет' }).click()
    await dialog.getByRole('button', { name: 'Удалить тег' }).click()
    await expect(dialog).toBeHidden()
    await expect(repeatTag).toBeDisabled()
    await expect(repeatFolder).toBeEnabled()
    await page.getByTestId(`folder-row-${folderId}`).hover()
    await page.getByRole('button', { name: 'Удалить папку Лес' }).click()
    await dialog.getByRole('button', { name: 'Удалить папку' }).click()
    await expect(dialog).toBeHidden()
    await expect(repeatFolder).toBeDisabled()
    await expect.poll(members).toEqual({ tags: [], folders: [] })
  })
})

test('D1.3 · switching to a cloned Vault with identical targets and returning clears both repeats', async () => {
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const { ids, folderId, tagId, cards, members, repeatTag, repeatFolder } = await classifyFirst(page, app, dir)
    const switcher = page.getByTestId('vault-switcher')
    const original = await switcher.inputValue()
    const source = await page.evaluate(() => window.photoCrow.status())
    const destination = join(dir, 'Clone')
    mkdirSync(destination)
    await app.evaluate(({ dialog }, dest) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dest] })
    }, destination)
    const clone = await page.evaluate(async entry => {
      const snapshot = await window.photoCrow.createSnapshot('manual')
      return window.photoCrow.restoreSnapshot(entry, snapshot.fileName, true)
    }, original)
    expect(clone?.registeredVaultEntryId).toBeTruthy()
    expect(clone?.vaultId).not.toBe(source.vaultId)
    for (const entry of [clone!.registeredVaultEntryId!, original]) {
      const result = await page.evaluate(id => window.photoCrow.switchVault(id), entry)
      if (!result.ok) throw Error('Vault switch failed')
      expect(result.snapshot.sessionId).not.toBe(source.sessionId)
      await expect(switcher).toHaveValue(entry)
      await expect(page.evaluate(({ id, folderId, session }) =>
        window.photoCrow.setAssetsFolder([id], folderId, true, crypto.randomUUID(), session),
        { id: ids[1], folderId, session: source.sessionId })).rejects.toThrow(/VAULT_CHANGED/)
      const { folders, tags } = await page.evaluate(() => window.photoCrow.getTaxonomy())
      expect(folders.map(f => f.id)).toContain(folderId)
      expect(tags.map(t => t.id)).toContain(tagId)
      await cards.and(page.locator(`[data-asset-id="${ids[1]}"]`)).click()
      await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', ids[1])
      await expect(repeatTag).toBeDisabled()
      await expect(repeatFolder).toBeDisabled()
      expect(await members()).toEqual({ tags: [ids[0]], folders: [ids[0]] })
    }
  })
})
