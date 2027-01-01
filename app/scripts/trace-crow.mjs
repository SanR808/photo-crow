// Run from app with node scripts/trace-crow.mjs && node scripts/generate-icons.mjs.
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'

const design = resolve(import.meta.dirname, '../../design')
const { data, info } = await sharp(resolve(design, 'crow_squircle_icon_straight_beak_1797725486863.jpg'))
  .greyscale().blur(0.8).raw().toBuffer({ resolveWithObject: true })
if (info.width !== 1024 || info.height !== 1024) throw Error('Expected the original 1024px artwork')

// Follow the outside of the thresholded component clockwise, keeping the
// foreground on the right. Start on a scanline through its left edge.
function contour(x, y, threshold) {
  const inside = (x, y) => data[y * 1024 + x] >= threshold
  if (!inside(x, y)) throw Error('Seed outside mask')
  while (inside(x - 1, y)) x--
  const start = [x, y]
  let dx = 0, dy = -1
  const points = []
  do {
    points.push([x, y])
    x += dx
    y += dy
    const ahead = side => inside(Math.floor(x + (dx - side * dy) / 2), Math.floor(y + (dy + side * dx) / 2))
    if (!ahead(1)) [dx, dy] = [-dy, dx]
    else if (ahead(-1)) [dx, dy] = [dy, -dx]
    if (points.length > 10000) throw Error('Open contour')
  } while (x !== start[0] || y !== start[1])
  return points
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
const pair = p => p.map(v => Math.round(v * 10) / 10).join(' ')

// Fit a cubic perpendicular to the chord by least squares. Recursively
// split where the mask deviates most from the fitted curve.
function fit(points, tolerance) {
  const a = points[0], b = points.at(-1)
  if (points.length < 5) return 'L' + pair(b)
  const dx = b[0] - a[0], dy = b[1] - a[1], len = dist(a, b)
  let uu = 0, uv = 0, vv = 0, uh = 0, vh = 0
  const samples = points.map(([x, y]) => {
    const t = ((x - a[0]) * dx + (y - a[1]) * dy) / len ** 2
    const h = ((y - a[1]) * dx - (x - a[0]) * dy) / len
    const u = 3 * t * (1 - t) ** 2, v = 3 * t ** 2 * (1 - t)
    uu += u * u
    uv += u * v
    vv += v * v
    uh += u * h
    vh += v * h
    return { u, v, h }
  })
  const det = uu * vv - uv * uv
  if (det < 1e-8) return 'L' + pair(b)
  const c = (uh * vv - vh * uv) / det, d = (vh * uu - uh * uv) / det
  const errors = samples.map(({ u, v, h }) => Math.abs(h - c * u - d * v))
  const max = Math.max(...errors)
  const control = (t, h) => pair([a[0] + dx * t - dy * h / len, a[1] + dy * t + dx * h / len])
  if (max <= tolerance) return 'C' + control(1/3, c) + ' ' + control(2/3, d) + ' ' + pair(b)
  const cut = errors.indexOf(max)
  return fit(points.slice(0, cut + 1), tolerance) + fit(points.slice(cut), tolerance)
}

// Landmarks keep sharp feather tips intact. Snap each to its actual mask.
function trace(points, landmarks, tolerance = 0.9) {
  const indices = landmarks.map(p => {
    const distances = points.map(q => dist(p, q))
    const min = Math.min(...distances)
    if (min > 6) throw Error('Missing landmark ' + p + ' (' + min + ')')
    return distances.indexOf(min)
  })
  let d = 'M' + pair(points[indices[0]])
  for (let i = 1; i < indices.length; i++) {
    const lo = indices[i - 1], hi = indices[i]
    const segment = hi > lo ? points.slice(lo, hi + 1) : points.slice(lo).concat(points.slice(0, hi + 1))
    const smooth = segment.map((p, j) => {
      const r = Math.min(j, segment.length - 1 - j, 5)
      const window = segment.slice(j - r, j + r + 1)
      return p.map((_, k) => window.reduce((sum, q) => sum + q[k], 0) / window.length)
    })
    d += fit(smooth, tolerance)
  }
  return d
}

const shell = trace(contour(104, 500, 31), [[100,300],[154,154],[300,100],[700,100],[870,154],[924,300],
  [924,700],[870,870],[700,924],[300,924],[154,870],[100,700],[100,300]], 1.25) + 'Z'
const head = trace(contour(400, 360, 188), [[250,409],[500,235],[659,303],[585,411],
  [363,540],[429,524],[337,714],[252,741],[219,680],[271,425],[299,380],[250,409]]) + 'Z'
const neck = trace(contour(460, 520, 77), [[586,411],[574,493],[481,635],[337,714]]) + 'L320 500L560 380Z'
// At the top of the dark throat the contrast drops to zero. Continue the
// contour under the neck shadow, so the two fills overlap without a seam.
const throat = trace(contour(540, 565, 36), [[582,530],[597,563],[481,635]], 2) + 'L455 490L574 492Z'
const upper = trace(contour(700, 380, 164), [[612,406],[672,323],[866,422],[612,406]], 1.3) + 'Z'
const gloss = trace(contour(700, 337, 243), [[660,337],[673,324],[858,414],[660,337]], 1.5) + 'Z'
const lower = trace(contour(700, 429, 60), [[597,477],[607,418],[843,422],[597,477]]) + 'Z'
const svg = (size, content) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="${size}" height="${size}">
${content}
</svg>
`
const path = (name, d, fill, attrs = '') => `  <path id="${name}" d="${d}" fill="${fill}"${attrs}/>`
const gradient = (id, a, b) => `  <linearGradient id="${id}" x2="0" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`
const save = (suffix, body) => writeFile(resolve(design, 'icons/crow' + suffix + '-template.svg'), body)
await save('', svg(1024, [
  gradient('bg', '#2F3037', '#09090C'),
  gradient('light', '#FFFFFF', '#CED0D9'),
  gradient('grey', '#636772', '#B3B6BF'),
  gradient('shade', '#1B1C22', '#383941'),
  '  <linearGradient id="bill" x1=".9" y1=".4" x2=".1" y2="1"><stop stop-color="#F7F7FA"/><stop offset="1" stop-color="#C4C8D5"/></linearGradient>',
  gradient('jaw', '#828591', '#42444E'),
  path('shell', shell, 'url(#bg)', ' stroke="{{ACCENT_HEX}}" stroke-opacity=".45" stroke-width="7"'),
  path('throat', throat, 'url(#shade)'),
  path('neck', neck, 'url(#grey)'),
  path('head', head, 'url(#light)'),
  path('upper', upper, 'url(#bill)'),
  path('gloss', gloss, '#FFFFFF'),
  path('lower', lower, 'url(#jaw)'),
].join('\n')))
await save('-small', svg(32, [
  path('shell', shell, '#15161A', ' stroke="{{ACCENT_HEX}}" stroke-width="30"'),
  path('neck', neck, '#989DAA'),
  path('head', head, '#F7F8FF'),
  path('upper', upper, '#FFFFFF', ' transform="translate(16 -6)"'),
  path('lower', lower, '#A4A8B3', ' transform="translate(16 8)"'),
].join('\n')))
await save('-monochrome', svg(32, [
  path('neck', neck, '#000'),
  path('head', head, '#000'),
  path('upper', upper, '#000', ' transform="translate(16 -6)"'),
  path('lower', lower, '#000', ' transform="translate(16 8)"'),
].join('\n')))
