import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { expect, it, vi } from 'vitest'
import type { ClipImport, VaultSnapshot } from '@photo-crow/shared-types'
import { openCoreVault } from '../../../../packages/storage/src/vault'
import { createClipping } from './clipping'
import { withDownload } from './download'

const url = 'https://images.example.invalid/'
const pair = randomUUID()

function fixture() {
  const scope: Pick<VaultSnapshot, 'vaultId' | 'sessionId' | 'readOnly'> = {
    vaultId: randomUUID(), sessionId: randomUUID(), readOnly: false,
  }
  const owner = {
    status: async () => ({ ...scope }) as VaultSnapshot,
    getTaxonomy: vi.fn(),
    clipStatus: async (opId: string) => ({ opId, outcome: 'unknown' as const }),
    importClip: vi.fn(async ({ opId }: ClipImport) => ({ opId, outcome: 'imported' as const })),
  }
  const { vaultId, sessionId } = scope
  return { owner, scope, input: { vaultId, sessionId, opId: randomUUID(), url } }
}

it('W2.3 · WEB-02 · cancel only the selected download of the active pairing and session', async () => {
  const { owner, scope, input } = fixture()
  const { vaultId, sessionId, opId } = input
  const streams = new Map<string, AbortSignal>()
  const service = createClipping('', () => owner, vi.fn(), async (link, _dir, signal) => {
    streams.set(link, signal)
    return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  const clipboard = { ...input, opId: randomUUID(), url: url + 'other' }
  const first = expect(service.clip(input, pair)).rejects.toThrow('DOWNLOAD_CANCELLED')
  const second = expect(service.clip(clipboard, 'clipboard')).rejects.toThrow('DOWNLOAD_CANCELLED')
  try {
    await vi.waitFor(() => expect(streams.size).toBe(2))
    const { cancelClip } = service
    await expect(cancelClip(vaultId, sessionId, opId, randomUUID())).resolves.toEqual({ cancelled: false })
    await expect(cancelClip(vaultId, sessionId, clipboard.opId, pair)).resolves.toEqual({ cancelled: false })
    await expect(cancelClip(vaultId, sessionId, clipboard.opId, 'clipboard')).resolves.toEqual({ cancelled: false })
    await expect(cancelClip(randomUUID(), sessionId, opId, pair)).rejects.toThrow('VAULT_CHANGED')
    scope.sessionId = randomUUID()
    await expect(cancelClip(vaultId, sessionId, opId, pair)).rejects.toThrow('VAULT_CHANGED')
    await expect(cancelClip(vaultId, scope.sessionId, opId, pair)).resolves.toEqual({ cancelled: false })
    scope.sessionId = sessionId
    scope.readOnly = true
    await expect(cancelClip(vaultId, sessionId, opId, pair)).rejects.toThrow('VAULT_CHANGED')
    await expect(service.clip(input, pair)).rejects.toThrow('VAULT_CHANGED')
    scope.readOnly = false
    expect(streams.get(url)?.aborted).toBe(false)
    await expect(cancelClip(vaultId, sessionId, opId, pair)).resolves.toEqual({ cancelled: true })
    await first
    expect(streams.get(url)?.aborted).toBe(true)
    expect(streams.get(clipboard.url)?.aborted).toBe(false)
    await expect(cancelClip(vaultId, sessionId, opId, pair)).resolves.toEqual({ cancelled: false })
    expect(owner.importClip).not.toHaveBeenCalled()
  } finally {
    service.cancel('all')
    await Promise.all([first, second])
  }
})

it.each(['extension', 'media'])('ERR-099 · W2.3/W5.2 · WEB-02/03 · cancel %s during target lookup', async kind => {
  const { owner, scope, input } = fixture()
  const { vaultId, sessionId, opId } = input
  const target = { ...owner, acquireMediaSlot: vi.fn(), releaseMediaSlot: vi.fn(async () => {}) }
  let resume!: () => void
  vi.spyOn(target, 'status').mockImplementationOnce(() => new Promise(resolve => {
    resume = () => resolve({ ...scope } as VaultSnapshot)
  }))
  const download = vi.fn()
  const service = createClipping('', () => target, vi.fn(),
    async (_link, _dir, _signal, consume) => { download(); return consume('fixture') },
    async (url, _dir, _signal, _progress, consume) => { download(); return consume('fixture', { url }) })
  const job = kind === 'media' ? service.downloadMedia(input) : service.clip(input, pair)
  const cancelled = kind === 'media' ? await service.cancelMedia(vaultId, sessionId, opId)
    : (await service.cancelClip(vaultId, sessionId, opId, pair)).cancelled
  resume()
  const outcome = await job.catch(error => error.message)
  expect({ cancelled, outcome, downloads: download.mock.calls.length }).toEqual({
    cancelled: true, outcome: 'DOWNLOAD_CANCELLED', downloads: 0,
  })
  expect(target.acquireMediaSlot).not.toHaveBeenCalled()
  expect(target.importClip).not.toHaveBeenCalled()
  expect(await service.settle()).toEqual([])
})

it('W2.3 · WEB-02 · late cancellation and errors cannot hide a potential commit', async () => {
  const { owner, input } = fixture()
  const { vaultId, sessionId, opId } = input
  const service = createClipping('', () => owner, vi.fn(), async (_url, _dir, _signal, consume) => consume('fixture'))
  owner.importClip.mockImplementationOnce(async () => {
    const result = await service.cancelClip(vaultId, sessionId, opId, pair)
    if (result.cancelled) throw new Error('Interrupted writer')
    return { opId, outcome: 'imported' as const }
  })
  await expect(service.clip(input, pair)).resolves.toEqual({ opId, outcome: 'imported' })
  owner.importClip.mockRejectedValueOnce(new Error('DOWNLOAD_TIMEOUT'))
  await expect(service.clip({ ...input, opId: randomUUID() }, pair)).rejects.toThrow('UNAVAILABLE')
})

it.runIf(process.platform === 'win32')('W2 · WEB-02 · per-URL limits, partial failure, durable results and replay', async () => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const dir = mkdtempSync(join(scratch, 'web02-'))
  const root = join(dir, 'vault')
  const vault = openCoreVault(root, { method: 'copy' })
  try {
    const { vaultId, sessionId } = vault
    const owner = {
      status: async () => vault.snapshot(0),
      getTaxonomy: vi.fn(),
      clipStatus: async (...args: Parameters<typeof vault.clipStatus>) => vault.clipStatus(...args),
      importClip: vault.importClip,
    }
    const png = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#deb887' } }).png().toBuffer()
    const request = vi.fn(async ({ pathname }: URL) => {
      if (pathname === '/timeout') throw new Error('DOWNLOAD_TIMEOUT')
      const data = pathname === '/corrupt' ? Buffer.from('invalid PNG') : png
      return Object.assign(Readable.from([data]), {
        statusCode: pathname === '/404' ? 404 : pathname === '/redirect' ? 302 : 200,
        headers: {
          'content-type': 'image/png',
          ...(pathname === '/redirect' && { location: 'https://10.0.0.1/private' }),
          ...(pathname === '/short' && { 'content-length': String(data.length + 1) }),
          ...(pathname === '/limit' && { 'content-length': '500000001' }),
        },
      }) as unknown as IncomingMessage
    })
    const service = createClipping(dir, () => owner, vi.fn(),
      (link, temp, signal, consume) => withDownload(link, temp, signal, consume, request))
    const item = (link: string) => ({ vaultId, sessionId, opId: randomUUID(), url: link })
    const first = item(url + 'first')
    const saved = await service.clip(first, pair)
    expect(saved.outcome).toBe('imported')
    for (const [link, code] of [
      ['file:///x', 'INVALID_REQUEST'], ['http://localhost/x', 'ADDRESS_DENIED'],
      [url + 'x'.repeat(4096), 'INVALID_REQUEST'], [url + 'redirect', 'ADDRESS_DENIED'],
      [url + '404', 'DOWNLOAD_FAILED'], [url + 'timeout', 'DOWNLOAD_TIMEOUT'],
      [url + 'short', 'DOWNLOAD_FAILED'], [url + 'limit', 'DOWNLOAD_LIMIT'],
    ]) await expect(service.clip(item(link), pair)).rejects.toThrow(code)
    const corrupt = item(url + 'corrupt')
    const failed = await service.clip(corrupt, pair)
    expect(failed.outcome).toBe('failed')
    const duplicate = item(url + 'duplicate')
    const match = await service.clip(duplicate, pair)
    expect(match).toMatchObject({ outcome: 'attention', errorCode: 'DUPLICATE_SHA256' })
    expect(request.mock.calls.map(([u]) => u.pathname)).toEqual([
      '/first', '/redirect', '/404', '/timeout', '/short', '/limit', '/corrupt', '/duplicate',
    ])
    request.mockClear()
    await expect(service.clip(first, pair)).resolves.toEqual(saved)
    await expect(service.clip(corrupt, pair)).resolves.toEqual(failed)
    await expect(service.clip(duplicate, pair)).resolves.toEqual(match)
    expect(request).not.toHaveBeenCalled()
    expect(vault.assetCount()).toBe(1)
    expect(readdirSync(dir)).toEqual(['vault'])
  } finally {
    vault.close()
    expect(dirname(realpathSync.native(dir))).toBe(scratch)
    expect(basename(dir)).toMatch(/^web02-\w{6}$/)
    rmSync(dir, { recursive: true, maxRetries: 5 })
  }
})
