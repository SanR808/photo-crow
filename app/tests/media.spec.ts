import { test, expect, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename, join, resolve, sep } from 'node:path'
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import sharp from 'sharp'
import { importFiles, withInstalledDesktop } from './helpers/installed'

function readTransport(page: Page, url: string) {
  return page.evaluate(async src => {
    const head = await fetch(src, { method: 'HEAD' })
    const ok = await fetch(src)
    const bytes = (await ok.arrayBuffer()).byteLength
    const partial = await fetch(src, { headers: { Range: 'bytes=7-24' } })
    const length = (await partial.arrayBuffer()).byteLength
    const outside = await fetch(src, { headers: { Range: 'bytes=' + bytes + '-' } })
    const stream = await fetch(src)
    const reader = stream.body!.getReader()
    const first = await reader.read()
    await reader.cancel()
    return { head: head.status, headSize: head.headers.get('Content-Length'), headBytes: (await head.arrayBuffer()).byteLength,
      full: ok.status, bytes, mime: ok.headers.get('Content-Type'), range: partial.status,
      contentRange: partial.headers.get('Content-Range'), length, outside: outside.status,
      outsideRange: outside.headers.get('Content-Range'), cancelled: !first.done && (await reader.read()).done }
  }, url)
}

function seekVideo(video: Locator) {
  return video.evaluate(async element => {
    const v = element as HTMLVideoElement
    v.muted = true
    const target = 2
    const seeked = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Timed out waiting for seeked')), 7500)
      v.addEventListener('seeked', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    v.currentTime = target
    await seeked
    const at = v.currentTime
    const next = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No presented frame after seek')), 7500)
      const watch: VideoFrameRequestCallback = (_, frame) => {
        if (frame.mediaTime > target) {
          clearTimeout(timer)
          resolve(frame.mediaTime)
        } else v.requestVideoFrameCallback(watch)
      }
      v.requestVideoFrameCallback(watch)
    })
    await v.play()
    const frame = await next
    v.pause()
    return { width: v.videoWidth, height: v.videoHeight, at, frame, duration: v.duration }
  })
}

test('MED-02 · H264/AAC, VP8/Opus, VP9/Opus transport and presented frames, ProRes MOV fallback', async () => {
  test.setTimeout(120_000)
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    console.log(execFileSync(process.execPath, ['scripts/fixtures-media.mjs', dir], { encoding: 'utf8', windowsHide: true }))
    const names = ['h264.mp4', 'vp8.webm', 'vp9.webm', 'prores.mov']
    const items = await importFiles(page, app, names.map(n => join(dir, n)))
    const state = await page.evaluate(() => window.photoCrow.status())
    await app.evaluate(({ BrowserWindow, shell }) => {
      BrowserWindow.getAllWindows()[0].focus()
      shell.openPath = async path => {
        Reflect.set(globalThis, '__mediaExternal', path)
        return ''
      }
    })
    for (const name of names) {
      const asset = items.find(x => x.fileName === name)!
      expect(asset.mediaKind).toBe('video')
      const url = 'crow-media://asset/' + asset.id + '?rev=' + asset.contentRev + '&session=' + state.sessionId
      const responses = await readTransport(page, url)
      console.log({ name, responses })
      expect(responses).toEqual({ head: 200, headSize: String(asset.fileSize), headBytes: 0, full: 200,
        bytes: asset.fileSize, mime: asset.mimeType, range: 206, contentRange: 'bytes 7-24/' + asset.fileSize,
        length: 18, outside: 416, outsideRange: 'bytes */' + asset.fileSize, cancelled: true })
      await page.locator('[data-testid="asset-card"][data-asset-id="' + asset.id + '"]').dblclick()
      const media = page.getByTestId('viewer-media-status')
      await expect(media).toHaveAttribute('data-proxy', name === 'prores.mov' ? 'absent' : 'disabled')
      if (name === 'prores.mov') {
        await expect(page.getByTestId('viewer-video-error')).toContainText(/воспроизвести|Видеодорожка/)
        await expect(media).toHaveAttribute('data-original', 'failed')
        await page.getByTestId('viewer-open-external').click()
        await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, '__mediaExternal'))).toBe(
          join(profile, 'Vault', asset.relPath))
        console.log({ name, decoderRejected: true, shellOpenPathVerifiedWithStub: true })
      } else {
        const video = page.getByTestId('viewer-video')
        await expect.poll(() => video.evaluate(v => (v as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2)
        await expect(media).toHaveAttribute('data-original', 'ready')
        const presented = await seekVideo(video)
        console.log({ name, presented })
        expect(presented).toMatchObject({ width: 320, height: 180 })
        expect(Math.abs(presented.at - 2)).toBeLessThan(0.1)
        expect(presented.frame).toBeGreaterThan(2)
        expect(presented.frame).toBeLessThan(presented.duration)
      }
      await page.getByTestId('viewer-close').click()
      await expect(page.getByTestId('lightbox')).toHaveCount(0)
    }
  })
})

