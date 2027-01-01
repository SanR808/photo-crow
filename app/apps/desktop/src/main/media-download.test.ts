import { buildMediaFixture } from '../../../../tests/helpers/media-fixture'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get, type IncomingMessage } from 'node:http'
import { join, resolve, dirname } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { expect, it, vi } from 'vitest'
import { openVault } from '../../../../packages/storage/src'
import { createClipping } from './clipping'
import { createMediaDownload } from './media-download'
import { openMedia } from './media-source'
import { createMediaTool } from './media-tool'
import { parseMediaIds } from './ipc'
import type { VaultSnapshot } from '@photo-crow/shared-types'

const page = 'https://x.com/artist/status/123'
const file = 'https://video.twimg.com/a.mp4'
const signal = new AbortController().signal
const response = (statusCode: number, headers: Record<string, string>, body = '') =>
  Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers }) as unknown as IncomingMessage

it('WEB-03 · IPC accepts only a session and operation ID', () => {
  const ids = [randomUUID(), randomUUID()]
  expect(parseMediaIds(ids)).toEqual({ sessionId: ids[0], opId: ids[1] })
  for (const args of [[], [ids[0], 42], [...ids, {}]]) expect(() => parseMediaIds(args)).toThrow()
})

it('WEB-03 · public entry does not authorize private page files, redirects, compressed or oversized bodies', async () => {
  for (const target of ['http://127.1/', 'https://10.1.1.1/', 'https://user@media.invalid/', 'http://media.invalid/']) {
    const redirect = vi.fn(async () => response(302, { location: target }))
    await expect(openMedia(file, signal, redirect)).rejects.toThrow('ADDRESS_DENIED')
    expect(redirect).toHaveBeenCalledTimes(1)
    const html = vi.fn(async () => response(200, { 'content-type': 'text/html' }, '<video src="' + target + '">'))
    await expect(openMedia(page, signal, html)).rejects.toThrow('ADDRESS_DENIED')
    expect(html).toHaveBeenCalledTimes(1)
  }
  const loop = vi.fn(async () => response(301, { location: '/again' }))
  await expect(openMedia(page, signal, loop)).rejects.toThrow('REDIRECT_LIMIT')
  expect(loop).toHaveBeenCalledTimes(5)
  for (const body of ['<video src="https://video.twimg.com.evil.invalid/file.mp4">', '<iframe src="/x">']) {
    const request = vi.fn(async () => response(200, { 'content-type': 'text/html' }, body))
    await expect(openMedia(page, signal, request)).rejects.toThrow('MEDIA_UNAVAILABLE')
    expect(request).toHaveBeenCalledTimes(1)
  }
  await expect(openMedia(file, signal, async () => response(200, {
    'content-type': 'video/mp4', 'content-encoding': 'gzip',
  }))).rejects.toThrow('MEDIA_UNAVAILABLE')
  await expect(openMedia(file, signal, async () => response(200, {
    'content-type': 'video/mp4', 'content-length': '500000001',
  }))).rejects.toThrow('DOWNLOAD_LIMIT')
})

it('WEB-03 · X binds animated GIF variants to the post ID and picks the best progressive video', async () => {
  const variant = (url: string, bitrate: number) => ({ url, bitrate, content_type: 'video/mp4' })
  const post = (id_str: string, url: string) => ({ id_str, extended_entities: { media: [
    { type: 'animated_gif', video_info: { variants: [variant(url, 300), variant(file + '.small', 100)] } },
  ] } })
  const body = JSON.stringify([post('123', file), post('777', file + '.reply')])
  const requests: string[] = []
  const result = await openMedia(page, signal, async url => {
    requests.push(url.href)
    return url.href === page
      ? response(200, { 'content-type': 'text/html' }, '<script type="application/json">' + body + '</script>')
      : response(200, { 'content-type': 'video/mp4' })
  })
  result.response.destroy()
  expect(requests).toEqual([page, file])
})

