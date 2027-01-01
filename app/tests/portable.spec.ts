import { expect, test } from '@playwright/test'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { extractFile } from '@electron/asar'
import { _electron, chromium, type ElectronApplication, type Page } from 'playwright'
import { withTestProfile } from './helpers/profiles'
import { pairChrome } from './helpers/chrome'

const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const profile = (root: string) => join(root, 'Data', 'Profile')
const image = resolve('fixtures/plate.png')
const source = process.env.PHOTO_CROW_PORTABLE_DIR
test.skip(!source, 'Requires a clean dist:win:portable output')

function copyBuild(root: string) {
  const dir = realpathSync.native(source!)
  expect(relative(realpathSync.native('.scratch'), dir)).toMatch(/^portable-[\w-]{6}\\win-unpacked$/)
  expect(existsSync(join(dir, 'Data'))).toBe(false)
  const archive = join(dir, 'resources/app.asar')
  expect(extractFile(archive, join('out/main/index.js')).includes('local.photocrow.portable')).toBe(true)
  cpSync(dir, root, { recursive: true })
  expect(digest(join(root, 'resources/app.asar'))).toBe(digest(archive))
  execFileSync('icacls.exe', [root, '/grant', '*S-1-15-2-1:(OI)(CI)RX'], { windowsHide: true })
}

async function launch(root: string, args: string[], run: (app: ElectronApplication, page: Page) => Promise<void>,
  env?: Record<string, string>) {
  const desktop = await _electron.launch({ executablePath: join(root, 'Photo Crow.exe'), args, env, timeout: 20_000 })
  const child = desktop.process()
  try {
    const data = join(root, 'Data')
    expect(await desktop.evaluate(({ app }) => ({
      packaged: app.isPackaged, profile: app.getPath('userData'), data: app.getPath('appData'),
      temp: app.getPath('temp'), logs: app.getPath('logs'), crashes: app.getPath('crashDumps'),
      session: app.getPath('sessionData'), roaming: process.env.APPDATA, tmp: process.env.TMP, TEMP: process.env.TEMP,
    }))).toEqual({
      packaged: true, profile: profile(root), data, temp: join(data, 'Temp'), logs: join(data, 'Logs'),
      crashes: join(data, 'CrashDumps'), session: join(data, 'Session'), roaming: data,
      tmp: join(data, 'Temp'), TEMP: join(data, 'Temp'),
    })
    await run(desktop, await desktop.firstWindow())
  } finally {
    await desktop.close()
  }
  expect(child.exitCode).toBe(0)
}

async function choose(app: ElectronApplication, ...paths: string[]) {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, paths)
}

async function extension(root: string, browserDir: string, page: Page, resume = false) {
  if (resume) {
    expect(await page.evaluate(async () => {
      const state = await window.photoCrow.bridge('state')
      return state.enabled && state.paired
    })).toBe(true)
  } else await page.evaluate(() => window.photoCrow.bridge('enable'))
  const browser = await chromium.launchPersistentContext(browserDir, {
    executablePath: join(process.env.ProgramFiles!, 'Google/Chrome/Application/chrome.exe'),
    headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--disable-background-networking', '--no-first-run', '--disable-sync'],
  })
  try {
    const cdp = await browser.browser()!.newBrowserCDPSession()
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: join(root, 'resources/extension') })
    expect(id).toBe('hfnincgekddnlmgaoflcjhbohkfbacgj')
    const popup = await browser.newPage()
    await popup.goto('chrome-extension://' + id + '/popup.html')
    await popup.waitForSelector('#refresh:enabled')
    if (resume) await popup.waitForSelector('#save:not([hidden]) button:enabled', { timeout: 10_000 })
    else await pairChrome(page, popup)
  } finally {
    await browser.close()
  }
}

