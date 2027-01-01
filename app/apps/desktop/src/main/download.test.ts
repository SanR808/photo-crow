import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { clipFingerprint, detectMagicExtension, externalUrl, isTumblrMediaCandidate, publicAddress, validateClip, withDownload } from './download'
import { createClipping } from './clipping'
import type { VaultSnapshot } from '@photo-crow/shared-types'

const url = 'https://example.org/crow.html?private=ignore'
const response = (headers: Record<string,string> = {}, chunks = ['abc', 'def']) =>
  Object.assign(Readable.from(chunks.map(s => Buffer.from(s))), {
    statusCode: headers.location ? 302 : 200, headers: { 'content-type': 'image/png', ...headers },
  }) as unknown as IncomingMessage

it('WEB-02 · both inputs reject local, reserved, credentialed and non-web URLs', () => {
  for (const host of ['127.1','0x7f000001','2130706433','[::1]','[::ffff:7f00:1]','192.168.0.2',
    '169.254.169.254','10.1.0.3','100.64.0.1','router.local.','user@example.org','[2001:db8::a]']) {
    expect(() => externalUrl('http://' + host)).toThrow()
  }
  expect(() => externalUrl('file:///test')).toThrow()
  expect(publicAddress('2606:4700:4700::1111')).toBe(true)
  expect(publicAddress('172.18.0.1')).toBe(false)
})

it('WEB-02 · fingerprint excludes delivery session and normalizes taxonomy', () => {
  const tagIds = [randomUUID(), randomUUID()]
  const raw = { url, opId: randomUUID(), vaultId: randomUUID(), sessionId: randomUUID(), tagIds }
  const id = clipFingerprint(validateClip(raw))
  expect(clipFingerprint(validateClip({ ...raw, sessionId: randomUUID(), tagIds: [...tagIds].reverse() }))).toBe(id)
  expect(clipFingerprint(validateClip({ ...raw, url: url + '2' }))).not.toBe(id)
  expect(() => validateClip({ ...raw, folderIds: ['invalid'] })).toThrow()
})

it('WEB-02 · shared downloader rejects redirect to local host or weaker transport before connecting', async () => {
  for (const location of ['https://[::1]/image', 'http://example.org/image', '//127.1/']) {
    const request = vi.fn(async () => response({ location }))
    await expect(withDownload(url, tmpdir(), new AbortController().signal, vi.fn(), request)).rejects.toThrow('ADDRESS_DENIED')
    expect(request).toHaveBeenCalledTimes(1)
  }
})

it('ERR-058 · literal or incomplete percent escapes preserve the name and still use verified MIME', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crow-percent-'))
  try {
    for (const [segment, name] of [
      ['art_100%_final.png', 'art_100%_final.png'], ['sketch%2.jpg', 'sketch%2.png'],
      ['%D0%9A%D0%BE%D1%82.png', 'Кот.png'], ['..%2Fsafe.exe', 'safe.png'],
    ]) {
      const result = await withDownload('https://example.org/' + segment + '?ignore=secret', dir,
        new AbortController().signal, async path => basename(path), async () => response())
      expect(result).toBe(name)
      expect(await readdir(dir)).toEqual([])
    }
  } finally { await rmdir(dir) }
})

it('ERR-056 · a failure after dispatch cannot be reported as a definitive rejection', async () => {
  const input = { url, vaultId:randomUUID(), sessionId:randomUUID(), opId:randomUUID() }
  const owner = {
    status: async () => ({ ...input, readOnly:false }) as unknown as VaultSnapshot,
    getTaxonomy: vi.fn(),
    clipStatus: async (opId:string) => ({ opId, outcome:'unknown' as const }),
    importClip: async () => { throw new Error('VAULT_CHANGED') },
  }
  const service = createClipping(tmpdir(), () => owner, () => {},
    async (_url, _dir, _signal, consume) => consume('fixture'))
  await expect(service.clip({ ...input, sessionId:randomUUID() }, 'pair')).rejects.toThrow('VAULT_CHANGED')
  await expect(service.clip(input, 'pair')).rejects.toThrow('UNAVAILABLE')
})

