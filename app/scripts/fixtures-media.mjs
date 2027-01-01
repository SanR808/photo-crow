// Synthetic inputs and independent ffprobe checks. I1 uses the same pinned FFmpeg for playback proxies.
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'

const root = realpathSync.native(process.argv[2])
if (!root.startsWith(realpathSync.native(resolve('.scratch')) + '\\')) {
  throw new Error('A fresh local fixture directory under app/.scratch is required')
}
const ffmpeg = resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
const ffprobe = resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe')
const fixtures = [
  ['h264.mp4', 'libx264', 'aac', 'yuv420p', 'h264'],
  ['vp8.webm', 'libvpx', 'libopus', 'yuv420p', 'vp8'],
  ['vp9.webm', 'libvpx-vp9', 'libopus', 'yuv420p', 'vp9'],
  ['prores.mov', 'prores_ks', null, 'yuv422p10le', 'prores'],
]
for (const [name, encoder, audio, pixelFormat, codec] of fixtures) {
  const file = join(root, name)
  execFileSync(ffmpeg, [
    '-v', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=4',
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-af', 'volume=0.04', '-c:a', audio] : ['-an']),
    '-threads', '2', '-c:v', encoder, '-pix_fmt', pixelFormat, '-g', '24',
    ...(codec === 'vp9' ? ['-deadline', 'realtime', '-cpu-used', '5'] : []),
    file,
  ], { windowsHide: true })
  const { streams } = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error', '-show_entries', 'stream=codec_name,codec_type,pix_fmt,width,height,r_frame_rate',
    '-of', 'json', file,
  ], { windowsHide: true, encoding: 'utf8' }))
  const video = streams.find(s => s.codec_type === 'video')
  const sound = streams.find(s => s.codec_type === 'audio')
  if (video?.codec_name !== codec || video.pix_fmt !== pixelFormat ||
      (audio && sound?.codec_name !== (audio === 'aac' ? 'aac' : 'opus'))) {
    throw new Error('Unexpected fixture encoding ' + name)
  }
  console.log(JSON.stringify({ name, streams }))
}
