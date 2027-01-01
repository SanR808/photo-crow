import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { beforeEach, expect, it, vi } from 'vitest'
import { openMedia } from './media-source'

const { lookup, get } = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))
vi.mock('node:https', () => ({ get }))
const page = 'https://artist.invalid/album'
const address = '93.184.216.34'
const signal = new AbortController().signal

beforeEach(() => {
  get.mockReset()
  lookup.mockReset().mockResolvedValue([{ address, family: 4 }])
})

function respond(remote: string, mime: string, data: string) {
  get.mockImplementationOnce((_url, opts, callback) => {
    const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn() })
    opts.lookup('ignored', {}, (_: unknown, ip: string) => expect(ip).toBe(address))
    callback(Object.assign(Readable.from([Buffer.from(data)]), {
      statusCode: 200, socket: { remoteAddress: remote },
      headers: { 'content-type': mime, 'set-cookie': 'discard', 'x-private': 'discard' },
    }))
    return req
  })
}

it('WEB-03 · DNS with a private answer and a mismatched actual peer both fail closed', async () => {
  lookup.mockResolvedValueOnce([{ address, family: 4 }, { address: '10.0.0.1', family: 4 }])
  await expect(openMedia(page, signal)).rejects.toThrow('ADDRESS_DENIED')
  expect(get).not.toHaveBeenCalled()
  for (const peer of ['127.0.0.1', '93.184.216.35']) {
    respond(peer, 'video/mp4', '')
    await expect(openMedia(page, signal)).rejects.toThrow('ADDRESS_DENIED')
  }
})

it('WEB-03 · page and file are pinned separately with only allowlisted headers', async () => {
  respond(address, 'text/html', '<picture><source src="/photo.jpg"></picture><video><source src="/a.mp4?q=1"></video>')
  respond(address, 'video/mp4', 'fixture')
  const result = await openMedia(page, signal)
  result.response.destroy()
  expect(result.source).toEqual({ pageUrl: page, url: 'https://artist.invalid/a.mp4' })
  expect(lookup).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenCalledTimes(2)
  for (const [, options] of get.mock.calls) {
    expect(Object.keys(options.headers).sort()).toEqual(['Accept', 'Accept-Encoding'])
    expect(options.agent).toBe(false)
  }
})

it('WEB-03 · cancellation does not wait for DNS or initiate a socket', async () => {
  const controller = new AbortController()
  lookup.mockReturnValueOnce(new Promise(() => {}))
  const pending = openMedia(page, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(get).not.toHaveBeenCalled()
})
