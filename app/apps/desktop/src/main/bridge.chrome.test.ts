import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { chromium, type BrowserContext } from 'playwright'
import { expect, it, vi } from 'vitest'
import type { ClipRequest, ClipStatus } from '@photo-crow/shared-types'
import { createBridge, extensionOrigin } from './bridge'

// WEB-01/02. Run separately with PHOTO_CROW_WEB_CHROME=1. Browser, loopback,
// challenge and fetch are real. The profile key store and import writer are doubles.
const profile = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => profile.path, getVersion: () => '0.0.5' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  },
}))

it.skipIf(process.env.PHOTO_CROW_WEB_CHROME !== '1')('WEB-01/02 Chrome MV3 service worker, durable retry and revocation', async () => {
  const executablePath = join(process.env.ProgramFiles!, 'Google', 'Chrome', 'Application', 'chrome.exe')
  expect(existsSync(executablePath)).toBe(true)
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const dir = mkdtempSync(join(scratch, 'bridge-test-'))
  profile.path = dir
  let browser: BrowserContext | undefined
  let active = { name:'Synthetic Inbox', vaultId:randomUUID(), sessionId:randomUUID(), folders:[], tags:[] }
  const saved = new Map<string, ClipStatus>()
  let posted = 0
  let lookups = 0
  let contexts = 0
  let loseReply = true
  const deps = {
    async context() { contexts++; return active },
    async clip(input: ClipRequest, pairingId: string): Promise<ClipStatus> {
      if (input.vaultId !== active.vaultId || input.sessionId !== active.sessionId) throw new Error('VAULT_CHANGED')
      posted++
      const status: ClipStatus = { opId:input.opId, outcome:'imported', assetId:randomUUID() }
      saved.set(pairingId + input.opId, status)
      if (loseReply) { loseReply = false; bridge.shutdown() }
      return status
    },
    async status(vaultId:string, sessionId:string, opId:string, pairingId:string): Promise<ClipStatus> {
      lookups++
      if (vaultId !== active.vaultId || sessionId !== active.sessionId) throw new Error('VAULT_CHANGED')
      return saved.get(pairingId + opId) ?? { opId, outcome:'unknown' }
    },
  }
  let bridge = createBridge(deps)
  const seen: string[] = []
  const decoy = createServer((req,res) => {
    const path = new URL(req.url!, 'http://127.0.0.1').pathname
    seen.push(path)
    res.writeHead(200, { 'Content-Type':'application/json' })
    res.end(JSON.stringify(path.endsWith('/health') ? { app:'Photo Crow', ok:true } :
      { token:'0'.repeat(32), proof:Buffer.alloc(32).toString('base64') }))
  })
  async function launch() {
    browser = await chromium.launchPersistentContext(join(dir,'chrome'), {
      executablePath, headless:true,
      ignoreDefaultArgs:['--disable-extensions'],
      args:['--enable-unsafe-extension-debugging', '--disable-background-networking', '--no-first-run', '--disable-sync'],
    })
    console.log('Chrome', browser.browser()!.version())
    const cdp = await browser.browser()!.newBrowserCDPSession()
    const { id } = await cdp.send('Extensions.loadUnpacked', { path:resolve('extension') })
    expect('chrome-extension://' + id).toBe(extensionOrigin)
    const page = await browser.newPage()
    page.setDefaultTimeout(12000)
    await page.goto(extensionOrigin + '/popup.html')
    await page.waitForSelector('#refresh:enabled')
    return page
  }
  try {
    const initial = await bridge.enable()
    expect(initial.port).toBeTruthy()
    let page = await launch()
    const code = (await bridge.pair()).code!
    await page.fill('#code', 'a'.repeat(32))
    await page.click('#pair button')
    await page.waitForSelector('#refresh:enabled')
    expect(bridge.state().paired).toBe(false)
    expect(contexts).toBe(0)
    await page.evaluate(value => { (document.querySelector('#code') as HTMLInputElement).value = value }, code)
    await page.click('#pair button')
    await page.waitForSelector('#refresh:enabled')
    console.log('pair', bridge.state().paired, 'context requests', contexts, 'ui', await page.textContent('#status'))
    expect(bridge.state().paired).toBe(true)
    expect(await page.textContent('#vault')).toBe(active.name)
    expect(browser!.serviceWorkers().some(sw => sw.url() === extensionOrigin + '/worker.js')).toBe(true)
    await page.fill('#url', 'https://example.invalid/synthetic.png')
    await page.click('#save button')
    await page.waitForSelector('#check:enabled')
    expect(posted).toBe(1)
    expect(saved.size).toBe(1)
    await browser!.close()
    browser = undefined
    await new Promise<void>((ok, fail) => {
      decoy.once('error', fail)
      decoy.listen(initial.port!, '127.0.0.1', ok)
    })
    bridge = createBridge(deps)
    const resumed = await bridge.resume()
    expect(resumed.port).toBeTruthy()
    expect(resumed.port).not.toBe(initial.port)
    const original = active
    active = { ...active, vaultId:randomUUID(), sessionId:randomUUID(), name:'Other' }
    page = await launch()
    await page.click('#check')
    await page.waitForSelector('#refresh:enabled')
    expect(lookups).toBe(0)
    expect(posted).toBe(1)
    active = { ...original, sessionId:randomUUID() }
    await page.click('#check')
    await page.waitForSelector('#refresh:enabled')
    expect(lookups).toBe(1)
    expect(posted).toBe(1)
    expect(await page.textContent('#status')).toContain('Сохранено')
    expect(seen).toContain('/api/v1/health')
    expect(seen.every(path => ['/api/v1/health','/api/v1/challenge'].includes(path))).toBe(true)
    console.log({ appRestart:true, browserRestart:true, portChanged:true, wrongVaultBlocked:true, posted, lookups, decoyData:false })
    await bridge.revoke()
    const before = contexts
    await page.click('#refresh')
    await page.waitForSelector('#refresh:enabled')
    expect(contexts).toBe(before)
    expect(await page.isVisible('#save')).toBe(false)
    expect(await page.textContent('#status')).toContain('доступ')
    console.log({ revoked:true, directWorkerFetch:true, saved:saved.size })
  } finally {
    bridge.shutdown()
    decoy.close()
    decoy.closeAllConnections()
    await browser?.close()
    if (dirname(realpathSync.native(dir)) === scratch && /^bridge-test-\w{6}$/.test(basename(dir))) {
      rmSync(dir, { recursive:true, maxRetries:10, retryDelay:200 })
    }
  }
}, 110000)