it('WEB-03 · snapshot and stale session block dispatch, stopping an F1 waiter never starts a process', async () => {
  const input = { vaultId: randomUUID(), sessionId: randomUUID(), opId: randomUUID(), url: file }
  let readOnly = true
  let withdraw!: () => void
  const owner = {
    status: async () => ({ ...input, readOnly }) as unknown as VaultSnapshot,
    getTaxonomy: vi.fn(),
    clipStatus: async (opId: string) => ({ opId, outcome: 'unknown' as const }),
    importClip: vi.fn(),
    acquireMediaSlot: vi.fn(() => new Promise<void>((_, reject) => {
      withdraw = () => reject(new Error('released'))
    })),
    releaseMediaSlot: vi.fn(async () => withdraw()),
  }
  const media = vi.fn()
  const service = createClipping('', () => owner, vi.fn(), undefined, media)
  await expect(service.downloadMedia(input)).rejects.toThrow('VAULT_CHANGED')
  readOnly = false
  await expect(service.downloadMedia({ ...input, sessionId: randomUUID() })).rejects.toThrow('VAULT_CHANGED')
  expect(owner.acquireMediaSlot).not.toHaveBeenCalled()
  const waiting = expect(service.downloadMedia(input)).rejects.toThrow('DOWNLOAD_CANCELLED')
  await vi.waitFor(() => expect(owner.acquireMediaSlot).toHaveBeenCalledTimes(1))
  service.cancel('extension')
  expect(owner.releaseMediaSlot).not.toHaveBeenCalled()
  service.cancel('all')
  await waiting
  expect(owner.releaseMediaSlot).toHaveBeenCalledWith(input.opId)
  expect(media).not.toHaveBeenCalled()
  expect(owner.importClip).not.toHaveBeenCalled()
})

