// Synthetic sRGB test plate and six-second motion reference. No external media.
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import sharp from 'sharp'

function scene(frame) {
  const video = frame !== undefined
  const colors = video
    ? ['#192545','#4976af','#f6bab1','#b1a3bd','#797da5','#4b567b','#283956','#151f38']
    : ['#c5644e','#ffad67','#ffdb90','#ec9961','#d56a4b','#9a4140','#512c39','#261e2a']
  let seed = video ? 89 : 52
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const sun = video ? 303 : 665
  let shapes = `<defs><linearGradient id="sky" x2="0" y2="1">
    <stop stop-color="${colors[0]}"/><stop offset=".64" stop-color="${colors[1]}"/>
    <stop offset="1" stop-color="${colors[2]}"/></linearGradient></defs>
    <rect width="960" height="420" fill="url(#sky)"/>
    <circle cx="${sun}" cy="184" r="${video ? 57 : 97}" fill="#ffefd1"/>`
  for (let i = 0; i < 64; i++) {
    const x = rand() * 960, y = rand() * 200
    shapes += video
      ? `<circle cx="${x}" cy="${y}" r="${rand() * 1.5}" fill="#fff1ca"/>`
      : `<ellipse cx="${x}" cy="${y + 46}" rx="${rand() * 115}" ry="${rand() * 3}" fill="#fff0c9" opacity=".16"/>`
  }
  for (let layer = 0; layer < 5; layer++) {
    const ridge = [], trees = []
    let noise = 0
    for (let x = 0; x <= 960; x += 3) {
      noise = noise * .94 + (rand() - .5) * 10
      const y = 253 + layer * 56 - Math.abs(x - sun) * .12 + noise +
        Math.sin(x / 92 + layer * 3.8) * 30 + Math.sin(x / 25 + layer) * 7
      ridge.push(x + ',' + y)
      if (layer > 1 && rand() < .65) {
        const h = (rand() * .7 + .3) * (layer - 1) ** 2 * (5 + Math.abs(x - sun) / 80)
        trees.push(`M${x} ${y - h}l${h / 8} ${h + 5}h-${h / 4}Z`)
      }
    }
    shapes += `<g fill="${colors[layer + 3]}"><polygon points="0,540 ${ridge.join(' ')} 960,540"/>
      <path d="${trees.join(' ')}"/></g>`
  }
  for (let i = 0; i < 6; i++) {
    const t = frame ?? 0
    const x = (video ? 180 + t * 4.6 : 510) - i * 58
    const y = 172 + (i % 2 ? 21 : -13) * Math.sqrt(i) + 17 * Math.cos(i + t * .08)
    const wing = video ? 21 * Math.cos(t * .42 + i) : (i % 3 === 0 ? 22 : 11)
    shapes += `<g transform="translate(${x} ${y}) scale(${1 - i * .1}) rotate(-9)">
      <path d="M-36 ${-wing} Q-17 ${-wing - 5} 0 -3 Q15 ${-wing - 2} 34 ${-wing}
        Q12 ${-wing / 2} 3 5 L-3 5 Q-17 ${-wing / 2} -36 ${-wing}" fill="#161827"/></g>`
  }
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540">${shapes}</svg>`)
}

await mkdir('fixtures', { recursive: true })
await sharp(scene()).png().toFile('fixtures/plate.png')
const encoder = spawn('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe', [
  '-v','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','640x360','-framerate','24','-i','pipe:0',
  '-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=6','-af','volume=0.04',
  '-c:a','aac','-c:v','libx264','-threads','2','-pix_fmt','yuv420p','-g','24','-movflags','+faststart',
  'fixtures/flight.mp4'
], { windowsHide: true, stdio: ['pipe','ignore','inherit'] })
const done = once(encoder, 'close')
for (let frame = 0; frame < 144; frame++) {
  const rgb = await sharp(scene(frame)).resize(640,360).removeAlpha().raw().toBuffer()
  if (!encoder.stdin.write(rgb)) await once(encoder.stdin, 'drain')
}
encoder.stdin.end()
if ((await done)[0] !== 0) throw new Error('Fixture encoder failed')
execFileSync('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe', [
  '-v','error','-show_entries','stream=codec_name,width,height,pix_fmt,r_frame_rate,duration,nb_frames',
  '-of','json','fixtures/flight.mp4'
], { windowsHide: true, stdio: 'inherit' })
