import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import sharp from 'sharp'
import { importFiles, withInstalledDesktop } from './helpers/installed'

async function studies(dir: string) {
  const svg = Buffer.from(`<svg width="540" height="320" xmlns="http://www.w3.org/2000/svg">
    <rect width="540" height="320" fill="#5f7297"/><circle cx="368" cy="110" r="55" fill="#ffda99"/>
    <path d="M0 220L140 46L235 173L272 132L540 270V320H0Z" fill="#374763"/>
    <path d="M0 260L124 182L260 257L427 193L540 165V320H0Z" fill="#202f44"/></svg>`)
  const files = [join(dir, 'Горы.png'), join(dir, 'Горы — печать.png')]
  await sharp(svg).png({ compressionLevel: 1 }).toFile(files[0])
  await sharp(svg).png({ compressionLevel: 9 }).toFile(files[1])
  return files
}

test('ART-01 · H1 · threshold and two real previews survive restarting the search', async ({}, info) => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    const items = await importFiles(page, app, await studies(dir))
    expect(items[0].sha256).not.toBe(items[1].sha256)
    await page.getByRole('button', { name: 'Похожие работы' }).click()
    const dialog = page.getByTestId('similar')
    const slider = dialog.getByLabel('Порог расстояния')
    await expect(slider).toHaveValue('8')
    await expect(dialog).toContainText('Различий · 0')
    await slider.selectOption('0')
    await expect(dialog.locator('article')).toHaveCount(2)
    for (const item of items) {
      const image = dialog.getByAltText(item.fileName, { exact: true })
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0)
    }
    if (process.env.PHOTO_CROW_KEEP_EVIDENCE === '1') await dialog.screenshot({ path: info.outputPath('pair.png') })
    await dialog.getByText('Обновить').click()
    await expect(dialog).toContainText('540 × 320')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(2)
  })
})