it.runIf(process.platform === 'win32')('WEB-03 · verified process, local HTTP, cancellation, retry, X video and direct GIF in F1 + SQLite', async () => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const dir = mkdtempSync(join(scratch, 'web03-'))
  const temp = join(dir, 'temp')
  const root = join(dir, 'vault')
  const video = readFileSync(resolve('fixtures/flight.mp4'))
  const avif = await sharp({ create: { width: 30, height: 20, channels: 3, background: 'blue' } }).avif().toBuffer()
  expect(avif.toString('latin1', 4, 12)).toBe('ftypavif')
  const heif = Buffer.from(avif)
  heif.write('heic', 8)
  const gif = await sharp({ create: { width: 30, height: 20, channels: 3, background: 'red' } }).gif().toBuffer()
  const marker = randomUUID()
  let slow = true, missing = true
  const server = createServer((req, res) => {
    if (req.url === '/status') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': marker })
      res.end('<meta property="og:video" content="' + file + '?token=' + marker + '">')
    } else if (req.url === '/avif.mp4' || req.url === '/heif.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(req.url === '/avif.mp4' ? avif : heif)
    } else if (req.url === '/gif') {
      if (missing) res.writeHead(403).end()
      else res.writeHead(200, { 'Content-Type': 'image/gif' }).end(gif)
    } else {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length })
      if (slow) res.write(video.subarray(0, 512))
      else res.end(video)
    }
  })
  const vault = openVault(root)
  const { vaultId, sessionId } = vault
  const item = (url: string) => ({ url, sessionId, vaultId, opId: randomUUID() })
  const input = item(page + '?token=' + marker)
  const direct = item('https://media.invalid/direct.gif?token=' + marker)
  const request = vi.fn(async (url: URL, signal: AbortSignal) => {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error()
    const path = url.pathname === '/direct.gif' ? '/gif' : url.hostname === 'x.com' ? '/status' : url.pathname
    return new Promise<IncomingMessage>((ok, fail) => {
      get({ host: '127.0.0.1', port: address.port, path, signal, agent: false }, ok).once('error', fail)
    })
  })
  const owner = {
    ...vault, status: async () => vault.snapshot(), getTaxonomy: vi.fn(),
    releaseMediaSlot: async (id: string) => vault.releaseMediaSlot(id),
    clipStatus: async (...args: Parameters<typeof vault.clipStatus>) => vault.clipStatus(...args),
  }
  const tool = createMediaTool(join(dir, 'profile'))
  const service = createClipping(temp, () => owner, vi.fn(), undefined, createMediaDownload(tool, request))
  try {
    mkdirSync(temp)
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
    await expect(service.downloadMedia(input)).rejects.toThrow('TOOL_MISSING')
    expect(request).not.toHaveBeenCalled()
    const { binary, release, manifest } = buildMediaFixture(dir)
    expect(await tool.install(release)).toEqual({ version: manifest.version })
    writeFileSync(binary, 'invalid')
    expect(await tool.install(release)).toEqual({ version: manifest.version, error: 'TOOL_HASH' })
    const running = expect(service.downloadMedia(input)).rejects.toThrow('DOWNLOAD_CANCELLED')
    const ids = [vaultId, sessionId, input.opId] as const
    await vi.waitFor(() => expect(service.mediaProgress(...ids)).toMatchObject({
      phase: 'downloading', bytes: 512, total: video.length,
    }), { timeout: 8000 })
    const work = join(temp, readdirSync(temp)[0])
    const pid = Number(readFileSync(join(work, 'pid'), 'utf8'))
    const child = Number(readFileSync(join(work, 'worker'), 'utf8'))
    expect(process.kill(pid, 0)).toBe(true)
    expect(process.kill(child, 0)).toBe(true)
    await vi.waitFor(() => expect(readdirSync(work)).toContain('media.mp4.part'))
    expect(await service.cancelClip(...ids, randomUUID())).toEqual({ cancelled: false })
    expect(await service.cancelMedia(...ids)).toBe(true)
    await running
    expect(() => process.kill(pid, 0)).toThrow()
    expect(() => process.kill(child, 0)).toThrow()
    expect(readdirSync(temp)).toEqual([])
    expect(vault.snapshot().assetCount).toBe(0)
    slow = false
    // ERR-103 · MIME and suffix match, but neither major brand identifies video.
    for (const kind of ['avif', 'heif']) {
      const disguised = item('https://media.invalid/' + kind + '.mp4')
      await expect(service.downloadMedia(disguised)).rejects.toThrow('DOWNLOAD_FAILED')
      expect(vault.snapshot().assetCount).toBe(0)
      expect(readdirSync(temp)).toEqual([])
    }
    const saved = await service.downloadMedia(input)
    expect(saved.outcome).toBe('imported')
    const sources = vault.getAssetDetail(saved.assetId!)!.sources.map(s => s.url)
    expect(sources.includes(page) && sources.includes(file)).toBe(true)
    await expect(service.downloadMedia(direct)).rejects.toThrow('MEDIA_UNAVAILABLE')
    missing = false
    const savedGif = await service.downloadMedia(direct)
    expect(savedGif.outcome).toBe('imported')
    request.mockClear()
    expect(await service.downloadMedia(input)).toEqual(saved)
    expect(await service.downloadMedia(direct)).toEqual(savedGif)
    expect(request).not.toHaveBeenCalled()
    expect(vault.snapshot().assetCount).toBe(2)
    expect(readdirSync(temp)).toEqual([])
    const database = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(p => /\.db(?:-wal)?$/.test(p))
    expect(database.length).toBeGreaterThan(0)
    for (const path of database) expect(readFileSync(join(root, path)).includes(marker)).toBe(false)
  } finally {
    service.cancel('all')
    await service.settle()
    server.close()
    server.closeAllConnections()
    vault.close()
    expect(dirname(realpathSync.native(dir))).toBe(scratch)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  }
}, 30000)