test('MED-02 / ERR-059 · open MOV named .mp4 only with a video extension and a video grant', async () => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    execFileSync(process.execPath, ['scripts/fixtures-media.mjs', dir], { windowsHide: true })
    const mov = join(dir, 'prores-misnamed.mp4')
    const wrongName = join(dir, 'clip.webm.png')
    const wrongType = join(dir, 'picture.mp4')
    copyFileSync(join(dir, 'prores.mov'), mov)
    copyFileSync(join(dir, 'vp8.webm'), wrongName)
    writeFileSync(wrongType, await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).png().toBuffer())
    const h264 = join(dir, 'h264.mp4')
    const items = await importFiles(page, app, [mov, wrongName, wrongType, h264])
    const byName = (path: string) => items.find(item => item.fileName === basename(path))!
    const video = byName(mov)
    expect(video).toMatchObject({ ext: 'mov', mimeType: 'video/quicktime' })
    expect(byName(wrongName)).toMatchObject({ ext: 'webm', mimeType: 'video/webm' })
    expect(byName(wrongType)).toMatchObject({ ext: 'png', mimeType: 'image/png' })
    await app.evaluate(({ BrowserWindow, shell }) => {
      BrowserWindow.getAllWindows()[0].focus()
      const calls: string[] = []
      Reflect.set(globalThis, '__videoCalls', calls)
      shell.openPath = async path => { calls.push(path); return '' }
    })
    const open = (asset: typeof video) => page.evaluate(a =>
      window.photoCrow.openVideoExternally(a.id, a.contentRev).then(() => 'opened', () => 'refused'), asset)
    const calls = () => app.evaluate(() => Reflect.get(globalThis, '__videoCalls'))
    const original = join(profile, 'Vault', video.relPath)
    expect(await open(video)).toBe('opened')
    expect(await calls()).toEqual([original])
    expect(await open(byName(wrongName))).toBe('refused')
    expect(await open(byName(wrongType))).toBe('refused')
    await page.locator(`[data-testid="asset-card"][data-asset-id="${byName(wrongName).id}"]`).dblclick()
    await expect(page.getByTestId('viewer-media-status')).toHaveAttribute('data-original', 'ready')
    await expect(page.locator('[data-testid="viewer-open-external"]:enabled')).toHaveCount(0)
    await page.getByTestId('viewer-close').click()
    expect(await open({ ...video, contentRev: video.contentRev + 1 })).toBe('refused')
    const changed = byName(h264)
    const changedPath = join(profile, 'Vault', changed.relPath)
    expect(realpathSync.native(changedPath).startsWith(join(profile, 'Vault') + sep)).toBe(true)
    appendFileSync(changedPath, Buffer.of(0))
    expect(await open(changed)).toBe('refused')
    await page.evaluate(id => window.photoCrow.trashAssets([id]), video.id)
    expect(await open(video)).toBe('refused')
    await page.evaluate(id => window.photoCrow.restoreAssets([id]), video.id)
    // Deterministically lose focus while the data process is authorizing the original.
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      let checks = 0
      win.isFocused = () => ++checks === 1
    })
    expect(await open(video)).toBe('refused')
    expect(await calls()).toEqual([original])
    console.log({ accepted: 'MOV as .mp4', refused: ['video as .png', 'PNG as .mp4', 'stale revision', 'changed', 'trashed', 'focus lost'] })
  })
})

test('MED-02 · ERR-105 · a warm poster cannot authorize a replaced video, retry checks again', async () => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const source = join(dir, 'flight.mp4')
    copyFileSync('fixtures/flight.mp4', source)
    const [video] = await importFiles(page, app, [source])
    await expect(page.getByTestId('card-video-cover')).toBeVisible()
    const path = realpathSync.native(join(profile, 'Vault', video.relPath))
    expect(path.startsWith(join(profile, 'Vault') + sep)).toBe(true)
    const before = lstatSync(path, { bigint: true })
    expect(before.nlink).toBe(1n)
    const replaced = Buffer.alloc(video.fileSize)
    readFileSync('fixtures/plate.png').copy(replaced)
    writeFileSync(path, replaced)
    utimesSync(path, new Date(), new Date(Number(before.mtimeMs) - 60_000))
    await page.getByTestId('asset-card').dblclick()
    const status = page.getByTestId('viewer-media-status')
    await expect(status).toHaveAttribute('data-original', 'failed')
    await expect(page.getByTestId('viewer-video-error').getByRole('alert')).toBeVisible()
    await expect(page.getByTestId('viewer-video')).toHaveCount(0)

    writeFileSync(path, readFileSync(source))
    const restored = (Number(before.mtimeMs) + 0.5) / 1000
    utimesSync(path, restored, restored)
    await page.getByRole('button', { name: 'Повторить просмотр оригинала' }).click()
    await expect(status).toHaveAttribute('data-original', 'ready')
    await expect(page.getByTestId('viewer-video')).toHaveJSProperty('videoWidth', 640)
  })
})

test('MED-01/02 · ERR-087 · same-size MP4 overwritten with PNG is refused until reconciliation', async () => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const source = join(dir, 'flight.mp4')
    copyFileSync('fixtures/flight.mp4', source)
    const [video] = await importFiles(page, app, [source])
    expect(video.mimeType).toBe('video/mp4')
    await app.evaluate(({ BrowserWindow, shell }) => {
      // Losing OS focus must not make a stale external open look correctly denied.
      BrowserWindow.getAllWindows()[0].isFocused = () => true
      const calls: string[] = []
      Reflect.set(globalThis, '__videoCalls', calls)
      shell.openPath = async () => { calls.push('openPath'); return 'simulated handler failure' }
      shell.showItemInFolder = () => { calls.push('showItemInFolder') }
      shell.openExternal = async () => { calls.push('openExternal') }
    })
    const calls = () => app.evaluate(() => Reflect.get(globalThis, '__videoCalls'))
    const path = realpathSync.native(join(profile, 'Vault', video.relPath))
    expect(path.startsWith(join(profile, 'Vault') + sep)).toBe(true)
    const before = lstatSync(path, { bigint: true })
    expect(before.nlink).toBe(1n)
    const png = readFileSync('fixtures/plate.png')
    const replacement = Buffer.alloc(video.fileSize)
    expect(png.copy(replacement)).toBe(png.length)
    writeFileSync(path, replacement)
    utimesSync(path, new Date(), new Date(Number(before.mtimeMs) - 60_000))
    const after = lstatSync(path, { bigint: true })
    expect([after.dev, after.ino, after.size]).toEqual([before.dev, before.ino, before.size])
    expect(after.mtimeMs).not.toBe(before.mtimeMs)

    const routes = (rev: number) => page.evaluate(async ({ id, rev }) => {
      const key = id + '?rev=' + rev + '&session=' + (await window.photoCrow.status()).sessionId
      const get = async (route: string) => {
        const response = await fetch('crow-media://' + route + '/' + key, { cache: 'no-store' })
        const bytes = new Uint8Array(await response.arrayBuffer())
        return { status: response.status, mime: response.headers.get('Content-Type'),
          size: bytes.length, signature: Array.from(bytes.subarray(0, 8)) }
      }
      return { asset: await get('asset'), original: await get('original') }
    }, { id: video.id, rev })
    const denied = { status: 403, size: 0 }
    expect.soft(await routes(video.contentRev)).toMatchObject({ asset: denied, original: denied })
    await page.locator(`[data-testid="asset-card"][data-asset-id="${video.id}"]`).dblclick()
    await expect(page.getByTestId('viewer-video-error')).toBeVisible()
    await expect(page.getByTestId('viewer-media-status')).toHaveAttribute('data-original', 'failed')
    expect(await calls()).toEqual([])
    await page.getByTestId('viewer-open-external').click()
    await expect(page.getByText('Не удалось открыть файл во внешнем приложении')).toBeVisible()
    const afterClick = await calls()
    expect.soft(afterClick).toEqual([])
    await page.getByTestId('viewer-close').click()

    // Restoring the catalog time must not make a PNG eligible for a video handler.
    const restored = (Number(before.mtimeMs) + 0.5) / 1000
    utimesSync(path, restored, restored)
    expect(lstatSync(path, { bigint: true }).mtimeMs).toBe(before.mtimeMs)
    expect(await routes(video.contentRev)).toMatchObject({ asset: denied, original: denied })
    const open = () => page.evaluate(a => window.photoCrow.openVideoExternally(a.id, a.contentRev)
      .then(() => 'opened', () => 'refused'), video)
    expect(await open()).toBe('refused')
    expect(await calls()).toEqual(afterClick)

    expect(await page.evaluate(() => window.photoCrow.reconcile('full'))).toMatchObject({ updatedContent: 1 })
    expect(await routes(video.contentRev)).toMatchObject({ asset: denied, original: denied })
    expect(await open()).toBe('refused')
    expect(await calls()).toEqual(afterClick)
    const fresh = await page.evaluate(id => window.photoCrow.getAssetDetail(id), video.id)
    expect(fresh).toMatchObject({ contentRev: video.contentRev + 1, mimeType: 'image/png' })
    const ready = { status: 200, mime: 'image/png', size: replacement.length, signature: Array.from(png.subarray(0, 8)) }
    expect(await routes(fresh!.contentRev)).toEqual({ asset: ready, original: ready })
    expect(readFileSync(path).equals(replacement)).toBe(true)
  })
})

