import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import sharp from 'sharp'

const root = resolve(import.meta.dirname, '../..')
const iconDir = join(root, 'design/icons')
const icnsDir = join(iconDir, 'icns-base')
const extIconDir = join(root, 'app/extension/icons')
const DEFAULT_ACCENT = '#8AB4F8'

const fullSvg = (await readFile(join(iconDir, 'crow-template.svg'), 'utf8'))
  .replaceAll('{{ACCENT_HEX}}', DEFAULT_ACCENT)
const smallSvg = (await readFile(join(iconDir, 'crow-small-template.svg'), 'utf8'))
  .replaceAll('{{ACCENT_HEX}}', DEFAULT_ACCENT)
const monoSvg = await readFile(join(iconDir, 'crow-monochrome-template.svg'), 'utf8')

function buildIco(frames) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(frames.length, 4)

  const dirEntries = []
  let offset = 6 + frames.length * 16
  for (const frame of frames) {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 0)
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 1)
    entry.writeUInt8(0, 2) // palette
    entry.writeUInt8(0, 3) // reserved
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // bpp
    entry.writeUInt32LE(frame.data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += frame.data.length
    dirEntries.push(entry)
  }
  return Buffer.concat([header, ...dirEntries, ...frames.map(f => f.data)])
}

async function renderPng(svg, size, baseSize) {
  const density = Math.max(72, Math.min(288, Math.ceil((72 * size) / baseSize)))
  return sharp(Buffer.from(svg, 'utf8'), { density })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

await mkdir(icnsDir, { recursive: true })
await mkdir(extIconDir, { recursive: true })

const rendered = new Map()
for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
  const isSmall = size <= 32
  const svg = (isSmall ? smallSvg : fullSvg).replace('viewBox="0 0 1024 1024"', 'viewBox="84 84 856 856"')
  const buf = await renderPng(svg, size, isSmall ? 32 : 1024)
  rendered.set(size, buf)
  await writeFile(join(iconDir, `icon-${size}.png`), buf)
}

// Multi-layer Windows .ico (16, 24, 32 optical small; 48, 64, 128, 256 optical full)
const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const icoBuffer = buildIco(icoSizes.map(size => ({ size, data: rendered.get(size) })))
await writeFile(join(iconDir, 'photo-crow.ico'), icoBuffer)

// macOS menu bar monochrome template PNGs
await writeFile(join(iconDir, 'icon-mac-template.png'), await renderPng(monoSvg, 32, 32))
await writeFile(join(iconDir, 'icon-mac-template@2x.png'), await renderPng(monoSvg, 64, 32))

// macOS .icns base iconset PNGs
const icnsMap = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
]
for (const [name, size] of icnsMap) {
  await writeFile(join(icnsDir, name), await renderPng(size <= 32 ? smallSvg : fullSvg, size, size <= 32 ? 32 : 1024))
}

// Chrome MV3 extension icons
for (const size of [16, 32, 48, 128]) {
  await writeFile(join(extIconDir, `icon-${size}.png`), rendered.get(size))
}

console.log(`Generated icons: ${rendered.size} PNGs, photo-crow.ico (${icoBuffer.length} B), 2 macOS templates, 10 icns-base PNGs, 4 extension PNGs.`)
