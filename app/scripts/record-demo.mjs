import { _electron } from 'playwright'
import sharp from 'sharp'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '..')
const kit = resolve(root, '../docs/release-kit')
const scratch = join(root, '.scratch')
mkdirSync(scratch, { recursive: true })
assert.equal(realpathSync.native(scratch), scratch)
const dir = realpathSync.native(mkdtempSync(join(scratch, 'demo-')))
const profile = join(dir, 'profile')
const fps = 12
const targetWidth = 1600
const targetHeight = 900
const mp4Width = 1280
const mp4Height = 720
const scaleX = mp4Width / targetWidth
const scaleY = mp4Height / targetHeight

// Seeded paper-cut landscapes. No external images, fonts or library paths.
async function landscape(i) {
  const colors = [
    '34244e fe8571 ffe0a2 231937', '123452 62ddcf ffedbc 071f37',
    '673268 ffb086 fff4c9 391c49', '272768 899bfd f9d5ff 191632',
    'ae443e ffc875 fff5cb 381c32', '143b45 8bbfa1 ffd488 0e262c',
    '381f50 f6678c ffd092 241536', '073567 53b6da f0ffef 072240',
  ]
  const [sky, haze, light, ink] = colors[i % colors.length].split(' ').map(c => '#' + c)
  let seed = 73 + i * 391
  const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647
  const x = 250 + rand() * 500, y = 210 + rand() * 165, r = 88 + rand() * 86
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="840">
    <defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="${sky}"/><stop offset=".64" stop-color="${haze}"/><stop offset="1" stop-color="${ink}"/></linearGradient></defs>
    <rect width="1000" height="840" fill="url(#s)"/>
    <g fill="${light}"><circle cx="${x}" cy="${y}" r="${r}"/>
    <circle cx="${x}" cy="${y}" r="${r + 25}" stroke="${light}" fill="none" opacity=".6"/>`
  for (let j = 0; j < 90; j++) svg += `<circle cx="${rand() * 1000}" cy="${rand() * 340}" r="${rand() * 2}"/>`
  svg += '</g>'
  for (let k = 0; k < 5; k++) {
    const base = k < 3 ? 565 : 850
    let line = 'M0 ' + base
    for (let j = 0; j <= 40; j++) {
      const d = Math.abs(j * 25 - x) / 700
      const height = k < 3 ? 455 + k * 48 - d * (100 + rand() * 145) - 55 * Math.sin(j * .38 + i + k * 3) :
        790 + (k - 3) * 100 - d * (350 + rand() * 100)
      line += ' L' + j * 25 + ' ' + height
    }
    svg += `<path d="${line} L1000 ${base}Z" fill="${ink}" opacity="${[.27, .48, .86, .81, 1][k]}"/>`
    if (k === 2) for (let j = 0; j < 125; j++) {
      const w = rand() * 100
      svg += `<rect x="${x - w / 2 + (rand() - .5) * 240}" y="${566 + rand() * 207}" width="${w}" height="${rand() * 4}" fill="${light}" opacity=".5"/>`
    }
  }
  const path = join(dir, ['Solstice', 'Lagoon', 'Ember', 'Blue hour', 'Saffron', 'Fjord', 'Bloom', 'Glacier'][i % 8] + ' 0' + (1 + Math.floor(i / 8)) + '.png')
  await sharp(Buffer.from(svg + '</svg>')).png().toFile(path)
  return path
}

async function assertCleanEnglishLayout(page, stageLabel) {
  const report = await page.evaluate(() => {
    const version = document.querySelector('.version-badge')?.textContent?.trim() ?? ''
    const titlebarVault = document.querySelector('.titlebar-vault')?.textContent?.trim() ?? ''
    const vaultOption = document.querySelector('[data-testid="vault-switcher"]')?.selectedOptions?.[0]?.textContent?.trim() ?? ''
    const hasCyrillic = /[А-Яа-яЁё]/.test(document.body.innerText)
    const cyrillicMatches = (document.body.innerText.match(/[А-Яа-яЁё]+/g) ?? []).slice(0, 10)
    const scrollWidth = document.documentElement.scrollWidth
    const innerWidth = window.innerWidth
    const header = document.querySelector('.app-header')
    const headerRect = header?.getBoundingClientRect()
    const headerChildren = Array.from(document.querySelectorAll('.app-header .header-actions > *, .app-header .vault-controls > *, .app-header .undo-group > *, .app-header .search-form'))
      .filter(el => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      .map(el => {
        const r = el.getBoundingClientRect()
        return { text: (el.textContent ?? '').trim().slice(0, 24), top: r.top, bottom: r.bottom, right: r.right, height: r.height }
      })
    const headerTops = headerChildren.map(c => Math.round(c.top + c.height / 2))
    const headerMaxRight = headerChildren.reduce((m, c) => Math.max(m, c.right), 0)
    const headerCenterSpread = headerTops.length ? Math.max(...headerTops) - Math.min(...headerTops) : 0
    const filterTop = document.querySelector('.filter-bar-top')
    const filterTopRect = filterTop?.getBoundingClientRect()
    const filterControls = document.querySelector('.filter-controls')
    const filterControlsRect = filterControls?.getBoundingClientRect()
    const filterItems = Array.from(document.querySelectorAll('.filter-bar-top .filter-controls > *'))
      .filter(el => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      .map(el => {
        const r = el.getBoundingClientRect()
        return { top: r.top, height: r.height, right: r.right }
      })
    const filterCenterSpread = filterItems.length
      ? Math.max(...filterItems.map(c => c.top + c.height / 2)) - Math.min(...filterItems.map(c => c.top + c.height / 2))
      : 0
    return {
      version,
      titlebarVault,
      vaultOption,
      hasCyrillic,
      cyrillicMatches,
      scrollWidth,
      innerWidth,
      headerHeight: headerRect ? Math.round(headerRect.height) : 0,
      headerMaxRight: Math.round(headerMaxRight),
      headerCenterSpread: Math.round(headerCenterSpread),
      filterTopHeight: filterTopRect ? Math.round(filterTopRect.height) : 0,
      filterControlsRight: filterControlsRect ? Math.round(filterControlsRect.right) : 0,
      filterCenterSpread: Math.round(filterCenterSpread),
    }
  })

  console.log(`[layout:${stageLabel}]`, JSON.stringify(report))
  assert.equal(report.version, 'v1.0.1', `${stageLabel}: expected version badge v1.0.1`)
  assert.ok(
    report.titlebarVault.includes('Main Library') || report.vaultOption.includes('Main Library'),
    `${stageLabel}: expected Main Library vault name`,
  )
  assert.equal(report.hasCyrillic, false, `${stageLabel}: unexpected Cyrillic text: ${report.cyrillicMatches.join(', ')}`)
  assert.ok(report.scrollWidth <= report.innerWidth, `${stageLabel}: horizontal overflow ${report.scrollWidth} > ${report.innerWidth}`)
  assert.ok(report.headerHeight <= 58, `${stageLabel}: app-header wrapped (height ${report.headerHeight})`)
  assert.ok(report.headerMaxRight <= report.innerWidth, `${stageLabel}: app-header clipped (${report.headerMaxRight} > ${report.innerWidth})`)
  assert.ok(report.headerCenterSpread <= 12, `${stageLabel}: app-header children not single-row (spread ${report.headerCenterSpread})`)
  assert.ok(report.filterTopHeight <= 46, `${stageLabel}: filter-bar-top wrapped (height ${report.filterTopHeight})`)
  assert.ok(report.filterControlsRight <= report.innerWidth, `${stageLabel}: filter-controls clipped (${report.filterControlsRight} > ${report.innerWidth})`)
  assert.ok(report.filterCenterSpread <= 10, `${stageLabel}: filter-controls not single-row (spread ${report.filterCenterSpread})`)
}

async function assertNoCyrillic(page, stageLabel) {
  const matches = await page.evaluate(() => (document.body.innerText.match(/[А-Яа-яЁё]+/g) ?? []).slice(0, 10))
  assert.equal(matches.length, 0, `${stageLabel}: unexpected Cyrillic text: ${matches.join(', ')}`)
}

async function capture(app, files) {
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
  const page = await app.firstWindow()
  page.setDefaultTimeout(12000)
  await page.waitForURL('app://ui/index.html')
  await app.evaluate(({ BrowserWindow, dialog }, { filePaths, w, h }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.unmaximize()
    win.setContentSize(w, h)
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, { filePaths: files, w: targetWidth, h: targetHeight })

  const id = name => page.getByTestId(name)
  const key = k => page.keyboard.press(k)
  const cards = id('asset-card')
  await id('nav-all').waitFor()

  await page.evaluate(async count => {
    const api = window.photoCrow
    await api.setPreferences({ locale: 'en' })
    const status = await api.status()
    await api.importFiles()
    const { items } = await api.listAssets(null, 100)
    if (items.length !== count) throw Error('Incomplete demo import')

    const folderSpecs = [
      { name: 'Environments', style: { iconId: 'landscape', colorHex: '#33C3BA' }, range: [0, 6] },
      { name: 'Color Studies', style: { iconId: 'palette', colorHex: '#FF9248' }, range: [6, 11] },
      { name: 'Lighting', style: { iconId: 'sun', colorHex: '#EFB744' }, range: [11, 15] },
      { name: 'Architecture', style: { iconId: 'architecture', colorHex: '#AB8BFA' }, range: [15, 18] },
    ]
    for (const spec of folderSpecs) {
      const folder = await api.createFolder({ name: spec.name, parentId: null })
      await api.setFolderStyle(status.sessionId, folder.id, spec.style)
      const slice = items.slice(spec.range[0], spec.range[1]).map(a => a.id)
      if (slice.length > 0) await api.setAssetsFolder(slice, folder.id, true)
    }

    await api.addTagByNameToAssets(items.filter((_, i) => i % 2 === 0).map(a => a.id), 'Horizon')
    await api.addTagByNameToAssets(items.slice(1, 7).map(a => a.id), 'Twilight')
    const { tags, folders } = await api.getTaxonomy()
    if (!tags.some(t => t.name === 'Horizon' && t.assetCount === count / 2)) throw Error('Missing demo tags')
    if (folders.length !== 4) throw Error('Missing demo folders')
  }, files.length)

  await page.reload()
  await page.locator('html[lang=en]').waitFor()
  await id('nav-all').click()
  const tag = id('sidebar-tag-Horizon')
  await tag.waitFor()
  await id('sidebar-folders-card').waitFor()
  await cards.nth(5).waitFor()
  await page.waitForTimeout(1000)

  const actualSize = await page.evaluate(() => [innerWidth, innerHeight])
  assert.deepEqual(actualSize, [targetWidth, targetHeight], `Unexpected window size: ${actualSize.join('x')}`)
  await assertCleanEnglishLayout(page, 'main')

  // Wait for visible thumbnails to finish decoding cleanly before frame 0.
  await page.evaluate(async () => {
    const imgs = Array.from(document.querySelectorAll('[data-testid="asset-card"] img'))
    await Promise.all(imgs.map(img => img.complete ? Promise.resolve() : new Promise(res => {
      img.addEventListener('load', res, { once: true })
      img.addEventListener('error', res, { once: true })
    })))
  })
  await page.waitForTimeout(300)

  // Render a fixed-rate timeline independent of screenshot speed and import latency.
  let frame = 0, x = 980, y = 520
  const cursor = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="28"><path d="M2 2 L3 22 8 17 12 26 17 24 13 15 21 15Z" fill="white" stroke="#142030" stroke-width="1.6"/></svg>')
  const snap = async () => sharp(await page.screenshot({ scale: 'css' })).resize(mp4Width, mp4Height).png().toBuffer()
  async function paint(bg, n) {
    const left = Math.max(0, Math.min(mp4Width - 24, Math.round(x * scaleX)))
    const top = Math.max(0, Math.min(mp4Height - 28, Math.round(y * scaleY)))
    const png = await sharp(bg).composite([{ input: cursor, left, top }]).png().toBuffer()
    while (n-- > 0) writeFileSync(join(dir, String(frame++) + '.png'), png)
  }
  async function hold(n) {
    await page.waitForTimeout(350)
    await paint(await snap(), n)
  }
  async function moveTo(target) {
    await target.scrollIntoViewIfNeeded()
    const b = await target.boundingBox()
    assert.ok(b, 'Target element has no bounding box')
    const dx = b.x + b.width / 2 - x, dy = b.y + b.height / 2 - y
    const start = [x, y]
    for (let i = 1; i <= 7; i++) {
      const t = (1 - Math.cos(Math.PI * i / 7)) / 2
      x = start[0] + dx * t
      y = start[1] + dy * t
      await page.mouse.move(x, y)
      await paint(await snap(), 1)
    }
  }
  async function click(target, options) {
    await moveTo(target)
    await target.click(options)
  }

  // 1. Main Grid (v1.0.1, Main Library, 1-row toolbar, Undo/Redo left, 4 colored icon folders)
  await hold(22)

  // 2. Tag Filter
  await click(tag)
  await page.locator('[data-testid="sidebar-tag-Horizon"][aria-pressed=true]').waitFor()
  await cards.nth(1).waitFor()
  await hold(14)

  // 3. OKLab Palette & Color Search
  await click(cards.first())
  await id('palette-swatch').first().waitFor()
  await hold(10)
  await click(id('palette-swatch').first())
  await id('clear-color').waitFor()
  await hold(18)

  // 4. Clear Filters
  await click(id('clear-color'))
  await hold(4)
  await click(tag)
  await hold(6)

  // 5. Lightbox Study (H / G)
  await click(cards.first())
  await key('Space')
  await id('lightbox').waitFor()
  await id('viewer-image').waitFor()
  await page.waitForTimeout(250)
  await assertNoCyrillic(page, 'lightbox')
  await hold(10)
  await click(id('viewer-h'))
  await hold(12)
  await click(id('viewer-g'))
  await hold(16)
  await key('Escape')
  await id('lightbox').waitFor({ state: 'hidden' })
  await hold(6)

  // 6. Switch Theme to OLED Black
  await click(id('btn-settings'))
  await click(id('settings-tab-appearance'))
  await hold(8)
  await click(id('theme-oled'))
  await page.locator('html[data-theme=oled]').waitFor()
  await hold(12)
  await key('Escape')
  await id('settings-modal').waitFor({ state: 'hidden' })
  await hold(8)

  // 7. Zero Lock-in Export to OS folders dialog in OLED theme
  await click(id('btn-diagnostics'))
  await id('diag-export-os-folders').waitFor()
  await hold(6)
  await click(id('diag-export-os-folders'))
  await id('export-os-folders-modal').waitFor()
  await assertNoCyrillic(page, 'export-os-folders')
  await hold(24)
  await key('Escape')
  await id('export-os-folders-modal').waitFor({ state: 'hidden' })
  await key('Escape')
  await page.waitForTimeout(200)
  await hold(10)

  console.log(frame, 'frames', (frame / fps).toFixed(2), 'seconds')
}

function encode() {
  const ff = (...args) => execFileSync(join(root, 'node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
    ['-loglevel', 'error', '-y', '-framerate', String(fps), '-i', '%d.png', ...args], { cwd: dir, stdio: 'inherit' })
  ff('-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', 'demo.mp4')
  for (const colors of [192, 160, 128, 96]) {
    ff('-filter_complex', `scale=960:540:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`, '-loop', '0', 'demo.gif')
    const sz = statSync(join(dir, 'demo.gif')).size
    console.log('demo.gif candidate', colors, 'colors ->', sz, 'bytes')
    if (sz <= 2_000_000) break
  }
  assert(statSync(join(dir, 'demo.gif')).size <= 3_000_000, 'demo.gif exceeds 3 MB budget')
  mkdirSync(kit, { recursive: true })
  for (const name of ['demo.mp4', 'demo.gif']) {
    const file = join(dir, name)
    assert(statSync(file).size > 0)
    copyFileSync(file, join(kit, name))
    console.log(name, statSync(file).size, 'bytes')
  }
}

try {
  mkdirSync(profile)
  const vaultEntryId = randomUUID()
  writeFileSync(join(profile, 'vaults.json'), JSON.stringify({
    version: 1,
    activeId: vaultEntryId,
    entries: [{
      id: vaultEntryId,
      path: join(profile, 'Vault'),
      name: 'Main Library',
      vaultId: null,
      lastOpenedAt: Date.now(),
    }],
  }, null, 2), 'utf8')

  // Chromium AppContainer needs read access to its runtime. Never change workspace ACLs.
  const runtime = join(dir, 'runtime')
  cpSync(join(root, 'node_modules/electron/dist'), runtime, { recursive: true })
  execFileSync('icacls.exe', [runtime, '/grant', '*S-1-15-2-1:(OI)(CI)(RX)'])
  const files = await Promise.all(Array.from({ length: 18 }, (_, i) => landscape(i)))
  const app = await _electron.launch({
    executablePath: join(runtime, 'electron.exe'), timeout: 20000,
    args: ['--user-data-dir=' + profile, '--disable-background-networking', '--force-device-scale-factor=1', root],
    env: { ...process.env, NODE_ENV: 'test', TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir },
  })
  try { await capture(app, files) } finally { await app.close() }
  encode()
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
}