test('MED-01 · installed AVIF, TIFF, static SVG, GIF and moving WebP previews and viewer', async () => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    const drawing = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="130" height="75"><rect width="130" height="75" fill="orange"/></svg>')
    writeFileSync(join(dir, 'plate.svg'), drawing)
    await sharp(drawing).avif().toFile(join(dir, 'plate.avif'))
    await sharp(drawing).tiff().toFile(join(dir, 'plate.tiff'))
    for (const ext of ['gif', 'webp'] as const) {
      await sharp(Buffer.concat([Buffer.alloc(64 * 32 * 3), Buffer.alloc(64 * 32 * 3, 255)]),
        { raw: { width: 64, height: 64, channels: 3, pageHeight: 32 } })[ext]({ delay: [200, 200] })
        .toFile(join(dir, 'plate.' + ext))
    }
    const items = await importFiles(page, app, ['svg', 'avif', 'tiff', 'gif', 'webp'].map(ext => join(dir, 'plate.' + ext)))
    await app.evaluate(({ BrowserWindow, shell }) => {
      BrowserWindow.getAllWindows()[0].focus()
      shell.openPath = async () => { Reflect.set(globalThis, '__unexpectedExternal', true); return '' }
    })
    for (const item of items) {
      const card = page.locator('[data-testid="asset-card"][data-asset-id="' + item.id + '"]')
      await card.scrollIntoViewIfNeeded()
      await expect.poll(() => card.locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      await card.dblclick()
      await expect(page.getByTestId('viewer-stage')).toHaveAttribute('data-ready', 'true')
      const preview = item.ext === 'svg' || item.ext === 'tiff'
      expect(item.mediaKind).toBe(['gif', 'webp'].includes(item.ext) ? 'animation' : 'image')
      const src = await page.getByTestId('viewer-image').getAttribute(item.ext === 'gif' ? 'data-src' : 'src')
      expect(src).toContain(preview ? 'crow-media://thumb/md/' : 'crow-media://asset/')
      if (preview) {
        const media = page.getByTestId('viewer-media-status')
        await expect(media).toHaveAttribute('data-thumb', 'ready')
        await expect(media).toHaveAttribute('data-original', 'unavailable')
        await expect(media).toHaveAttribute('data-proxy', 'not-applicable')
        expect(await page.evaluate(async a =>
          window.photoCrow.openVideoExternally(a.id, a.contentRev).then(() => 'opened', () => 'refused'), item)).toBe('refused')
        const statuses = await page.evaluate(async a => {
          const vault = await window.photoCrow.status()
          const status = async (route: string) =>
            (await fetch(`crow-media://${route}/${a.id}?rev=${a.contentRev}&session=${vault.sessionId}`)).status
          return { asset: await status('asset'), original: await status('original'), proxy: await status('proxy') }
        }, item)
        expect(statuses).toEqual({ asset: 403, original: 403, proxy: 400 })
      }
      console.log({ ext: item.ext, kind: item.mediaKind, rasterPreviewOnly: preview })
      await page.getByTestId('viewer-close').click()
    }
    expect(await app.evaluate(() => Reflect.has(globalThis, '__unexpectedExternal'))).toBe(false)
  })
})

