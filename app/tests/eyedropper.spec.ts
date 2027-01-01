import { test, expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import sharp from 'sharp'
import { exifFixture } from '../packages/storage/src/med01-fixtures'
import { importFiles, withInstalledDesktop } from './helpers/installed'

test('ART-02 · Lightbox maps zoomed originals, converts Display P3, preserves alpha and sends only the picked HEX', async ({}, info) => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const rgb = [185, 92, 97]
    const width = 240, height = 160
    const rgba = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
      const row = y * width * 4
      rgba.fill(Buffer.from([...rgb, 255]), row, row + 320)
      rgba.fill(Buffer.from([16, 128, 224, 128]), row + 320, row + 640)
      rgba.fill(Buffer.from([30, 70, 10, 0]), row + 640, row + 960)
    }
    const srgb = join(dir, 'srgb.png'), p3 = join(dir, 'p3.png'), exif = join(dir, 'exif-6.jpg')
    await sharp(rgba, { raw: { width, height, channels: 4 } }).withIccProfile('srgb').png().toFile(srgb)
    await sharp(rgba, { raw: { width, height, channels: 4 } }).withIccProfile('p3').png().toFile(p3)
    const encoded = await sharp(p3, { ignoreIcc: true }).raw().toBuffer()
    expect(Math.abs(encoded[0] - rgb[0])).toBeGreaterThan(5)
    writeFileSync(exif, await exifFixture(6), { flag: 'wx' })
    const items = await importFiles(page, app, [srgb, p3, exif])
    const stage = page.getByTestId('viewer-stage')
    const sample = page.getByTestId('viewer-pixel')
    const hex = page.getByTestId('viewer-hex')
    const bounds = async () => (await page.getByTestId('viewer-image').boundingBox())!
    const open = async (name: string) => {
      const { id } = items.find(item => item.fileName === name)!
      await page.locator(`[data-testid="asset-card"][data-asset-id="${id}"]`).dblclick()
      await expect(stage).toHaveAttribute('data-ready', 'true')
      await expect(sample).toHaveCount(0)
      await page.keyboard.press('i')
      await expect(stage).toHaveAttribute('data-picking', 'true')
    }
    const click = async (x: number, y: number) => {
      const box = await bounds()
      await page.mouse.click(box.x + x * box.width, box.y + y * box.height)
    }
    const check = async (expected: number[], alpha = 255) => {
      await expect(sample).toContainText('Альфа ' + alpha + '/255')
      const value = await hex.innerText()
      expect(value).toMatch(/^#[0-9A-F]{6}$/)
      const actual = value.slice(1).match(/../g)!.map(pair => parseInt(pair, 16))
      await expect(sample).toContainText('sRGB (' + actual.join(', ') + ')')
      actual.forEach((channel, i) => expect(Math.abs(channel - expected[i])).toBeLessThanOrEqual(1))
      return value
    }
    const close = () => page.getByTestId('viewer-close').click()

    await open('exif-6.jpg')
    const fit = await bounds()
    expect(fit.height / fit.width).toBeCloseTo(2)
    await page.keyboard.press('Equal')
    await expect.poll(async () => (await bounds()).width).toBeGreaterThan(fit.width)
    const zoom = await bounds()
    const x = zoom.x + zoom.width / 2, y = zoom.y + zoom.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 32, y + 12, { steps: 3 })
    await page.mouse.up()
    await expect.poll(async () => Math.round((await bounds()).x - zoom.x)).toBe(32)
    await expect(sample).toContainText('Нажмите')
    await click(0.25, 0.25)
    const rotated = await check([160, 160, 160])
    const image = page.getByTestId('viewer-image')
    const mirrors: string[] = []
    // EXIF 6 displays [160, 0; 240, 80]. Sample the same displayed quadrant after each flip.
    for (const [key, horizontal, vertical, level] of [
      ['h', -1, 1, 0], ['v', -1, -1, 80], ['h', 1, -1, 240], ['v', 1, 1, 160],
    ] as const) {
      await page.keyboard.press(key)
      await expect.poll(() => image.evaluate(el => {
        const matrix = new DOMMatrix(getComputedStyle(el).transform)
        return [Math.sign(matrix.a), Math.sign(matrix.d)]
      })).toEqual([horizontal, vertical])
      await click(0.25, 0.25)
      await expect(hex).not.toHaveText(mirrors.at(-1) ?? rotated)
      mirrors.push(await check([level, level, level]))
    }
    // The rendered image is still in memory. Its bytes no longer authorize a new reading.
    const stale = items.find(item => item.fileName === 'exif-6.jpg')!
    const path = realpathSync.native(join(profile, 'Vault', stale.relPath))
    expect(path.startsWith(join(profile, 'Vault') + sep)).toBe(true)
    expect(lstatSync(path).nlink).toBe(1)
    const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
    expect(hash(path)).toBe(hash(exif))
    appendFileSync(path, Buffer.of(0))
    await click(0.75, 0.25)
    await expect(sample).toContainText('Точный цвет недоступен')
    await expect(hex).toHaveCount(0)
    await close()

    await open('srgb.png')
    await page.getByTestId('viewer-actual').click()
    await stage.click({ position: { x: 2, y: 2 } })
    await expect(sample).toContainText('За границей')
    await click(0.15, 0.5)
    const standard = await check(rgb)
    await page.getByTestId('viewer-background-light').click()
    await click(0.5, 0.5)
    const translucent = await check([16, 128, 224], 128)
    await click(0.85, 0.5)
    await expect(sample).toHaveText('Прозрачно')
    await expect(page.getByTestId('viewer-copy-hex')).toHaveCount(0)
    await expect(page.getByTestId('viewer-search-color')).toHaveCount(0)
    await page.getByTestId('viewer-picker').click()
    await expect(sample).toHaveCount(0)
    await close()

    await open('p3.png')
    await page.getByTestId('viewer-h').click()
    await page.keyboard.press('g')
    await expect(image).toHaveCSS('filter', 'grayscale(1)')
    await click(0.85, 0.5)
    const converted = await check(rgb)
    await page.getByTestId('viewer-g').click()
    await expect(image).toHaveCSS('filter', 'none')
    const p3Original = join(profile, 'Vault', items.find(item => item.fileName === 'p3.png')!.relPath)
    expect(hash(p3Original)).toBe(hash(p3))
    await page.screenshot({ path: info.outputPath('eyedropper.png') })
    // Intercept only this isolated Main process. Never read or modify the system clipboard.
    expect(await app.evaluate(({ clipboard, BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].isFocused = () => true
      const capture = async (text: string) => { Reflect.set(globalThis, '__copiedHex', text) }
      clipboard.writeText = capture
      return clipboard.writeText === capture
    })).toBe(true)
    expect(await page.evaluate(async asset => {
      const api = window.photoCrow
      const { sessionId } = await api.status()
      const denied = (promise: Promise<unknown>) => promise.then(() => false, () => true)
      return Promise.all([
        denied(api.copyHex('not a color')),
        denied(api.samplePixel(asset.id, asset.id, asset.contentRev, 0, 0)),
        denied(api.samplePixel(sessionId, asset.id, asset.contentRev, 1, 0)),
      ])
    }, items[0])).toEqual([true, true, true])
    expect(await app.evaluate(() => Reflect.has(globalThis, '__copiedHex'))).toBe(false)
    await page.getByTestId('viewer-copy-hex').click()
    await expect(sample).toContainText('HEX скопирован')
    expect(await app.evaluate(() => Reflect.get(globalThis, '__copiedHex'))).toBe(converted)
    await page.getByTestId('viewer-search-color').click()
    await expect(page.getByTestId('lightbox')).toHaveCount(0)
    await page.getByTestId('btn-more-filters').click()
    await expect(page.getByTestId('color-filter')).toHaveValue(converted)
    await page.keyboard.press('Escape')
    await page.getByTestId('clear-color').click()
    await expect(page.getByTestId('clear-color')).toHaveCount(0)
    console.log({ rotated, mirrors, standard, translucent, p3: [...encoded.subarray(0, 3)], converted, clipboardStub: true })
  })
})