it('WEB-02 · streamed byte budget, bad MIME, cancellation and cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crow-quota-'))
  const signal = new AbortController().signal
  const consume = vi.fn(async (path: string) => [basename(path), await readFile(path, 'utf8')])
  try {
    await expect(withDownload(url, dir, signal, consume, async () => response(), 5)).rejects.toThrow('DOWNLOAD_LIMIT')
    await expect(withDownload(url, dir, signal, consume, async () => response({'content-type':'text/html'}))).rejects.toThrow('DOWNLOAD_FAILED')
    await expect(withDownload(url, dir, AbortSignal.abort(), consume, async () => response())).rejects.toThrow()
    expect(consume).not.toHaveBeenCalled()
    expect(await withDownload(url, dir, signal, consume, async () => response(), 6)).toEqual(['crow.png', 'abcdef'])
    expect(await readdir(dir)).toEqual([])
  } finally { await rmdir(dir) }
})

it('Tumblr CDN .pnj / .gifv detects real image/video format from magic bytes and rejects bogus payloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crow-tumblr-'))
  const signal = new AbortController().signal
  const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20])
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')
  const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00])
  expect(isTumblrMediaCandidate(new URL('https://64.media.tumblr.com/abc/s1280x1920/art.pnj'))).toBe(true)
  expect(isTumblrMediaCandidate(new URL('https://64.media.tumblr.com/abc/clip.gifv'))).toBe(true)
  expect(isTumblrMediaCandidate(new URL('https://example.org/art.pnj'))).toBe(false)
  expect(detectMagicExtension(Buffer.from('<html>error</html>'))).toBeUndefined()

  const rawResponse = (contentType: string, payload: Buffer) =>
    Object.assign(Readable.from([payload]), {
      statusCode: 200,
      headers: contentType ? { 'content-type': contentType } : {},
    }) as unknown as IncomingMessage

  try {
    for (const [remote, contentType, payload, expectedName] of [
      ['https://64.media.tumblr.com/hash/s1280x1920/sample.pnj', 'application/octet-stream', webp, 'sample.webp'],
      ['https://64.media.tumblr.com/hash/s1280x1920/photo.pnj', 'image/pnj', jpeg, 'photo.jpg'],
      ['https://64.media.tumblr.com/hash/s1280x1920/icon.pnj', '', png, 'icon.png'],
      ['https://64.media.tumblr.com/hash/s1280x1920/anim.pnj', 'image/jpeg', gif, 'anim.gif'],
      ['https://64.media.tumblr.com/hash/loop.gifv', 'application/octet-stream', mp4, 'loop.mp4'],
    ] as const) {
      const saved = await withDownload(
        remote,
        dir,
        signal,
        async path => [basename(path), await readFile(path)] as const,
        async () => rawResponse(contentType, payload),
      )
      expect(saved[0]).toBe(expectedName)
      expect(saved[1].equals(payload)).toBe(true)
      expect(await readdir(dir)).toEqual([])
    }
    // Non-media payload on .pnj must fail and clean up.
    await expect(
      withDownload(
        'https://64.media.tumblr.com/hash/broken.pnj',
        dir,
        signal,
        vi.fn(),
        async () => rawResponse('application/octet-stream', Buffer.from('not-an-image')),
      ),
    ).rejects.toThrow('DOWNLOAD_FAILED')
    expect(await readdir(dir)).toEqual([])
    // Non-Tumblr .pnj with unknown MIME must still fail.
    await expect(
      withDownload(
        'https://example.org/hash/sample.pnj',
        dir,
        signal,
        vi.fn(),
        async () => rawResponse('application/octet-stream', webp),
      ),
    ).rejects.toThrow('DOWNLOAD_FAILED')
  } finally { await rmdir(dir) }
})