test('I3.1–I3.3 · GIF frames, inclusive loop, variable delays, speed and unchanged originals', async () => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const moving = join(dir, 'moving.gif')
    const still = join(dir, 'still.gif')
    const delays = [160, 240, 720, 160]
    await sharp(Buffer.concat([0, 85, 170, 255].map(level => Buffer.alloc(64 * 32 * 3, level))),
      { raw: { width: 64, height: 128, channels: 3, pageHeight: 32 } })
      .gif({ delay: delays, loop: 0 }).toFile(moving)
    await sharp({ create: { width: 64, height: 32, channels: 3, background: 'blue' } }).gif().toFile(still)
    const items = await importFiles(page, app, [moving, still])
    const hashes = () => items.map(item => digest(readFileSync(join(profile, 'Vault', item.relPath))))
    const before = hashes()
    expect(before).toEqual(items.map(item => digest(readFileSync(join(dir, item.fileName)))))
    const open = async (name: string) => {
      const item = items.find(item => item.fileName === name)!
      await page.locator(`[data-testid="asset-card"][data-asset-id="${item.id}"]`).dblclick()
      await expect(page.getByTestId('viewer-stage')).toHaveAttribute('data-ready', 'true')
    }
    const frame = page.getByTestId('gif-frame')
    const speed = page.getByTestId('gif-speed')
    const canvas = page.locator('canvas[data-testid="viewer-image"]')
    const checkFrame = async (n: number) => {
      await expect(frame).toHaveValue(String(n))
      await expect.poll(() => canvas.evaluate(el =>
        (el as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, 1, 1).data[0])).toBe((n - 1) * 85)
    }
    await open('moving.gif')
    await page.getByTestId('lightbox').press('Space')
    await frame.fill('2')
    await checkFrame(2)
    await page.getByTestId('gif-next').click()
    await checkFrame(3)
    await page.getByTestId('gif-cover').click()
    await expect(page.getByTestId('gif-feedback')).toContainText('Обложка сохранена')
    await page.getByTestId('gif-prev').click()
    await checkFrame(2)
    await page.getByTestId('gif-a').click()
    await page.keyboard.press('BracketRight')
    await checkFrame(3)
    await page.getByTestId('gif-b').click()
    await speed.selectOption('2')
    await page.getByTestId('gif-play').click()
    // Observe actual painted pixels. Ignore the first partial interval after resuming.
    const changes = await canvas.evaluate(async el => {
      const ctx = (el as HTMLCanvasElement).getContext('2d')!
      const samples: { level: number; ms: number }[] = []
      const start = performance.now()
      while (samples.length < 6 && performance.now() - start < 5000) {
        await new Promise(requestAnimationFrame)
        const level = ctx.getImageData(0, 0, 1, 1).data[0]
        if (level !== samples.at(-1)?.level) samples.push({ level, ms: Math.round(performance.now() - start) })
      }
      return samples
    })
    await page.getByTestId('gif-play').click()
    console.log('PROBE_I3', JSON.stringify({ delays, speed: 2, changes }))
    expect(changes).toHaveLength(6)
    const first = changes[0].level
    expect([85, 170]).toContain(first)
    for (const [i, sample] of changes.entries()) {
      expect(sample.level).toBe(i % 2 ? 255 - first : first)
      if (i > 0 && i < changes.length - 1) {
        const actual = changes[i + 1].ms - sample.ms
        expect(Math.abs(actual - delays[sample.level / 85] / 2)).toBeLessThan(95)
      }
    }
    await page.getByTestId('gif-normal').click()
    await expect(speed).toHaveValue('1')
    await page.getByTestId('gif-reset').click()
    await frame.fill('3')
    await page.getByTestId('gif-play').click()
    await expect.poll(() => frame.inputValue(), { intervals: [25] }).toBe('4')
    await page.getByTestId('viewer-close').click()
    const cover = page.getByTestId('card-gif-cover').filter({ visible: true })
    await expect(cover).toHaveCount(1)
    expect(await cover.evaluate(el =>
      (el as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, 1, 1).data[0])).toBeCloseTo(170, -1)
    await open('still.gif')
    await expect(page.locator('img[data-testid="viewer-image"]')).toHaveJSProperty('naturalWidth', 64)
    await expect(page.getByTestId('gif-play')).toHaveCount(0)
    await page.getByTestId('viewer-close').click()
    expect(hashes()).toEqual(before)
    console.log('PROBE_I3_SHA256', JSON.stringify({ before, after: hashes() }))
  })
})

test('I3 · damaged GIF response reports an error and allows the next work', async () => {
  await withInstalledDesktop(async ({ dir, page, app }) => {
    const paths = [join(dir, 'one.gif'), join(dir, 'two.gif')]
    for (const [i, path] of paths.entries()) {
      await sharp(Buffer.concat([Buffer.alloc(64 * 32 * 3, 50 * i), Buffer.alloc(64 * 32 * 3, 255)]),
        { raw: { width: 64, height: 64, channels: 3, pageHeight: 32 } })
        .gif({ delay: [100, 200] }).toFile(path)
    }
    const [first, next] = await importFiles(page, app, paths)
    // Import validates all frames. Truncate only the authorized response before decoding.
    await page.evaluate(id => {
      const fetchOriginal = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const response = await fetchOriginal(input, init)
        const url = input instanceof Request ? input.url : String(input)
        if (!response.ok || !url.startsWith('crow-media://asset/' + id + '?')) return response
        const bytes = await response.arrayBuffer()
        return new Response(bytes.slice(0, 13), { headers: { 'Content-Type': 'image/gif' } })
      }
    }, first.id)
    await page.locator(`[data-testid="asset-card"][data-asset-id="${first.id}"]`).dblclick()
    await expect(page.getByTestId('viewer-image-error')).toContainText(/GIF/i)
    await expect(page.getByTestId('viewer-media-status')).toHaveAttribute('data-original', 'failed')
    await page.getByTestId('viewer-next').click()
    await expect(page.getByTestId('lightbox')).toHaveAttribute('data-asset-id', next.id)
    await expect(page.getByTestId('viewer-media-status')).toHaveAttribute('data-original', 'ready')
    await expect(page.getByTestId('gif-play')).toBeEnabled()
    await expect(page.getByTestId('viewer-image-error')).toHaveCount(0)
  })
})