// Both errors are native modal dialogs, one before Electron's ready event.
// Close only the test child's specific dialog, without sending global keystrokes.
async function expectPortableRefusal(root: string, code: number, env = process.env) {
  const child = execFile(join(root, 'Photo Crow.exe'), [], { env, timeout: 20_000 })
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  try {
    expect(child.pid).toBeTruthy()
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      Add-Type -AssemblyName UIAutomationClient
      $root = [Windows.Automation.AutomationElement]::RootElement
      $match = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ProcessIdProperty, [int]${child.pid})
      for ($i = 0; $i -lt 100; $i++) {
        $windows = $root.FindAll([Windows.Automation.TreeScope]::Children, $match)
        foreach ($window in $windows) {
          if ($window.Current.ClassName -eq '#32770') {
            $window.FindAll([Windows.Automation.TreeScope]::Descendants,
              [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }
            $window.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()
            return
          }
        }
        Start-Sleep -Milliseconds 100
      }
    `], { windowsHide: true, timeout: 16_000 })
    expect(stdout.trim()).toContain('Photo Crow Portable')
    expect(await closed).toBe(code)
  } finally {
    if (child.exitCode === null) child.kill()
    await closed
  }
}

test('P1.2 · SYS-02 · ERR-095 refuses redirected Chromium caches before writing', async () => {
  await withTestProfile(async ({ dir }) => {
    const root = join(dir, 'Portable')
    copyBuild(root)
    const roaming = join(dir, 'Roaming')
    const local = join(dir, 'Local')
    const session = join(root, 'Data', 'Session')
    mkdirSync(local)
    mkdirSync(session, { recursive: true })
    const names = ['GPUCache', 'Cache', 'Code Cache']
    for (const name of names) {
      mkdirSync(join(roaming, name), { recursive: true })
      symlinkSync(join(roaming, name), join(session, name), 'junction')
    }
    try {
      await expectPortableRefusal(root, 1, { ...process.env, APPDATA: roaming, LOCALAPPDATA: local })
      expect(readdirSync(local)).toEqual([])
      expect(readdirSync(roaming).sort()).toEqual(names.sort())
      for (const name of names) expect(readdirSync(join(roaming, name))).toEqual([])
      expect(existsSync(join(profile(root), 'vaults.json'))).toBe(false)
    } finally {
      for (const name of names) unlinkSync(join(session, name))
    }
  })
})

test('P1.2 · SYS-02 · ERR-096 refuses two identities for the same portablePath', async () => {
  await withTestProfile(async ({ dir }) => {
    const root = join(dir, 'Portable')
    copyBuild(root)
    await launch(root, [], async (_, page) => {
      await page.waitForURL('app://ui/index.html')
      await page.evaluate(() => window.photoCrow.status())
    })
    const file = join(profile(root), 'vaults.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    data.entries.push({ ...data.entries[0], id: randomUUID(), vaultId: randomUUID(), name: 'Other' })
    writeFileSync(file, JSON.stringify(data))
    const before = digest(file)
    await expectPortableRefusal(root, 0)
    expect(digest(file)).toBe(before)
  })
})

test('P1.2 · SYS-02 · ERR-097 preserves the empty directory on registry refusal and permits retry', async () => {
  await withTestProfile(async ({ dir }) => {
    const root = join(dir, 'Portable')
    copyBuild(root)
    await launch(root, [], async (app, page) => {
      await page.waitForURL('app://ui/index.html')
      const initial = await page.evaluate(() => window.photoCrow.status())
      const target = join(root, 'Empty')
      const registry = join(profile(root), 'vaults.json')
      const alias = join(dir, 'registry-link')
      mkdirSync(target)
      await choose(app, target)
      const before = digest(registry)
      linkSync(registry, alias)
      try {
        expect(await page.evaluate(() => window.photoCrow.createVault())).toMatchObject({ ok: false })
        expect(readdirSync(target)).toEqual([])
        expect(digest(registry)).toBe(before)
      } finally {
        unlinkSync(alias)
      }
      expect((await page.evaluate(() => window.photoCrow.status())).sessionId).toBe(initial.sessionId)
      expect(await page.evaluate(() => window.photoCrow.createVault())).toMatchObject({ ok: true })
      expect(existsSync(join(target, '.photocrow', 'library.db'))).toBe(true)
    })
  })
})

test('P1.2 · SYS-02 · redirected AppData and a conflicting Chromium profile remain untouched', async () => {
  await withTestProfile(async ({ dir }) => {
    const root = join(dir, 'Portable')
    copyBuild(root)
    const roaming = join(dir, 'Roaming')
    const local = join(dir, 'Local')
    const ordinary = join(roaming, 'Photo Crow')
    mkdirSync(ordinary, { recursive: true })
    mkdirSync(local)
    const sentinel = join(ordinary, 'ui-preferences-v1.json')
    writeFileSync(sentinel, JSON.stringify({ version: 1, locale: 'en', launchAtLogin: true }))
    const before = digest(sentinel)
    const env = { ...process.env, APPDATA: roaming, LOCALAPPDATA: local }
    const arg = '--user-data-dir=' + ordinary
    let events = 0
    const observer = watch(roaming, { recursive: true }, () => { events++ })
    try {
      await launch(root, [arg, '--disk-cache-dir=' + local], async (app, page) => {
        await page.waitForURL('app://ui/index.html')
        const session = await page.evaluate(() => window.photoCrow.status())
        expect(await page.evaluate(() => window.photoCrow.getPreferences())).toMatchObject({ locale: 'ru', launchAtLogin: false })
        await page.evaluate(() => window.photoCrow.setPreferences({ theme: 'light' }))
        const opened = app.waitForEvent('window')
        await promisify(execFile)(join(root, 'Photo Crow.exe'), ['--view', image], { env, timeout: 10_000, windowsHide: true })
        await expect((await opened).locator('#image')).toHaveJSProperty('naturalWidth', 960)
        expect((await page.evaluate(() => window.photoCrow.status())).sessionId).toBe(session.sessionId)
      }, env)
      expect(existsSync(join(profile(root), 'ui-preferences-v1.json'))).toBe(true)
      expect(existsSync(join(profile(root), 'Vault/.photocrow/library.db'))).toBe(true)
      expect(digest(sentinel)).toBe(before)
      expect(readdirSync(local)).toEqual([])
      expect(events).toBe(0)
      console.log('Simulated AppData untouched, preference sentinel unchanged, second-instance routed to portable.')
    } finally {
      observer.close()
    }
  })
})

test('P1.2 · SYS-02 · portable cold view, native import, move and verified restore', async () => {
  test.setTimeout(120_000)
  await withTestProfile(async ({ dir }) => {
    const first = join(dir, 'A')
    const moved = join(dir, 'После переноса')
    copyBuild(first)
    const video = join(dir, 'clip.mov')
    const ffmpeg = join(first, 'resources/tools/ffmpeg.exe')
    expect(digest(ffmpeg)).toBe('c8abc49e7be62dde8e12972af373959e0076a7b8dc8040eb45978e0608f8781e')
    execFileSync(ffmpeg, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=1',
      '-threads', '2', '-c:v', 'prores_ks', '-profile:v', '0', '-pix_fmt', 'yuv422p10le', video], { windowsHide: true })

    // Count only events, never read installed files or record personal filenames.
    let roaming = 0, installed = 0
    const observers = [watch(process.env.APPDATA!, { recursive: true }, (_, file) => {
      if (!file || /^(photo[ -]?crow|electron)(\\|$)/i.test(file)) roaming++
    })]
    const installation = process.env.PHOTO_CROW_WATCH_INSTALL
    if (installation) observers.push(watch(installation, { recursive: true }, () => { installed++ }))
    try {
      await launch(first, ['--view', image], async (app, page) => {
        await expect(page.locator('#image')).toHaveJSProperty('naturalWidth', 960)
        expect(await app.evaluate(({ app }) => app.getAppMetrics().some(m => m.name === 'Photo Crow Storage'))).toBe(false)
      })
      for (const name of ['vaults.json', 'Vault']) expect(existsSync(join(profile(first), name))).toBe(false)
      console.log('Cold --view, no registry or Vault. Electron paths and temp environment OK.')

      let vaultId = '', entry = '', snapshot = '', card = '', original = '', initialSession = ''
      const library = 'Библиотека'
      const other = join(first, library)
      mkdirSync(other)
      await launch(first, [], async (app, page) => {
        await page.waitForURL('app://ui/index.html')
        const state = await page.evaluate(() => window.photoCrow.status())
        const { sqlite, sharp, vips, schema } = state
        console.log(JSON.stringify({ sqlite, sharp, vips, schema }))
        for (const version of [sqlite, sharp, vips]) expect(version).toMatch(/^\d+\.\d+/)
        expect(schema).toBe(2)
        await page.getByTestId('btn-settings').click()
        await expect(page.getByTestId('pref-launch-at-login')).toBeDisabled()
        await expect(page.getByTestId('settings-modal')).toContainText('Photo Crow Portable')
        await page.keyboard.press('Escape')
        const login = await app.evaluateHandle(({ app }) => {
          const writes = { count: 0 }
          app.setLoginItemSettings = () => { writes.count++ }
          return writes
        })
        await expect(page.evaluate(() => window.photoCrow.setPreferences({ launchAtLogin: true }))).rejects.toThrow(/SETTINGS_UNAVAILABLE/)
        await page.evaluate(() => window.photoCrow.setPreferences({ closeToTray: true, locale: 'en' }))
        expect(await login.evaluate(w => w.count)).toBe(0)
        await choose(app, other)
        const created = await page.evaluate(() => window.photoCrow.createVault())
        if (!created?.ok) throw Error('createVault failed')
        vaultId = created.snapshot.vaultId
        initialSession = created.snapshot.sessionId
        expect(vaultId).not.toBe(state.vaultId)
        entry = created.vaults.find(v => v.isActive)!.id
        await choose(app, image, video)
        expect(await page.evaluate(() => window.photoCrow.importFiles())).toMatchObject({ imported: 2, failed: 0, attention: 0 })
        const { items } = await page.evaluate(() => window.photoCrow.listAssets())
        const photo = items.find(item => item.sha256 === digest(image))!
        card = photo.id
        original = photo.relPath
        const movie = items.find(item => item.sha256 === digest(video))!
        const proxy = (action: 'start' | 'status') => page.evaluate(({ session, assetId, contentRev, action }) =>
          window.photoCrow.videoProxy(session, { assetId, contentRev, action }),
        { session: initialSession, assetId: movie.id, contentRev: movie.contentRev, action })
        await proxy('start')
        await expect.poll(async () => (await proxy('status')).state, { timeout: 15_000 }).toBe('ready')
        await page.evaluate(async ({ session, card }) => {
          await window.photoCrow.viewHistory(session, 'record', card)
          await window.photoCrow.rememberSearch({
            version: 1, scope: 'all', match: 'all', conditions: [{ field: 'text', op: 'literal', value: 'Сова' }],
          })
        }, { session: initialSession, card })
        snapshot = (await page.evaluate(() => window.photoCrow.createSnapshot('manual'))).fileName
        await extension(first, join(dir, 'chrome'), page)
        console.log('Login blocked, tray enabled. Two originals imported, ProRes proxy ready, Chrome MV3 paired.')
      })
      const registry = readFileSync(join(profile(first), 'vaults.json'), 'utf8')
      expect(registry).not.toContain(JSON.stringify(first).slice(1, -1))
      expect(JSON.parse(registry).entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: entry, portablePath: library, lastWalCheckpointOk: true }),
      ]))
      renameSync(first, moved)
      const vault = join(moved, library)
      const copy = join(moved, 'Restored')
      mkdirSync(copy)
      await launch(moved, ['--hidden'], async (app, page) => {
        await page.waitForURL('app://ui/index.html')
        expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.isVisible()))).toBe(false)
        const status = await page.evaluate(() => window.photoCrow.status())
        expect(status).toMatchObject({ vaultId, assetCount: 2, pendingAttention: 0 })
        expect(status.sessionId).not.toBe(initialSession)
        expect(await page.evaluate(() => window.photoCrow.getPreferences())).toMatchObject({
          closeToTray: true, locale: 'en', launchAtLogin: false,
        })
        expect(await page.evaluate(() => window.photoCrow.listSearchHistory())).toHaveLength(1)
        expect(await page.evaluate(s => window.photoCrow.viewHistory(s, 'status'), status.sessionId)).toMatchObject({ count: 1 })
        expect((await page.evaluate(() => window.photoCrow.listAssets())).items.map(a => a.id)).toContain(card)
        expect(digest(join(vault, original))).toBe(digest(image))
        await extension(moved, join(dir, 'chrome'), page, true)
        console.log('Reloaded resources/extension at the new location, pairing survived on the same Windows account.')
        await choose(app, vault)
        expect(await page.evaluate(() => window.photoCrow.openExistingVault())).toMatchObject({ ok: true, snapshot: { vaultId } })
        await choose(app, copy)
        const restored = await page.evaluate(([id, name]) => window.photoCrow.restoreSnapshot(id, name, true), [entry, snapshot])
        expect(restored).toMatchObject({ ftsOk: true, verifiedOriginals: 2 })
        expect(restored!.vaultId).not.toBe(vaultId)
        expect(await page.evaluate(id => window.photoCrow.switchVault(id), restored!.registeredVaultEntryId!))
          .toMatchObject({ ok: true, snapshot: { vaultId: restored!.vaultId, assetCount: 2 } })
        expect(digest(join(copy, original))).toBe(digest(image))
      })
      expect(existsSync(first)).toBe(false)
      for (const folder of [vault, copy]) {
        const db = new DatabaseSync(join(folder, '.photocrow/library.db'), { readOnly: true })
        try { expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' }) }
        finally { db.close() }
      }
      console.log('Relocation, --hidden, session, identity, preferences, both histories, SHA-256, clone and both integrity checks OK.')
      console.log(JSON.stringify({ roamingEvents: roaming, installationEvents: installation ? installed : 'not observed' }))
      expect({ roaming, installed }).toEqual({ roaming: 0, installed: 0 })
    } finally {
      for (const observer of observers) observer.close()
    }
  })
})
