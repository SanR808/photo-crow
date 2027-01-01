import { expect } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright'
import { resolve } from 'node:path'

// Keep the one-use code inside the test process, never in console output or snapshots.
export async function pairChrome(page: Page, popup: Page) {
  const code = await page.evaluate(async () => (await window.photoCrow.bridge('pair')).code)
  expect(!!code).toBe(true)
  await popup.evaluate(value => { (document.querySelector('#code') as HTMLInputElement).value = value }, code!)
  await popup.click('#pair button')
  await popup.waitForSelector('#save:not([hidden]) button:enabled')
}

// Install in every Electron process before its first status query. The loopback
// bridge, service worker and safeStorage stay real, only the fixture host is stubbed.
export async function stubClipDownloads(app: ElectronApplication, host: string, disguised?: Buffer) {
  const available = await app.evaluate(({ safeStorage }, { host, fixture, movie, avif }) => {
    if (!safeStorage.isEncryptionAvailable()) return false
    const http = process.getBuiltinModule('node:http') as typeof import('node:http')
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
    const stream = process.getBuiltinModule('node:stream') as typeof import('node:stream')
    const nodeModule = process.getBuiltinModule('node:module') as typeof import('node:module')
    const net = process.getBuiltinModule('node:net') as typeof import('node:net')
    const original = http.get
    const connect = net.Socket.prototype.connect
    // Fail closed if the compiled downloader ever bypasses the injected response.
    net.Socket.prototype.connect = function (this: import('node:net').Socket, ...args: unknown[]) {
      if (args.flat().some(arg => arg === host || (arg as { host?: string })?.host === host)) {
        throw new Error('Unmocked fixture')
      }
      return Reflect.apply(connect, this, args)
    } as typeof connect
    http.get = ((url: URL, options: import('node:http').RequestOptions, receive: (response: unknown) => void) => {
      if (url.hostname !== host) return original(url, options, receive)
      const fake = url.pathname === '/disguised.mp4' && avif
      const video = url.pathname === '/flight.mp4' || !!fake
      const bytes = fake ? Buffer.from(fake, 'base64') : fs.readFileSync(video ? movie : fixture)
      const response = Object.assign(stream.Readable.from([bytes]), {
        statusCode: 200,
        socket: { remoteAddress: host },
        headers: { 'content-type': video ? 'video/mp4' : 'image/png', 'content-length': String(bytes.length) },
      })
      const request = Object.assign(new stream.PassThrough(), { setTimeout() { return this } })
      queueMicrotask(() => receive(response))
      return request
    }) as unknown as typeof http.get
    nodeModule.syncBuiltinESMExports()
    return true
  }, { host, fixture: resolve('fixtures/plate.png'), movie: resolve('fixtures/flight.mp4'), avif: disguised?.toString('base64') })
  expect(available).toBe(true)
}