test('F1 · FS-07 · import during regeneration, cancel by switching Vault and retry after restart', async () => {
  await withInstalledDesktop(async desktop => {
    const { dir, page, app } = desktop
    const other = join(dir, 'empty-vault')
    mkdirSync(other)
    const paths: string[] = []
    for (let i = 0; i < 24; i++) {
      const path = join(dir, `seed-${i}.png`)
      await sharp({ create: { width: 1280, height: 960, channels: 3, background: { r: i, g: 64, b: 128 } } })
        .png().toFile(path)
      paths.push(path)
    }
    const [seed] = await importFiles(page, app, paths)
    const incoming = join(dir, 'concurrent.png')
    await sharp({ create: { width: 48, height: 32, channels: 3, background: 'orange' } }).png().toFile(incoming)
    await app.evaluate(({ dialog }, picks) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picks.shift()!] })
    }, [incoming, other])

    const result = await page.evaluate(async asset => {
      const api = window.photoCrow
      const entry = (await api.listVaults()).find(v => v.isActive)!
      const before = await api.status()
      const url = `crow-media://thumb/sm/${asset.id}?rev=${asset.contentRev}&recipe=${before.thumbRecipe}&session=${before.sessionId}&g=${before.thumbGen}`
      const warmed = (await fetch(url)).status
      // Start the import on an actual completed thumbnail, without sleeping or relying on UI timing.
      const progressed = new Promise<number>(resolve => {
        const off = api.onEvent(event => {
          if (event.type !== 'thumb:progress') return
          const p = event.progress
          if (p.generation > before.thumbGen && p.phase === 'running' && p.done > 0) {
            off()
            resolve(p.done)
          }
        })
      })
      const run = api.regenerateThumbnails().then(() => 'completed', e => String(e))
      const done = await Promise.race([progressed, run.then(() => 0)])
      const batch = await api.importFiles()
      const switched = await api.createVault()
      const outcome = await run
      const stale = (await fetch(url)).status
      return { entry: entry.id, done, warmed, stale, outcome, imported: batch?.imported,
        incomingId: batch?.items[0].assetId, empty: switched?.ok && switched.snapshot.assetCount === 0 }
    }, seed)
    expect(result).toMatchObject({ warmed: 200, stale: 403, imported: 1, empty: true })
    expect(result.done).toBeGreaterThan(0)
    expect(result.outcome).toContain('STORAGE_UNAVAILABLE')
    expect((await page.evaluate(id => window.photoCrow.switchVault(id), result.entry)).ok).toBe(true)

    const reopened = await desktop.restartDesktop()
    const retry = await reopened.evaluate(() => window.photoCrow.regenerateThumbnails())
    const total = (paths.length + 1) * 2
    expect(retry).toMatchObject({ phase: 'done', total, done: total, failed: 0 })
    await reopened.locator(`[data-testid="asset-card"][data-asset-id="${result.incomingId}"]`).dblclick()
    await expect(reopened.getByTestId('viewer-stage')).toHaveAttribute('data-ready', 'true')
    console.log({ progressed: result.done, importDuringRun: result.imported, staleAccess: result.stale, retry })
  })
})

test('F2 · MED-01 · original fails with a warm preview, safe reveal and next image', async () => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
    const sources = csp?.split(';').map(rule => rule.trim()).filter(rule => /^(default|img|media|connect)-src\b/i.test(rule))
    expect(sources?.sort()).toEqual(["connect-src crow-media:", "default-src 'none'", "img-src 'self' crow-media:", "media-src crow-media:"])
    const paths = [join(dir, 'one.png'), join(dir, 'two.png')]
    for (const [i, path] of paths.entries()) {
      await sharp({ create: { width: 128 + i, height: 80, channels: 3, background: 'orange' } }).png().toFile(path)
    }
    const [first, second] = await importFiles(page, app, paths)
    await app.evaluate(({ shell }) => {
      shell.showItemInFolder = path => { Reflect.set(globalThis, '__revealed', path) }
      shell.openPath = async () => { Reflect.set(globalThis, '__unexpectedExternal', true); return '' }
    })
    const card = page.locator(`[data-testid="asset-card"][data-asset-id="${first.id}"]`)
    await expect.poll(() => card.locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await card.dblclick()
    const media = page.getByTestId('viewer-media-status')
    await expect(media).toHaveAttribute('data-thumb', 'ready')
    await expect(media).toHaveAttribute('data-original', 'ready')
    // Trigger Chromium's image error path with a refused revision. Leave both the Vault and its cache intact.
    const denied = await page.getByTestId('viewer-image').evaluate(async (el, rev) => {
      const img = el as HTMLImageElement
      const url = new URL(img.src)
      url.searchParams.set('rev', String(rev + 1))
      img.src = url.href
      return (await fetch(url)).status
    }, first.contentRev)
    expect(denied).toBe(403)
    await expect(page.getByTestId('viewer-image-error')).toContainText(/оригинал|изображен|декод/i)
    await expect(media).toHaveAttribute('data-original', 'failed')
    await expect(media).toHaveAttribute('data-thumb', 'ready')
    await expect(media).toHaveAttribute('data-proxy', 'not-applicable')
    await page.getByTestId('viewer-reveal').click()
    await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, '__revealed'))).toBe(join(profile, 'Vault', first.relPath))
    expect(await app.evaluate(() => Reflect.has(globalThis, '__unexpectedExternal'))).toBe(false)
    await page.getByTestId('viewer-next').click()
    await expect(page.getByTestId('lightbox')).toHaveAttribute('data-asset-id', second.id)
    await expect(page.getByTestId('viewer-image-error')).toHaveCount(0)
    await expect(media).toHaveAttribute('data-original', 'ready')
    await expect(page.getByTestId('viewer-stage')).toHaveAttribute('data-ready', 'true')
    console.log({ denied, previewStillReady: true, revealVerified: true, nextDecoded: true })
  })
})

const ffmpeg = resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
const ffprobe = resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

// The second frame is red. Distinct RGB channels also check BGRA conversion in Main.
const frameColors = [[0, 0, 0], [225, 45, 15], [30, 210, 60], [10, 45, 225], [190, 180, 40], [255, 255, 255]]

function frameFixture(file: string, proxy: boolean) {
  const input = Buffer.concat(frameColors.map(rgb => Buffer.alloc(160 * 96 * 3, Buffer.from(rgb))))
  execFileSync(ffmpeg, [
    '-v', 'error', '-n', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', '160x96',
    '-framerate', proxy ? '5' : '10', '-i', 'pipe:0', '-an', '-threads', '2',
    ...(proxy ? ['-c:v', 'prores_ks', '-pix_fmt', 'yuv422p10le'] :
      ['-vf', 'setpts=N*(N+1)', '-vsync', 'vfr', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p']),
    file,
  ], { input, windowsHide: true })
  const { frames } = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file,
  ], { encoding: 'utf8', windowsHide: true })) as { frames: { best_effort_timestamp_time: string }[] }
  const pts = frames.map(frame => Number(frame.best_effort_timestamp_time))
  expect(pts).toEqual(proxy ? [0, 0.2, 0.4, 0.6, 0.8, 1] : [0, 0.2, 0.6, 1.2, 2, 3])
  return pts
}

function colorError(actual: number[], index: number) {
  return Math.max(...frameColors[index].map((channel, i) => Math.abs(channel - actual[i])))
}

