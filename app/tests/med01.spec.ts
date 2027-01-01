import { test, expect } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { exifCorners, exifFixture, invalidProfileFixture } from '../packages/storage/src/med01-fixtures'
import { withInstalledDesktop } from './helpers/installed'

test('MED-01 · eight EXIF orientations in Chromium, mixed batch and live DPI change', async () => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    const paths: string[] = []
    const add = (name: string, contents: Buffer | string) => {
      const path = join(dir, name)
      writeFileSync(path, contents, { flag: 'wx' })
      paths.push(path)
    }
    add('broken.jpg', Buffer.from([255, 216, 255, 0]))
    add('huge.svg', '<svg width="30000" height="30000"><rect width="1" height="2"/></svg>')
    add('bad-icc.jpg', await invalidProfileFixture())
    for (let i = 1; i <= 8; i++) add(i + '.jpg', await exifFixture(i))
    const cdp = await page.context().newCDPSession(page)
    const setDpr = async (deviceScaleFactor: number) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1680, height: 1050, deviceScaleFactor, mobile: false,
      })
      await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(deviceScaleFactor)
    }
    await setDpr(1)
    await page.getByRole('slider', { name: 'Размер карточек' }).press('Home')
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    }, paths)
    await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
    await expect.poll(() => page.evaluate(async () => (await window.photoCrow.listImportHistory())[0]))
      .toMatchObject({ total: 11, imported: 9, failed: 2, attention: 0 })
    const { items, errors } = await page.evaluate(async () => {
      const [batch] = await window.photoCrow.listImportHistory()
      const entries = await window.photoCrow.getImportBatchItems(batch.batchId)
      return {
        items: (await window.photoCrow.listAssets()).items,
        errors: entries.map(entry => entry.errorCode).filter(Boolean).sort(),
      }
    })
    expect(errors).toEqual(['CORRUPT_IMAGE', 'IMAGE_TOO_LARGE'])
    await expect.poll(() => page.evaluate(async () => (await window.photoCrow.getDiagnostics())
      .thumbDiagnostics.iccFallbacks)).toBeGreaterThanOrEqual(1)
    for (let i = 1; i <= 8; i++) {
      const item = items.find(entry => entry.fileName === i + '.jpg')!
      const result = await page.evaluate(async asset => {
        const { sessionId, thumbRecipe, thumbGen } = await window.photoCrow.status()
        const sample = async (route: string, preview = false) => {
          const params = preview ? '&recipe=' + thumbRecipe + '&session=' + sessionId + '&g=' + thumbGen
            : '&session=' + sessionId
          const response = await fetch('crow-media://' + route + '/' + asset.id + '?rev=' + asset.contentRev + params)
          if (!response.ok) throw Error('Media response ' + response.status)
          const image = await createImageBitmap(await response.blob(), { imageOrientation: 'from-image' })
          const ctx = new OffscreenCanvas(2, 2).getContext('2d')!
          ctx.imageSmoothingEnabled = false
          ctx.drawImage(image, 0, 0, 2, 2)
          const pixels = ctx.getImageData(0, 0, 2, 2).data
          const corners = [0, 4, 8, 12].map(offset => Math.round(pixels[offset] / 80)).join('')
          const dimensions = [image.width, image.height]
          image.close()
          return { corners, dimensions }
        }
        return [await sample('asset'), await sample('thumb/sm', true), await sample('thumb/md', true)]
      }, item)
      expect(result).toEqual([960, 320, 720].map(side => ({
        corners: exifCorners[i - 1], dimensions: i <= 4 ? [side, side / 2] : [side / 2, side],
      })))
      console.log({ orientation: i, corners: result.map(s => s.corners) })
    }
    const portrait = page.getByRole('img', { name: '6.jpg', exact: true })
    for (const [dpr, size, side] of [[1, 'sm', 320], [1.5, 'md', 720], [1, 'sm', 320]] as const) {
      await setDpr(dpr)
      await expect(portrait).toHaveAttribute('src', new RegExp('^crow-media://thumb/' + size + '/'))
      await expect.poll(() => portrait.evaluate(img => (img as HTMLImageElement).naturalHeight)).toBe(side)
      const { width, height } = await portrait.evaluate(img => ({ width: img.clientWidth, height: img.clientHeight }))
      expect(width * dpr).toBeLessThan(320)
      expect(height * dpr > 320).toBe(size === 'md')
      console.log({ dpr, width, height, size, side })
    }
    await cdp.detach()
  })
})

test('MED-01 · decoder sees two distinct frames while the WebP preview stays still', async () => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    const paths: string[] = []
    for (const ext of ['gif', 'webp'] as const) {
      const path = join(dir, 'moving.' + ext)
      await sharp(Buffer.concat([Buffer.alloc(64 * 32 * 3), Buffer.alloc(64 * 32 * 3, 255)]),
        { raw: { width: 64, height: 64, channels: 3, pageHeight: 32 } })[ext]({ delay: [200, 200] }).toFile(path)
      paths.push(path)
    }
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    }, paths)
    const frames = await page.evaluate(async () => {
      await window.photoCrow.importFiles()
      const { sessionId, thumbRecipe } = await window.photoCrow.status()
      const { items } = await window.photoCrow.listAssets()
      const samples = async (url: string) => {
        const response = await fetch(url)
        const decoder = new ImageDecoder({ type: response.headers.get('Content-Type')!, data: await response.arrayBuffer() })
        try {
          await decoder.tracks.ready
          const count = decoder.tracks.selectedTrack!.frameCount
          const ctx = new OffscreenCanvas(1, 1).getContext('2d')!
          const levels: number[] = []
          for (let frameIndex = 0; frameIndex < count; frameIndex++) {
            const { image } = await decoder.decode({ frameIndex })
            ctx.drawImage(image, 0, 0, 1, 1)
            image.close()
            levels.push(Math.round(ctx.getImageData(0, 0, 1, 1).data[0] / 255))
          }
          return levels
        } finally { decoder.close() }
      }
      return Promise.all(items.map(async item => {
        const suffix = item.id + '?rev=' + item.contentRev
        return {
          original: await samples('crow-media://asset/' + suffix + '&session=' + sessionId),
          preview: await samples('crow-media://thumb/md/' + suffix + '&recipe=' + thumbRecipe + '&session=' + sessionId),
        }
      }))
    })
    expect(frames).toHaveLength(2)
    for (const sample of frames) expect(sample).toEqual({ original: [0, 1], preview: [0] })
  })
})
