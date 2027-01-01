import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ClipStatus, MediaProgress } from '@photo-crow/shared-types'
import { videoContainer } from '../../../../packages/storage/src/media-probe'
import { MAX_REMOTE_BYTES, requestMedia } from './download'
import { openMedia } from './media-source'
import { executeMediaTool } from './media-tool'

export type MediaDownload = (
  raw: string, temp: string, signal: AbortSignal, progress: MediaProgress,
  consume: (path: string, source: { url: string; pageUrl?: string }) => Promise<ClipStatus>,
) => Promise<ClipStatus>

function run(file: string, dir: string, endpoint: string, output: string, signal: AbortSignal) {
  const args = [
    '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '--no-progress',
    '--max-filesize', String(MAX_REMOTE_BYTES), '--retries', '0', '--socket-timeout', '15',
    '--ffmpeg-location', join(dir, 'empty'), '--fixup', 'never', '--no-simulate',
    '--proxy', new URL(endpoint).origin, '--load-info-json', join(dir, 'media.json'),
    '--output', output, '--', endpoint,
  ]
  return executeMediaTool(file, args, dir, signal)
}

// The tool never receives an external URL, HTML, redirect, response headers
// or a site-supplied info dictionary. Its proxy serves exactly one local GET.
export function createMediaDownload(
  tool: { verified(): Promise<string> }, request = requestMedia,
): MediaDownload {
  return async (raw, temp, signal, progress, consume) => {
    const file = await tool.verified()
    signal.throwIfAborted()
    const dir = await mkdtemp(join(await realpath(temp), 'crow-media-'))
    try {
      const { response, source, ext, mime, size } = await openMedia(raw, signal, request)
      const token = '/' + randomUUID() + '.' + ext
      const output = join(dir, 'media.' + ext)
      const hash = createHash('sha256')
      const controller = new AbortController()
      const live = AbortSignal.any([signal, controller.signal])
      let transfer: Promise<void> | undefined
      let failure: Error | undefined
      let endpoint = ''
      progress.total = size || undefined
      const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, (req, res) => {
        if (transfer || req.method !== 'GET' || req.headers.origin || req.headers.range ||
            req.headers.host !== new URL(endpoint).host || (req.url !== token && req.url !== endpoint)) {
          res.writeHead(403).end()
          return
        }
        res.writeHead(200, { 'Content-Type': mime, Connection: 'close', ...(size ? { 'Content-Length': size } : {}) })
        const meter = new Transform({
          transform(chunk, _encoding, done) {
            progress.bytes += chunk.length
            if (progress.bytes > MAX_REMOTE_BYTES || (size && progress.bytes > size)) {
              failure = new Error('DOWNLOAD_LIMIT')
              return done(failure)
            }
            hash.update(chunk)
            done(null, chunk)
          },
        })
        transfer = pipeline(response, meter, res, { signal: live }).catch(() => {
          failure ??= new Error('DOWNLOAD_FAILED')
          controller.abort()
        })
      })
      server.on('connect', (_req, socket) => socket.destroy())
      server.maxConnections = 4
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('TOOL_FAILED')
        endpoint = 'http://127.0.0.1:' + address.port + token
        await mkdir(join(dir, 'empty'))
        // A single HTTP format bypasses site extractors, manifests and postprocessors.
        await writeFile(join(dir, 'media.json'), JSON.stringify({
          id: 'media', title: 'media', url: endpoint, ext, protocol: 'http',
          extractor: 'generic', extractor_key: 'Generic', webpage_url: endpoint,
        }), { flag: 'wx', mode: 0o600 })
        if (await tool.verified() !== file) throw new Error('TOOL_BUSY')
        await run(file, dir, endpoint, output, live).catch(error => { throw failure ?? error })
        if (!transfer) throw new Error('TOOL_FAILED')
        await transfer
        if (failure) throw failure
        const stat = await lstat(output)
        if (!stat.isFile() || stat.nlink !== 1 || !progress.bytes || stat.size !== progress.bytes ||
            (size && stat.size !== size)) throw new Error('DOWNLOAD_FAILED')
        const actual = createHash('sha256')
        let head = Buffer.alloc(0)
        for await (const chunk of createReadStream(output, { signal })) {
          actual.update(chunk)
          if (head.length < 12) head = Buffer.concat([head, chunk.subarray(0, 12)])
        }
        // Reject disguised static images before dispatch. Storage validates the full track.
        const container = videoContainer(head)
        const valid = ext === 'gif' ? /^GIF8[79]a/.test(head.toString('latin1'))
          : ext === 'webm' ? container === 'webm'
          : container === 'mp4' || container === 'mov'
        if (!valid) throw new Error('DOWNLOAD_FAILED')
        if (!hash.digest().equals(actual.digest())) throw new Error('DOWNLOAD_FAILED')
      } finally {
        controller.abort()
        response.destroy()
        server.close()
        server.closeAllConnections()
        await transfer
      }
      signal.throwIfAborted()
      return await consume(output, source)
    } finally {
      if (await realpath(dir) === dir) await rm(dir, { recursive: true, maxRetries: 5 })
    }
  }
}