for (const proxy of [false, true]) {
  test('I2.1–I2.3 · frames, loop, clipboard and cover · ' + (proxy ? 'I1 ProRes proxy' : 'direct VFR'), async () => {
    await withInstalledDesktop(async ({ dir, profile, page, app, restartDesktop }) => {
      const file = join(dir, proxy ? 'frames.mov' : 'frames.mp4')
      const pts = frameFixture(file, proxy)
      const [asset] = await importFiles(page, app, [file])
      const original = join(profile, 'Vault', asset.relPath)
      const before = digest(readFileSync(original))
      expect(before).toBe(digest(readFileSync(file)))
      await app.evaluate(({ BrowserWindow, clipboard, nativeImage }) => {
        BrowserWindow.getAllWindows()[0].focus()
        clipboard.write = async ([item]) => {
          const png = await item.getType('image/png') as Blob
          const image = nativeImage.createFromBuffer(Buffer.from(await png.arrayBuffer()))
          const [b, g, r] = image.toBitmap()
          Reflect.set(globalThis, '__frameCopy', { ...image.getSize(), rgb: [r, g, b] })
        }
      })
      const card = `[data-testid="asset-card"][data-asset-id="${asset.id}"]`
      if (!proxy) {
        const poster = page.locator(card).getByTestId('card-video-cover')
        await expect(poster).toBeVisible()
        const rgb = await poster.evaluate(el =>
          Array.from((el as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, 1, 1).data))
        expect(rgb[3]).toBe(255)
        expect(colorError(rgb, 0)).toBeLessThan(18)
      }
      await page.locator(card).dblclick()
      if (proxy) await page.getByTestId('proxy-start').click()
      const video = page.getByTestId('viewer-video')
      await expect(video).toHaveAttribute('src', proxy ? /^crow-media:\/\/proxy\// : /^crow-media:\/\/asset\//, { timeout: 30_000 })
      await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2)
      if (proxy) await expect(page.locator(card).getByTestId('card-video-cover')).toBeVisible({ timeout: 10_000 })
      await video.evaluate(el => {
        const v = el as HTMLVideoElement
        v.muted = true
        const observe: VideoFrameRequestCallback = (_, frame) => {
          Reflect.set(v, '__lastPTS', frame.mediaTime)
          v.requestVideoFrameCallback(observe)
        }
        v.requestVideoFrameCallback(observe)
      })
      const observed: number[] = []
      async function step(direction: 'next' | 'prev', index: number) {
        const button = page.getByTestId('video-' + direction + '-frame')
        await button.click()
        await expect(button).toBeEnabled({ timeout: 10_000 })
        await expect.poll(() => video.evaluate((el, [start, end]) => {
          const v = el as HTMLVideoElement
          return v.paused && !v.seeking && Math.abs(v.currentTime - start) < 0.001 && v.currentTime < end &&
            Math.abs(Reflect.get(v, '__lastPTS') - start) < 0.001
        }, [pts[index], pts[index + 1]]), { timeout: 10_000 }).toBe(true)
        const frame = await video.evaluate(el => {
          const canvas = document.createElement('canvas')
          const ctx = canvas.getContext('2d')!
          ctx.drawImage(el as HTMLVideoElement, 0, 0)
          return { pts: Reflect.get(el, '__lastPTS'), rgb: Array.from(ctx.getImageData(0, 0, 1, 1).data) }
        })
        observed.push(frame.pts)
        await expect(page.getByTestId('video-feedback')).toBeEmpty()
        expect(colorError(frame.rgb, index)).toBeLessThan(18)
      }
      await step('next', 1)
      await step('next', 2)
      await step('prev', 1)
      const bounds = await video.boundingBox()
      await page.getByTestId('video-copy').click()
      await expect(page.getByTestId('video-feedback')).toContainText('Кадр скопирован')
      expect(await video.boundingBox()).toEqual(bounds)
      const copy = await app.evaluate(() => Reflect.get(globalThis, '__frameCopy'))
      expect(copy).toMatchObject({ width: 160, height: 96 })
      expect(colorError(copy.rgb, 1)).toBeLessThan(18)
      await page.getByTestId('video-cover').click()
      await expect(page.getByTestId('video-feedback')).toContainText('Обложка сохранена')
      expect(await video.boundingBox()).toEqual(bounds)
      const seek = (time: number) => video.evaluate((el, t) => {
        const v = el as HTMLVideoElement
        if (Math.abs(v.currentTime - t) < 0.001 && !v.seeking) return
        return new Promise<void>(resolve => {
          v.addEventListener('seeked', () => resolve(), { once: true })
          v.currentTime = t
        })
      }, time)
      const a = pts[1], b = pts[3]
      await seek(a)
      await page.getByTestId('video-a').click()
      await seek(b)
      await page.getByTestId('video-b').click()
      await seek(a)
      const returns = await video.evaluate(async (el, [start, end]) => {
        const v = el as HTMLVideoElement
        const points: number[][] = []
        let peak = start
        const deadline = performance.now() + 5000
        await v.play()
        while (points.length < 2 && performance.now() < deadline) {
          await new Promise(requestAnimationFrame)
          if (v.currentTime < peak - (end - start) / 2) {
            points.push([peak, v.currentTime])
            peak = start
          }
          peak = Math.max(peak, v.currentTime)
        }
        v.pause()
        return points
      }, [a, b])
      expect(returns).toHaveLength(2)
      for (const [peak, restart] of returns) {
        expect(Math.abs(peak - b)).toBeLessThan(0.1)
        expect(Math.abs(restart - a)).toBeLessThan(0.08)
      }
      await page.getByTestId('video-reset').click()
      await video.evaluate(el => (el as HTMLVideoElement).play())
      await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(b + 0.1)
      await video.evaluate(el => (el as HTMLVideoElement).pause())
      await page.evaluate(() => {
        // Simulate a decoder that presents images but cannot expose their PTS.
        Object.defineProperty(window, 'VideoFrame', { value: undefined, configurable: true })
      })
      await page.getByTestId('video-prev-frame').click()
      await expect(page.getByTestId('video-feedback')).toContainText('Точный переход недоступен')
      await page.getByTestId('viewer-close').click()
      const cover = (p: Page) => p.locator(card).getByTestId('card-video-cover').evaluate(el => {
        const canvas = el as HTMLCanvasElement
        return Array.from(canvas.getContext('2d')!.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data)
      })
      await expect.poll(async () => colorError(await cover(page), 1)).toBeLessThan(18)
      const reopened = await restartDesktop()
      await expect.poll(async () => colorError(await cover(reopened), 1)).toBeLessThan(18)
      const after = digest(readFileSync(original))
      expect(after).toBe(before)
      console.log('PROBE_I2', JSON.stringify({ proxy, pts, observed, copy, returns, cover: await cover(reopened), before, after }))
    })
  })
}

