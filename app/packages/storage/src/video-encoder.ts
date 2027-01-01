import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

// Unix packages embed the digest of their staged encoder during the Vite build.
declare const __PHOTO_CROW_ENCODER_SHA256__: string
// Never search PATH, the current working directory or a user-supplied Vault.
const encoderHash = process.platform === 'win32'
  ? 'c8abc49e7be62dde8e12972af373959e0076a7b8dc8040eb45978e0608f8781e'
  : typeof __PHOTO_CROW_ENCODER_SHA256__ === 'string' ? __PHOTO_CROW_ENCODER_SHA256__ : undefined

export async function fileDigest(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const digest = createHash('sha256')
  for await (const bytes of createReadStream(path, { signal })) digest.update(bytes)
  signal.throwIfAborted()
  return digest.digest('hex')
}

export async function encodeVideo(
  executable: string | undefined, input: string, webm: boolean, output: string, signal: AbortSignal,
  report: (percent: number, bytes: number) => void,
) {
  if (!executable || !isAbsolute(executable) || realpathSync.native(executable) !== executable) throw Error('encoder')
  const binary = lstatSync(executable, { bigint: true })
  if (!binary.isFile() || await fileDigest(executable, signal) !== encoderHash) throw Error('encoder')
  const current = lstatSync(executable, { bigint: true })
  if (current.dev !== binary.dev || current.ino !== binary.ino || current.ctimeNs !== binary.ctimeNs) throw Error('encoder')
  signal.throwIfAborted()
  const args = [
    '-nostdin', '-hide_banner', '-nostats', '-n', '-xerror', '-progress', 'pipe:1',
    '-protocol_whitelist', 'file', '-threads', '2', '-filter_threads', '1',
    ...(webm ? ['-f', 'matroska'] : ['-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0']),
    '-i', input, '-map', '0:V:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2",
    '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ac', '2', '-b:a', '160k', '-movflags', '+faststart', '-f', 'mp4', output,
  ]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const stop = () => { child.kill() }
    signal.addEventListener('abort', stop, { once: true })
    let duration = 0, bytes = 0, metadata = '', progress = '', failed = false
    child.on('error', () => { failed = true })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      metadata = (metadata + chunk).slice(-8192)
      const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(metadata)
      if (m && !duration) duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    })
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (progress + chunk).split(/\r?\n/)
      progress = lines.pop()!.slice(-512)
      for (const line of lines) {
        const [key, text] = line.split('=')
        if (!/^\d+$/.test(text)) continue
        if (key === 'total_size') bytes = Number(text)
        if (key === 'out_time_ms' && !signal.aborted) {
          // FFmpeg's progress protocol expresses out_time_ms in microseconds.
          report(duration ? Math.min(95, 5 + Math.floor(90 * Number(text) / 1e6 / duration)) : 5, bytes)
        }
      }
    })
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else if (failed || /Unknown encoder|Encoder .* not found/i.test(metadata)) reject(Error('encoder'))
      else if (code !== 0) reject(Error('encode'))
      else resolve()
    })
  })
}
