import { describe, expect, it } from 'vitest'
import {
  canOpenExternal, candidateExtension, mediaCapabilities, mediaFormat, proxyStatus, type ProxyKey,
} from './media-capabilities'

const mp4 = { mediaKind: 'video', mimeType: 'video/mp4', ext: 'mp4', relPath: '2026/12/file.mp4' } as const

describe('F2 · format capabilities and independent playback evidence', () => {
  it.each([
    ['jpg', 'image/jpeg', true], ['png', 'image/png', true], ['avif', 'image/avif', true],
    ['webp', 'image/webp', true], ['gif', 'image/gif', true], ['tiff', 'image/tiff', false],
    ['svg', 'image/svg+xml', false],
  ] as const)('F2.1/2 %s has raster preview, independently of direct viewing', (ext, mimeType, original) => {
    const item = { mediaKind: 'image', mimeType, ext, relPath: 'a.mp4' } as const
    expect(mediaCapabilities(item)).toMatchObject({ thumbnail: true, original, proxy: 'not-applicable', external: false })
    expect(!!mediaFormat('animation', mimeType, ext)).toBe(ext === 'webp' || ext === 'gif')
    expect(mediaFormat('video', mimeType, ext)).toBeUndefined()
    expect(mediaFormat('image', mimeType, 'mov')).toBeUndefined()
  })

  it('F2.1 separates aliases, canonical formats and OS handler selection', () => {
    for (const ext of ['JFIF', 'jpeg', 'TIF']) expect(candidateExtension(ext)).toBe(true)
    for (const ext of ['exe', '__proto__', 'constructor', 'jpg.exe']) expect(candidateExtension(ext)).toBe(false)
    expect(mediaFormat('image', 'image/jpeg', 'jfif')).toBeUndefined()
    expect(mediaCapabilities({ ...mp4, ext: 'mov' })).toMatchObject({
      thumbnail: false, original: false, external: false, proxy: 'not-applicable',
    })
    expect(canOpenExternal('video/quicktime', '.MP4')).toBe(true)
    expect(canOpenExternal('video/quicktime', '.mp4.exe')).toBe(false)
    expect(canOpenExternal('image/png', '.mov')).toBe(false)
    expect(canOpenExternal('text/html', '.webm')).toBe(false)
    expect(canOpenExternal('video/webm', '.png')).toBe(false)
  })

  it.each([
    ['mp4', 'video/mp4', 'h264-420-8-aac', 'baseline'],
    ['webm', 'video/webm', 'vp8-opus', 'baseline'],
    ['webm', 'video/webm', 'vp9-opus', 'baseline'],
    ['mov', 'video/quicktime', 'prores', 'fallback'],
    ['mp4', 'video/mp4', 'hevc', 'fallback'],
    ['mp4', 'video/mp4', 'h264-10bit', 'fallback'],
    ['mp4', 'video/mp4', 'h264-444', 'fallback'],
    ['webm', 'video/webm', 'h264-420-8-aac', 'runtime'],
    ['mp4', 'video/mp4', '__proto__', 'runtime'],
  ])('F2.1/3 %s %s %s is only a hint until the first frame', (ext, mimeType, codec, playback) => {
    const item = { ...mp4, ext, mimeType }
    expect(mediaCapabilities(item, codec)).toEqual({
      thumbnail: false, original: true, proxy: 'disabled', external: true, playback,
    })
    expect(mediaCapabilities(item).playback).toBe('runtime')
  })

  it('F2.2 requires separate proxy evidence for this session, revision, generation and recipe', () => {
    const key: ProxyKey = { vaultId: 'v', sessionId: 's', assetId: 'a', contentRev: 1, generation: 2, algorithmVersion: 'v1' }
    const ready = { ...key, state: 'ready' as const }
    expect(proxyStatus(false, key, ready)).toBe('not-applicable')
    expect(proxyStatus(true)).toBe('disabled')
    expect(proxyStatus(true, key)).toBe('absent')
    for (const state of ['building', 'ready', 'failed', 'absent'] as const) {
      expect(proxyStatus(true, key, { ...key, state })).toBe(state)
    }
    for (const field of Object.keys(key)) {
      expect(proxyStatus(true, key, { ...ready, [field]: 'stale' })).toBe('absent')
    }
  })
})