function probeTracks(file: string) {
  const { streams } = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt', '-of', 'json', file,
  ], { encoding: 'utf8', windowsHide: true })) as {
    streams: { codec_type: string; codec_name: string; pix_fmt?: string }[]
  }
  const video = streams.find(s => s.codec_type === 'video')
  return { video: video?.codec_name, pixel: video?.pix_fmt, audio: streams.find(s => s.codec_type === 'audio')?.codec_name }
}

test('ART-03 · I1 · HEVC and ProRes, cancel, regenerate and seek in the proxy with AAC', async ({}, info) => {
  test.setTimeout(180_000)
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    const inputs = [
      { name: 'hevc.mp4', codec: 'hevc', pixel: 'yuv444p', options: [
        '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'pools=2:frame-threads=2:log-level=error', '-tag:v', 'hvc1',
      ] },
      { name: 'prores.mov', codec: 'prores', pixel: 'yuv422p10le', options: ['-c:v', 'prores_ks', '-profile:v', '0'] },
    ]
    for (const { name, codec, pixel, options } of inputs) {
      const file = join(dir, name)
      execFileSync(ffmpeg, [
        '-v', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=8',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
        '-af', 'volume=0.04', '-c:a', 'aac', '-threads', '2', ...options, '-pix_fmt', pixel, file,
      ], { windowsHide: true })
      expect(probeTracks(file)).toEqual({ video: codec, pixel, audio: 'aac' })
    }
    const items = await importFiles(page, app, inputs.map(input => join(dir, input.name)))
    const session = (await page.evaluate(() => window.photoCrow.status())).sessionId
    for (const { name, codec, pixel } of inputs) {
      const asset = items.find(item => item.fileName === name)!
      const { id, contentRev } = asset
      const original = join(profile, 'Vault', asset.relPath)
      const before = digest(readFileSync(original))
      expect(before).toBe(digest(readFileSync(join(dir, name))))
      expect(before).toBe(asset.sha256)
      const status = () => page.evaluate(({ session, id, contentRev }) =>
        window.photoCrow.videoProxy(session, { assetId: id, contentRev, action: 'status' }), { session, id, contentRev })
      expect((await status()).state).toBe('absent')
      await page.locator(`[data-testid="asset-card"][data-asset-id="${id}"]`).dblclick()
      const media = page.getByTestId('viewer-media-status')
      await expect(media).toHaveAttribute('data-original', /^(failed|ready)$/)
      const direct = await media.getAttribute('data-original')
      // Some systems can decode HEVC. Exercise the explicit audio fallback there.
      if (codec === 'prores') expect(direct).toBe('failed')
      if (direct === 'ready') {
        await page.getByTestId('proxy-check').click()
        await expect(media).toHaveAttribute('data-proxy', 'absent')
        await page.getByRole('button', { name: 'Вернуться к оригиналу' }).click()
        const originalVideo = page.getByTestId('viewer-video')
        await expect.poll(() => originalVideo.evaluate(v => (v as HTMLVideoElement).videoWidth)).toBeGreaterThan(0)
        // Exercise a runtime decoder rejection on hosts with working hardware HEVC.
        await originalVideo.dispatchEvent('error')
        await expect(media).toHaveAttribute('data-original', 'failed')
      }
      await expect(media).toHaveAttribute('data-proxy', 'absent')
      const start = page.getByTestId('proxy-start')
      const progress = page.getByTestId('proxy-progress')
      await start.click()
      await expect(media).toHaveAttribute('data-proxy', 'building')
      await expect(progress).toBeVisible()
      const first = await status()
      expect(first.state).toBe('building')
      await page.getByTestId('proxy-cancel').click()
      await expect(media).toHaveAttribute('data-proxy', 'absent')
      const cancelled = await status()
      expect(cancelled.state).toBe('absent')
      expect(cancelled.generation).not.toBe(first.generation)
      expect(digest(readFileSync(original))).toBe(before)

      await start.click()
      await expect(progress).toBeVisible()
      const observed: number[] = []
      await expect.poll(async () => {
        const current = await media.getAttribute('data-proxy')
        const value = await progress.evaluateAll(nodes => (nodes[0] as HTMLProgressElement | undefined)?.value)
        if (value !== undefined) observed.push(value)
        return current
      }, { timeout: 60_000, intervals: [50, 100, 150] }).toMatch(/^(ready|failed)$/)
      await expect(media).toHaveAttribute('data-proxy', 'ready')
      expect(observed.some(p => p > 0 && p < 100)).toBe(true)
      expect(observed.every(p => p >= 0 && p <= 100)).toBe(true)
      const ready = await status()
      expect(ready).toMatchObject({ state: 'ready', assetId: id, contentRev, progress: 100 })
      expect(ready.generation).not.toBe(first.generation)
      const video = page.getByTestId('viewer-video')
      const url = `crow-media://proxy/${id}?rev=${contentRev}&recipe=${ready.algorithmVersion}&session=${session}&g=${ready.generation}`
      await expect(video).toHaveAttribute('src', url)
      const stale = url.replace(/&g=\d+$/, '&g=' + first.generation)
      expect(await page.evaluate(async src => (await fetch(src)).status, stale)).toBe(403)
      const http = await readTransport(page, url)
      expect(http).toEqual({ head: 200, headSize: String(ready.bytes), headBytes: 0, full: 200,
        bytes: ready.bytes, mime: 'video/mp4', range: 206, contentRange: 'bytes 7-24/' + ready.bytes,
        length: 18, outside: 416, outsideRange: 'bytes */' + ready.bytes, cancelled: true })
      await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2)
      const presented = await seekVideo(video)
      const decodedAudioBytes = await video.evaluate(el => Reflect.get(el, 'webkitAudioDecodedByteCount') as number | undefined)
      expect(presented.width).toBeGreaterThan(0)
      expect(presented.height).toBeGreaterThan(0)
      expect(Math.abs(presented.at - 2)).toBeLessThan(0.1)
      expect(presented.frame).toBeGreaterThan(2)
      expect(presented.frame).toBeLessThan(presented.duration)
      const cache = join(profile, 'Vault', '.photocrow', 'proxies', digest(id).slice(0, 2),
        `${id}-${contentRev}-${ready.algorithmVersion}.mp4`)
      const mp4 = readFileSync(cache)
      expect(mp4.length).toBe(ready.bytes)
      expect(mp4.indexOf('moov')).toBeGreaterThan(0)
      expect(mp4.indexOf('mdat')).toBeGreaterThan(mp4.indexOf('moov'))
      const tracks = probeTracks(cache)
      expect(tracks).toEqual({ video: 'h264', pixel: 'yuv420p', audio: 'aac' })
      // Decode the proxy's test tone to PCM. A silent AAC track would fail even with a valid stream header.
      const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', cache, '-map', '0:a:0', '-t', '0.5',
        '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { windowsHide: true })
      let peak = 0
      for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
      if (decodedAudioBytes !== undefined) expect(decodedAudioBytes).toBeGreaterThan(0)
      expect(pcm.length).toBeGreaterThan(40_000)
      expect(peak).toBeGreaterThan(50)
      if (process.env.PHOTO_CROW_KEEP_EVIDENCE === '1') {
        await page.getByTestId('lightbox').screenshot({ path: info.outputPath('proxy-' + codec + '.png') })
      }
      await page.getByTestId('viewer-close').click()
      const after = digest(readFileSync(original))
      expect(after).toBe(before)
      console.log('PROBE_ART03', JSON.stringify({ codec, pixel, direct, simulatedError: direct === 'ready', observed: [...new Set(observed)],
        cancelled: true, staleDenied: true, http, presented, tracks, decodedAudioBytes, pcmPeak: peak, before, after }))
    }
  })
})