test('H2 · review, cancel, refuse a stale plan, then transfer only checked IDs and reopen', async ({}, info) => {
  await withInstalledDesktop(async desktop => {
    const { page, app, dir } = desktop
    const items = await importFiles(page, app, await studies(dir))
    const a = items.find(item => item.fileName === 'Горы.png')!.id
    const b = items.find(item => item.id !== a)!.id
    const { source, folder, tag } = await page.evaluate(async ([a, b]) => {
      const api = window.photoCrow
      await api.updateAssetMeta(a, { notes: 'Пейзаж', rating: 2 })
      await api.updateAssetMeta(b, { notes: 'Закат', rating: 5 })
      const source = await api.addAssetSource(b, { url: 'https://example.test/art', author: 'Артём' })
      if (source.status !== 'added') throw Error('source')
      const folder = await api.createFolder({ name: 'Эскизы' })
      await api.setAssetsFolder([b], folder.id, true)
      const tag = await api.addTagByNameToAssets([b], 'Сумерки')
      await api.addTagByNameToAssets([a, b], 'Общий')
      return { source: source.source.id, folder: folder.id, tag: tag.id }
    }, [a, b])
    const read = () => desktop.page.evaluate(async ([a, b]) => {
      const api = window.photoCrow
      return [(await api.getAssetDetail(a))!, (await api.getAssetDetail(b))!]
    }, [a, b])
    const before = await read()
    await page.getByRole('button', { name: 'Похожие работы' }).click()
    const dialog = page.getByTestId('similar')
    const preview = dialog.getByRole('button', { name: 'Предпросмотр переноса' })
    const confirm = dialog.getByRole('button', { name: 'Подтвердить перенос' })
    async function choose() {
      await dialog.getByRole('radio', { name: 'Основная · Горы.png', exact: true }).check()
      await expect(preview).toBeDisabled()
      await expect(dialog.getByRole('checkbox', { name: /Общий/ })).toBeDisabled()
      for (const name of [/Артём/, /Сумерки/, /Эскизы/, /Дописать/, /Заменить/]) {
        await dialog.getByRole('checkbox', { name }).check()
      }
      await preview.click()
      await expect(confirm).toBeEnabled()
      await expect(dialog.locator('[data-id="' + a + '"]')).toContainText('Пейзаж Закат')
    }
    await choose()
    await dialog.getByRole('button', { name: 'Отмена' }).click()
    expect(await read()).toEqual(before)
    await choose()
    await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { title: 'Правка' }), a)
    await confirm.click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    expect((await read())[1]).toEqual(before[1])
    await dialog.getByRole('button', { name: 'Обновить' }).click()
    await choose()
    if (process.env.PHOTO_CROW_KEEP_EVIDENCE === '1') await dialog.screenshot({ path: info.outputPath('plan.png') })
    await confirm.click()
    await expect(dialog.getByRole('status')).toContainText('Перенос завершён')
    const [primary, secondary] = await read()
    expect(primary).toMatchObject({
      id: a, title: 'Правка', notes: 'Пейзаж\nЗакат', rating: 5, isTrashed: false,
      sources: [{ id: source, assetId: a, isPrimary: true }], folderIds: [folder], sha256: before[0].sha256,
    })
    expect(primary.tags.map(t => t.id)).toContain(tag)
    expect(secondary).toMatchObject({
      id: b, notes: 'Закат', rating: 5, isTrashed: false, sources: [], folderIds: [], sha256: before[1].sha256,
    })
    expect(secondary.tags.map(t => t.name)).toEqual(['Общий'])
    const old = await page.evaluate(async () => {
      const api = window.photoCrow
      const { sessionId } = await api.status()
      const pair = (await api.similarPage(sessionId, 8, null)).pairs[0]
      const { comparisonId, left, right } = await api.inspectSimilar(sessionId, pair)
      const target = left.sources.length ? right : left
      const source = left.sources[0] ?? right.sources[0]
      const { token } = await api.previewMerge(sessionId, {
        comparisonId: comparisonId!, primaryId: target.id, sourceIds: [source.id],
        tagIds: [], folderIds: [], appendNotes: false, useRating: false,
      })
      return { sessionId, token }
    })
    await desktop.restartDesktop()
    expect(await desktop.page.evaluate(async old => {
      const api = window.photoCrow
      const { sessionId } = await api.status()
      return Promise.all([old.sessionId, sessionId].map(id =>
        api.confirmMerge(id, old.token).then(() => false, () => true)))
    }, old)).toEqual([true, true])
    expect(await read()).toEqual([primary, secondary])
  })
})

test('ERR-088 · H1.3 · similar previews follow regeneration in the same session', async () => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    await importFiles(page, app, await studies(dir))
    const before = await page.evaluate(() => window.photoCrow.status())
    const rebuild = () => page.evaluate(() => window.photoCrow.regenerateThumbnails())
    const first = await rebuild()
    expect(first.generation).toBeGreaterThan(before.thumbGen)
    const denied: number[] = []
    page.on('response', r => {
      if (r.url().startsWith('crow-media://thumb/') && r.status() === 403) denied.push(r.status())
    })
    await page.getByRole('button', { name: 'Похожие работы' }).click()
    const dialog = page.getByTestId('similar')
    const check = async (generation: number) => {
      await expect(dialog.locator('article')).toHaveCount(2)
      const images = dialog.locator('.similar-preview img')
      await expect.poll(() => images.evaluateAll((nodes, g) => nodes.filter(node =>
        node instanceof HTMLImageElement && node.naturalWidth > 0 &&
        new URL(node.src).searchParams.get('g') === String(g)).length, generation)).toBe(2)
      expect(denied).toEqual([])
    }
    await check(first.generation)
    await check((await rebuild()).generation)
    expect((await page.evaluate(() => window.photoCrow.status())).sessionId).toBe(before.sessionId)
  })
})