test('ART-03 · I1 · cache failure leaves original actions available and retries after repair', async () => {
  await withInstalledDesktop(async ({ dir, profile, page, app }) => {
    execFileSync(process.execPath, ['scripts/fixtures-media.mjs', dir], { windowsHide: true })
    const [asset] = await importFiles(page, app, [join(dir, 'prores.mov')])
    await page.locator(`[data-testid="asset-card"][data-asset-id="${asset.id}"]`).dblclick()
    const media = page.getByTestId('viewer-media-status')
    await expect(media).toHaveAttribute('data-proxy', 'absent')
    const cache = join(profile, 'Vault', '.photocrow', 'proxies')
    mkdirSync(cache, { recursive: true })
    expect(realpathSync.native(cache)).toBe(cache)
    const blocked = join(cache, digest(asset.id).slice(0, 2))
    expect(existsSync(blocked)).toBe(false)
    writeFileSync(blocked, 'occupied', { flag: 'wx' })
    await page.getByTestId('proxy-start').click()
    await expect(media).toHaveAttribute('data-proxy', 'failed')
    await expect(page.getByTestId('viewer-video-error')).toContainText(/кеш/i)
    await expect(page.getByTestId('proxy-retry')).toBeEnabled()
    await expect(page.getByTestId('viewer-open-external')).toBeEnabled()
    await expect(page.getByTestId('viewer-reveal')).toBeEnabled()
    expect(realpathSync.native(blocked)).toBe(blocked)
    expect(readFileSync(blocked, 'utf8')).toBe('occupied')
    unlinkSync(blocked)
    await page.getByTestId('proxy-retry').click()
    await expect(media).toHaveAttribute('data-proxy', 'ready', { timeout: 30_000 })
    await expect(page.getByTestId('viewer-video')).toHaveAttribute('src', /^crow-media:\/\/proxy\//)
    const after = digest(readFileSync(join(profile, 'Vault', asset.relPath)))
    expect(after).toBe(asset.sha256)
    console.log('PROBE_ART03_RETRY', JSON.stringify({ originalPreserved: true, cacheBlocked: true, retry: true }))
  })
})

test('ERR-089 · FS-07/08 · reconcile during WebP open preserves only current revisions', async () => {
  await withInstalledDesktop(async ({ page, app, profile }) => {
    const [item] = await importFiles(page, app, [resolve('fixtures/plate.png')])
    const snapshot = await page.evaluate(() => window.photoCrow.status())
    const url = 'crow-media://thumb/md/' + item.id + '?rev=' + item.contentRev +
      '&recipe=' + snapshot.thumbRecipe + '&session=' + snapshot.sessionId + '&g=' + snapshot.thumbGen
    const read = (src = url) => page.evaluate(async u => {
      const response = await fetch(u, { cache: 'no-store' })
      await response.arrayBuffer()
      return response.status
    }, src)
    expect(await read()).toBe(200)

    for (const replace of [false, true]) {
      // Hold a real Main descriptor open until the worker has finished its scan.
      await app.evaluate((_, id) => {
        const fs = process.getBuiltinModule('node:fs/promises') as typeof import('node:fs/promises')
        const open = fs.open
        const gate = { waiting: false, resume: () => {} }
        const pause = new Promise<void>(resolve => { gate.resume = () => resolve() })
        Reflect.set(globalThis, '__thumbGate', gate)
        fs.open = async (...args) => {
          const file = await open(...args)
          if (String(args[0]).includes(id) && String(args[0]).endsWith('.webp')) {
            fs.open = open
            gate.waiting = true
            await pause
          }
          return file
        }
      }, item.id)
      const pending = read()
      try {
        await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, '__thumbGate').waiting)).toBe(true)
        if (replace) {
          const data = await sharp({ create: { width: 84, height: 64, channels: 3, background: 'red' } }).png().toBuffer()
          writeFileSync(join(profile, 'Vault', item.relPath), data)
        }
        const report = await page.evaluate(() => window.photoCrow.reconcile('full'))
        expect(report.updatedContent).toBe(Number(replace))
      } finally {
        await app.evaluate(() => Reflect.get(globalThis, '__thumbGate').resume())
      }
      expect(await pending).toBe(replace ? 403 : 200)
    }
    expect(await read()).toBe(403)
    expect(await read(url.replace('rev=' + item.contentRev, 'rev=' + (item.contentRev + 1)))).toBe(200)
  })
})
