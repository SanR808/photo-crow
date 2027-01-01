import { test, expect } from '@playwright/test'
import { checkNativeDrop } from './native-drop'
import { _electron, type ConsoleMessage, type ElectronApplication, type Page } from 'playwright'
import type { AssetPage, PhotoAPI, VaultSnapshot } from '@photo-crow/shared-types'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { release } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import {
  generateCollidingPngs,
  generateMixedBatch,
  generateSinglePng,
  sha256Hex,
} from './test-images'

sharp.cache(false)

test.setTimeout(180_000)

const scratch = resolve('.scratch')
const vaultRoot = (profile: string) => join(profile, 'Vault')
const admin = (profile: string) => join(vaultRoot(profile), '.photocrow')
const database = (profile: string) => join(admin(profile), 'library.db')
const thumbsDir = (profile: string) => join(admin(profile), 'thumbs')

const getStatus = (page: Page) =>
  page.evaluate(() => (window as Window & { photoCrow: PhotoAPI }).photoCrow.status())

const listAssets = (page: Page, limit = 100) =>
  page.evaluate(
    lim => (window as Window & { photoCrow: PhotoAPI }).photoCrow.listAssets(null, lim),
    limit,
  ) as Promise<AssetPage>

type ConsoleGuard = {
  allowUrl(url: string): void
  allowAssetId(assetId: string): void
  assertNoPageErrors(): void
  assertClean(): void
  dispose(): void
}

function attachConsoleGuard(page: Page): ConsoleGuard {
  const allowedUrls = new Set<string>()
  const allowedAssetIds = new Set<string>()
  const consoleErrors: string[] = []
  const pageErrors: string[] = []

  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return
    const locUrl = msg.location()?.url ?? ''
    const text = msg.text()
    // Allow ONLY explicit negative transport probe URLs that return 400/403/416.
    const isStatusProbe = /Failed to load resource: the server responded with a status of (?:400|403|416)/i.test(text)
    if (isStatusProbe && allowedUrls.has(locUrl)) {
      return
    }
    if (isStatusProbe && locUrl.startsWith('crow-media://')) {
      for (const id of allowedAssetIds) {
        if (locUrl.includes(`/${id}?`)) return
      }
    }
    consoleErrors.push(`${text}${locUrl ? ` @ ${locUrl}` : ''}`)
  }

  const onPageError = (err: Error) => {
    pageErrors.push(String(err))
  }

  page.on('console', onConsole)
  page.on('pageerror', onPageError)

  return {
    allowUrl(url: string) {
      allowedUrls.add(url)
    },
    allowAssetId(assetId: string) {
      allowedAssetIds.add(assetId)
    },
    assertNoPageErrors() {
      expect(pageErrors, `Unexpected page errors:\n${pageErrors.join('\n')}`).toEqual([])
    },
    assertClean() {
      expect(pageErrors, `Unexpected page errors:\n${pageErrors.join('\n')}`).toEqual([])
      expect(consoleErrors, `Unexpected console errors:\n${consoleErrors.join('\n')}`).toEqual([])
    },
    dispose() {
      page.off('console', onConsole)
      page.off('pageerror', onPageError)
    },
  }
}

async function isolated(run: (profile: string, workDir: string) => Promise<void>) {
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const workDir = mkdtempSync(join(scratch, 'desktop-'))
  const profile = join(workDir, 'profile')
  mkdirSync(profile, { recursive: true })
  try {
    await run(profile, workDir)
  } finally {
    expect(dirname(realpathSync.native(workDir))).toBe(scratch)
    expect(basename(workDir)).toMatch(/^desktop-[\w-]{6}$/)
    rmSync(workDir, { recursive: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function launch<T>(
  profile: string,
  run: (page: Page, app: ElectronApplication, guard: ConsoleGuard) => Promise<T>,
  options?: { allowConsoleErrors?: boolean; setupGuard?: (guard: ConsoleGuard) => void; previousBuild?: boolean },
): Promise<T> {
  const executablePath = options?.previousBuild ? process.env.PHOTO_CROW_PREVIOUS_EXE : process.env.PHOTO_CROW_EXE
  if (!executablePath) throw new Error('Set PHOTO_CROW_EXE to the installed Photo Crow executable')
  const app = await _electron.launch({ executablePath, args: ['--user-data-dir=' + profile] })
  let guard: ConsoleGuard | undefined
  try {
    const userData = await app.evaluate(({ app }) => (app.isPackaged ? app.getPath('userData') : null))
    expect(userData).toBe(profile)
    const page = await app.firstWindow()
    guard = attachConsoleGuard(page)
    options?.setupGuard?.(guard)
    await page.waitForURL('app://ui/index.html')
    const result = await run(page, app, guard)
    if (options?.allowConsoleErrors) {
      guard.assertNoPageErrors()
    } else {
      guard.assertClean()
    }
    return result
  } finally {
    guard?.dispose()
    await app.close()
  }
}

async function withStubbedOpenDialog<T>(
  app: ElectronApplication,
  filePaths: string[],
  run: () => Promise<T>,
): Promise<T> {
  await app.evaluate(({ dialog }, paths) => {
    const g = globalThis as { __pcOrigShowOpenDialog?: typeof dialog.showOpenDialog }
    if (!g.__pcOrigShowOpenDialog) {
      g.__pcOrigShowOpenDialog = dialog.showOpenDialog.bind(dialog)
    }
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
  }, filePaths)
  try {
    return await run()
  } finally {
    await app.evaluate(({ dialog }) => {
      const g = globalThis as { __pcOrigShowOpenDialog?: typeof dialog.showOpenDialog }
      if (g.__pcOrigShowOpenDialog) {
        dialog.showOpenDialog = g.__pcOrigShowOpenDialog
        delete g.__pcOrigShowOpenDialog
      }
    })
  }
}

async function checkUnknownSender(app: ElectronApplication) {
  const appPath = await app.evaluate(({ app }) => app.getAppPath())
  const outcomes = await app.evaluate(async ({ BrowserWindow }, preload) => {
    const [owner] = BrowserWindow.getAllWindows()
    if (!owner) throw new Error('Missing app window')
    // Same URL, session and genuine preload. Only the sender identity differs.
    const other = new BrowserWindow({
      show: false,
      webPreferences: {
        session: owner.webContents.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        preload,
      },
    })
    try {
      await other.loadURL(owner.webContents.getURL())
      return await other.webContents.executeJavaScript(`
        Promise.all([
          window.photoCrow.status().then(() => 'accepted', e => String(e)),
          window.photoCrow.listAssets().then(() => 'accepted', e => String(e)),
          window.photoCrow.importFiles().then(() => 'accepted', e => String(e)),
          window.photoCrow.prepareDrag([]).then(() => 'accepted', e => String(e)),
          window.photoCrow.importPng(new Uint8Array(40)).then(() => 'accepted', e => String(e)),
          window.photoCrow.queryAssets({ scope: 'all' }).then(() => 'accepted', e => String(e)),
          window.photoCrow.getTaxonomy().then(() => 'accepted', e => String(e)),
          window.photoCrow.createFolder({ name: 'hack' }).then(() => 'accepted', e => String(e)),
          window.photoCrow.renameTag('0194b12c-0000-7000-8000-000000000001', 'hack').then(() => 'accepted', e => String(e)),
          window.photoCrow.updateAssetMeta('0194b12c-0000-7000-8000-000000000001', { title: 'hack' }).then(() => 'accepted', e => String(e)),
          window.photoCrow.revealAssetInFolder('0194b12c-0000-7000-8000-000000000001').then(() => 'accepted', e => String(e)),
          window.photoCrow.trashAssets(['0194b12c-0000-7000-8000-000000000001']).then(() => 'accepted', e => String(e)),
          window.photoCrow.purgeAssets(['0194b12c-0000-7000-8000-000000000001']).then(() => 'accepted', e => String(e)),
          window.photoCrow.switchVault('0194b12c-0000-7000-8000-000000000001').then(() => 'accepted', e => String(e)),
          window.photoCrow.createSnapshot('manual').then(() => 'accepted', e => String(e)),
          window.photoCrow.reconcile('quick').then(() => 'accepted', e => String(e)),
          window.photoCrow.exportMetadataJson().then(() => 'accepted', e => String(e)),
          window.photoCrow.runMaintenance({ rebuildFts: true }).then(() => 'accepted', e => String(e)),
        ])
      `) as string[]
    } finally {
      other.destroy()
    }
  }, join(appPath, 'out', 'preload', 'index.js'))
  for (const outcome of outcomes) {
    expect(outcome).toContain('IPC_DENIED')
  }
}

function listFilesRecursive(dir: string, extFilter?: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      out.push(...listFilesRecursive(full, extFilter))
    } else if (ent.isFile()) {
      if (!extFilter || ent.name.toLowerCase().endsWith(extFilter)) {
        out.push(full)
      }
    }
  }
  return out
}

function deleteWebpFiles(dir: string): number {
  const files = listFilesRecursive(dir, '.webp')
  for (const file of files) {
    unlinkSync(file)
  }
  return files.length
}

function readOriginalHashes(profile: string, relPaths: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const rel of relPaths) {
    const full = join(vaultRoot(profile), ...rel.split('/'))
    expect(existsSync(full), `Missing original: ${rel}`).toBe(true)
    map.set(rel, sha256Hex(readFileSync(full)))
  }
  return map
}

function sortedHashes(hashes: Iterable<string>): string[] {
  return Array.from(hashes).sort()
}

async function waitForThumbsCount(
  dir: string,
  expectedCount: number,
  timeoutMs = 45_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  let files: string[] = []
  while (Date.now() < deadline) {
    files = listFilesRecursive(dir, '.webp')
    if (files.length >= expectedCount) return files
    await new Promise(resolveWait => setTimeout(resolveWait, 200))
  }
  throw new Error(`Timed out waiting for ${expectedCount} WebP files in ${dir} (found ${files.length})`)
}

async function waitForVisibleImagesDecoded(page: Page, minCount = 1, expectedGen?: number) {
  await expect
    .poll(
      async () =>
        page.evaluate(
          ({ min, gen }) => {
            const imgs = Array.from(
              document.querySelectorAll<HTMLImageElement>('[data-testid="asset-card"] img'),
            )
            if (imgs.length < min) return false
            return imgs.every(img => {
              if (!img.complete || img.naturalWidth <= 0) return false
              if (gen !== undefined) {
                const url = new URL(img.currentSrc || img.src)
                if (url.searchParams.get('g') !== String(gen)) return false
              }
              return true
            })
          },
          { min: minCount, gen: expectedGen },
        ),
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function waitForGridReady(page: Page, expectedTotal: number) {
  const grid = page.getByTestId('masonry-grid')
  await expect(grid).toHaveAttribute('data-total-items', String(expectedTotal), { timeout: 30_000 })
  await waitForVisibleImagesDecoded(page, 1)
  return grid
}

async function readGridMetrics(page: Page) {
  return page.getByTestId('masonry-grid').evaluate(el => ({
    total: Number(el.getAttribute('data-total-items') ?? '0'),
    mounted: Number(el.getAttribute('data-mounted-items') ?? '0'),
  }))
}

async function verifyDbIntegrity(profile: string, state: VaultSnapshot, expectedAssets: number) {
  const manifest = JSON.parse(readFileSync(join(admin(profile), 'vault.json'), 'utf8'))
  expect(manifest.vaultId).toBe(state.vaultId)
  const db = new DatabaseSync(database(profile), { readOnly: true })
  try {
    expect(db.prepare("SELECT value FROM kv_meta WHERE key='vaultId'").get()?.value).toBe(state.vaultId)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(state.schema)
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0)
    const migrations = db
      .prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version')
      .all() as Array<{ version: number; applied_at: number }>
    expect(migrations.map(row => row.version)).toEqual(state.schema === 1 ? [1] : [1, 2])
    expect(db.prepare('SELECT count(*) AS c FROM assets').get()?.c).toBe(expectedAssets)
    expect(db.prepare('SELECT count(*) AS c FROM assets_fts').get()?.c).toBe(expectedAssets)
    expect(db.prepare('SELECT count(*) AS c FROM assets_trigram_fts').get()?.c).toBe(expectedAssets)
    const doneOps = db
      .prepare("SELECT count(*) AS c FROM file_ops WHERE state = 'done' AND outcome = 'imported'")
      .get()?.c
    expect(doneOps).toBe(expectedAssets)
    const relPaths = (
      db.prepare('SELECT rel_path FROM assets ORDER BY rel_path').all() as Array<{ rel_path: string }>
    ).map(row => row.rel_path)
    return { migrations, relPaths }
  } finally {
    db.close()
  }
}

async function checkTransport(
  page: Page,
  profile: string,
  state: VaultSnapshot,
  guard: ConsoleGuard,
) {
  const assetPage = await listAssets(page, 1)
  expect(assetPage.items.length).toBeGreaterThan(0)
  const item = assetPage.items[0]
  const absOriginal = join(vaultRoot(profile), ...item.relPath.split('/'))
  const originalBytes = readFileSync(absOriginal)
  const size = originalBytes.length

  const assetUrl = `crow-media://asset/${item.id}?rev=${item.contentRev}&session=${state.sessionId}`
  const wrongRevUrl = `crow-media://asset/${item.id}?rev=${item.contentRev + 1}&session=${state.sessionId}`
  const missingUrl = `crow-media://asset/${randomUUID()}?rev=1&session=${state.sessionId}`
  const wrongRecipeThumbUrl = `crow-media://thumb/sm/${item.id}?rev=${item.contentRev}&recipe=wrong&session=${state.sessionId}`
  const crossKindAssetUrl = `crow-media://asset/${item.id}?rev=${item.contentRev}&recipe=${state.thumbRecipe}&session=${state.sessionId}`
  const wrongRevOriginalUrl = `crow-media://original/${item.id}?rev=${item.contentRev + 1}&session=${state.sessionId}`

  for (const negUrl of [wrongRevUrl, missingUrl, wrongRecipeThumbUrl, crossKindAssetUrl, wrongRevOriginalUrl]) {
    guard.allowUrl(negUrl)
  }
  guard.allowUrl(assetUrl) // for the deliberate 416 range probe

  const checks = await page.evaluate(
    async ({
      assetUrl,
      size,
      wrongRevUrl,
      missingUrl,
      wrongRecipeThumbUrl,
      crossKindAssetUrl,
      wrongRevOriginalUrl,
    }) => {
      async function read(url: string, range?: string, method = 'GET') {
        const response = await fetch(url, {
          method,
          headers: range ? { Range: 'bytes=' + range } : {},
        })
        const bytes = new Uint8Array(await response.arrayBuffer())
        return {
          status: response.status,
          length: response.headers.get('Content-Length'),
          mime: response.headers.get('Content-Type'),
          accept: response.headers.get('Accept-Ranges'),
          range: response.headers.get('Content-Range'),
          received: bytes.length,
          sample: bytes.length <= 16 ? Array.from(bytes) : [],
        }
      }
      return {
        full: await read(assetUrl),
        head: await read(assetUrl, undefined, 'HEAD'),
        span: await read(assetUrl, '4-11'),
        open: await read(assetUrl, size - 8 + '-'),
        suffix: await read(assetUrl, '-8'),
        outside: await read(assetUrl, size + '-'),
        wrongRev: (await fetch(wrongRevUrl)).status,
        missing: (await fetch(missingUrl)).status,
        wrongRecipeThumb: (await fetch(wrongRecipeThumbUrl)).status,
        crossKindAsset: (await fetch(crossKindAssetUrl)).status,
        wrongRevOriginal: (await fetch(wrongRevOriginalUrl)).status,
      }
    },
    { assetUrl, size, wrongRevUrl, missingUrl, wrongRecipeThumbUrl, crossKindAssetUrl, wrongRevOriginalUrl },
  )

  console.log(JSON.stringify({ transport: checks }))
  const fullExpected = { status: 200, mime: item.mimeType, accept: 'bytes', length: String(size) }
  expect(checks.full).toMatchObject({ ...fullExpected, received: size })
  expect(checks.head).toMatchObject({ ...fullExpected, received: 0 })
  const partExpected = { status: 206, accept: 'bytes', received: 8, length: '8' }
  expect(checks.span).toMatchObject({
    ...partExpected,
    range: `bytes 4-11/${size}`,
    sample: Array.from(originalBytes.subarray(4, 12)),
  })
  for (const response of [checks.open, checks.suffix]) {
    expect(response).toMatchObject({
      ...partExpected,
      range: `bytes ${size - 8}-${size - 1}/${size}`,
      sample: Array.from(originalBytes.subarray(-8)),
    })
  }
  expect(checks.outside).toMatchObject({ status: 416, range: `bytes */${size}` })
  expect(checks.wrongRev).toBe(403)
  expect(checks.missing).toBe(403)
  expect(checks.wrongRecipeThumb).toBe(403)
  expect([400, 403]).toContain(checks.crossKindAsset)
  expect(checks.wrongRevOriginal).toBe(403)
  return assetUrl
}

test('v0.0.1 · 100 colliding files, restart, originals & cards intact, virtualized grid, thumbnail regeneration', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const sourcesDir = join(workDir, 'sources')
    const generated = await generateCollidingPngs(sourcesDir, 100, 'study.png')
    const expectedShaMultiset = sortedHashes(generated.map(f => f.sha256))
    const expectedNames = new Set([
      'study.png',
      ...Array.from({ length: 99 }, (_, i) => `study-${i + 2}.png`),
    ])

    // First launch: verify runtime, isolation, IPC denial, import 100 colliding files, virtualization & transport.
    const first = await launch(profile, async (page, app, guard) => {
      const state = await getStatus(page)
      const runtime = await app.evaluate(({ app }) => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        abi: process.versions.modules,
        arch: process.arch,
        os: process.platform,
      }))
      const isolatedGlobals = await page.evaluate(
        () => !('require' in window) && !('process' in window) && !('ipcRenderer' in window),
      )
      console.log(
        JSON.stringify({
          runtime,
          osRelease: release(),
          sqlite: state.sqlite,
          sharp: state.sharp,
          vips: state.vips,
          schema: state.schema,
          migrated: state.migrated,
          isolatedGlobals,
        }),
      )
      expect(state.schema).toBe(2)
      expect(runtime.version).toBe('1.0.0')
      expect(state.migrated).toBe(true)
      expect(isolatedGlobals).toBe(true)
      for (const version of [state.sqlite, state.sharp, state.vips]) {
        expect(version).toMatch(/^\d+\.\d+/)
      }

      await checkUnknownSender(app)

      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await withStubbedOpenDialog(
        app,
        generated.map(f => f.path),
        async () => {
          await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
          const statusBar = page.locator('.status-bar[role="status"]')
          await expect(statusBar).toContainText('Всего: 100', { timeout: 60_000 })
          await expect(statusBar).toContainText('Импортировано: 100', { timeout: 60_000 })
          await expect(statusBar).toContainText('Пропущено: 0')
          await expect(statusBar).not.toContainText('Ошибки:')
          await expect(statusBar).not.toContainText('Требует внимания:')
        },
      )

      const afterImport = await getStatus(page)
      expect(afterImport.assetCount).toBe(100)
      expect(afterImport.pendingAttention).toBe(0)

      await waitForGridReady(page, 100)
      const topMetrics = await readGridMetrics(page)
      expect(topMetrics.total).toBe(100)
      expect(topMetrics.mounted).toBeGreaterThan(0)
      expect(topMetrics.mounted).toBeLessThan(100)

      // Scroll to bottom and verify decoded thumbnails + virtualization.
      const scrollEl = page.locator('.grid-scroll')
      await scrollEl.evaluate(el => {
        el.scrollTop = el.scrollHeight
      })
      await waitForVisibleImagesDecoded(page, 1)
      const bottomMetrics = await readGridMetrics(page)
      expect(bottomMetrics.total).toBe(100)
      expect(bottomMetrics.mounted).toBeGreaterThan(0)
      expect(bottomMetrics.mounted).toBeLessThan(100)

      // Scroll back to top and verify decoded thumbnails.
      await scrollEl.evaluate(el => {
        el.scrollTop = 0
      })
      await waitForVisibleImagesDecoded(page, 1)

      const assetUrl = await checkTransport(page, profile, afterImport, guard)

      // Wait for background thumbnail generation to finish writing sm & md WebPs for all 100 assets.
      const smFiles = await waitForThumbsCount(join(thumbsDir(profile), 'sm'), 100)
      const mdFiles = await waitForThumbsCount(join(thumbsDir(profile), 'md'), 100)
      expect(smFiles.length).toBeGreaterThanOrEqual(100)
      expect(mdFiles.length).toBeGreaterThanOrEqual(100)

      console.log(JSON.stringify({ virtualization: { topMetrics, bottomMetrics }, smThumbs: smFiles.length, mdThumbs: mdFiles.length }))
      return { state: afterImport, assetUrl }
    })

    // Inspect closed DB and all 100 originals on disk.
    const { migrations: appliedMigrations, relPaths } = await verifyDbIntegrity(profile, first.state, 100)
    expect(relPaths).toHaveLength(100)
    const actualNames = new Set(relPaths.map(rel => rel.split('/').pop()!))
    expect(actualNames).toEqual(expectedNames)

    const initialOriginalHashes = readOriginalHashes(profile, relPaths)
    expect(sortedHashes(initialOriginalHashes.values())).toEqual(expectedShaMultiset)

    // External source files must be untouched.
    for (const src of generated) {
      expect(existsSync(src.path)).toBe(true)
      expect(sha256Hex(readFileSync(src.path))).toBe(src.sha256)
    }

    // Second launch: reopen, verify stale session URL rejected, capture screenshot, regen via UI button.
    const second = await launch(profile, async (page, _app, guard) => {
      const state = await getStatus(page)
      expect(state.migrated).toBe(false)
      expect(state.vaultId).toBe(first.state.vaultId)
      expect(state.sessionId).not.toBe(first.state.sessionId)
      expect(state.assetCount).toBe(100)

      guard.allowUrl(first.assetUrl)
      const staleStatus = await page.evaluate(async url => (await fetch(url)).status, first.assetUrl)
      expect(staleStatus).toBe(403)

      await waitForGridReady(page, 100)
      await page.screenshot({ path: info.outputPath('installed.png') })

      // Regeneration method 1: UI button "Пересоздать превью"
      const beforeGen = state.thumbGen
      const oldThumb = await page.getByTestId('asset-card').first().locator('img').evaluate(img => img.getAttribute('src')!)
      expect(new URL(oldThumb).searchParams.get('g')).toBe(String(beforeGen))
      guard.allowUrl(oldThumb)
      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await toolbar.getByRole('button', { name: 'Пересоздать превью' }).click()
      await expect
        .poll(async () => (await getStatus(page)).thumbGen, { timeout: 60_000 })
        .toBeGreaterThan(beforeGen)
      const afterRegen = await getStatus(page)
      await expect(toolbar.getByRole('button', { name: 'Пересоздать превью' })).toBeEnabled({ timeout: 60_000 })
      await waitForVisibleImagesDecoded(page, 1, afterRegen.thumbGen)
      const thumbAccess = await page.evaluate(async ({ oldThumb, gen }) => {
        const current = new URL(oldThumb)
        current.searchParams.set('g', String(gen))
        return {
          stale: (await fetch(oldThumb)).status,
          current: (await fetch(current.href)).status,
        }
      }, { oldThumb, gen: afterRegen.thumbGen })
      expect(thumbAccess).toEqual({ stale: 403, current: 200 })

      console.log(
        JSON.stringify({
          reopen: {
            migrated: state.migrated,
            sameVault: true,
            newSession: true,
            staleUrl: staleStatus,
            thumbGenBefore: beforeGen,
            thumbGenAfter: afterRegen.thumbGen,
            thumbAccess,
          },
        }),
      )
      return afterRegen
    })

    const afterUiRegenDb = await verifyDbIntegrity(profile, second, 100)
    expect(afterUiRegenDb.migrations).toEqual(appliedMigrations)
    expect(readOriginalHashes(profile, relPaths)).toEqual(initialOriginalHashes)
    expect(listFilesRecursive(join(thumbsDir(profile), 'sm'), '.webp').length).toBeGreaterThanOrEqual(100)
    expect(listFilesRecursive(join(thumbsDir(profile), 'md'), '.webp').length).toBeGreaterThanOrEqual(100)

    // Regeneration method 2: delete all .webp thumbnails on disk and restart app.
    const removedCount = deleteWebpFiles(thumbsDir(profile))
    expect(removedCount).toBeGreaterThanOrEqual(200)
    expect(listFilesRecursive(thumbsDir(profile), '.webp')).toHaveLength(0)

    const third = await launch(profile, async page => {
      const state = await getStatus(page)
      expect(state.migrated).toBe(false)
      expect(state.vaultId).toBe(first.state.vaultId)
      expect(state.assetCount).toBe(100)
      await waitForGridReady(page, 100)
      const smRecreated = await waitForThumbsCount(join(thumbsDir(profile), 'sm'), 100)
      const mdRecreated = await waitForThumbsCount(join(thumbsDir(profile), 'md'), 100)
      console.log(
        JSON.stringify({
          deletedThumbRebuild: {
            removedCount,
            smRecreated: smRecreated.length,
            mdRecreated: mdRecreated.length,
          },
        }),
      )
      return state
    })

    const afterDeleteRegenDb = await verifyDbIntegrity(profile, third, 100)
    expect(afterDeleteRegenDb.migrations).toEqual(appliedMigrations)
    expect(readOriginalHashes(profile, relPaths)).toEqual(initialOriginalHashes)
  })
})

test('T1.1 T1.2 · virtual layouts keep selection, hover uses md, shuffle repeats across pages', async ({}, info) => {
  await isolated(async (profile, dir) => {
    const files = await Promise.all(Array.from({ length: 72 }, (_, i) =>
      generateSinglePng(join(dir, 'tile-' + i + '.png'), i + 1, [240, 360, 180][i % 3], 240)))
    await launch(profile, async (page, app) => {
      const { sessionId, vaultId } = await getStatus(page)
      await withStubbedOpenDialog(app, files.map(f => f.path), async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, files.length)
      })
      const grid = page.getByTestId('masonry-grid')
      const cards = page.getByTestId('asset-card')
      const selected = cards.nth(6)
      await selected.click()
      const id = await selected.getAttribute('data-asset-id')
      const active = page.locator('[data-testid="asset-card"][aria-selected="true"]')
      const open = () => page.getByTestId('btn-discovery').click()
      for (const mode of ['justified', 'grid', 'justified']) {
        await open()
        await page.getByTestId('layout-' + mode).click()
        await expect(grid).toHaveAttribute('data-layout', mode)
        await expect(active).toHaveAttribute('data-asset-id', id!)
        await expect(active).toBeInViewport()
        await expect(active.locator('img.card-img-loaded')).toHaveCSS('object-fit', 'contain')
        expect(await cards.count()).toBeLessThan(files.length)
        const scroll = await page.locator('.grid-scroll').evaluate(async el => {
          const top = el.scrollTop
          let maxMounted = 0, empty = 0, previous = 0, longest = 0
          for (let i = 0; i <= 48; i++) {
            const now = await new Promise<number>(resolve => requestAnimationFrame(resolve))
            if (previous) longest = Math.max(longest, now - previous)
            previous = now
            const mounted = el.querySelectorAll('.masonry-card')
            maxMounted = Math.max(maxMounted, mounted.length)
            const viewport = el.getBoundingClientRect()
            if (!Array.from(mounted).some(card => {
              const rect = card.getBoundingClientRect()
              return rect.bottom > viewport.top && rect.top < viewport.bottom
            })) empty++
            el.scrollTop = top + Math.min(i, 48 - i) * 28
          }
          return { empty, maxMounted, longest }
        })
        console.log('T1 scroll smoke', mode, scroll)
        expect(scroll.empty).toBe(0)
        expect(scroll.maxMounted).toBeLessThan(files.length)
        await expect(active).toBeInViewport()
      }
      const requests: string[] = []
      page.on('request', r => { if (r.url().startsWith('crow-media:')) requests.push(r.url()) })
      // Let the last programmatic scroll settle before starting the pointer dwell.
      await active.scrollIntoViewIfNeeded()
      await expect(active.locator('img.card-img-loaded')).toBeVisible()
      await page.locator('.grid-scroll').evaluate(async el => {
        let top = el.scrollTop
        for (let stable = 0; stable < 2;) {
          await new Promise(requestAnimationFrame)
          stable = el.scrollTop === top ? stable + 1 : 0
          top = el.scrollTop
        }
      })
      await page.mouse.move(5, 5)
      await active.hover()
      await expect(page.getByTestId('hover-preview')).toBeVisible()
      // ERR-098: let quick reconcile refresh the grid without sending another pointermove.
      await page.evaluate(() => window.photoCrow.reconcile('quick'))
      await page.waitForTimeout(1400)
      await expect(active).toHaveAttribute('data-asset-id', id!)
      expect(await active.evaluate(card => card.matches(':hover'))).toBe(true)
      await expect(page.getByTestId('hover-preview')).toBeVisible()
      await page.screenshot({ path: info.outputPath('justified.png') })
      expect(requests.filter(url => url.includes(id!) && !url.startsWith('crow-media://thumb/md/'))).toEqual([])
      await page.locator('.grid-scroll').evaluate(node => { node.scrollTop += 120 })
      await expect(page.getByTestId('hover-preview')).toBeHidden()
      expect(await page.evaluate(s => window.photoCrow.viewHistory(s, 'status'), sessionId)).toEqual({ enabled: true, count: 0 })
      expect(existsSync(join(profile, 'view-history-v1-' + vaultId + '.log'))).toBe(false)
      const shuffled = (seed: number) => page.evaluate(async seed => {
        const api = window.photoCrow
        const query = { scope: 'all', discovery: { kind: 'random', seed } } as const
        let result = await api.queryAssets(query, null, 11)
        const ids = result.items.map(a => a.id)
        while (result.nextCursor && ids.length <= result.total) {
          result = await api.queryAssets(query, result.nextCursor, 11)
          ids.push(...result.items.map(a => a.id))
        }
        return ids
      }, seed)
      const order = await shuffled(0)
      expect(new Set(order).size).toBe(files.length)
      expect(order).toHaveLength(files.length)
      expect(await shuffled(1)).not.toEqual(order)
      await open()
      await page.getByTestId('shuffle-seed').fill('0')
      await page.getByTestId('discovery-random').click()
      await expect(cards.first()).toHaveAttribute('data-asset-id', order[0])
      await expect(page.getByLabel('Сортировка', { exact: true })).toHaveValue('random')
      await page.reload()
      await waitForGridReady(page, files.length)
      expect(await shuffled(0)).toEqual(order)
      console.log('T1 selection across 3 layouts, virtual cards', await cards.count(), 'of 72, seed 0 matched after reload, no hover write')
    })
  })
})

test('T1.3 · views isolated by Vault, disabled, snapshot denied, clear survives restart without losing search', async ({}, info) => {
  await isolated(async (profile, dir) => {
    const status = (page: Page) => page.evaluate(async () => {
      const api = window.photoCrow
      return api.viewHistory((await api.status()).sessionId, 'status')
    })
    const history = (page: Page) => page.evaluate(() => window.photoCrow.listSearchHistory())
    const expected = await launch(profile, async (page, app, guard) => {
      const items = await importForViewer(page, app, dir)
      const { sessionId, vaultId } = await getStatus(page)
      const entryId = await page.getByTestId('vault-switcher').inputValue()
      const open = () => page.getByTestId('btn-discovery').click()
      const cards = page.getByTestId('asset-card')
      const visit = async (index: number) => {
        await cards.nth(index).dblclick()
        await expect(page.getByTestId('viewer-stage')).toHaveAttribute('data-ready', 'true')
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('lightbox')).toHaveCount(0)
      }
      const firstId = await cards.first().getAttribute('data-asset-id')
      await visit(0)
      await expect.poll(() => status(page)).toEqual({ enabled: true, count: 1 })
      await open()
      await page.getByTestId('discovery-old').click()
      await expect(cards).toHaveCount(2)
      await expect(page.locator('[data-asset-id="' + firstId + '"]')).toHaveCount(0)
      await open()
      await page.getByTestId('views-enabled').click()
      await expect(page.getByTestId('views-enabled')).not.toBeChecked()
      await expect.poll(() => status(page)).toEqual({ enabled: false, count: 1 })
      await page.screenshot({ path: info.outputPath('views.png') })
      await page.keyboard.press('Escape')
      await visit(0)
      expect(await status(page)).toEqual({ enabled: false, count: 1 })
      await expect(cards).toHaveCount(2)
      await open()
      await page.getByTestId('discovery-reset').click()
      await expect(cards).toHaveCount(3)
      await page.evaluate(() => window.photoCrow.rememberSearch({
        version: 1, scope: 'all', match: 'all', conditions: [{ field: 'text', op: 'literal', value: 'Сова' }],
      }))
      const saved = await history(page)
      expect(saved).toHaveLength(1)
      const other = join(dir, 'Second')
      mkdirSync(other)
      for (const item of items) guard.allowAssetId(item.id)
      await withStubbedOpenDialog(app, [other], async () => {
        const created = await page.evaluate(() => window.photoCrow.createVault())
        expect(created?.ok).toBe(true)
      })
      expect((await getStatus(page)).vaultId).not.toBe(vaultId)
      expect(await status(page)).toEqual({ enabled: true, count: 0 })
      await expect(page.evaluate(id => window.photoCrow.viewHistory(id, 'clear'), sessionId)).rejects.toThrow()
      expect((await page.evaluate(id => window.photoCrow.switchVault(id), entryId)).ok).toBe(true)
      await page.reload()
      await waitForGridReady(page, 3)
      expect(await status(page)).toEqual({ enabled: false, count: 1 })
      await open()
      await page.getByTestId('views-enabled').click()
      await expect(page.getByTestId('views-enabled')).toBeChecked()
      await expect.poll(() => status(page)).toEqual({ enabled: true, count: 1 })
      await page.keyboard.press('Escape')
      const snapshot = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
      await page.getByTestId('btn-diagnostics').click()
      await page.getByTestId('diagnostics-modal').getByRole('listitem').filter({ hasText: snapshot.fileName })
        .getByRole('button', { name: 'Открыть только для чтения' }).click()
      await expect(page.getByTestId('readonly-banner')).toBeVisible()
      const snap = await getStatus(page)
      expect(snap.readOnly).toBe(true)
      await cards.nth(1).dblclick()
      await expect(page.getByTestId('viewer-image-error')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('lightbox')).toHaveCount(0)
      await open()
      await expect(page.getByTestId('views-enabled')).toBeDisabled()
      await expect(page.getByTestId('views-clear')).toBeDisabled()
      await page.keyboard.press('Escape')
      for (const action of ['record', 'clear', 'disable', 'enable'] as const) {
        await expect(page.evaluate(([session, action, id]) => action === 'record'
          ? window.photoCrow.viewHistory(session, action, id)
          : window.photoCrow.viewHistory(session, action), [snap.sessionId, action, items[1].id] as const)).rejects.toThrow(/READ_ONLY/)
      }
      expect(await status(page)).toEqual({ enabled: true, count: 1 })
      expect((await page.evaluate(id => window.photoCrow.switchVault(id), entryId)).ok).toBe(true)
      await page.reload()
      await waitForGridReady(page, 3)
      await open()
      await page.getByTestId('discovery-old').click()
      await expect(cards).toHaveCount(2)
      await visit(0)
      await expect(cards).toHaveCount(1)
      await open()
      await page.getByTestId('views-clear').click()
      await page.getByTestId('views-confirm').click()
      await expect.poll(() => status(page)).toEqual({ enabled: true, count: 0 })
      await expect(cards).toHaveCount(3)
      expect(await history(page)).toEqual(saved)
      return saved
    })
    await launch(profile, async page => {
      await waitForGridReady(page, 3)
      expect(await status(page)).toEqual({ enabled: true, count: 0 })
      expect(await history(page)).toEqual(expected)
      console.log('T1 two Vaults isolated, opt-out worked, snapshot denied 4 writes, restart 0 views and 1 search')
    })
  })
})

test('J2.3 · ERR-084 · read-only snapshot can search and replay but cannot change live search history', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app, guard) => {
      const assets = await importForViewer(page, app, workDir)
      const { vaultId } = await getStatus(page)
      const entryId = await page.getByTestId('vault-switcher').inputValue()
      const file = join(profile, 'search-history-v1-' + vaultId + '.json')
      const history = () => page.evaluate(() => window.photoCrow.listSearchHistory())
      const fileState = () => {
        const { ino, mtimeNs } = statSync(file, { bigint: true })
        return { ino, mtimeNs, bytes: readFileSync(file, 'utf8') }
      }
      const search = page.getByRole('searchbox', { name: 'Поиск по библиотеке' })
      const card = page.getByTestId('asset-card')
      const match = async (name: string) => {
        await expect(card).toHaveCount(1)
        await expect(card).toHaveAttribute('data-asset-id', assets.find(a => a.fileName === name + '.png')!.id)
      }
      const submit = async (name: string) => {
        await search.fill(name)
        await search.press('Enter')
        await match(name)
      }

      await submit('Сова')
      const saved = await history()
      expect(saved).toHaveLength(1)
      const before = fileState()
      expect(JSON.parse(before.bytes)).toEqual(saved)
      const snapshot = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
      for (const asset of assets) guard.allowAssetId(asset.id)
      await page.getByTestId('btn-diagnostics').click()
      await page.getByTestId('diagnostics-modal').getByRole('listitem').filter({ hasText: snapshot.fileName })
        .getByRole('button', { name: 'Открыть только для чтения' }).click()
      await expect(page.getByTestId('readonly-banner')).toBeVisible()
      expect(await getStatus(page)).toMatchObject({ vaultId, readOnly: true })

      await submit('Рысь')
      expect(await history()).toEqual(saved)
      expect(fileState()).toEqual(before)
      await expect(page.getByText('Не удалось сохранить запрос в локальной истории.')).toHaveCount(0)
      await page.getByTestId('btn-search-history').click()
      const repeat = page.getByTestId('history-repeat')
      await expect(repeat).toBeEnabled()
      await expect(repeat).toContainText('Сова')
      await expect(page.getByTestId('history-clear')).toBeDisabled()
      await repeat.click()
      await match('Сова')
      expect(fileState()).toEqual(before)

      await expect(page.evaluate(() => window.photoCrow.rememberSearch({
        version: 1, scope: 'all', match: 'all', conditions: [{ field: 'text', op: 'literal', value: 'Лиса' }],
      }))).rejects.toThrow(/READ_ONLY/)
      expect(fileState()).toEqual(before)
      await expect(page.evaluate(() => window.photoCrow.clearSearchHistory())).rejects.toThrow(/READ_ONLY/)
      expect(fileState()).toEqual(before)

      const live = await page.evaluate(id => window.photoCrow.switchVault(id), entryId)
      expect(live).toMatchObject({ ok: true, snapshot: { vaultId, readOnly: false } })
      await page.reload()
      await expect(page.getByTestId('readonly-banner')).toHaveCount(0)
      expect(await history()).toEqual(saved)
      expect(fileState()).toEqual(before)
      await page.getByTestId('btn-search-history').click()
      await expect(repeat).toContainText('Сова')
      await expect(page.getByTestId('history-clear')).toBeEnabled()
      console.log('ERR-084: Enter and replay matched the requested cards, file unchanged, both IPC mutations READ_ONLY, live history preserved')
    })
  })
})

test('J3 · limits, tag combinations, nested filters, versioned restart, export and reset', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const files = await Promise.all([1, 2, 3, 4].map(async n => {
      const path = join(workDir, 'ref-' + n + '.png')
      await sharp({ create: { width: 100 * n, height: 100, channels: 3, background: '#345678' } }).png().toFile(path)
      return path
    }))
    const visible = (page: Page) => page.getByTestId('asset-card').evaluateAll(cards =>
      cards.map(c => c.getAttribute('data-asset-id')).sort())
    const saved = await launch(profile, async (page, app) => {
      await getStatus(page)
      await withStubbedOpenDialog(app, files, async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 4)
      })
      const ids = (await listAssets(page)).items.sort((a,b) => a.fileName.localeCompare(b.fileName)).map(a => a.id)
      const [a,b,c] = await page.evaluate(async ids => {
        const api = window.photoCrow
        await api.setAssetsRating([ids[1]], 4)
        const a = await api.addTagByNameToAssets(ids.slice(0, 3), 'ёж')
        const b = await api.addTagByNameToAssets(ids.slice(1, 3), 'еж')
        const c = await api.addTagByNameToAssets(ids.slice(2), '空 🌿')
        return [a.id,b.id,c.id]
      }, ids)
      await page.reload()
      await waitForGridReady(page, 4)
      const open = () => page.getByTestId('btn-more-filters').click()
      const apply = () => page.getByTestId('filters-apply').click()
      const add = page.getByTestId('advanced-add')
      const field = page.getByTestId('advanced-field')
      const op = page.getByTestId('advanced-op')
      const min = page.getByTestId('advanced-min')
      const max = page.getByTestId('advanced-max')
      const check = async (...expected: string[]) => {
        await apply()
        await expect(page.getByTestId('filters-apply')).toHaveCount(0)
        await expect.poll(() => visible(page)).toEqual(expected.sort())
      }
      await open()
      await add.click()
      await apply()
      await expect(page.getByText('Укажите хотя бы одну границу.', { exact: true })).toBeVisible()
      await field.selectOption('width')
      await min.fill('0')
      await max.fill('200')
      await check(ids[0], ids[1])
      await open()
      await field.selectOption('tag')
      await page.getByTestId('advanced-tags').selectOption([a,b])
      await check(...ids.slice(0, 3))
      await open()
      await op.selectOption('all')
      await check(ids[1], ids[2])
      await open()
      await op.selectOption('exact')
      await check(ids[1])
      await open()
      await op.selectOption('any')
      await add.click()
      await field.nth(1).selectOption('tag')
      await op.nth(1).selectOption('none')
      await page.getByTestId('advanced-tags').nth(1).selectOption([c])
      await check(ids[0], ids[1])
      await open()
      await page.getByTestId('advanced-group-add').first().click()
      await page.getByTestId('advanced-match').nth(1).selectOption('any')
      await field.nth(2).selectOption('rating')
      await add.nth(1).click()
      await field.nth(3).selectOption('addedAt')
      await min.fill('1970-01-01')
      await max.fill('1970-01-01')
      await page.screenshot({ path: info.outputPath('advanced.png') })
      await check(ids[1])
      await expect(page.getByTestId('advanced-chip')).toContainText('ИЛИ')
      await page.getByTestId('btn-save-smart').click()
      await page.getByTestId('smart-name').fill('Ёж · 空')
      await page.getByTestId('smart-confirm').click()
      await expect(page.locator('[data-smart-id]')).toHaveCount(1)
      const [smart] = await page.evaluate(() => window.photoCrow.listSmartFolders())
      expect(smart.query.version).toBe(2)
      const refused = await page.evaluate(async smart => {
        const api = window.photoCrow
        const bad = { match: 'any', children: [
          { field: 'fileSize', op: 'range', min: 0 },
          { match: 'all', children: [{ field: 'rating', op: 'invalid' }] },
        ] } as never
        const results = await Promise.allSettled([
          api.queryAssets({ scope: 'all', advanced: bad }),
          api.createSmartFolder('Ошибка', { ...smart.query, version: 2, advanced: bad }),
        ])
        return results.map(r => r.status)
      }, smart)
      expect(refused).toEqual(['rejected', 'rejected'])
      return { smart, ids }
    })
    await launch(profile, async (page, app) => {
      await waitForGridReady(page, 4)
      await page.getByTestId('smart-open').click()
      await expect.poll(() => visible(page)).toEqual([saved.ids[1]])
      const path = join(workDir, 'advanced.json')
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
      }, path)
      await page.evaluate(() => window.photoCrow.exportMetadataJson())
      expect(JSON.parse(readFileSync(path, 'utf8')).extensions.smartFolders.items).toEqual([saved.smart])
      await page.getByTestId('advanced-chip').click()
      await page.getByTestId('advanced-reset').click()
      await page.getByTestId('filters-apply').click()
      await expect.poll(() => visible(page)).toEqual([...saved.ids].sort())
      await expect(page.getByTestId('advanced-chip')).toHaveCount(0)
      console.log('J3 any 123, all 23, exact 2, any except C 12, nested 2, invalid OR rejected twice, restored V2 and reset 1234')
    })
  })
})

test('G1 J2 DB-03 · inspector color and six filters persist by smart ID on restart', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const files = await Promise.all(['#457CA4', '#457CA8', '#AE3423'].map(async (background, i) => {
      const file = join(workDir, 'palette-' + i + '.png')
      await sharp({ create: { width: 120, height: 80, channels: 3, background } }).png().toFile(file)
      return file
    }))
    const order = (page: Page) => page.getByTestId('asset-card').evaluateAll(els =>
      els.map(e => e.getAttribute('data-asset-id')))
    const saved = await launch(profile, async (page, app) => {
      await getStatus(page)
      await withStubbedOpenDialog(app, files, async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 3)
      })
      const items = (await listAssets(page, 3)).items.sort((a, b) => a.fileName.localeCompare(b.fileName))
      const ids = items.map(a => a.id)
      const tag = await page.evaluate(async assets => {
        const api = window.photoCrow
        const { sessionId } = await api.status()
        const ids = assets.map(a => a.id)
        await api.setAssetsRating(ids, 5)
        for (const a of assets) {
          await api.addAssetSource(a.id, { url: 'https://art.example.test/picture' })
          await api.getPalette(sessionId, a.id, a.contentRev)
        }
        return api.addTagByNameToAssets(ids, 'Небо')
      }, items)
      await page.reload()
      await page.getByTestId('nav-all').click()
      await page.getByTestId('sidebar-tag-Небо').click()
      await page.getByLabel('Фильтр по рейтингу').selectOption('4+')
      await page.locator('[data-testid="asset-card"][data-asset-id="' + ids[0] + '"]').click()
      const swatch = page.getByTestId('palette-swatch').first()
      await expect(swatch).toHaveAttribute('data-hex', '#457CA4')
      await page.screenshot({ path: info.outputPath('palette.png') })
      await swatch.click()
      await expect.poll(() => order(page)).toEqual(ids.slice(0, 2))
      await page.getByTestId('btn-more-filters').click()
      const hex = page.getByTestId('color-filter')
      await expect(hex).toHaveValue('#457CA4')
      await hex.fill('#INVALID')
      await page.getByTestId('filters-apply').click()
      await expect(page.getByText('Укажите цвет в формате #RRGGBB.')).toBeVisible()
      await hex.fill('#457ca4')
      await page.getByTestId('filter-orientation').selectOption('landscape')
      await page.getByTestId('filter-domain').fill('ART.EXAMPLE.TEST')
      await page.getByTestId('filter-format').fill('.PNG')
      await page.getByTestId('color-tolerance').press('ArrowRight')
      await page.screenshot({ path: info.outputPath('filters.png') })
      await page.getByTestId('filters-apply').click()
      await expect(page.getByText('#457CA4 · ΔE ≤ 0.055')).toBeVisible()
      await page.getByTestId('btn-save-smart').click()
      await page.getByTestId('smart-name').fill('Небо')
      await page.getByTestId('smart-confirm').click()
      await expect(page.locator('[data-smart-id]')).toHaveCount(1)
      const [smart] = await page.evaluate(() => window.photoCrow.listSmartFolders())
      expect(smart.query.conditions.map(c => c.field).sort()).toEqual(['color', 'domain', 'format', 'orientation', 'rating', 'tag'])
      expect(smart.query.conditions).toContainEqual({ field: 'color', op: 'near', value: { hex: '#457CA4', tolerance: 0.055 } })
      expect(JSON.stringify(smart.query.conditions)).toContain(tag.id)
      expect(await order(page)).toEqual(ids.slice(0, 2))
      return { smart, ids: ids.slice(0, 2) }
    })
    await launch(profile, async (page, app) => {
      await page.getByTestId('nav-all').click()
      await waitForGridReady(page, 3)
      await page.locator('[data-smart-id="' + saved.smart.id + '"]').getByTestId('smart-open').click()
      await expect.poll(() => order(page)).toEqual(saved.ids)
      expect(await page.evaluate(id => window.photoCrow.getSmartFolder(id), saved.smart.id)).toEqual(saved.smart)
      const path = join(workDir, 'color.json')
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
      }, path)
      await page.evaluate(() => window.photoCrow.exportMetadataJson())
      const raw = readFileSync(path, 'utf8')
      expect(JSON.parse(raw).extensions.smartFolders.items).toEqual([saved.smart])
      expect(raw).not.toMatch(/asset_colors|ok_l|paletteVersion|assetColors/)
      await page.getByTestId('btn-more-filters').click()
      await page.getByTestId('color-tolerance').press('Home')
      await page.getByTestId('filters-apply').click()
      await expect.poll(() => order(page)).toEqual(saved.ids.slice(0, 1))
      await page.getByTestId('btn-more-filters').click()
      await page.getByRole('button', { name: 'Любой', exact: true }).click()
      await page.getByTestId('filters-apply').click()
      await waitForGridReady(page, 3)
      console.log('G1 restored 6 filters by smart ID, 2 ranked IDs, exact 1, color reset 3, no cache in export')
    })
  })
})

test('J2 DB-01 DB-03 · real v1 copy, five saved filters, search history, restart, orphan IDs and rollback', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const files: string[] = []
    for (let i = 0; i < 4; i++) {
      const path = join(workDir, 'sample-' + i + '.png')
      await generateSinglePng(path, 400 + i, i === 2 ? 80 : 120, 80)
      files.push(path)
    }
    mkdirSync(join(workDir, 'rollback'))
    const { build } = await import('vite')
    await build({
      configFile: false, logLevel: 'silent',
      build: { ssr: resolve('tests/helpers/upgrade-vault.ts'), target: 'node22', outDir: workDir, emptyOutDir: false,
        rollupOptions: { external: [/^node:/, 'better-sqlite3', 'sharp'], output: { format: 'cjs', entryFileNames: 'seed.cjs' } } },
    })
    const { createRequire } = await import('node:module')
    const seed: typeof import('./helpers/upgrade-vault') = createRequire(join(workDir, 'seed.cjs'))('./seed.cjs')
    const data = await seed.seedUpgrade(workDir, files)
    const backup = join(workDir, 'rollback')
    const assertFrozen = (dir: string, version: number) => {
      const db = new DatabaseSync(database(dir), { readOnly: true })
      try {
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
        expect(db.prepare("SELECT state FROM file_ops WHERE kind='purge'").get()?.state).toBe('attention')
        expect(db.prepare('SELECT tag_id FROM asset_tags ORDER BY asset_id').all().map(x => x.tag_id)).toEqual([data.tagId, data.tagId])
      } finally { db.close() }
    }
    assertFrozen(profile, 2)
    assertFrozen(backup, 1)
    const saved = await launch(profile, async page => {
      expect(await getStatus(page)).toMatchObject({ vaultId: data.vaultId, schema: 2 })
      await page.getByTestId('nav-all').click()
      await waitForGridReady(page, 3)
      await page.getByTestId('sidebar-tag-Отбор').click()
      await page.getByLabel('Фильтр по рейтингу').selectOption('4+')
      await page.getByTestId('btn-more-filters').click()
      await page.getByTestId('filter-orientation').selectOption('landscape')
      await page.getByTestId('filter-domain').fill('ART.EXAMPLE.TEST')
      await page.getByTestId('filter-format').fill('.PNG')
      await page.getByTestId('filters-apply').click()
      const search = page.getByRole('searchbox', { name: 'Поиск по библиотеке' })
      await search.fill('Проба')
      await search.press('Enter')
      const grid = page.getByTestId('masonry-grid')
      await expect(grid).toHaveAttribute('data-total-items', '2')
      // Both sidebar sections reset with the Vault session, but must never share a React key.
      await expect(page.getByTestId('btn-save-smart')).toHaveCount(1)
      await expect(page.getByTestId('btn-create-tag-group')).toHaveCount(1)
      await page.getByTestId('btn-save-smart').click()
      await page.getByTestId('smart-name').fill('Пробы')
      await page.getByTestId('smart-confirm').click()
      const row = page.locator('[data-smart-id]').first()
      await row.hover()
      await row.getByTestId('smart-rename').click()
      await page.getByTestId('smart-name').fill('Горизонтальные')
      await page.getByTestId('smart-confirm').click()
      await expect(row).toContainText('Горизонтальные')
      const smart = await page.evaluate(async folderId => {
        const api = window.photoCrow
        await api.createSmartFolder('В печать', { version: 1, scope: 'folder', folderId, match: 'all', conditions: [] })
        return api.listSmartFolders()
      }, data.folderId)
      expect(smart[0].query.conditions.map(c => c.field).sort()).toEqual(['domain', 'format', 'orientation', 'rating', 'tag', 'text'])
      const order = await page.getByTestId('asset-card').evaluateAll(els => els.map(e => e.getAttribute('data-asset-id')))
      expect([...order].sort()).toEqual(data.ids.slice(0, 2).sort())
      await page.screenshot({ path: info.outputPath('J2.png') })
      return { smart, order }
    })
    await launch(profile, async (page, app) => {
      await page.getByTestId('nav-all').click()
      await waitForGridReady(page, 3)
      expect(await page.evaluate(() => window.photoCrow.listSmartFolders())).toEqual(saved.smart)
      const byId = (id: string) => page.locator('[data-smart-id="' + id + '"]')
      const [first, second] = saved.smart
      const assertOrder = async () => {
        await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
        await expect.poll(() => page.getByTestId('asset-card').evaluateAll(els => els.map(e => e.getAttribute('data-asset-id')))).toEqual(saved.order)
      }
      await byId(first.id).getByTestId('smart-open').click()
      await assertOrder()
      await page.getByRole('button', { name: 'Сбросить', exact: true }).click()
      await waitForGridReady(page, 3)
      await page.getByTestId('btn-search-history').click()
      await page.getByTestId('history-repeat').first().click()
      await assertOrder()
      await page.getByTestId('btn-search-history').click()
      await page.getByTestId('history-clear').click()
      await expect(page.getByTestId('history-empty')).toBeVisible()
      await page.keyboard.press('Escape')
      const json = join(workDir, 'vault-v2.json')
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
      }, json)
      await page.evaluate(() => window.photoCrow.exportMetadataJson())
      const exported = JSON.parse(readFileSync(json, 'utf8'))
      expect(exported.extensions.smartFolders).toEqual({ version: 1, items: saved.smart })
      await page.evaluate(async ({ tagId, folderId }) => {
        await window.photoCrow.deleteTag(tagId)
        await window.photoCrow.deleteFolder(folderId)
      }, { tagId: data.tagId, folderId: data.folderId })
      await page.reload()
      await page.getByTestId('nav-all').click()
      for (const item of [first, second]) {
        await byId(item.id).getByTestId('smart-open').click()
        await expect(page.getByTestId('query-missing-ref')).toBeVisible()
        await expect(page.getByTestId('asset-card')).toHaveCount(0)
      }
      await byId(second.id).hover()
      await byId(second.id).getByTestId('smart-delete').click()
      await page.getByTestId('smart-confirm').click()
      await expect(byId(second.id)).toHaveCount(0)
      expect(await page.evaluate(() => window.photoCrow.listSmartFolders())).toEqual([first])
      await page.getByTestId('btn-search-history').click()
      await expect(page.getByTestId('history-empty')).toBeVisible()
    })
    await launch(backup, async page => {
      expect(await getStatus(page)).toMatchObject({ vaultId: data.vaultId, schema: 1 })
      expect(await page.evaluate(() => window.photoCrow.listSmartFolders())).toEqual([])
      await expect(page.getByTestId('btn-save-smart')).toHaveCount(0)
      expect(await page.evaluate(tagId => window.photoCrow.queryAssets({ scope: 'all', tagIds: [tagId] }).then(p => p.total), data.tagId)).toBe(2)
    })
    assertFrozen(backup, 1)
    expect(existsSync(join(workDir, 'legacy', data.pending))).toBe(true)
    console.log('J2 v1/v2 + dispatching + rollback + 2 ordered smart IDs + 5 filters + history + export + 2 missing IDs')
  })
})

test('v0.0.5 · JPEG, EXIF-rotated JPEG, PNG, static and animated WebP, reject corrupt file', async () => {
  await isolated(async (profile, workDir) => {
    const batch = await generateMixedBatch(join(workDir, 'mixed'))
    const sourceHashes = new Map(
      [
        batch.jpeg,
        batch.rotatedJpeg,
        batch.png,
        batch.staticWebp,
        batch.animatedWebp,
        batch.corruptJpeg,
      ].map(file => [file.path, file.sha256]),
    )

    const state = await launch(profile, async (page, app) => {
      const initial = await getStatus(page)
      expect(initial.schema).toBe(2)

      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await withStubbedOpenDialog(app, batch.allPaths, async () => {
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        const statusBar = page.locator('.status-bar[role="status"]')
        await expect(statusBar).toContainText('Всего: 5', { timeout: 30_000 })
        await expect(statusBar).toContainText('Импортировано: 5', { timeout: 30_000 })
        await expect(statusBar).toContainText('Пропущено: 0')
        await expect(statusBar).toContainText('Ошибки: 1')
      })

      await waitForGridReady(page, 5)
      await waitForVisibleImagesDecoded(page, 5)
      await waitForThumbsCount(join(thumbsDir(profile), 'sm'), 5)
      await waitForThumbsCount(join(thumbsDir(profile), 'md'), 5)
      return getStatus(page)
    })

    // All 6 source files remain untouched.
    for (const [srcPath, expectedSha] of sourceHashes) {
      expect(existsSync(srcPath)).toBe(true)
      expect(sha256Hex(readFileSync(srcPath))).toBe(expectedSha)
    }

    const db = new DatabaseSync(database(profile), { readOnly: true })
    try {
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
      expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0)
      expect(db.prepare('SELECT count(*) AS c FROM assets').get()?.c).toBe(5)
      expect(db.prepare('SELECT count(*) AS c FROM assets_fts').get()?.c).toBe(5)
      expect(db.prepare('SELECT count(*) AS c FROM assets_trigram_fts').get()?.c).toBe(5)

      const rotatedRow = db
        .prepare("SELECT id, width, height, content_rev FROM assets WHERE file_name = 'rotated.jpg'")
        .get() as { id: string; width: number; height: number; content_rev: number } | undefined
      expect(rotatedRow).toBeDefined()
      expect(rotatedRow!.height).toBeGreaterThan(rotatedRow!.width)
      expect(rotatedRow!.width).toBe(60)
      expect(rotatedRow!.height).toBe(120)

      const mimeTypes = (
        db.prepare('SELECT mime_type FROM assets ORDER BY mime_type').all() as Array<{ mime_type: string }>
      ).map(r => r.mime_type)
      expect(mimeTypes).toEqual(['image/jpeg', 'image/jpeg', 'image/png', 'image/webp', 'image/webp'])

      const ops = db
        .prepare('SELECT state, outcome, error_code FROM file_ops ORDER BY error_code')
        .all() as Array<{ state: string; outcome: string; error_code: string | null }>
      expect(ops.filter(o => o.state === 'done' && o.outcome === 'imported')).toHaveLength(5)
      const rejected = ops
        .filter(o => o.state === 'cancelled')
        .map(o => o.error_code)
        .sort()
      expect(rejected).toEqual(['CORRUPT_IMAGE'])

      // Verify generated portrait thumbnail on disk for EXIF-rotated JPEG.
      const smWebps = listFilesRecursive(join(thumbsDir(profile), 'sm'), '.webp')
      const rotatedThumb = smWebps.find(p => basename(p).startsWith(`${rotatedRow!.id}-${rotatedRow!.content_rev}-`))
      expect(rotatedThumb).toBeDefined()
      const thumbMeta = await sharp(rotatedThumb!).metadata()
      expect(thumbMeta.format).toBe('webp')
      expect(thumbMeta.height!).toBeGreaterThan(thumbMeta.width!)

      console.log(
        JSON.stringify({
          mixedBatch: {
            vaultId: state.vaultId,
            imported: 5,
            rejected,
            rotatedDims: [rotatedRow!.width, rotatedRow!.height],
            rotatedThumbDims: [thumbMeta.width, thumbMeta.height],
          },
        }),
      )
    } finally {
      db.close()
    }
  })
})

test('FS-08 · installed app rejects escaping rel_path in tampered DB', async () => {
  await isolated(async (profile, workDir) => {
    const src = await generateSinglePng(join(workDir, 'plate.png'), 19, 96, 72)

    const importedAsset = await launch(profile, async (page, app) => {
      await getStatus(page)
      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await withStubbedOpenDialog(app, [src.path], async () => {
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        await expect(page.locator('.status-bar[role="status"]')).toContainText('Всего: 1', { timeout: 30_000 })
      })
      const assetPage = await listAssets(page, 1)
      expect(assetPage.items).toHaveLength(1)
      return assetPage.items[0]
    })

    const outside = join(profile, 'foreign.png')
    const outsideBytes = readFileSync(src.path)
    copyFileSync(src.path, outside)

    const db = new DatabaseSync(database(profile))
    try {
      const rel = '../foreign.png'
      const edit = db.prepare('UPDATE assets SET rel_path = ?, rel_path_raw = ?, rel_path_ci = ? WHERE id = ?')
      expect(edit.run(rel, rel, rel, importedAsset.id).changes).toBe(1)
    } finally {
      db.close()
    }

    await launch(
      profile,
      async (page, app) => {
        const state = await getStatus(page)
        const assetUrl = `crow-media://asset/${importedAsset.id}?rev=1&session=${state.sessionId}`
        const originalUrl = `crow-media://original/${importedAsset.id}?rev=1&session=${state.sessionId}`
        const thumbUrl = `crow-media://thumb/sm/${importedAsset.id}?rev=1&recipe=${state.thumbRecipe}&session=${state.sessionId}`

        const statuses = await page.evaluate(
          async ({ assetUrl, originalUrl, thumbUrl }) => ({
            asset: (await fetch(assetUrl)).status,
            original: (await fetch(originalUrl)).status,
            thumb: (await fetch(thumbUrl)).status,
          }),
          { assetUrl, originalUrl, thumbUrl },
        )
        expect(statuses).toEqual({ asset: 403, original: 403, thumb: 403 })
        expect(await page.evaluate(id => window.photoCrow.prepareDrag([{ id, contentRev: 1 }]), importedAsset.id)).toBe(false)
        await app.evaluate(({ shell }) => {
          shell.showItemInFolder = () => { Object.assign(globalThis, { revealCalled: true }) }
        })
        expect(await page.evaluate(id => window.photoCrow.revealAssetInFolder(id), importedAsset.id))
          .toEqual({ ok: false, reason: 'FILE_UNAVAILABLE' })
        expect(await app.evaluate(() => Reflect.has(globalThis, 'revealCalled'))).toBe(false)
        console.log(JSON.stringify({ tamperedPath: statuses, externalBytesIntact: true }))
      },
      { setupGuard: g => g.allowAssetId(importedAsset.id) },
    )

    expect(readFileSync(outside).equals(outsideBytes)).toBe(true)
  })
})

test('DB-01 / ERR-007 · installed app rejects version 2 without uq_assets_present_path', async () => {
  await isolated(async profile => {
    await launch(profile, getStatus)
    const marker = join(admin(profile), 'vault.lock')
    const before = readFileSync(marker)
    const db = new DatabaseSync(database(profile))
    try {
      db.exec('DROP INDEX uq_assets_present_path')
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
    } finally {
      db.close()
    }
    await launch(
      profile,
      async page => {
        await expect(getStatus(page)).rejects.toThrow(/STORAGE_UNAVAILABLE/)
        await expect(page.getByRole('alert')).toContainText('Не удалось открыть')
        await expect(page.getByText(/сохраните папку библиотеки/i)).toBeVisible()
      },
      { allowConsoleErrors: true },
    )
    expect(readFileSync(marker)).toEqual(before)
    console.log(JSON.stringify({ schema: 2, missingIndex: 'rejected', diagnosticUnchanged: true }))
  })
})

test('A1/A2 DB-01 · a future version committed only in WAL is refused without checkpoint on two starts', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, getStatus)
    const file = database(profile)
    const donor = join(workDir, 'trial.db')
    copyFileSync(file, donor)
    const db = new DatabaseSync(donor)
    try {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE;
        CREATE TABLE trial (id INTEGER PRIMARY KEY);
        INSERT INTO schema_migrations VALUES (3,'0003_future.sql',1);
        PRAGMA user_version=3; COMMIT`)
      copyFileSync(donor + '-wal', file + '-wal')
    } finally { db.close() }
    const state = () => ({
      names: readdirSync(admin(profile)).sort(),
      bytes: [file, file + '-wal', join(admin(profile), 'vault.lock')].map(path => sha256Hex(readFileSync(path))),
    })
    const before = state()
    expect(readFileSync(file).readUInt32BE(60)).toBe(2)
    for (let i = 0; i < 2; i++) {
      await launch(profile, async page => {
        await expect(getStatus(page)).rejects.toThrow(/STORAGE_UNAVAILABLE/)
        await expect(page.getByRole('alert')).toContainText('Не удалось открыть')
      }, { allowConsoleErrors: true })
      expect(state()).toEqual(before)
    }
  })
})

test('v0.0.1 · refresh beyond 500 retains the visible row and cursor after import', async () => {
  await isolated(async (profile, workDir) => {
    const source = join(workDir, 'seed.png')
    await generateSinglePng(source, 1, 24, 24)
    const files = Array.from({ length: 710 }, (_, i) => {
      const path = join(workDir, `grid-${i}.png`)
      copyFileSync(source, path)
      return path
    })
    await launch(profile, async (page, app) => {
      const toolbar = page.getByRole('toolbar')
      const grid = page.getByTestId('masonry-grid')
      const scroll = page.locator('.grid-scroll')
      async function add(paths: string[], total: number) {
        await withStubbedOpenDialog(app, paths, async () => {
          await importSeparateCopies(page)
          await expect(grid).toHaveAttribute('data-total-items', String(total), { timeout: 100_000 })
          await expect(toolbar.getByRole('button', { name: 'Импорт файлов' })).toBeEnabled()
        })
      }
      await add(files.slice(0, 700), 700)
      await waitForVisibleImagesDecoded(page)
      await page.getByTestId('asset-card').first().click()
      await expect(page.getByTestId('inspector-detail')).toBeVisible()
      for (let count = 200; count <= 600; count += 100) {
        await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
        await expect(grid).toHaveAttribute('data-loaded-items', String(count), { timeout: 15_000 })
        expect(await scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
      }
      // Equal square cards. Position the viewport well inside the sixth page.
      await scroll.evaluate(el => { el.scrollTop = Math.round(el.scrollHeight * 0.91) })
      const readAnchor = () => grid.evaluate(el => {
        const top = el.getBoundingClientRect().top + el.parentElement!.scrollTop
        const card = Array.from(el.querySelectorAll<HTMLElement>('[data-asset-id]')).find(node => {
          const box = node.getBoundingClientRect()
          return box.top <= top + 12 && box.bottom > top
        })
        return card && { id: card.dataset.assetId!, offset: card.getBoundingClientRect().top - top }
      })
      await expect.poll(readAnchor).toBeDefined()
      const before = (await readAnchor())!
      await scroll.focus()
      await page.keyboard.press('Shift+f')
      await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
      await expect(page.getByTestId('viewer-stage')).toHaveAttribute('data-ready', 'true')
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('lightbox')).toHaveCount(0)
      await expect.poll(readAnchor).toEqual(before)
      console.log(JSON.stringify({ fullscreenReturn: 'same anchor + offset on sixth page' }))
      await add(files.slice(700), 710)
      await expect(grid).toHaveAttribute('data-loaded-items', '610')
      const restored = grid.locator(`[data-asset-id="${before.id}"]`)
      await expect(restored).toHaveCount(1)
      const offset = await restored.evaluate(card => {
        const canvas = card.parentElement!
        return card.getBoundingClientRect().top - canvas.getBoundingClientRect().top - canvas.parentElement!.scrollTop
      })
      expect(Math.abs(offset - before.offset)).toBeLessThanOrEqual(1)
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
      await expect(grid).toHaveAttribute('data-loaded-items', '710')
      await waitForVisibleImagesDecoded(page)
      console.log(JSON.stringify({ pagination: [600, 610, 710], anchorDelta: offset - before.offset }))
    })
  })
})

async function importSeparateCopies(page: Page) {
  await page.getByTestId('btn-capture').click()
  const modal = page.getByTestId('capture')
  await modal.getByRole('button', { name: /Совпадения/ }).click()
  await modal.locator('summary').click()
  await modal.getByRole('button', { name: 'Выбрать файлы' }).click()
}

async function importForViewer(page: Page, app: ElectronApplication, workDir: string) {
  await getStatus(page)
  const files = await Promise.all(['Сова.png', 'Рысь.png', 'Лиса.png'].map((name, i) =>
    generateSinglePng(join(workDir, name), i + 1, 800, 600)))
  await withStubbedOpenDialog(app, files.map(f => f.path), async () => {
    await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
    await waitForGridReady(page, files.length)
  })
  return (await listAssets(page, 3)).items
}

test('v0.0.3 · selection, original, wheel anchor, pan, fit, keyboard, fullscreen and return', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      const viewer = page.getByTestId('lightbox')
      const stage = page.getByTestId('viewer-stage')
      const image = page.getByTestId('viewer-image')
      const cards = page.getByTestId('asset-card')
      const selected = page.locator('[data-testid="asset-card"][aria-selected="true"]')
      const ids = () => selected.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-asset-id')))
      const fullscreen = () => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid') ?? null)
      const search = page.getByRole('searchbox', { name: 'Поиск по библиотеке' })
      await search.fill('png')
      await search.press('Space')
      await expect(viewer).toHaveCount(0)
      await search.press('Enter')
      await expect(page.getByText('Найдено: 3')).toBeVisible()
      await page.getByTestId('nav-inbox').click()
      await page.getByRole('slider').press('ArrowRight')
      const width = await page.getByRole('slider').inputValue()
      await cards.first().click()
      await page.locator('.grid-scroll').focus()
      await page.keyboard.press('Shift+ArrowRight')
      await expect(selected).toHaveCount(2)
      const original = await ids()
      await page.keyboard.press('Space')
      await expect(viewer).toHaveAttribute('data-asset-id', original[1]!)
      await expect(stage).toHaveAttribute('data-ready', 'true')
      await expect(image).toHaveAttribute('src', /^crow-media:\/\/asset\//)
      expect(await image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(800)
      await page.getByTestId('viewer-background-gray').click()
      await expect(stage).toHaveCSS('background-color', 'rgb(128, 128, 128)')
      await page.getByTestId('viewer-actual').click()
      await expect(page.getByTestId('viewer-zoom')).toHaveText('100%')
      await page.screenshot({ path: info.outputPath('viewer.png') })
      const bounds = async () => (await image.boundingBox())!
      const base = await bounds()
      const x = base.x + base.width * 0.6, y = base.y + base.height * 0.45
      await page.mouse.move(x, y)
      await page.mouse.wheel(0, -180)
      await expect.poll(async () => (await bounds()).width).toBeGreaterThan(base.width)
      const zoom = await bounds()
      expect((x - zoom.x) / zoom.width).toBeCloseTo(0.6, 3)
      expect((y - zoom.y) / zoom.height).toBeCloseTo(0.45, 3)
      await page.mouse.down()
      await page.mouse.move(x + 72, y + 45, { steps: 4 })
      await page.mouse.up()
      await expect.poll(async () => Math.round((await bounds()).x - zoom.x)).toBe(72)
      await expect.poll(async () => Math.round((await bounds()).y - zoom.y)).toBe(45)
      await page.keyboard.press('0')
      await expect(page.getByTestId('viewer-fit')).toHaveAttribute('aria-pressed', 'true')
      await page.keyboard.press('ArrowLeft')
      await expect(viewer).toHaveAttribute('data-asset-id', original[0]!)
      await page.keyboard.press('Shift+f')
      await expect.poll(fullscreen).toBe('lightbox')
      await page.keyboard.press('F11')
      await expect.poll(fullscreen).toBeNull()
      await expect(viewer).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(viewer).toHaveCount(0)
      await expect.poll(ids).toEqual(original)
      await expect(search).toHaveValue('png ')
      await expect(page.getByRole('slider')).toHaveValue(width)
      await cards.first().dblclick()
      await expect(viewer).toHaveAttribute('data-asset-id', original[0]!)
      await page.getByTestId('viewer-close').click()
      await expect.poll(ids).toEqual(original)
      await expect(page.getByTestId('drag-status')).toHaveAttribute('data-state', 'ready')
      await page.screenshot({ path: info.outputPath('return.png') })
      console.log(JSON.stringify({ originalWidth: 800, anchorStable: true, panPx: 72, keptSelection: 2, keptWidth: width }))
    })
  })
})

test('ERR-073 · rapid F11 or button exit before enter fullscreenchange keeps viewer open while Escape and DOM exit close it', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      const viewer = page.getByTestId('lightbox')
      const cards = page.getByTestId('asset-card')
      const selected = page.locator('[data-testid="asset-card"][aria-selected="true"]')
      const ids = () => selected.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-asset-id')))
      const fullscreen = () => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid') ?? null)
      const waitFrames = () => page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r())))))

      await cards.first().click()
      await page.locator('.grid-scroll').focus()
      await page.keyboard.press('Shift+ArrowRight')
      await expect(selected).toHaveCount(2)
      const original = await ids()

      // Hook requestFullscreen so F11 / button click fires in the microtask right after
      // fullscreenElement flips and BEFORE Blink dispatches the queued enter fullscreenchange.
      await page.evaluate(() => {
        const w = window as unknown as {
          __err073Mode?: 'f11' | 'button' | null
          __err073HitBeforeEnter?: boolean
          __err073EnterSeen?: boolean
          __err073Triggered?: boolean
          __err073ExitSeen?: boolean
        }
        w.__err073Mode = null
        w.__err073HitBeforeEnter = false
        w.__err073EnterSeen = false
        w.__err073Triggered = false
        w.__err073ExitSeen = false
        document.addEventListener('fullscreenchange', () => {
          if (document.fullscreenElement) w.__err073EnterSeen = true
          else if (w.__err073Triggered) w.__err073ExitSeen = true
        }, true)
        const orig = Element.prototype.requestFullscreen
        Element.prototype.requestFullscreen = function (...args: Parameters<typeof orig>) {
          w.__err073EnterSeen = false
          w.__err073HitBeforeEnter = false
          const p = orig.apply(this, args)
          return p.then(() => {
            const mode = w.__err073Mode
            if (!mode) return
            w.__err073Mode = null
            w.__err073Triggered = true
            w.__err073HitBeforeEnter = !w.__err073EnterSeen
            if (mode === 'f11') {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', code: 'F11', bubbles: true, cancelable: true }))
            } else {
              (document.querySelector('[data-testid="viewer-fullscreen"]') as HTMLButtonElement | null)?.click()
            }
          })
        }
      })
      const armRace = (mode: 'f11' | 'button') => page.evaluate(m => {
        const w = window as unknown as {
          __err073Mode?: 'f11' | 'button' | null
          __err073HitBeforeEnter?: boolean
          __err073Triggered?: boolean
          __err073ExitSeen?: boolean
        }
        w.__err073Triggered = false
        w.__err073ExitSeen = false
        w.__err073HitBeforeEnter = false
        w.__err073Mode = m
      }, mode)
      const raceSettled = () => page.evaluate(() => {
        const w = window as unknown as { __err073Triggered?: boolean; __err073ExitSeen?: boolean }
        return Boolean(w.__err073Triggered && w.__err073ExitSeen && !document.fullscreenElement)
      })

      await page.keyboard.press('Space')
      await expect(viewer).toBeVisible()

      // 1) Shift+F -> immediate F11 before enter fullscreenchange must keep viewer open.
      await armRace('f11')
      await page.keyboard.press('Shift+f')
      await expect.poll(raceSettled).toBe(true)
      await waitFrames()
      expect(await page.evaluate(() => (window as unknown as { __err073HitBeforeEnter: boolean }).__err073HitBeforeEnter)).toBe(true)
      await expect(viewer).toBeVisible()

      // 2) Shift+F -> immediate viewer-fullscreen button click before enter fullscreenchange must keep viewer open.
      await armRace('button')
      await page.keyboard.press('Shift+f')
      await expect.poll(raceSettled).toBe(true)
      await waitFrames()
      expect(await page.evaluate(() => (window as unknown as { __err073HitBeforeEnter: boolean }).__err073HitBeforeEnter)).toBe(true)
      await expect(viewer).toBeVisible()

      // 3) Escape in fullscreen still closes the viewer and preserves selection.
      await page.keyboard.press('Shift+f')
      await expect.poll(fullscreen).toBe('lightbox')
      await waitFrames()
      await page.keyboard.press('Escape')
      await expect(viewer).toHaveCount(0)
      await expect.poll(ids).toEqual(original)

      // 4) Direct DOM document.exitFullscreen() (external/Chromium Escape path) still closes the viewer.
      await page.keyboard.press('Space')
      await expect(viewer).toBeVisible()
      await page.keyboard.press('Shift+f')
      await expect.poll(fullscreen).toBe('lightbox')
      await waitFrames()
      await page.evaluate(() => document.exitFullscreen())
      await expect(viewer).toHaveCount(0)
      await expect.poll(ids).toEqual(original)
    })
  })
})

test('v0.0.5 · paste PNG, confirm URL outside editing, verify bytes and reopen', async () => {
  await isolated(async (profile, workDir) => {
    const src = await generateSinglePng(join(workDir, 'clipboard.png'), 84, 100, 90)
    const bytes = readFileSync(src.path).toString('base64')
    const item = await launch(profile, async (page, app) => {
      await getStatus(page)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus())
      // Substitute the event data to avoid reading or replacing the user's system clipboard.
      const paste = (data: string) => page.evaluate(raw => {
        const dt = new DataTransfer()
        dt.setData('text/plain', 'https://example.org/ignored')
        if (raw) dt.items.add(new File([Uint8Array.from(atob(raw), c => c.charCodeAt(0))], 'image.png', { type: 'image/png' }))
        return document.activeElement!.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: dt, bubbles: true, cancelable: true,
        }))
      }, data)
      const search = page.getByRole('searchbox')
      await search.first().focus()
      expect(await paste(bytes)).toBe(true)
      await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).focus()
      expect(await paste('')).toBe(false)
      await expect(page.getByTestId('capture').locator('input[type=url]')).toHaveValue('https://example.org/ignored')
      await page.getByTestId('capture').getByRole('button', { name: 'Закрыть окно' }).click()
      await expect(page.getByTestId('capture')).toHaveCount(0)
      expect((await listAssets(page, 1)).total).toBe(0)
      expect(await paste(bytes)).toBe(false)
      await expect(page.getByTestId('count-inbox')).toHaveText('1', { timeout: 10000 })
      await waitForGridReady(page, 1)
      return (await listAssets(page, 1)).items[0]
    })
    expect(item.fileName).toMatch(/^Clipboard-.*\.png$/)
    expect(readOriginalHashes(profile, [item.relPath]).get(item.relPath)).toBe(src.sha256)
    await launch(profile, async page => {
      await waitForGridReady(page, 1)
      await expect(page.getByTestId('asset-card')).toHaveAttribute('data-asset-id', item.id)
      console.log(JSON.stringify({ pasteEvent: 'synthetic PNG', originalHashMatches: true, sameIdAfterRestart: true }))
    })
  })
})

test('WEB-02 · refuse local URL, review SHA-256, skip, copy and open selected match', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      await getStatus(page)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus())
      const modal = page.getByTestId('capture')
      const button = (name: string) => modal.getByRole('button', { name, exact: true })
      await page.getByTestId('btn-capture').click()
      await modal.locator('#capture-url').fill('http://127.0.0.1/test.png')
      await button('Сохранить в Inbox').click()
      await expect(modal.getByRole('alert')).toContainText('Локальные')
      await button('Закрыть окно').click()
      const file = await generateSinglePng(join(workDir, 'Дубль.png'), 15, 120, 90)
      const add = (first = false) => withStubbedOpenDialog(app, [file.path], async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        if (first) await waitForGridReady(page, 1)
        else await expect(button('Пропустить')).toBeVisible()
      })
      await add(true)
      await add()
      await button('Пропустить').click()
      await expect(modal.getByRole('status')).toHaveText('Файл пропущен.')
      await button('Закрыть окно').click()
      expect((await listAssets(page)).total).toBe(1)
      await add()
      await button('Сохранить копию').click()
      await expect(modal.getByRole('status')).toContainText('копия')
      await button('Закрыть окно').click()
      await waitForGridReady(page, 2)
      await add()
      await expect(button('Открыть')).toBeDisabled()
      await modal.getByRole('radio').last().check()
      await button('Открыть').click()
      await expect(page.getByTestId('lightbox')).toBeVisible()
      expect((await listAssets(page)).total).toBe(2)
    })
  })
})

const previousVersion = process.env.PHOTO_CROW_PREVIOUS_VERSION ?? '0.9.0'
test(`v1.0.0 · compatible with a closed v${previousVersion} Vault`, async () => {
  test.skip(!process.env.PHOTO_CROW_PREVIOUS_EXE, `Requires the previous packaged ${previousVersion} executable`)
  expect(['0.0.3', '0.0.4', '0.0.5', '0.1.0', '0.5.0', '0.9.0']).toContain(previousVersion)
  await isolated(async (profile, workDir) => {
    const previous = await launch(profile, async (page, app) => {
      expect(await app.evaluate(({ app }) => app.getVersion())).toBe(previousVersion)
      const [item] = await importForViewer(page, app, workDir)
      await page.evaluate(async id => {
        await window.photoCrow.updateAssetMeta(id, { title: 'Старая работа', rating: 4 })
        await window.photoCrow.addTagByNameToAssets([id], 'Ёж')
      }, item.id)
      return { item, vaultId: (await getStatus(page)).vaultId }
    }, { previousBuild: true })
    await launch(profile, async (page, app) => {
      expect(await app.evaluate(({ app }) => app.getVersion())).toBe('1.0.0')
      expect(await getStatus(page)).toMatchObject({ vaultId: previous.vaultId, migrated: false, schema: 1 })
      await waitForGridReady(page, 3)
      const result = await page.evaluate(() => window.photoCrow.queryAssets({ scope: 'all', search: 'еж' }))
      expect(result.items).toHaveLength(1)
      expect(result.items[0]).toMatchObject({ id: previous.item.id, docid: previous.item.docid, title: 'Старая работа', rating: 4 })
      expect(readOriginalHashes(profile, [previous.item.relPath]).get(previous.item.relPath)).toBe(previous.item.sha256)
      console.log(JSON.stringify({ upgrade: `${previousVersion} to 1.0.0`, migrated: false, sameVaultIdDocidHashAndMetadata: true }))
    })
  })
})

test('v0.0.3 · trusted drag gestures hand complete original paths and icon to Electron', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      const assets = await importForViewer(page, app, workDir)
      const calls = () => app.evaluate(() => Reflect.get(globalThis, 'dragCalls') as string[][])
      await app.evaluate(({ BrowserWindow }) => {
        const dragCalls: string[][] = []
        Object.assign(globalThis, { dragCalls })
        BrowserWindow.getAllWindows()[0].webContents.startDrag = ({ file, files, icon }) => {
          const valid = typeof icon !== 'string' && !icon.isEmpty() && files && file === files[0]
          dragCalls.push(valid ? files : [])
        }
      })
      const card = page.getByTestId('asset-card').first()
      const paths = assets.map(a => join(vaultRoot(profile), a.relPath))
      const ready = () => expect(page.getByTestId('drag-status')).toHaveAttribute('data-state', 'ready')
      const gesture = async () => {
        await page.keyboard.down('Alt')
        const r = (await card.boundingBox())!
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + 80, y, { steps: 6 })
        await page.mouse.up()
        await page.keyboard.up('Alt')
      }
      await card.click()
      await ready()
      await page.evaluate(id => window.photoCrow.startDrag([{ id, contentRev: 1 }]), assets[0].id)
      await card.dispatchEvent('dragstart')
      expect(await calls()).toEqual([])
      await gesture()
      await expect.poll(calls).toEqual([paths.slice(0, 1)])
      await page.getByTestId('asset-card').nth(1).click({ modifiers: ['Control'] })
      await ready()
      await gesture()
      await expect.poll(calls).toEqual([paths.slice(0, 1), paths.slice(0, 2)])
      // Remove only the synthetic second file after preparation. No partial handoff.
      unlinkSync(paths[1])
      await gesture()
      await expect(page.getByTestId('drag-status')).toHaveAttribute('data-state', 'unavailable')
      expect(await calls()).toHaveLength(2)
      console.log(JSON.stringify({ startDrag: [1, 2], originalPaths: true, icon: true, staleSelectionRefused: true }))
    })
  })
})

test('v0.0.3 · native Windows FileDrop of single and multiple originals', async () => {
  test.skip(process.env.PHOTO_CROW_NATIVE_DROP !== '1', 'Requires an interactive Windows desktop')
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      const assets = await importForViewer(page, app, workDir)
      const cards = page.getByTestId('asset-card')
      const paths = assets.map(a => join(vaultRoot(profile), a.relPath))
      await cards.first().click()
      await expect(page.getByTestId('drag-status')).toHaveAttribute('data-state', 'ready')
      await checkNativeDrop(page, app, paths.slice(0, 1))
      await cards.nth(1).click({ modifiers: ['Control'] })
      await expect(page.getByTestId('drag-status')).toHaveAttribute('data-state', 'ready')
      await checkNativeDrop(page, app, paths.slice(0, 2))
      await expect(page.locator('[aria-selected="true"]')).toHaveCount(2)
    })
  })
})

test('v0.0.2 · folder dialog, deselection, cached preview and original after assignment', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const src = await generateSinglePng(join(workDir, 'art.png'), 51, 160, 120)
    await launch(profile, async (page, app) => {
      await getStatus(page)
      await withStubbedOpenDialog(app, [src.path], async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 1)
      })
      const [item] = (await listAssets(page, 1)).items
      const card = page.getByTestId('asset-card')
      const dialog = page.locator('dialog[open]')
      async function checkCenter() {
        await expect(dialog).toBeVisible()
        const offset = await dialog.evaluate(el => {
          const r = el.getBoundingClientRect()
          return [r.left + r.width / 2 - innerWidth / 2, r.top + r.height / 2 - innerHeight / 2]
        })
        console.log(JSON.stringify({ dialogOffset: offset }))
        expect.soft(Math.max(...offset.map(Math.abs))).toBeLessThanOrEqual(1)
      }
      await page.getByRole('button', { name: '+ Папка', exact: true }).click()
      await checkCenter()
      await page.screenshot({ path: info.outputPath('folder.png') })
      await page.getByRole('textbox', { name: 'Название новой папки' }).fill('Эскизы')
      await dialog.getByRole('button', { name: 'Создать', exact: true }).click()
      await expect(dialog).toBeHidden()
      await page.getByTestId('nav-unfoldered').click()
      await card.click()
      await expect(page.getByTestId('inspector-detail')).toBeVisible()
      await page.locator('.grid-scroll').click({ position: { x: 5, y: 5 } })
      await expect(card).toHaveAttribute('aria-selected', 'false')
      await card.click()
      await page.getByRole('button', { name: 'Снять выделение', exact: true }).click()
      await expect(card).toHaveAttribute('aria-selected', 'false')
      await card.click()
      await page.keyboard.press('Escape')
      await expect(card).toHaveAttribute('aria-selected', 'false')
      await card.click()
      await page.keyboard.press('t')
      await checkCenter()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await card.click()
      await page.keyboard.press('f')
      await checkCenter()
      await dialog.locator('.picker-item').filter({ hasText: 'Эскизы' }).click()
      await expect(page.getByTestId('count-unfoldered')).toHaveText('0')
      await expect(card).toHaveCount(0)
      await expect.soft(dialog).toBeHidden({ timeout: 1200 })
      if (await dialog.isVisible()) await page.keyboard.press('Escape')
      for (let i = 0; i < 4; i++) {
        await page.getByTitle('Эскизы', { exact: true }).click()
        await waitForGridReady(page, 1)
        await expect(card).toHaveAttribute('data-asset-id', item.id)
        await expect.soft(card.locator('img')).toHaveCSS('opacity', '1', { timeout: 1500 })
        await expect.soft(card.locator('.card-placeholder')).toHaveCount(0, { timeout: 300 })
        if (i < 3) {
          await page.getByTestId('nav-unfoldered').click()
          await expect(card).toHaveCount(0)
        }
      }
      await page.screenshot({ path: info.outputPath('assigned.png') })
      await expect(page.getByTestId('count-inbox')).toHaveText('1')
      expect(readOriginalHashes(profile, [item.relPath]).get(item.relPath)).toBe(src.sha256)
      await app.evaluate(({ shell }) => {
        shell.showItemInFolder = path => { Object.assign(globalThis, { revealedPath: path }) }
      })
      await card.click()
      await page.getByRole('button', { name: 'Показать в папке' }).click()
      await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, 'revealedPath')))
        .toBe(join(vaultRoot(profile), item.relPath))
      console.log(JSON.stringify({ folderVisits: 4, originalHashMatches: true, revealPathMatches: true }))
    })
  })
})

test('v0.0.2 · F/T/R (RU+EN), inspector, folders, tags, sources, Inbox, rating, notes, folder delete keeps assets', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const f1 = await generateSinglePng(join(workDir, 'hero.png'), 101, 160, 120)
    const f2 = await generateSinglePng(join(workDir, 'villain.png'), 102, 140, 180)
    const f3 = await generateSinglePng(join(workDir, 'prop.png'), 103, 120, 120)

    await launch(profile, async (page, app) => {
      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await withStubbedOpenDialog(app, [f1.path, f2.path, f3.path], async () => {
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        await expect(page.locator('.status-bar[role="status"]')).toContainText('Всего: 3', { timeout: 30_000 })
      })
      await waitForGridReady(page, 3)

      // All 3 newly imported works start in Inbox.
      await expect(page.getByTestId('count-inbox')).toHaveText('3')
      await page.getByTestId('nav-inbox').click()
      await waitForGridReady(page, 3)

      // Select first card and focus the grid scroll area.
      const firstCard = page.getByTestId('asset-card').first()
      const firstId = (await firstCard.getAttribute('data-asset-id'))!
      await firstCard.click()
      await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', firstId)
      await page.locator('.grid-scroll').focus()

      // Press physical KeyF with Russian layout key 'а' -> open folder picker and create folder.
      await page.evaluate(() => {
        document.querySelector('.grid-scroll')!.dispatchEvent(
          new KeyboardEvent('keydown', { code: 'KeyF', key: 'а', bubbles: true, cancelable: true }),
        )
      })
      const folderInput = page.getByRole('searchbox', { name: 'Поиск папки' })
      await expect(folderInput).toBeVisible()
      await folderInput.fill('Персонажи')
      await page.getByRole('button', { name: /Создать папку «Персонажи»/ }).click()
      await expect(folderInput).toBeHidden()
      // Assigning a folder must NOT remove the card from Inbox.
      await expect(page.getByTestId('count-inbox')).toHaveText('3')

      // Create nested subfolder via sidebar and verify cycle protection in Move dialog.
      await page.locator('.sidebar-row').first().hover()
      await page.getByRole('button', { name: 'Создать подпапку в Персонажи' }).click()
      const newFolderInput = page.getByRole('textbox', { name: 'Название новой папки' })
      await newFolderInput.fill('Герои')
      await page.getByRole('button', { name: 'Создать', exact: true }).click()
      await expect(newFolderInput).toBeHidden()

      // Open Move dialog for parent folder "Персонажи" -> neither itself nor child "Герои" is offered.
      const parentRow = page.locator('.sidebar-row').filter({ hasText: 'Персонажи' }).first()
      await parentRow.hover()
      await page.getByRole('button', { name: 'Переместить папку Персонажи' }).click()
      const moveDialog = page.locator('dialog.modal-dialog[open]')
      await expect(moveDialog).toContainText('Переместить папку «Персонажи»')
      await expect(moveDialog.locator('.picker-item', { hasText: 'Герои' })).toHaveCount(0)
      await moveDialog.getByRole('button', { name: 'Отмена' }).click()

      // Press physical KeyT with Russian layout key 'е' -> assign tags Кот, ёж, 3D.
      await page.locator('.grid-scroll').focus()
      await page.evaluate(() => {
        document.querySelector('.grid-scroll')!.dispatchEvent(
          new KeyboardEvent('keydown', { code: 'KeyT', key: 'е', bubbles: true, cancelable: true }),
        )
      })
      const tagInput = page.getByRole('textbox', { name: 'Поиск или новый тег' })
      await expect(tagInput).toBeVisible()
      for (const tag of ['Кот', 'ёж', '3D']) {
        await tagInput.fill(tag)
        await tagInput.press('Enter')
        await expect(tagInput).toHaveValue('')
      }
      await page.getByRole('button', { name: 'Готово', exact: true }).click()
      await expect(page.getByTestId('count-inbox')).toHaveText('3')

      // Digit4 sets rating 4.
      await page.locator('.grid-scroll').focus()
      await page.keyboard.press('Digit4')
      await expect(page.getByTestId('inspector-detail')).toContainText('Рейтинг (4/5)')

      // Text inputs MUST keep priority over F/T/R/1-5 shortcuts.
      const titleInput = page.getByRole('textbox', { name: 'Название работы' })
      await titleInput.fill('ftr123 арт')
      await titleInput.blur()
      await expect(page.locator('dialog.modal-dialog[open]')).toHaveCount(0)
      await expect(page.getByTestId('inspector-detail')).toContainText('Рейтинг (4/5)')

      const authorInput = page.getByRole('textbox', { name: 'Автор работы' })
      await authorInput.fill('Иван')
      await authorInput.blur()

      const notesInput = page.getByRole('textbox', { name: 'Заметки' })
      await notesInput.fill('заметка про ёжика ftr1')
      await notesInput.blur()

      // Add 2 sources, delete the primary -> second automatically becomes primary.
      const urlInput = page.getByRole('textbox', { name: 'URL источника' })
      await urlInput.fill('https://example.com/primary?id=1')
      await page.getByRole('button', { name: 'Добавить URL' }).click()
      await expect(page.locator('.source-item')).toHaveCount(1)
      await expect(page.locator('.source-item').first()).toContainText('Основной')

      await urlInput.fill('https://example.org/second?ref=2')
      await page.getByRole('button', { name: 'Добавить URL' }).click()
      await expect(page.locator('.source-item')).toHaveCount(2)
      await page.locator('.source-item').first().getByRole('button', { name: 'Удалить' }).click()
      await expect(page.locator('.source-item')).toHaveCount(1)
      await expect(page.locator('.source-item').first()).toContainText('example.org')
      await expect(page.locator('.source-item').first()).toContainText('Основной')

      // Capture 3-panel UI screenshot.
      await page.screenshot({ path: info.outputPath('installed-v002.png') })

      // Press physical KeyR with Russian layout key 'к' -> reviewed & advance to next card in Inbox.
      await page.locator('.grid-scroll').focus()
      await page.evaluate(() => {
        document.querySelector('.grid-scroll')!.dispatchEvent(
          new KeyboardEvent('keydown', { code: 'KeyR', key: 'к', bubbles: true, cancelable: true }),
        )
      })
      await expect(page.getByTestId('count-inbox')).toHaveText('2')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
      const nextId = await page.getByTestId('inspector-detail').getAttribute('data-asset-id')
      expect(nextId).not.toBe(firstId)

      // Return reviewed card to Inbox via Inspector.
      await page.getByTestId('nav-all').click()
      await page.locator(`[data-asset-id="${firstId}"]`).click()
      await expect(page.getByTestId('inspector-detail')).toContainText('Разобрано:')
      await page.getByRole('button', { name: 'Вернуть в Inbox' }).click()
      await expect(page.getByTestId('count-inbox')).toHaveText('3')

      // Delete parent folder branch -> preview counts descendants/memberships; assets & originals remain.
      await parentRow.hover()
      await page.getByRole('button', { name: 'Удалить папку Персонажи' }).click()
      const deleteDialog = page.locator('dialog.modal-dialog[open]')
      await expect(deleteDialog).toContainText('Дочерних папок: 1')
      await expect(deleteDialog).toContainText('Связей с работами: 1')
      await expect(deleteDialog).toContainText('Оригиналы на диске')
      await deleteDialog.getByRole('button', { name: 'Удалить папку' }).click()
      await expect(deleteDialog).toBeHidden()
      await expect(page.locator('.status-bar[role="status"]')).toContainText('Всего: 3')
      await expect(page.getByTestId('count-unfoldered')).toHaveText('3')

      console.log(JSON.stringify({ v002Workflow: 'passed', ruEnShortcuts: true, folderDeleteKeptAssets: 3 }))
    })
  })
})

test('v0.0.2 · FTS5, trigram, ё/е, tag rename across linked assets, filters & restart persistence', async () => {
  await isolated(async (profile, workDir) => {
    const fCloak = await generateSinglePng(join(workDir, 'red_cloak_v2.png'), 201, 100, 100)
    const fYo = await generateSinglePng(join(workDir, 'hedgehog.png'), 202, 100, 100)
    const fE = await generateSinglePng(join(workDir, 'mini_e.png'), 203, 100, 100)

    const initialVault = await launch(profile, async (page, app) => {
      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await withStubbedOpenDialog(app, [fCloak.path, fYo.path, fE.path], async () => {
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        await expect(page.locator('.status-bar[role="status"]')).toContainText('Всего: 3', { timeout: 30_000 })
      })
      await waitForGridReady(page, 3)

      const assets = (await listAssets(page, 10)).items
      const cloak = assets.find(a => a.fileName === 'red_cloak_v2.png')!
      const yo = assets.find(a => a.fileName === 'hedgehog.png')!
      const eItem = assets.find(a => a.fileName === 'mini_e.png')!

      // Seed titles, tags (Кот on 2 assets, ёж vs еж separate tags, 3D on cloak) via PhotoAPI.
      await page.evaluate(async ({ cloakId, yoId, eId }) => {
        const api = (window as Window & { photoCrow: PhotoAPI }).photoCrow
        await api.updateAssetMeta(cloakId, { title: 'Кот "рыжий"', notes: 'плащ героя' })
        await api.updateAssetMeta(yoId, { title: 'Колючий ёж', notes: 'лесной зверь' })
        await api.updateAssetMeta(eId, { title: 'Маленький ежик', notes: 'утро' })
        await api.addTagByNameToAssets([cloakId, yoId], 'Кот')
        await api.addTagByNameToAssets([yoId], 'ёж')
        await api.addTagByNameToAssets([eId], 'еж')
        await api.addTagByNameToAssets([cloakId], '3D')
      }, { cloakId: cloak.id, yoId: yo.id, eId: eItem.id })

      await page.reload()
      await waitForGridReady(page, 3)
      await page.getByTestId('nav-all').click()
      const search = page.getByRole('searchbox', { name: 'Поиск по библиотеке' })

      // Check ёж and еж both find both assets.
      await search.fill('ёж')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')

      await search.fill('еж')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')

      // Check Кот, 3D, trigram cloak, quotes, and special FTS chars.
      await search.fill('Кот')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')

      await search.fill('3D')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')

      await search.fill('cloak')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')

      await search.fill('"рыжий"')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')

      await search.fill('NOT OR * () : ^')
      await search.press('Enter')
      await expect(page.getByText('Ничего не найдено')).toBeVisible()

      await page.getByRole('button', { name: 'Сбросить фильтры' }).click()

      // Exact tag filter for #ёж returns ONLY hedgehog.png (not mini_e.png).
      await page.getByTestId('sidebar-tag-ёж').click()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')
      await expect(page.getByTestId('asset-card').first()).toHaveAttribute('data-asset-id', yo.id)
      await page.getByRole('button', { name: 'Сбросить', exact: true }).click()

      // Rename tag "Кот" -> "Рысь" across both linked works via sidebar UI.
      const catRow = page.locator('.sidebar-row').filter({ hasText: '#Кот' }).first()
      await catRow.hover()
      await page.getByRole('button', { name: 'Переименовать тег Кот' }).click()
      const renameInput = page.getByRole('textbox', { name: 'Новое название тега' })
      await renameInput.fill('Рысь')
      await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
      await expect(renameInput).toBeHidden()

      await search.fill('Рысь')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')

      await search.fill('Кот')
      await search.press('Enter')
      // Only cloak still has 'Кот' in its title; yo is no longer tagged 'Кот'.
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')

      return getStatus(page)
    })

    // Restart app and confirm persistence + updated FTS search.
    await launch(profile, async page => {
      const state = await getStatus(page)
      expect(state.migrated).toBe(false)
      expect(state.vaultId).toBe(initialVault.vaultId)
      const search = page.getByRole('searchbox', { name: 'Поиск по библиотеке' })
      await search.fill('Рысь')
      await search.press('Enter')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
      console.log(JSON.stringify({ v002FtsPersistence: 'passed', renamedTagMatchesAfterRestart: 2 }))
    })

    // Verify closed DB integrity and schema_migrations = [1, 2].
    await verifyDbIntegrity(profile, initialVault, 3)
  })
})

test('v0.0.4 · trash, undo/redo, replace-in-trash block, purge and recycle bin return (FS-05)', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const a = await generateSinglePng(join(workDir, 'a.png'), 11, 140, 120)
    const b = await generateSinglePng(join(workDir, 'b.png'), 22, 140, 120)
    await launch(profile, async (page, app) => {
      await getStatus(page)
      await withStubbedOpenDialog(app, [a.path, b.path], async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 2)
      })
      const items = (await listAssets(page, 10)).items
      const first = items[0]
      const second = items[1]

      // Select first card, soft delete with Delete, Undo with Ctrl+Z, Redo with Ctrl+Shift+Z.
      await page.locator(`[data-testid="asset-card"][data-asset-id="${first.id}"]`).click()
      await page.locator('.grid-scroll').focus()
      await page.keyboard.press('Delete')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')
      // Original must still be on disk after soft trash.
      const firstAbs = join(vaultRoot(profile), first.relPath)
      expect(existsSync(firstAbs)).toBe(true)

      await page.keyboard.press('Control+z')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
      await page.keyboard.press('Control+Shift+z')
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')

      // Trash second asset and replace its file externally before purge.
      const secondAbs = join(vaultRoot(profile), second.relPath)
      await page.evaluate(id => window.photoCrow.trashAssets([id]), second.id)
      const replacementBytes = Buffer.from('EXTERNAL REPLACEMENT MUST SURVIVE PURGE')
      unlinkSync(secondAbs)
      writeFileSync(secondAbs, replacementBytes)

      // Open Trash UI: verify zero crow-media:// requests inside Trash placeholder view (EXP-010).
      await page.getByTestId('nav-trash').click()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
      expect(await page.locator('img[src^="crow-media://"]').count()).toBe(0)
      await page.screenshot({ path: info.outputPath('trash.png') })

      // Intercept shell.trashItem (unless PHOTO_CROW_REAL_TRASH=1) so owner's Recycle Bin stays clean.
      const useRealTrash = process.env.PHOTO_CROW_REAL_TRASH === '1'
      if (!useRealTrash) {
        await app.evaluate(({ shell }) => {
          const trashed: string[] = []
          Object.assign(globalThis, { trashedPaths: trashed })
          shell.trashItem = async (target: string) => {
            const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
            trashed.push(target)
            fs.unlinkSync(target)
          }
        })
      }

      const purgeRes = await page.evaluate(ids => window.photoCrow.purgeAssets(ids), [first.id, second.id])
      expect(purgeRes, JSON.stringify(purgeRes)).toMatchObject({ purged: 1, attention: 1 })
      // Replacement file must remain untouched!
      expect(readFileSync(secondAbs).equals(replacementBytes)).toBe(true)

      // Undo stack must have pruned the purged asset (`first`); `second` has an active attention op so undo affects nothing.
      const undoState = await page.evaluate(() => window.photoCrow.getUndoState())
      expect(undoState.canUndo).toBe(true)
      const undone = await page.evaluate(() => window.photoCrow.undo())
      expect(undone.affectedAssetIds).toEqual([])

      // Simulate returning the purged file from Recycle Bin to pending-trash/<op_id>/.
      const db = new DatabaseSync(database(profile), { readOnly: true })
      const opRow = db.prepare("SELECT op_id, payload_json FROM file_ops WHERE kind = 'purge' AND outcome = 'purged'").get() as {
        op_id: string
        payload_json: string
      }
      db.close()
      const payload = JSON.parse(opRow.payload_json) as { pendingRel: string }
      const pendingAbs = join(vaultRoot(profile), payload.pendingRel)
      mkdirSync(dirname(pendingAbs), { recursive: true })
      copyFileSync(sha256Hex(readFileSync(a.path)) === first.sha256 ? a.path : b.path, pendingAbs)
      // Occupy original path so restore must preserve BOTH files using a suffixed name!
      const obstacleBytes = Buffer.from('NEW WORK AT OLD PATH')
      writeFileSync(firstAbs, obstacleBytes)

      const diag = await page.evaluate(() => window.photoCrow.getDiagnostics())
      expect(diag.returnedTrash.length).toBeGreaterThanOrEqual(1)
      const returned = diag.returnedTrash.find(r => r.opId === opRow.op_id)!
      const restored = await page.evaluate(opId => window.photoCrow.restoreReturnedTrash(opId), returned.opId)
      expect(restored.usedFallbackName).toBe(true)
      expect(readFileSync(firstAbs).equals(obstacleBytes)).toBe(true)
      expect(existsSync(join(vaultRoot(profile), restored.restoredPath))).toBe(true)
      console.log(JSON.stringify({ fs05: 'passed', realTrash: useRealTrash, replacementPreserved: true, returnedWithoutOverwrite: true }))
    })
  })
})

test('v0.0.4 · reconcile, swap, missing+occupy, same-size modify (FS-03, FS-04, FS-09)', async () => {
  await isolated(async (profile, workDir) => {
    const a = await generateSinglePng(join(workDir, 'swap-a.png'), 31, 160, 120)
    const b = await generateSinglePng(join(workDir, 'swap-b.png'), 32, 160, 120)
    const c = await generateSinglePng(join(workDir, 'miss-c.png'), 33, 160, 120)
    const d = await generateSinglePng(join(workDir, 'mod-d.png'), 34, 160, 120)
    await launch(profile, async (page, app, guard) => {
      await getStatus(page)
      await withStubbedOpenDialog(app, [a.path, b.path, c.path, d.path], async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 4)
      })
      const items = (await listAssets(page, 10)).items
      const bySha = new Map(items.map(i => [i.sha256, i]))
      const ia = bySha.get(a.sha256)!
      const ib = bySha.get(b.sha256)!
      const ic = bySha.get(c.sha256)!
      const id = bySha.get(d.sha256)!
      // Corrupted IEND CRC on mod-d.png triggers expected 403 on rev=2 thumbnail.
      guard.allowAssetId(id.id)

      await page.evaluate(assetId => window.photoCrow.addTagByNameToAssets([assetId], 'СвапТег'), ia.id)

      // 1. Swap A and B on disk.
      const absA = join(vaultRoot(profile), ia.relPath)
      const absB = join(vaultRoot(profile), ib.relPath)
      const tmp = join(vaultRoot(profile), '.swap-tmp')
      renameSync(absA, tmp)
      renameSync(absB, absA)
      renameSync(tmp, absB)

      // 2. Replace C with a totally different valid PNG (FS-04: old card goes missing, new adopted).
      const absC = join(vaultRoot(profile), ic.relPath)
      const newC = await generateSinglePng(join(workDir, 'new-c.png'), 99, 120, 120)
      unlinkSync(absC)
      copyFileSync(newC.path, absC)

      // 3. In-place modify D with a DIFFERENT valid PNG bytes? Wait: keep EXACT same size & mtime (FS-09).
      const absD = join(vaultRoot(profile), id.relPath)
      const origStat = statSync(absD)
      const origBuf = Buffer.from(readFileSync(absD))
      const modBuf = Buffer.from(origBuf)
      modBuf[modBuf.length - 1] = modBuf[modBuf.length - 1] ^ 0xff
      writeFileSync(absD, modBuf)
      utimesSync(absD, origStat.atime, origStat.mtime)

      // Quick reconcile detects swap & missing+occupy, skips D because size+mtime match.
      const quick = await page.evaluate(() => window.photoCrow.reconcile('quick'))
      expect(quick.partialScan).toBe(false)
      expect(quick.swapped).toBe(2)

      // Full reconcile hashes D and catches same-size/mtime modification!
      const full = await page.evaluate(() => window.photoCrow.reconcile('full'))
      expect(full.partialScan).toBe(false)
      const diag = await page.evaluate(() => window.photoCrow.getDiagnostics())
      // Either swapped kept ia's id & tag intact:
      const detailA = await page.evaluate(assetId => window.photoCrow.getAssetDetail(assetId), ia.id)
      expect(detailA?.relPath).toBe(ib.relPath)
      expect(detailA?.tags.some(t => t.name === 'СвапТег')).toBe(true)
      // D triggered conflict or content bump (either in quick if sub-ms mtime shifted, or in full):
      const detailD = await page.evaluate(assetId => window.photoCrow.getAssetDetail(assetId), id.id)
      const dChanged = diag.conflicts.some(cf => cf.paths.some(p => p.includes('mod-d')))
      expect(
        dChanged || (quick.updatedContent + full.updatedContent) > 0 || (detailD?.contentRev ?? 1) > 1,
        JSON.stringify({ quick, full, conflicts: diag.conflicts, detailDRev: detailD?.contentRev }),
      ).toBe(true)
      console.log(JSON.stringify({ fs03_04_09: 'passed', swapped: quick.swapped, conflicts: diag.conflicts.length, updatedContent: full.updatedContent }))
    })
  })
})

test('v0.0.4 · diagnostics, snapshot, isolated restore, maintenance, export and multi-vault switch (DB-02, DB-03, FS-07)', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const src = await generateSinglePng(join(workDir, 'keep.png'), 42, 160, 120)
    const secondVaultDir = join(workDir, 'SecondVault')
    mkdirSync(secondVaultDir, { recursive: true })
    const restoreDir = join(workDir, 'RestoredCopy')
    mkdirSync(restoreDir, { recursive: true })
    const exportDir = join(workDir, 'ExportCol')
    mkdirSync(exportDir, { recursive: true })
    const exportJsonPath = join(workDir, 'metadata-export.json')

    await launch(profile, async (page, app) => {
      const initial = await getStatus(page)
      await withStubbedOpenDialog(app, [src.path], async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 1)
      })
      const [item] = (await listAssets(page, 1)).items
      const folder = await page.evaluate(() => window.photoCrow.createFolder({ name: 'Экспорт' }))
      await page.evaluate(
        ({ id, fid }) => window.photoCrow.setAssetsFolder([id], fid, true),
        { id: item.id, fid: folder.id },
      )

      // Open Diagnostics panel, create snapshot, capture screenshot.
      await page.getByTestId('btn-diagnostics').click()
      await expect(page.getByTestId('diagnostics-modal')).toBeVisible()
      await page.getByTestId('diag-create-snapshot').click()
      await expect(page.getByTestId('diagnostics-modal')).toContainText('Оригиналы хранятся отдельно')
      await page.screenshot({ path: info.outputPath('diagnostics.png') })
      await page.keyboard.press('Escape')

      // Maintenance: FTS rebuild + VACUUM (DB-02).
      const maint = await page.evaluate(() => window.photoCrow.runMaintenance({ rebuildFts: true, vacuum: true }))
      expect(maint.integrityOk).toBe(true)
      expect(maint.foreignKeysOk).toBe(true)
      expect(maint.fts?.ok).toBe(true)
      expect(maint.vacuumed).toBe(true)

      // Export metadata JSON (stub save dialog).
      await app.evaluate(({ dialog }, filePath) => {
        const prev = dialog.showSaveDialog.bind(dialog)
        Object.assign(globalThis, { __prevSave: prev })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
      }, exportJsonPath)
      const jsonExport = await page.evaluate(() => window.photoCrow.exportMetadataJson())
      await app.evaluate(({ dialog }) => {
        dialog.showSaveDialog = Reflect.get(globalThis, '__prevSave')
      })
      expect(jsonExport?.assetCount).toBe(1)
      const exportedText = readFileSync(exportJsonPath, 'utf8')
      expect(exportedText).not.toContain('docid')
      expect(exportedText).not.toContain('file_ops')
      const portable = JSON.parse(exportedText)
      expect(portable.formatVersion).toBe(1)
      expect(portable.assets).toHaveLength(1)
      expect(portable.assets[0]).toMatchObject({ id: item.id, folderIds: [folder.id], sha256: item.sha256 })
      expect(portable.extensions.folderMemberships).toEqual({
        version: 1, items: [{ assetId: item.id, folderId: folder.id, addedAt: expect.any(Number) }],
      })

      // Export folder collection (stub open dialog).
      await withStubbedOpenDialog(app, [exportDir], async () => {
        const colExport = await page.evaluate(fid => window.photoCrow.exportFolderCollection(fid), folder.id)
        expect(colExport?.exportedFiles).toBe(1)
      })
      expect(existsSync(join(exportDir, 'manifest.json'))).toBe(true)

      // Restore snapshot into isolated directory (DB-03).
      const diag = await page.evaluate(() => window.photoCrow.getDiagnostics())
      const snapName = diag.snapshots[0].fileName
      const vaults = await page.evaluate(() => window.photoCrow.listVaults())
      const activeEntry = vaults.find(v => v.isActive)!
      // A synchronous restore in Main cannot service this timer between copying
      // the first fixture and publishing the completed clone's manifest.
      const firstName = '000-copy-0.bin'
      const block = Buffer.alloc(64 * 1024, 0x42)
      for (let i = 0; i < 128; i++) {
        writeFileSync(join(vaultRoot(profile), `000-copy-${i}.bin`), block)
      }
      await app.evaluate((_, { first, manifest }) => {
        const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
        const probe = { ticked: false, timer: setInterval(() => {
          if (fs.existsSync(first) && !fs.existsSync(manifest)) probe.ticked = true
        }, 1) }
        Object.assign(globalThis, { restoreProbe: probe })
      }, { first: join(restoreDir, firstName), manifest: join(restoreDir, '.photocrow', 'vault.json') })
      await withStubbedOpenDialog(app, [restoreDir], async () => {
        const report = await page.evaluate(
          ({ eid, sname }) => window.photoCrow.restoreSnapshot(eid, sname, true),
          { eid: activeEntry.id, sname: snapName },
        )
        expect(report?.ftsOk).toBe(true)
        expect(report?.verifiedOriginals).toBe(1)
        expect(report?.vaultId).not.toBe(initial.vaultId)
        expect(await app.evaluate(() => {
          const probe = Reflect.get(globalThis, 'restoreProbe')
          clearInterval(probe.timer)
          return probe.ticked
        })).toBe(true)
        expect(readFileSync(join(restoreDir, firstName)).equals(block)).toBe(true)
        const entry = report!.registeredVaultEntryId!
        const clone = await page.evaluate(id => window.photoCrow.switchVault(id), entry)
        if (!clone.ok) throw new Error('Failed to open verified clone')
        await expect(page.getByTestId('vault-switcher')).toHaveValue(entry)
        expect(clone.snapshot.vaultId).toBe(report!.vaultId)
        const original = `crow-media://original/${item.id}?rev=${item.contentRev}&session=${clone.snapshot.sessionId}`
        const bytes = await page.evaluate(async url => {
          const response = await fetch(url)
          if (!response.ok) throw new Error('Clone original refused: ' + response.status)
          return Array.from(new Uint8Array(await response.arrayBuffer()))
        }, original)
        expect(sha256Hex(Buffer.from(bytes))).toBe(src.sha256)
        await waitForGridReady(page, 1)
        console.log(JSON.stringify({ mainResponsiveDuringCopy: true, cloneOriginalAndPreview: true }))
      })

      // Create & switch to second Vault (FS-07).
      await withStubbedOpenDialog(app, [secondVaultDir], async () => {
        const created = await page.evaluate(() => window.photoCrow.createVault())
        expect(created?.ok).toBe(true)
        if (created?.ok) {
          expect(created.snapshot.vaultId).not.toBe(initial.vaultId)
          expect(created.snapshot.assetCount).toBe(0)
          expect(created.snapshot.canUndo).toBe(false)
        }
      })
      // Switch back to original Vault.
      const back = await page.evaluate(eid => window.photoCrow.switchVault(eid), activeEntry.id)
      expect(back.ok).toBe(true)
      if (back.ok) {
        expect(back.snapshot.vaultId).toBe(initial.vaultId)
        expect(back.snapshot.assetCount).toBe(1)
      }
      console.log(JSON.stringify({ db02_03_fs07: 'passed', restoredCloneIdDiffers: true, vaultSwitchIsolated: true }))
    })
  })
})

test('v0.0.4 · v0.0.3 review fixes: active-filter paste notice and ERR-019 hardlink denial', async () => {
  await isolated(async (profile, workDir) => {
    const pasted = await generateSinglePng(join(workDir, 'pasted.png'), 55, 100, 100)
    const pngBytes = readFileSync(pasted.path)
    await launch(profile, async page => {
      await getStatus(page)
      // Activate 'missing' filter so a pasted Inbox PNG is hidden by the active filter.
      await page.getByTestId('nav-missing').click()
      await expect(page.getByTestId('nav-missing')).toHaveAttribute('aria-current', 'page')
      await page.evaluate(raw => {
        const file = new File([new Uint8Array(raw)], 'paste.png', { type: 'image/png' })
        const data = new DataTransfer()
        data.items.add(file)
        window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }))
      }, [...pngBytes])
      await expect(page.getByTestId('notice-banner')).toBeVisible()
      await expect(page.getByTestId('notice-banner')).toContainText('Inbox')
      await page.getByTestId('notice-banner').getByRole('button', { name: 'Открыть Inbox' }).click()
      await waitForGridReady(page, 1)
    })

    // ERR-019: hardlink alias in YYYY/MM pointing to .photocrow/vault.json MUST return 403 on crow-media://.
    const aliasRel = '2026/01/alias-err019.png'
    const aliasAbs = join(vaultRoot(profile), aliasRel)
    const vaultJsonAbs = join(vaultRoot(profile), '.photocrow', 'vault.json')
    const vjStat = statSync(vaultJsonAbs)
    const vjSha = sha256Hex(readFileSync(vaultJsonAbs))
    const aliasId = randomUUID()
    const now = Date.now()
    const db = new DatabaseSync(database(profile))
    db.prepare(`
      INSERT INTO assets(
        id, rel_path, rel_path_raw, rel_path_ci, file_name, ext, media_kind, mime_type,
        file_size, file_mtime_ms, file_identity, width, height, sha256,
        added_at, created_at, modified_at, extra_json
      ) VALUES (?, ?, ?, ?, 'alias-err019.png', 'png', 'image', 'image/png', ?, ?, ?, 1, 1, ?, ?, ?, ?, '{}')
    `).run(
      aliasId, aliasRel, aliasRel, aliasRel.toLowerCase(),
      vjStat.size, Math.floor(vjStat.mtimeMs), null, vjSha, now, now, now,
    )
    db.close()

    await launch(profile, async (page, _app, guard) => {
      const snap = await getStatus(page)
      mkdirSync(dirname(aliasAbs), { recursive: true })
      linkSync(vaultJsonAbs, aliasAbs)
      const aliasUrl = `crow-media://asset/${aliasId}?rev=1&session=${snap.sessionId}`
      guard.allowUrl(aliasUrl)
      const status = await page.evaluate(async url => (await fetch(url)).status, aliasUrl)
      expect(status).toBe(403)
      console.log(JSON.stringify({ v003ReviewFixes: 'passed', activeFilterNotice: true, err019Status: status }))
    })
  })
})

// Exercise the real confirmation dialog and dispatch logic. Move only the
// isolated fixture's pending files, never the workstation's recycle bin.
async function interceptTestTrash(app: ElectronApplication, profile: string, editSecond = false) {
  await app.evaluate(({ shell }, { root, editSecond }) => {
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
    const path = process.getBuiltinModule('node:path') as typeof import('node:path')
    const pending = path.join(root, 'Vault', '.photocrow', 'pending-trash')
    const bin = path.join(root, 'test-bin')
    fs.mkdirSync(bin)
    let calls = 0
    shell.trashItem = async target => {
      if (path.dirname(path.dirname(fs.realpathSync.native(target))) !== pending) {
        throw new Error('Unexpected file outside pending-trash fixture')
      }
      if (editSecond && calls === 0) {
        const other = fs.readdirSync(pending).find(name => path.join(pending, name) !== path.dirname(target))
        if (!other) throw new Error('Second pending file was not staged')
        const dir = path.join(pending, other)
        const file = path.join(dir, fs.readdirSync(dir)[0])
        if (path.dirname(fs.realpathSync.native(file)) !== dir) throw new Error('Indirect fixture path')
        const bytes = fs.readFileSync(file)
        bytes[0] ^= 1
        fs.writeFileSync(file, bytes)
      }
      fs.renameSync(target, path.join(bin, String(++calls)))
    }
  }, { root: profile, editSecond })
}

test('FS-07 · cached preview checks original and loses permission after soft delete', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app, guard) => {
      const [changed, removed, kept] = await importForViewer(page, app, workDir)
      const s = await getStatus(page)
      const request = (id: string) => page.evaluate(async url => {
        const r = await fetch(url, { cache: 'no-store' })
        await r.arrayBuffer()
        return r.status
      }, `crow-media://thumb/sm/${id}?rev=1&recipe=${s.thumbRecipe}&session=${s.sessionId}&g=${s.thumbGen}`)
      for (const item of [changed, removed, kept]) expect(await request(item.id)).toBe(200)
      guard.allowAssetId(changed.id)
      guard.allowAssetId(removed.id)
      await page.evaluate(id => window.photoCrow.trashAssets([id]), removed.id)
      writeFileSync(join(vaultRoot(profile), changed.relPath), 'different size')
      expect(await request(changed.id)).toBe(403)
      expect(await request(removed.id)).toBe(403)
      expect(await request(kept.id)).toBe(200)
      console.log(JSON.stringify({ replaced: 403, trashed: 403, kept: 200 }))
    })
  })
})

test('v0.0.4 · ERR-022 inspector purge preserves the unselected original and its links', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      const items = await importForViewer(page, app, workDir)
      await interceptTestTrash(app, profile)
      const keep = items[2]
      await page.evaluate(async ids => {
        await window.photoCrow.addTagByNameToAssets([ids[2]], 'Оставить')
        await window.photoCrow.trashAssets(ids)
      }, items.map(a => a.id))
      await page.getByTestId('nav-trash').click()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '3')
      const card = (id: string) => page.locator(`[data-testid="asset-card"][data-asset-id="${id}"]`)
      await card(items[0].id).click()
      await card(items[1].id).click({ modifiers: ['Control'] })
      const panel = page.getByTestId('inspector-multi')
      await expect(panel).toContainText('Выбрано работ: 2')
      await panel.getByRole('button', { name: /Удалить навсегда/ }).click()
      const confirm = page.getByTestId('confirm-purge-btn')
      await expect(confirm).toHaveText('Удалить навсегда (2)')
      await page.screenshot({ path: info.outputPath('selected-purge.png') })
      await confirm.click()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')
      await expect(card(keep.id)).toBeVisible()
      const kept = await page.evaluate(id => window.photoCrow.getAssetDetail(id), keep.id)
      expect(kept?.tags.map(t => t.name)).toEqual(['Оставить'])
      expect(kept?.isTrashed).toBe(true)
      expect(sha256Hex(readFileSync(join(vaultRoot(profile), keep.relPath)))).toBe(keep.sha256)
      expect(readdirSync(join(profile, 'test-bin'))).toHaveLength(2)
      console.log(JSON.stringify({ selected: 2, purged: 2, unselectedHashAndTagPreserved: true }))
    })
  })
})

test('v0.0.4 · ERR-023 changed bytes in the queue prevent the second dispatch', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      const items = await importForViewer(page, app, workDir)
      await interceptTestTrash(app, profile, true)
      const ids = items.slice(0, 2).map(a => a.id)
      const result = await page.evaluate(async ids => {
        await window.photoCrow.trashAssets(ids)
        return window.photoCrow.purgeAssets(ids)
      }, ids)
      expect(result).toMatchObject({ purged: 1, attention: 1 })
      expect(readdirSync(join(profile, 'test-bin'))).toHaveLength(1)
      const kept = items.find(item => ids.includes(item.id) && !result.purgedIds.includes(item.id))!
      const remaining = await page.evaluate(id => window.photoCrow.getAssetDetail(id), kept.id)
      expect(remaining?.isTrashed).toBe(true)
      const pending = listFilesRecursive(join(admin(profile), 'pending-trash'))
      expect(pending).toHaveLength(1)
      const bytes = readFileSync(pending[0])
      bytes[0] ^= 1
      expect(sha256Hex(bytes)).toBe(kept.sha256)
      console.log(JSON.stringify({ dispatched: 1, attention: 1, changedFileAndCardRetained: true }))
    })
  })
})

test('v0.0.4 · FS-05 UI empties 501 trash items across the 500 ID IPC limit', async () => {
  await isolated(async (profile, workDir) => {
    const seed = await generateSinglePng(join(workDir, 'seed.png'), 41, 24, 24)
    const paths = Array.from({ length: 501 }, (_, i) => {
      const name = join(workDir, `batch-${i}.png`)
      copyFileSync(seed.path, name)
      return name
    })
    await launch(profile, async (page, app) => {
      await getStatus(page)
      await interceptTestTrash(app, profile)
      await withStubbedOpenDialog(app, paths, async () => {
        await importSeparateCopies(page)
        await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '501', { timeout: 90_000 })
        await waitForVisibleImagesDecoded(page)
      })
      const count = await page.evaluate(async () => {
        const first = await window.photoCrow.listAssets(null, 500)
        const rest = await window.photoCrow.listAssets(first.nextCursor, 500)
        for (const group of [rest, first]) await window.photoCrow.trashAssets(group.items.map(a => a.id))
        return [first.items.length, rest.items.length]
      })
      expect(count).toEqual([500, 1])
      await page.getByTestId('nav-trash').click()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '501')
      await page.getByTestId('trash-toolbar').getByRole('button', { name: /Очистить корзину/ }).click()
      const confirm = page.getByTestId('confirm-purge-btn')
      await expect(confirm).toHaveText('Удалить навсегда (501)')
      await confirm.click()
      await expect(page.getByTestId('notice-banner')).toContainText('Удалено навсегда: 501', { timeout: 75_000 })
      await expect(page.getByRole('heading', { name: 'Корзина пуста' })).toBeVisible()
      expect(readdirSync(join(profile, 'test-bin'))).toHaveLength(501)
      expect(await getStatus(page)).toMatchObject({ trashedCount: 0, pendingAttention: 0, assetCount: 0 })
      console.log(JSON.stringify({ trashConfirmed: 501, dispatched: 501, pending: 0 }))
    })
  })
})

test('v0.0.4 · ERR-024 detects a moved Vault and reconciles a renamed original at startup', async () => {
  await isolated(async (profile, workDir) => {
    const { item, vaultId } = await launch(profile, async (page, app) => {
      const [item] = await importForViewer(page, app, workDir)
      await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { notes: 'Сохранить привязку' }), item.id)
      return { item, vaultId: (await getStatus(page)).vaultId }
    })
    const root = vaultRoot(profile)
    const newName = 'renamed.png'
    renameSync(join(root, item.relPath), join(root, newName))
    await launch(profile, async page => {
      expect((await getStatus(page)).vaultId).toBe(vaultId)
      expect((await page.evaluate(() => window.photoCrow.getDiagnostics())).lastReconcile)
        .toMatchObject({ mode: 'quick', rebound: 1, partialScan: false })
      expect(await page.evaluate(id => window.photoCrow.getAssetDetail(id), item.id))
        .toMatchObject({ relPath: newName, notes: 'Сохранить привязку', sha256: item.sha256 })
    })

    const moved = join(workDir, 'moved-vault')
    renameSync(root, moved)
    await launch(profile, async (page, app) => {
      const recovery = page.getByTestId('vault-recovery-screen')
      await expect(recovery).toBeVisible({ timeout: 15_000 })
      expect(existsSync(root)).toBe(false)
      const entries = await page.evaluate(() => window.photoCrow.listVaults())
      expect(entries.find(e => e.isActive)).toMatchObject({ vaultId, exists: false })
      await withStubbedOpenDialog(app, [moved], async () => {
        await recovery.getByRole('button', { name: 'Открыть другую библиотеку' }).click()
        await waitForGridReady(page, 3)
      })
      expect((await getStatus(page)).vaultId).toBe(vaultId)
      expect(existsSync(root)).toBe(false)
      expect(sha256Hex(readFileSync(join(moved, newName)))).toBe(item.sha256)
      console.log(JSON.stringify({ quickOnOpen: true, noEmptyReplacement: true, recoveredOriginalVault: true }))
    }, { allowConsoleErrors: true })
  })
})

test('v0.0.4 · ERR-026/027 consecutive scans resolve both replacement choices in Diagnostics', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app, guard) => {
      const [a, b] = await importForViewer(page, app, workDir)
      const replacements = await Promise.all([a, b].map(async (item, i) => {
        guard.allowAssetId(item.id)
        await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { notes: 'Заметка' }), item.id)
        const target = join(vaultRoot(profile), item.relPath)
        renameSync(target, join(workDir, `old-${i}.png`))
        return generateSinglePng(target, 87 + i, 111, 90)
      }))
      await page.getByTestId('btn-reconcile').click()
      await expect.poll(async () => (await page.evaluate(() => window.photoCrow.getDiagnostics())).conflicts.length).toBe(2)
      await expect(page.getByTestId('btn-reconcile')).toBeEnabled()
      await page.getByTestId('btn-diagnostics').click()
      const modal = page.getByTestId('diagnostics-modal')
      const rowA = modal.locator('.diag-list-item').filter({ hasText: a.relPath.toLowerCase() })
      const rowB = modal.locator('.diag-list-item').filter({ hasText: b.relPath.toLowerCase() })
      await expect(rowA).toContainText('EXTERNAL_REPLACE')
      await expect(rowB).toContainText('EXTERNAL_REPLACE')
      await page.getByTestId('diag-reconcile-full').click()
      await expect(modal.locator('.diag-report')).toContainText('Режим: полный')
      await expect(page.getByTestId('diag-reconcile-quick')).toBeEnabled()
      await page.screenshot({ path: info.outputPath('replacement-options.png') })
      await rowA.getByTestId('conflict-new_version').click()
      await expect(rowA).toHaveCount(0)
      await rowB.getByTestId('conflict-separate_asset').click()
      await expect(rowB).toHaveCount(0)
      await page.getByTestId('diag-reconcile-quick').click()
      await expect(modal.locator('.diag-report')).toContainText('Режим: быстрый')
      await expect(page.getByTestId('diag-reconcile-full')).toBeEnabled()
      expect(await page.evaluate(id => window.photoCrow.getAssetDetail(id), a.id))
        .toMatchObject({ contentRev: a.contentRev + 1, sha256: replacements[0].sha256, notes: 'Заметка' })
      expect(await page.evaluate(id => window.photoCrow.getAssetDetail(id), b.id))
        .toMatchObject({ status: 'missing', sha256: b.sha256, notes: 'Заметка' })
      const adopted = (await listAssets(page)).items.find(item => item.sha256 === replacements[1].sha256)!
      expect(adopted.id).not.toBe(b.id)
      expect((await getStatus(page)).openConflicts).toBe(0)
      await page.keyboard.press('Escape')
      await page.getByTestId('nav-import-history').click()
      const history = page.getByTestId('import-history-modal')
      await history.getByRole('button', { name: /Сверка \(adopt\)/ }).click()
      await history.getByRole('button', { name: 'Показать карточки' }).click()
      await expect(page.getByTestId('batch-context-strip')).toBeVisible()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')
      await expect(page.getByTestId('asset-card')).toHaveAttribute('data-asset-id', adopted.id)
      console.log(JSON.stringify({ scans: ['quick', 'full', 'quick'], newVersion: true, separateAsset: true, adoptBatch: 1 }))
    })
  })
})

test('v0.0.4 · FS-03 AMBIGUOUS_MOVE presents notes and permits choosing the second card', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const a = await generateSinglePng(join(workDir, 'a.png'), 48, 120, 100)
    const b = join(workDir, 'b.png')
    copyFileSync(a.path, b)
    const items = await launch(profile, async (page, app) => {
      await getStatus(page)
      await withStubbedOpenDialog(app, [a.path, b], async () => {
        await importSeparateCopies(page)
        await waitForGridReady(page, 2)
      })
      const items = (await listAssets(page)).items
      for (const item of items) {
        await page.evaluate(({ id, fileName }) => window.photoCrow.updateAssetMeta(id, { notes: 'Заметка ' + fileName }), item)
      }
      return items
    })
    const root = vaultRoot(profile)
    renameSync(join(root, items[0].relPath), join(root, 'found.png'))
    renameSync(join(root, items[1].relPath), join(workDir, 'outside.png'))
    await launch(profile, async page => {
      await getStatus(page)
      await page.getByTestId('btn-diagnostics').click()
      const row = page.locator('.diag-list-item').filter({ hasText: 'AMBIGUOUS_MOVE' })
      const candidates = row.locator('.diag-candidate')
      await expect(candidates).toHaveCount(2)
      for (const item of items) {
        await expect(row).toContainText(item.relPath)
        await expect(row).toContainText('Заметка ' + item.fileName)
      }
      const second = candidates.nth(1)
      const secondText = await second.innerText()
      const chosen = items.find(item => secondText.includes(item.relPath))!
      await row.screenshot({ path: info.outputPath('ambiguous.png') })
      await second.getByTestId('conflict-rebind-' + chosen.id).click()
      await expect(row).toHaveCount(0)
      for (const item of items) {
        const detail = await page.evaluate(id => window.photoCrow.getAssetDetail(id), item.id)
        expect(detail).toMatchObject({
          status: item.id === chosen.id ? 'ok' : 'missing',
          relPath: item.id === chosen.id ? 'found.png' : item.relPath,
          notes: 'Заметка ' + item.fileName,
        })
      }
      console.log(JSON.stringify({ ambiguousMove: true, manualSelection: 2, distinctNotes: true }))
    })
  })
})

test('v0.0.4 · WAL checkpoint failure warns on close and clears only after a clean close', async () => {
  await isolated(async (profile, workDir) => {
    const marker = join(workDir, 'checkpoint-warning.txt')
    let reader: DatabaseSync | undefined
    try {
      await launch(profile, async (page, app) => {
        const [a] = await importForViewer(page, app, workDir)
        await app.evaluate(({ dialog }, path) => {
          const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
          Object.assign(dialog, {
            showMessageBox: async (opts: { type: string; message: string }) => {
              fs.writeFileSync(path, opts.type + ' ' + opts.message)
              return { response: 0, checkboxChecked: false }
            },
          })
        }, marker)
        reader = new DatabaseSync(database(profile), { readOnly: true })
        reader.exec('BEGIN')
        const notes = reader.prepare('SELECT notes FROM assets WHERE id = ?')
        expect(notes.get(a.id)?.notes).toBe('')
        await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { notes: 'После чтения' }), a.id)
        expect(notes.get(a.id)?.notes).toBe('')
      })
      expect(readFileSync(marker, 'utf8')).toMatch(/warning Перенос библиотеки .*пока не подтверждён/)
    } finally {
      reader?.close()
    }
    await launch(profile, async page => {
      await expect(page.getByTestId('wal-warning')).toContainText('не переносите')
      await page.getByTestId('btn-diagnostics').click()
      await expect(page.getByTestId('wal-status')).toContainText('Запись не завершена')
      const hits = await page.evaluate(() => window.photoCrow.queryAssets({ scope: 'all', search: 'После чтения' }))
      expect(hits.items).toHaveLength(1)
    })
    await launch(profile, async page => {
      await page.getByTestId('btn-diagnostics').click()
      await expect(page.getByTestId('wal-status')).toHaveText('Завершена')
      await expect(page.getByTestId('wal-warning')).toHaveCount(0)
      console.log(JSON.stringify({ walBusy: true, warnedOnExit: true, warnedOnReopen: true, cleanExitCleared: true }))
    })
  })
})

test('v0.0.4 · FS-07 switching during import clears progress as well as earlier results', async () => {
  await isolated(async (profile, workDir) => {
    const second = join(workDir, 'empty-vault')
    mkdirSync(second)
    const seed = await generateSinglePng(join(workDir, 'seed.png'), 82, 24, 24)
    const paths = Array.from({ length: 256 }, (_, i) => {
      const name = join(workDir, `progress-${i}.png`)
      copyFileSync(seed.path, name)
      return name
    })
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      await expect(page.getByTestId('import-result')).toContainText('Импортировано: 3')
      const select = page.getByTestId('vault-switcher')
      const firstId = await select.inputValue()
      await withStubbedOpenDialog(app, [second], async () => {
        await page.getByRole('button', { name: 'Создать библиотеку', exact: true }).click()
        await expect(page.getByRole('heading', { name: 'Библиотека пока пуста' })).toBeVisible()
      })
      await expect(page.getByTestId('import-result')).toHaveCount(0)
      const secondId = await select.inputValue()
      expect(secondId).not.toBe(firstId)
      await select.selectOption(firstId)
      await waitForGridReady(page, 3)
      await withStubbedOpenDialog(app, paths, async () => {
        await importSeparateCopies(page)
        await expect(page.getByTestId('import-progress')).toBeVisible()
        await select.selectOption(secondId)
        await expect(page.getByRole('heading', { name: 'Библиотека пока пуста' })).toBeVisible({ timeout: 30_000 })
      })
      await expect(select).toHaveValue(secondId)
      expect((await getStatus(page)).assetCount).toBe(0)
      await expect(page.getByTestId('import-progress')).toHaveCount(0)
      await expect(page.getByTestId('import-result')).toHaveCount(0)
      await expect(page.locator('.status-bar .status-summary')).toHaveCount(0)
      console.log(JSON.stringify({ completedResultCleared: true, inFlightProgressCleared: true, emptyVaultCount: 0 }))
    })
  })
})

test('v0.0.4 · ERR-029/030 diagnostics releases a frozen purge and asks before rebinding trashed work', async () => {
  await isolated(async (profile, workDir) => {
    const [frozen, moved] = await launch(profile, async (page, app) => {
      const items = await importForViewer(page, app, workDir)
      await page.evaluate(ids => window.photoCrow.trashAssets(ids), [items[0].id, items[1].id])
      return items
    })
    // Simulate the post-restore attention state on this closed fixture. The
    // transition into this state is tested using an actual snapshot in storage.
    const db = new DatabaseSync(database(profile))
    const op = randomUUID()
    try {
      const now = Date.now()
      db.prepare(`
        INSERT INTO file_ops(op_id, kind, asset_id, state, target_path_ci, payload_json, error_code, created_at, updated_at)
        VALUES (?, 'purge', ?, 'attention', ?, ?, 'RESTORED_REQUIRES_REVIEW', ?, ?)
      `).run(op, frozen.id, frozen.relPath.toLowerCase(), JSON.stringify({
        version: 1, originalRelPath: frozen.relPath, fileName: frozen.fileName, expectedSha256: frozen.sha256,
        restoredFromState: 'dispatching', manualReview: true, pendingRel: null,
      }), now, now)
    } finally {
      db.close()
    }
    const renamed = 'trash-renamed.png'
    renameSync(join(vaultRoot(profile), moved.relPath), join(vaultRoot(profile), renamed))
    await launch(profile, async (page, app) => {
      await getStatus(page)
      await interceptTestTrash(app, profile)
      await page.getByTestId('btn-diagnostics').click()
      await page.getByTestId('purge-cancel-' + op).click()
      expect((await getStatus(page)).pendingAttention).toBe(1)
      await page.getByTestId('purge-cancel-confirm-' + op).click()
      await expect.poll(async () => (await getStatus(page)).pendingAttention).toBe(0)
      expect(await page.evaluate(id => window.photoCrow.getAssetDetail(id), moved.id))
        .toMatchObject({ status: 'missing', isTrashed: true, relPath: moved.relPath })
      await page.getByTestId('conflict-rebind-' + moved.id).click()
      await expect.poll(async () => (await getStatus(page)).openConflicts).toBe(0)
      expect(await page.evaluate(id => window.photoCrow.getAssetDetail(id), moved.id))
        .toMatchObject({ status: 'ok', isTrashed: true, relPath: renamed })
      await page.evaluate(ids => window.photoCrow.restoreAssets(ids), [frozen.id, moved.id])
      expect((await getStatus(page)).assetCount).toBe(3)
      expect(sha256Hex(readFileSync(join(vaultRoot(profile), renamed)))).toBe(moved.sha256)
      expect(sha256Hex(readFileSync(join(vaultRoot(profile), frozen.relPath)))).toBe(frozen.sha256)
      expect(readdirSync(join(profile, 'test-bin'))).toHaveLength(0)
      console.log(JSON.stringify({ frozenPurgeReleased: true, manualRebind: true, dispatched: 0 }))
    })
  })
})

test('FS-04 · old missing card cannot serve a new original at its former path', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app, guard) => {
      const [old] = await importForViewer(page, app, workDir)
      guard.allowAssetId(old.id)
      const previous = join(vaultRoot(profile), old.relPath)
      renameSync(previous, join(workDir, 'removed-original.png'))
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      const detail = () => page.evaluate(id => window.photoCrow.getAssetDetail(id), old.id)
      expect(await detail()).toMatchObject({ status: 'missing' })
      const other = await generateSinglePng(join(workDir, 'other.png'), 95, 180, 130)
      copyFileSync(other.path, previous)
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      expect(await detail()).toMatchObject({ status: 'missing' })
      const replacement = (await listAssets(page, 10)).items.find(a => a.sha256 === other.sha256)!
      expect(replacement.relPath).toBe(old.relPath)
      expect(replacement.id).not.toBe(old.id)
      const s = await getStatus(page)
      const original = (id: string) => page.evaluate(async url =>
        (await fetch(url, { cache: 'no-store' })).status,
      `crow-media://original/${id}?rev=1&session=${s.sessionId}`)
      expect(await original(old.id)).toBe(403)
      expect(await original(replacement.id)).toBe(200)
      console.log(JSON.stringify({ oldOriginal: 403, newOriginal: 200, samePath: true }))
    })
  })
})

test('019 / ERR-043 · trash undo notice clears after a subsequent rating edit', async () => {
  await isolated(async (profile, workDir) => launch(profile, async (page, app) => {
    const items = await importForViewer(page, app, workDir)
    const [a, b] = items
    await page.locator(`[data-asset-id="${a.id}"][data-testid="asset-card"]`).click()
    await page.keyboard.press('Delete')
    const notice = page.getByTestId('notice-banner')
    await expect(notice).toBeVisible()
    await page.locator(`[data-asset-id="${b.id}"][data-testid="asset-card"]`).click()
    await page.evaluate(id => window.photoCrow.setAssetsRating([id], 5), b.id)
    // Wait for undo:changed event to clear stale undo button.
    await expect(notice.getByRole('button', { name: 'Отменить', exact: true })).toHaveCount(0)
    const detailB = await page.evaluate(id => window.photoCrow.getAssetDetail(id), b.id)
    const detailA = await page.evaluate(id => window.photoCrow.getAssetDetail(id), a.id)
    expect(detailA?.isTrashed).toBe(true)
    expect(detailB?.rating).toBe(5)
  }))
})

test('019 / ERR-046 · recovery screen shows restore report banner', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    })
    const db = new DatabaseSync(database(profile))
    try { db.exec('DROP INDEX uq_assets_present_path') } finally { db.close() }
    const dest = join(workDir, 'recovered')
    mkdirSync(dest)
    await launch(profile, async (page, app) => {
      const ui = page.getByTestId('vault-recovery-screen')
      const restore = ui.getByRole('button', { name: /Восстановить в отдельную/ }).first()
      await expect(restore).toBeVisible({ timeout: 12000 })
      await withStubbedOpenDialog(app, [dest], async () => {
        await restore.click()
        await expect.poll(async () => (await page.evaluate(() => window.photoCrow.listVaults())).length, { timeout: 12000 }).toBe(2)
        await expect(ui.getByRole('button', { name: 'recovered' })).toBeVisible()
      })
      const banner = page.getByTestId('notice-banner')
      await expect(banner).toBeVisible()
      await expect(banner).toContainText(/Снимок восстановлен/)
      if (process.env.SAVE_CHECK_019_SHOTS === '1') {
        await page.screenshot({ path: '../docs/checks/019/recovery-report.png' })
      }
    }, { allowConsoleErrors: true })
  })
})

async function checkBatchUndo(immediate: boolean) {
  await isolated(async (profile, workDir) => launch(profile, async (page, app) => {
    await getStatus(page)
    const seed = await generateSinglePng(join(workDir, 'seed.png'), 41, 24, 24)
    const paths = Array.from({ length: 501 }, (_, i) => {
      const name = join(workDir, `batch-${i}.png`)
      copyFileSync(seed.path, name)
      return name
    })
    const grid = page.getByTestId('masonry-grid')
    const scroll = page.locator('.grid-scroll')
    await withStubbedOpenDialog(app, paths, async () => {
      await importSeparateCopies(page)
      await expect(grid).toHaveAttribute('data-total-items', '501', { timeout: 90000 })
      await waitForVisibleImagesDecoded(page)
    })
    await page.getByTestId('asset-card').first().click()
    for (const n of [200, 300, 400, 500, 501]) {
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
      await expect(grid).toHaveAttribute('data-loaded-items', String(n), { timeout: 12000 })
      await waitForVisibleImagesDecoded(page)
    }
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    const last = await page.evaluate(async () => {
      const a = await window.photoCrow.listAssets(null, 500)
      return (await window.photoCrow.listAssets(a.nextCursor, 500)).items[0].id
    })
    await page.locator(`[data-asset-id="${last}"][data-testid="asset-card"]`).click({ modifiers: ['Shift'], timeout: 5000 })
    await expect(page.getByTestId('inspector-multi')).toContainText('501')
    await waitForVisibleImagesDecoded(page)
    await scroll.focus()
    await page.keyboard.press('Delete')
    if (!immediate) {
      await expect.poll(async () => (await getStatus(page)).trashedCount, { timeout: 15000 }).toBe(501)
      expect(await page.evaluate(() => window.photoCrow.getUndoState())).toMatchObject({
        undoCount: 1, undoTrashGroup: { count: 501 },
      })
    }

    await page.keyboard.press('Control+z')
    await expect.poll(() => page.evaluate(() => window.photoCrow.getUndoState()), { timeout: 15000 })
      .toMatchObject({ undoCount: 0, redoCount: 1 })
    await expect.poll(async () => (await getStatus(page)).trashedCount, { timeout: 15000 }).toBe(0)
    await expect(grid).toHaveAttribute('data-total-items', '501', { timeout: 15000 })
    await waitForVisibleImagesDecoded(page)
    await expect(page.getByTestId('notice-banner').getByRole('button', { name: 'Отменить' })).toHaveCount(0)
    console.log({ immediate, trashed: (await getStatus(page)).trashedCount, redo: 1 })
  }))
}

test('019 / ERR-044 · selecting 501 items moves all to trash and Ctrl+Z restores all in one undo', async () => {
  await checkBatchUndo(false)
})

test('021 / ERR-053 · immediate Ctrl+Z reverts both batches of 501', async () => {
  await checkBatchUndo(true)
})

test('021 / ERR-043 · immediate Undo never leaves a trash action for the preceding rating', async () => {
  await isolated(async (profile, workDir) => launch(profile, async (page, app) => {
    const [a, b] = await importForViewer(page, app, workDir)
    const card = (id: string) => page.locator(`[data-asset-id="${id}"][data-testid="asset-card"]`)
    const rating = () => page.evaluate(async id => (await window.photoCrow.getAssetDetail(id))?.rating, b.id)
    await card(b.id).click()
    await page.keyboard.press('5')
    await expect.poll(rating).toBe(5)
    await card(a.id).click()
    await page.keyboard.press('Delete')
    await page.keyboard.press('Control+z')
    await expect.poll(() => page.evaluate(() => window.photoCrow.getUndoState()))
      .toMatchObject({ undoCount: 1, redoCount: 1 })
    await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '3')
    await waitForVisibleImagesDecoded(page)
    const action = page.getByTestId('notice-banner').getByRole('button', { name: 'Отменить', exact: true })
    await expect(action).toHaveCount(0)
    expect(await rating()).toBe(5)
    expect((await getStatus(page)).trashedCount).toBe(0)
    // A fresh, completed deletion must still offer its own one-click Undo.
    await card(a.id).click()
    await page.keyboard.press('Delete')
    await action.click({ timeout: 5000 })
    await expect.poll(async () => (await getStatus(page)).trashedCount).toBe(0)
    expect(await rating()).toBe(5)
  }))
})

test('019 / ERR-038 · startup after chain of renames with identical bytes opens conflict instead of swapping notes', async () => {
  await isolated(async (profile, workDir) => {
    const folder = vaultRoot(profile)
    const seed = await generateSinglePng(join(workDir, 'input.png'), 22, 96, 64)
    const a = join(folder, 'a.png')
    const b = join(folder, 'b.png')
    const c = join(folder, 'c.png')
    const d = join(folder, 'd.png')
    const old = await launch(profile, async page => {
      await getStatus(page)
      copyFileSync(seed.path, a)
      await generateSinglePng(b, 37, 96, 64)
      copyFileSync(seed.path, c)
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      const items = (await listAssets(page)).items
      expect(items).toHaveLength(3)
      for (const it of items) {
        await page.evaluate(x => window.photoCrow.updateAssetMeta(x.id, { notes: 'from-' + x.relPath }), it)
      }
      return items.map(it => ({
        id: it.id,
        file: it.relPath,
        ino: String(statSync(join(folder, it.relPath), { bigint: true }).ino),
      }))
    })
    renameSync(a, d)
    renameSync(b, a)
    renameSync(c, b)
    await launch(profile, async page => {
      const s = await getStatus(page)
      expect(s.openConflicts).toBeGreaterThan(0)
      const byFile = new Map<string, { path: string; note: string; status: string }>()
      for (const it of old) {
        const now = await page.evaluate(id => window.photoCrow.getAssetDetail(id), it.id)
        byFile.set(it.file, { path: now!.relPath, note: now!.notes, status: now!.status })
      }
      expect(byFile.get('b.png')).toMatchObject({ path: 'a.png', note: 'from-b.png', status: 'ok' })
      expect(byFile.get('a.png')).toMatchObject({ note: 'from-a.png', status: 'missing' })
      expect(byFile.get('c.png')).toMatchObject({ note: 'from-c.png', status: 'missing' })
    })
  })
})

test('019 / ERR-035 · JSON export refuses to overwrite active vault manifest', async () => {
  await isolated(async (profile, workDir) => {
    const manifest = join(admin(profile), 'vault.json')
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      const original = readFileSync(manifest)
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
      }, manifest)
      await page.getByTestId('btn-export-json').click()
      await expect(page.getByRole('alert')).toBeVisible()
      expect(readFileSync(manifest).equals(original)).toBe(true)
    })
    // Reopen must succeed cleanly without recovery screen.
    await launch(profile, async page => {
      const s = await getStatus(page)
      expect(s.assetCount).toBeGreaterThan(0)
      await expect(page.getByTestId('vault-recovery-screen')).toHaveCount(0)
    })
  })
})

test('019 / ERR-047 · recovery screen uses full width and scrolls smoothly with 3 and 10 snapshots', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
      }
    })
    const db = new DatabaseSync(database(profile))
    try { db.exec('DROP INDEX uq_assets_present_path') } finally { db.close() }
    await launch(profile, async page => {
      const ui = page.getByTestId('vault-recovery-screen')
      await expect(ui).toBeVisible({ timeout: 12000 })
      const go = ui.getByRole('button', { name: 'Открыть другую библиотеку' })
      const panelWidth = await ui.evaluate(el => el.clientWidth)
      expect(panelWidth).toBeGreaterThan(500)
      await go.scrollIntoViewIfNeeded()
      const reachable = await go.evaluate(btn => {
        const r = btn.getBoundingClientRect()
        return btn.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })
      expect(reachable).toBe(true)
      if (process.env.SAVE_CHECK_019_SHOTS === '1') {
        await page.screenshot({ path: '../docs/checks/019/recovery-fixed.png' })
      }
    }, { allowConsoleErrors: true })

    // Also confirm 10 snapshots remain reachable via scrolling.
    const backupsDir = join(admin(profile), 'backups')
    const existing = readdirSync(backupsDir).filter(f => f.startsWith('snapshot-'))
    const sample = existing[0]
    for (let i = existing.length; i < 10; i++) {
      const stamp = `2026-12-10T10-00-${String(i).padStart(2, '0')}-000Z`
      const hex = i.toString(16).padStart(8, '0')
      copyFileSync(join(backupsDir, sample), join(backupsDir, `snapshot-${stamp}-manual-${hex}.db`))
    }
    await launch(profile, async page => {
      const ui = page.getByTestId('vault-recovery-screen')
      await expect(ui).toBeVisible({ timeout: 12000 })
      const go = ui.getByRole('button', { name: 'Открыть другую библиотеку' })
      await go.scrollIntoViewIfNeeded()
      const scroller = page.locator('.app-workspace-single .app-main')
      const canScroll = await scroller.evaluate(el => el.scrollHeight > el.clientHeight)
      expect(canScroll).toBe(true)
      const reachable = await go.evaluate(btn => {
        const r = btn.getBoundingClientRect()
        return btn.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })
      expect(reachable).toBe(true)
    }, { allowConsoleErrors: true })
  })
})

test('021 / ERR-038 · two identical originals retain their notes after manual rebind on restart', async () => {
  await isolated(async (profile, workDir) => {
    const root = vaultRoot(profile)
    const a = join(root, 'a.png'), b = join(root, 'b.png'), d = join(root, 'd.png')
    const ino = (path: string) => String(statSync(path, { bigint: true }).ino)
    const old = await launch(profile, async page => {
      await getStatus(page)
      await generateSinglePng(a, 22, 96, 64)
      copyFileSync(a, b)
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      const items = (await listAssets(page)).items
      expect(items).toHaveLength(2)
      for (const it of items) {
        await page.evaluate(x => window.photoCrow.updateAssetMeta(x.id, { notes: 'from-' + x.relPath }), it)
      }
      return items.map(it => ({ id: it.id, from: it.relPath, ino: ino(join(root, it.relPath)) }))
    })
    renameSync(a, d)
    renameSync(b, a)
    await launch(profile, async page => {
      expect((await getStatus(page)).openConflicts).toBeGreaterThan(0)
      await page.getByTestId('btn-diagnostics').click()
      const row = page.locator('.diag-list-item').filter({ hasText: 'AMBIGUOUS_MOVE' })
      await row.getByTestId('conflict-path').selectOption('d.png')
      await row.getByTestId('conflict-rebind-' + old.find(o => o.from === 'a.png')!.id).click()
      await expect(row).toHaveCount(0)
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      for (const it of old) {
        const detail = await page.evaluate(id => window.photoCrow.getAssetDetail(id), it.id)
        expect(detail).toMatchObject({ notes: 'from-' + it.from, status: 'ok' })
        expect(ino(join(root, detail!.relPath))).toBe(it.ino)
      }
    })
  })
})

test('021 / ERR-048 · Diagnostics binds A to D when A is replaced and D has a duplicate', async () => {
  await isolated(async profile => {
    const root = vaultRoot(profile)
    const a = join(root, 'a.png'), e = join(root, 'e.png'), d = join(root, 'd.png')
    const id = await launch(profile, async page => {
      await getStatus(page)
      await generateSinglePng(a, 22, 96, 64)
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      const id = (await listAssets(page)).items[0].id
      await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { notes: 'from-a' }), id)
      return id
    })
    renameSync(a, d)
    copyFileSync(d, e)
    await generateSinglePng(a, 40, 96, 64)
    await launch(profile, async page => {
      await getStatus(page)
      await page.getByTestId('btn-diagnostics').click()
      const row = page.locator('.diag-list-item').filter({ hasText: 'AMBIGUOUS_MOVE' })
      await row.getByTestId('conflict-path').selectOption('d.png')
      await row.getByTestId('conflict-rebind-' + id).click()
      await expect.poll(() => page.evaluate(id => window.photoCrow.getAssetDetail(id), id))
        .toMatchObject({ relPath: 'd.png', notes: 'from-a', status: 'ok' })
      await page.evaluate(() => window.photoCrow.reconcile('full'))
      expect((await listAssets(page)).items.map(it => it.relPath).sort()).toEqual(['a.png', 'd.png', 'e.png'])
    }, { setupGuard: guard => guard.allowAssetId(id) })
  })
})

test('021 / ERR-049 · missing index disqualifies a snapshot before restore', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      await importForViewer(page, app, workDir)
      await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    })
    const dir = join(admin(profile), 'backups')
    const name = readdirSync(dir).find(f => f.includes('-manual-'))!
    const db = new DatabaseSync(join(dir, name))
    try { db.exec('DROP INDEX uq_assets_present_path') } finally { db.close() }
    await launch(profile, async (page, app) => {
      await getStatus(page)
      const snap = (await page.evaluate(() => window.photoCrow.getDiagnostics())).snapshots.find(s => s.fileName === name)
      expect(snap?.verified).toBe(false)
      const before = await page.evaluate(() => window.photoCrow.listVaults())
      const eid = before.find(v => v.isActive)!.id
      const dest = join(workDir, 'restored')
      mkdirSync(dest)
      await withStubbedOpenDialog(app, [dest], async () => {
        await expect(page.evaluate(({ eid, name }) => window.photoCrow.restoreSnapshot(eid, name, true), { eid, name }))
          .rejects.toThrow()
      })
      expect(await page.evaluate(() => window.photoCrow.listVaults())).toHaveLength(before.length)
      expect(readdirSync(dest)).toEqual([])
    })
  })
})

test('D3 · UX-01 · command palette (Mod+K): context actions, execution, focus, keyboard & menus', async () => {
  const shotDir = process.env.D3_SCREENSHOT_DIR
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app, guard) => {
      const assets = await importForViewer(page, app, workDir)
      const firstId = assets[0].id
      const palette = page.getByTestId('command-palette')
      const paletteInput = page.getByTestId('command-palette-input')
      const gridScroll = page.locator('.grid-scroll')
      const cards = page.getByTestId('asset-card')
      const btnPalette = page.getByTestId('btn-command-palette')
      const searchInput = page.locator('input.search-input')

      // Shortcut list parity when 0 assets selected.
      await expect(page.locator('.shortcut-list')).toContainText('Ctrl+K')

      // Focus return from .grid-scroll + empty selection context (D3.1 & D3.3).
      await gridScroll.focus()
      await expect(gridScroll).toBeFocused()
      await page.keyboard.press('Control+k')
      await expect(palette).toBeVisible()
      await expect(paletteInput).toBeFocused()
      for (const hidden of [
        'cmd-assign-folder',
        'cmd-assign-tags',
        'cmd-mark-reviewed',
        'cmd-return-to-inbox',
        'cmd-trash-selection',
        'cmd-reveal-asset',
      ]) {
        await expect(palette.getByTestId(hidden)).toHaveCount(0)
      }
      for (const shown of [
        'cmd-select-all',
        'cmd-focus-search',
        'cmd-open-diagnostics',
        'cmd-view-asset',
      ]) {
        await expect(palette.getByTestId(shown)).toBeVisible()
      }
      await page.keyboard.press('Escape')
      await expect(palette).toHaveCount(0)
      await expect(gridScroll).toBeFocused()

      // Toolbar button open + Mod+K toggle close returns focus to button.
      await btnPalette.click()
      await expect(palette).toBeVisible()
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)
      await expect(btnPalette).toBeFocused()

      // Backdrop click closes palette (closedby="any").
      await btnPalette.click()
      await expect(palette).toBeVisible()
      await page.mouse.click(4, 4)
      await expect(palette).toHaveCount(0)

      // Open via RU layout physical KeyK (dispatchEvent on window).
      await gridScroll.focus()
      await page.evaluate(() =>
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'л', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true })),
      )
      await expect(palette).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(palette).toHaveCount(0)

      // Select 1 unreviewed asset -> contextual commands (D3.1).
      const firstCard = page.locator(`[data-testid="asset-card"][data-asset-id="${firstId}"]`)
      await firstCard.click()
      await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', firstId)
      await page.keyboard.press('Control+k')
      await expect(palette).toBeVisible()
      for (const shown of [
        'cmd-assign-folder',
        'cmd-mark-reviewed',
        'cmd-set-rating-4',
        'cmd-trash-selection',
        'cmd-reveal-asset',
        'cmd-view-asset',
      ]) {
        await expect(palette.getByTestId(shown)).toBeVisible()
      }
      await expect(palette.getByTestId('cmd-return-to-inbox')).toHaveCount(0)
      if (shotDir) {
        await page.screenshot({ path: join(shotDir, 'd3-palette-selection.png') })
      }

      // Typing grid shortcut characters inside palette input must NOT fire grid shortcuts.
      await paletteInput.fill('f t r 1 5 delete')
      await expect(page.getByTestId('command-palette-empty')).toBeVisible()
      await page.keyboard.press('Enter')
      await expect(palette).toBeVisible()
      const afterNoise = await page.evaluate(id => window.photoCrow.getAssetDetail(id), firstId)
      expect(afterNoise).toMatchObject({ rating: 0, reviewedAt: null, trashedAt: null })
      await expect(page.getByText('Назначить папку')).toHaveCount(0)
      await expect(page.getByText('Назначить теги')).toHaveCount(0)

      // Empty query result check ('zzzz-no-such-cmd').
      await paletteInput.fill('zzzz-no-such-cmd')
      await expect(page.getByTestId('command-palette-empty')).toBeVisible()
      await page.keyboard.press('Enter')
      await expect(palette).toBeVisible()

      // Search filtering with ё/е folding (D3.2).
      await paletteInput.fill('звёзды')
      await expect(palette.getByTestId('cmd-set-rating-4')).toBeVisible()
      await expect(palette.getByTestId('cmd-set-rating-5')).toBeVisible()
      await paletteInput.fill('5 звезд')
      await expect(palette.getByTestId('cmd-set-rating-5')).toBeVisible()
      await paletteInput.fill('рейтинг')
      await expect(palette.getByTestId('cmd-set-rating-4')).toBeVisible()
      if (shotDir) {
        await page.screenshot({ path: join(shotDir, 'd3-palette-filtered.png') })
      }

      // ArrowDown / ArrowUp navigation inside filtered list.
      const options = palette.locator('[role="option"]')
      const firstOptId = await options.nth(0).getAttribute('data-command-id')
      const secondOptId = await options.nth(1).getAttribute('data-command-id')
      await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true')
      await page.keyboard.press('ArrowDown')
      await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
      expect(await options.nth(1).getAttribute('data-command-id')).toBe(secondOptId)
      await page.keyboard.press('ArrowUp')
      await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true')
      expect(await options.nth(0).getAttribute('data-command-id')).toBe(firstOptId)

      // Execute set-rating-4 via Enter -> verify rating=4 via API.
      await paletteInput.fill('рейтинг 4')
      await expect(palette.getByTestId('cmd-set-rating-4')).toHaveAttribute('aria-selected', 'true')
      await page.keyboard.press('Enter')
      await expect(palette).toHaveCount(0)
      await expect.poll(() => page.evaluate(id => window.photoCrow.getAssetDetail(id), firstId))
        .toMatchObject({ rating: 4 })

      // Execute undo via palette -> verify rating reverts to 0.
      await page.keyboard.press('Control+k')
      await expect(palette).toBeVisible()
      await paletteInput.fill('отменить')
      await expect(palette.getByTestId('cmd-undo')).toBeVisible()
      await page.keyboard.press('Enter')
      await expect(palette).toHaveCount(0)
      await expect.poll(() => page.evaluate(id => window.photoCrow.getAssetDetail(id), firstId))
        .toMatchObject({ rating: 0 })

      // Mark reviewed via palette -> re-select asset -> mark-reviewed hidden, return-to-inbox visible.
      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-mark-reviewed').click()
      await expect(palette).toHaveCount(0)
      await expect.poll(() => page.evaluate(id => window.photoCrow.getAssetDetail(id), firstId))
        .toMatchObject({ reviewedAt: expect.any(Number) })
      await firstCard.click()
      await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', firstId)
      await page.keyboard.press('Control+k')
      await expect(palette.getByTestId('cmd-mark-reviewed')).toHaveCount(0)
      await expect(palette.getByTestId('cmd-return-to-inbox')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(palette).toHaveCount(0)

      // assign-folder via palette -> opens folder-picker with focused search input.
      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-assign-folder').click()
      const folderSearch = page.getByLabel('Поиск папки')
      await expect(folderSearch).toBeVisible()
      await expect(folderSearch).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(folderSearch).toHaveCount(0)

      // view-asset via palette -> opens Lightbox; Mod+K blocked while Lightbox open; Escape keeps selection.
      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-view-asset').click()
      const lightbox = page.getByTestId('lightbox')
      await expect(lightbox).toBeVisible()
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(lightbox).toHaveCount(0)
      await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', firstId)

      // focus-search via palette -> focuses search input.
      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-focus-search').click()
      await expect(palette).toHaveCount(0)
      await expect(searchInput).toBeFocused()

      // Text input priority: search, Inspector title, Inspector notes, vault-switcher <select>.
      await searchInput.fill('abc')
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)
      await searchInput.fill('')

      const titleInput = page.getByLabel('Название работы')
      await titleInput.focus()
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)

      const notesInput = page.getByLabel('Заметки')
      await notesInput.focus()
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)

      const vaultSelect = page.getByTestId('vault-switcher')
      await vaultSelect.focus()
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)

      // Blocked while Diagnostics modal is open.
      await page.getByTestId('btn-diagnostics').click()
      const diagModal = page.getByTestId('diagnostics-modal')
      await expect(diagModal).toBeVisible()
      await page.keyboard.press('Control+k')
      await expect(palette).toHaveCount(0)
      await diagModal.getByLabel('Закрыть окно').click()
      await expect(diagModal).toHaveCount(0)

      // Trash context: move 1 asset to trash, navigate to Trash, verify no-selection vs selection, restore.
      await firstCard.click()
      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-trash-selection').click()
      await waitForGridReady(page, 2)

      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-scope-trash').click()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '1')
      await expect(cards).toHaveCount(1)

      await page.keyboard.press('Control+k')
      await expect(palette.getByTestId('cmd-empty-trash')).toBeVisible()
      for (const hidden of ['cmd-restore-selection', 'cmd-purge-selection', 'cmd-assign-folder', 'cmd-view-asset']) {
        await expect(palette.getByTestId(hidden)).toHaveCount(0)
      }
      await page.keyboard.press('Escape')

      await cards.first().click()
      await page.keyboard.press('Control+k')
      await expect(palette.getByTestId('cmd-restore-selection')).toBeVisible()
      await expect(palette.getByTestId('cmd-purge-selection')).toBeVisible()
      await expect(palette.getByTestId('cmd-view-asset')).toHaveCount(0)
      await expect(palette.getByTestId('cmd-trash-selection')).toHaveCount(0)
      await palette.getByTestId('cmd-restore-selection').click()
      await expect(cards).toHaveCount(0)
      await expect.poll(async () => (await getStatus(page)).trashedCount).toBe(0)

      await page.keyboard.press('Control+k')
      await palette.getByTestId('cmd-scope-all').click()
      await waitForGridReady(page, 3)

      // Read-only snapshot context (D3.1).
      await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
      await page.getByTestId('btn-diagnostics').click()
      await expect(diagModal).toBeVisible()
      // Read-only snapshot rotates sessionId; stale in-flight thumb URLs from the previous session return 400.
      for (const asset of assets) guard.allowAssetId(asset.id)
      await diagModal.getByRole('button', { name: 'Открыть только для чтения' }).first().click()
      await expect(page.getByTestId('readonly-banner')).toBeVisible()
      await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '3')
      await expect(cards).toHaveCount(3)

      await page.keyboard.press('Control+k')
      await expect(palette).toBeVisible()
      for (const hidden of [
        'cmd-assign-folder',
        'cmd-assign-tags',
        'cmd-trash-selection',
        'cmd-undo',
        'cmd-redo',
        'cmd-import-files',
        'cmd-create-folder',
        'cmd-create-tag',
        'cmd-reconcile-quick',
        'cmd-regenerate-thumbs',
        'cmd-create-snapshot',
      ]) {
        await expect(palette.getByTestId(hidden)).toHaveCount(0)
      }
      for (const shown of [
        'cmd-focus-search',
        'cmd-open-diagnostics',
        'cmd-open-import-history',
        'cmd-export-json',
        'cmd-view-asset',
      ]) {
        await expect(palette.getByTestId(shown)).toBeVisible()
      }
      await page.keyboard.press('Escape')
      await expect(palette).toHaveCount(0)
    })
  })
})

test('D3 · UX-01 · ERR-074 · Tab and arrows keep Enter on the highlighted command', async () => {
  await isolated(async (profile, workDir) => {
    await launch(profile, async (page, app) => {
      const [asset] = await importForViewer(page, app, workDir)
      const input = page.getByTestId('command-palette-input')
      const rating = (n: number) => page.getByTestId(`cmd-set-rating-${n}`)
      const detail = () => page.evaluate(id => window.photoCrow.getAssetDetail(id), asset.id)
      await page.locator(`[data-testid="asset-card"][data-asset-id="${asset.id}"]`).click()
      await page.mouse.move(2, 2)
      await page.keyboard.press('Control+k')
      await expect(input).toBeFocused()
      await input.fill('rating')
      await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true })
      await expect(input).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(rating(1)).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await expect(rating(2)).toBeFocused()
      await expect(rating(2)).toHaveAttribute('aria-selected', 'true')
      await expect(input).toHaveAttribute('aria-activedescendant', 'cmd-opt-set-rating-2')
      await page.keyboard.press('Enter')
      await expect(input).toHaveCount(0)
      await expect.poll(detail).toMatchObject({ rating: 2 })

      await page.keyboard.press('Control+k')
      await page.getByTestId('cmd-undo').click()
      await expect.poll(detail).toMatchObject({ rating: 0 })
      await page.keyboard.press('Control+k')
      await input.fill('rating')
      await page.keyboard.press('Tab')
      await rating(3).hover()
      await expect(rating(3)).toBeFocused()
      await page.keyboard.press('ArrowUp')
      await expect(rating(2)).toBeFocused()
      await expect(rating(2)).toHaveAttribute('aria-selected', 'true')
      await page.keyboard.press('Escape')
      await expect(input).toHaveCount(0)
      expect(await detail()).toMatchObject({ rating: 0 })
    })
  })
})

test('K1 DB-02 · tag group membership, rename and removal keep the same tags, links, FTS and smart folder', async ({}, info) => {
  await isolated(async (profile, workDir) => {
    const a = await generateSinglePng(join(workDir, 'tagged.png'), 621, 160, 100)
    const b = await generateSinglePng(join(workDir, 'other.png'), 622, 160, 100)
    const result = await launch(profile, async (page, app) => {
      await withStubbedOpenDialog(app, [a.path, b.path], async () => {
        await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 2)
      })
      const [first, second] = (await listAssets(page)).items
      const before = await page.evaluate(async ([a, b]) => {
        const api = window.photoCrow
        const tag = await api.addTagByNameToAssets([a], 'Ёж')
        await api.addTagByNameToAssets([b], 'Еж')
        const smart = await api.createSmartFolder('Точное совпадение', {
          version: 1, scope: 'all', match: 'all', conditions: [{ field: 'tag', op: 'eq', value: tag.id }],
        })
        return { smart, tag, tags: (await api.getTaxonomy()).tags }
      }, [first.id, second.id])
      await page.reload()
      await page.getByTestId('nav-all').click()
      await waitForGridReady(page, 2)
      const group = (name: string) => page.locator('section[data-tag-group-id]').filter({
        has: page.getByTestId('tag-group-name-label').filter({ hasText: name }),
      })
      const create = async (name: string) => {
        await page.getByTestId('btn-create-tag-group').click()
        await page.getByTestId('tag-group-name').fill(name)
        await page.getByTestId('tag-group-confirm').click()
        await expect(group(name)).toBeVisible()
        return await group(name).getAttribute('data-tag-group-id')
      }
      const move = async (name: string, assign: boolean) => {
        await group(name).getByTestId('tag-group-members').click()
        const box = page.getByTestId('tag-group-member-' + before.tag.id)
        await expect(box).toBeChecked({ checked: !assign })
        await box.click()
        await expect(box).toBeChecked({ checked: assign })
        await page.getByTestId('tag-group-done').click()
        await expect(box).toHaveCount(0)
      }
      const assertMatches = async () => {
        await expect(page.getByTestId('asset-card')).toHaveCount(1)
        await expect(page.getByTestId('asset-card')).toHaveAttribute('data-asset-id', first.id)
        await expect(page.getByTestId('query-missing-ref')).toHaveCount(0)
        const match = await page.evaluate(async tagId => {
          const api = window.photoCrow
          const ids = async (filter: { search?: string; tagIds?: string[] }) =>
            (await api.queryAssets({ scope: 'all', ...filter })).items.map(item => item.id)
          return { literal: await ids({ search: 'еж' }), exact: await ids({ tagIds: [tagId] }) }
        }, before.tag.id)
        expect(match.literal.sort()).toEqual([first.id, second.id].sort())
        expect(match.exact).toEqual([first.id])
      }
      await page.getByTestId('smart-open').click()
      await assertMatches()
      const id = await create('Звери')
      await create('Другие')
      await move('Звери', true)
      await expect(group('Звери').getByTestId('sidebar-tag-Ёж')).toBeVisible()
      await move('Другие', true)
      await expect(group('Звери').getByTestId('sidebar-tag-Ёж')).toHaveCount(0)
      await move('Другие', false)
      await expect(page.getByTestId('ungrouped-tags').getByTestId('sidebar-tag-Ёж')).toBeVisible()
      await move('Звери', true)
      await expect(page.getByTestId('btn-save-smart')).toHaveCount(1)
      await expect(page.getByTestId('smart-open')).toHaveCount(1)
      await group('Звери').getByTestId('tag-group-rename').click()
      await page.getByTestId('tag-group-name').fill('Лес')
      await page.getByTestId('tag-group-confirm').click()
      await expect(group('Лес')).toHaveAttribute('data-tag-group-id', id!)
      await assertMatches()
      await page.getByTestId('btn-create-tag-group').click()
      await page.getByTestId('tag-group-name').fill(' лес ')
      await page.getByTestId('tag-group-confirm').click()
      await expect(page.getByTestId('tag-group-error')).toContainText('уже существует')
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('tag-group-name')).toHaveCount(0)
      await expect(page.evaluate(() => window.photoCrow.createTagGroup(' лес '))).rejects.toThrow(/TAG_GROUP_ALREADY_EXISTS/)
      await expect(page.evaluate(tagId => window.photoCrow.setTagGroup(tagId, 'broken'), before.tag.id)).rejects.toThrow(/IPC_INVALID_ARGS/)
      await page.screenshot({ path: info.outputPath('K1.png') })
      await group('Лес').getByTestId('tag-group-delete').click()
      await page.getByTestId('tag-group-confirm').click()
      await expect(group('Лес')).toHaveCount(0)
      await expect(page.getByTestId('ungrouped-tags').getByTestId('sidebar-tag-Ёж')).toBeVisible()
      await assertMatches()
      return { before, firstId: first.id }
    })
    await launch(profile, async page => {
      await page.getByTestId('nav-all').click()
      const after = await page.evaluate(() => window.photoCrow.getTaxonomy())
      expect(after.tagGroups?.map(g => g.name)).toEqual(['Другие'])
      expect(after.tags).toEqual(result.before.tags)
      expect(await page.evaluate(() => window.photoCrow.listSmartFolders())).toEqual([result.before.smart])
      await page.getByTestId('smart-open').click()
      await expect(page.getByTestId('asset-card')).toHaveCount(1)
      await expect(page.getByTestId('asset-card')).toHaveAttribute('data-asset-id', result.firstId)
    })
    console.log('K1 groups + transfer + detach + rename + deletion + restart, two tag IDs preserved, exact and folded search agree')
  })
})

test('J1 · FTS5 · literal search (ёж, 3D, quotes, operators) and exact tag ID filter persist across rename', async () => {
  await isolated(async (profile, workDir) => {
    const fCloak = await generateSinglePng(join(workDir, 'j1_cloak.png'), 301, 100, 100)
    const fYo = await generateSinglePng(join(workDir, 'j1_yo.png'), 302, 100, 100)
    const fE = await generateSinglePng(join(workDir, 'j1_e.png'), 303, 100, 100)

    await launch(profile, async (page, app) => {
      const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })
      await withStubbedOpenDialog(app, [fCloak.path, fYo.path, fE.path], async () => {
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        await expect(page.locator('.status-bar[role="status"]')).toContainText('Всего: 3', { timeout: 30_000 })
      })
      await waitForGridReady(page, 3)

      const assets = (await listAssets(page, 10)).items
      const cloak = assets.find(a => a.fileName === 'j1_cloak.png')!
      const yo = assets.find(a => a.fileName === 'j1_yo.png')!
      const eItem = assets.find(a => a.fileName === 'j1_e.png')!

      const originalYoTagId = await page.evaluate(async ({ cloakId, yoId, eId }) => {
        const api = (window as Window & { photoCrow: PhotoAPI }).photoCrow
        await api.updateAssetMeta(cloakId, { title: 'Кот "рыжий"', notes: 'плащ героя' })
        await api.updateAssetMeta(yoId, { title: 'Колючий ёж', notes: 'лесной зверь' })
        await api.updateAssetMeta(eId, { title: 'Маленький ежик', notes: 'утро' })
        const yoTag = await api.addTagByNameToAssets([yoId], 'ёж')
        await api.addTagByNameToAssets([eId], 'еж')
        await api.addTagByNameToAssets([cloakId], '3D')
        await api.addTagByNameToAssets([cloakId], 'C#')
        return yoTag.id
      }, { cloakId: cloak.id, yoId: yo.id, eId: eItem.id })

      await page.reload()
      await waitForGridReady(page, 3)
      await page.getByTestId('nav-all').click()
      const grid = page.getByTestId('masonry-grid')
      const search = page.getByRole('searchbox', { name: 'Поиск по библиотеке' })

      // Free-text literal search folds ё/е: both 'ёж' and 'еж' find both works.
      await search.fill('ёж')
      await search.press('Enter')
      await expect(grid).toHaveAttribute('data-total-items', '2')

      await search.fill('еж')
      await search.press('Enter')
      await expect(grid).toHaveAttribute('data-total-items', '2')

      // Reset before testing exact tag ID filters.
      await page.getByRole('button', { name: 'Сбросить', exact: true }).click()
      await expect(grid).toHaveAttribute('data-total-items', '3')

      // Exact tag ID filter strictly separates 'ёж' and 'еж'.
      await page.getByTestId('sidebar-tag-ёж').click()
      await expect(grid).toHaveAttribute('data-total-items', '1')
      await expect(page.getByTestId('asset-card').first()).toHaveAttribute('data-asset-id', yo.id)
      await page.getByRole('button', { name: 'Сбросить', exact: true }).click()

      await page.getByTestId('sidebar-tag-еж').click()
      await expect(grid).toHaveAttribute('data-total-items', '1')
      await expect(page.getByTestId('asset-card').first()).toHaveAttribute('data-asset-id', eItem.id)
      await page.getByRole('button', { name: 'Сбросить', exact: true }).click()

      // Literal search for '3D', 'C#', and quoted '"рыжий"' finds cloak only.
      for (const term of ['3D', 'C#', '"рыжий"']) {
        await search.fill(term)
        await search.press('Enter')
        await expect(grid).toHaveAttribute('data-total-items', '1')
        await expect(page.getByTestId('asset-card').first()).toHaveAttribute('data-asset-id', cloak.id)
        await expect(page.locator('.inline-alert')).toHaveCount(0)
        await expect(page.getByRole('alert')).toHaveCount(0)
      }

      // FTS5 operators execute literally: 0 items and NO error banner/alert.
      for (const opQuery of ['NOT OR AND NEAR * ^ : ( )', 'кот:1']) {
        await search.fill(opQuery)
        await search.press('Enter')
        await expect(page.getByText('Ничего не найдено')).toBeVisible()
        await expect(page.locator('.inline-alert')).toHaveCount(0)
        await expect(page.getByRole('alert')).toHaveCount(0)
      }

      await page.getByRole('button', { name: 'Сбросить фильтры' }).click()
      await expect(grid).toHaveAttribute('data-total-items', '3')

      // Activate exact tag filter for 'ёж', rename 'ёж' -> 'ёжик', verify ID filter keeps exact same card.
      await page.getByTestId('sidebar-tag-ёж').click()
      await expect(grid).toHaveAttribute('data-total-items', '1')
      await expect(page.getByTestId('asset-card').first()).toHaveAttribute('data-asset-id', yo.id)

      const yoRow = page.locator('.sidebar-row').filter({ hasText: '#ёж' }).first()
      await yoRow.hover()
      await page.getByRole('button', { name: 'Переименовать тег ёж' }).click()
      const renameInput = page.getByRole('textbox', { name: 'Новое название тега' })
      await renameInput.fill('ёжик')
      await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
      await expect(renameInput).toBeHidden()

      await expect(grid).toHaveAttribute('data-total-items', '1')
      await expect(page.getByTestId('asset-card').first()).toHaveAttribute('data-asset-id', yo.id)
      await expect(page.locator('.filter-bar .chip-active')).toContainText('#ёжик')
      await expect(page.getByTestId('query-missing-ref')).toHaveCount(0)

      const renamedTagId = await page.evaluate(async () => {
        const tax = await (window as Window & { photoCrow: PhotoAPI }).photoCrow.getTaxonomy()
        return tax.tags.find(t => t.name === 'ёжик')?.id ?? null
      })
      expect(renamedTagId).toBe(originalYoTagId)

      console.log(
        `PROBE_J1 ${JSON.stringify({
          ok: true,
          literalYo: 2,
          literalE: 2,
          exactYoTag: 1,
          exactETag: 1,
          literal3D: 1,
          literalCSharp: 1,
          literalQuotes: 1,
          operatorsZeroNoAlert: true,
          renamePreservedTagId: true,
        })}`,
      )
    })
  })
})

test('065 · UX polish: no grid shift, checkmark toggle, RMB clear, dblclick zoom, Mouse4/5, duplicates link, import dir & extension folder', async () => {
  await isolated(async (profile, workDir) => {
    const dirA = join(workDir, 'dir-a')
    const dirB = join(workDir, 'dir-b')
    const dirC = join(workDir, 'dir-c')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    mkdirSync(dirC, { recursive: true })
    const small = await generateSinglePng(join(dirA, 'small.png'), 701, 300, 200)
    const wide = await generateSinglePng(join(dirA, 'wide.png'), 702, 900, 600)
    const dupPath = join(dirB, 'wide-dup.png')
    copyFileSync(wide.path, dupPath)

    await launch(profile, async (page, app) => {
      await getStatus(page)
      const setDialogPlan = (plan: Array<{ canceled: boolean; filePaths: string[] }>) =>
        app.evaluate(({ dialog }, responses) => {
          const g = globalThis as {
            __pc065OrigOpen?: typeof dialog.showOpenDialog
            __pc065Calls?: Array<{ defaultPath?: string; properties?: string[] }>
            __pc065Plan?: Array<{ canceled: boolean; filePaths: string[] }>
          }
          if (!g.__pc065OrigOpen) g.__pc065OrigOpen = dialog.showOpenDialog.bind(dialog)
          g.__pc065Calls = g.__pc065Calls ?? []
          g.__pc065Plan = [...responses]
          dialog.showOpenDialog = (async (arg0: unknown, arg1?: unknown) => {
            const options = (arg1 ?? arg0) as Electron.OpenDialogOptions | undefined
            g.__pc065Calls!.push({ defaultPath: options?.defaultPath, properties: options?.properties })
            return g.__pc065Plan!.shift() ?? { canceled: true, filePaths: [] }
          }) as typeof dialog.showOpenDialog
        }, plan)
      const readDialogCalls = () =>
        app.evaluate(() => {
          const g = globalThis as { __pc065Calls?: Array<{ defaultPath?: string; properties?: string[] }> }
          return g.__pc065Calls ?? []
        })

      try {
        const toolbar = page.getByRole('toolbar', { name: 'Действия с библиотекой' })

        // (g) Record options on Import files (dirA) and Import folder (dirC).
        await setDialogPlan([
          { canceled: false, filePaths: [small.path, wide.path] },
          { canceled: true, filePaths: [] },
          { canceled: false, filePaths: [dirC] },
          { canceled: true, filePaths: [] },
        ])
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        await waitForGridReady(page, 2)
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        await expect.poll(async () => (await readDialogCalls()).length).toBe(2)
        await toolbar.getByRole('button', { name: 'Импорт папки' }).click()
        await expect(toolbar.getByRole('button', { name: 'Импорт папки' })).toBeEnabled()
        await toolbar.getByRole('button', { name: 'Импорт папки' }).click()
        await expect.poll(async () => (await readDialogCalls()).length).toBe(4)
        const recorded = await readDialogCalls()
        expect(recorded[1].defaultPath).toBe(dirA)
        expect(recorded[3].defaultPath).toBe(dirname(dirC))

        // (f) Create-vault button text and accessible name.
        const createVaultBtn = page.getByRole('button', { name: 'Создать библиотеку', exact: true })
        await expect(createVaultBtn).toBeVisible()
        await expect(createVaultBtn).toHaveText('+ Новая')

        // (a) 0px layout shift on select / deselect while .selection-actions floats visibly.
        const scrollEl = page.locator('.grid-scroll')
        const firstCard = page.getByTestId('asset-card').first()
        const selBar = page.locator('.selection-actions')
        const selected = page.locator('[data-testid="asset-card"][aria-selected="true"]')
        const beforeBox = {
          gridY: (await scrollEl.boundingBox())!.y,
          cardY: (await firstCard.boundingBox())!.y,
        }
        await expect(selBar).toHaveCount(0)
        await firstCard.click()
        await expect(selected).toHaveCount(1)
        await expect(selBar).toBeVisible()
        const afterSelectBox = {
          gridY: (await scrollEl.boundingBox())!.y,
          cardY: (await firstCard.boundingBox())!.y,
        }
        expect(afterSelectBox.gridY).toBe(beforeBox.gridY)
        expect(afterSelectBox.cardY).toBe(beforeBox.cardY)

        // (f) Inspector add-source author placeholder.
        await expect(page.locator('input[placeholder="Автор источника (для этой ссылки)"]')).toBeVisible()

        // (b) Clicking sidebar / inspector keeps selection; RMB on empty grid clears; checkmark toggles without opening Lightbox.
        await page.locator('.sidebar-section-title').first().click()
        await expect(selected).toHaveCount(1)
        await page.locator('[data-testid="inspector-detail"] .inspector-filename').click()
        await expect(selected).toHaveCount(1)
        await scrollEl.evaluate(el => {
          el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        })
        await expect(selected).toHaveCount(0)
        await expect(selBar).toHaveCount(0)
        expect((await scrollEl.boundingBox())!.y).toBe(beforeBox.gridY)
        expect((await firstCard.boundingBox())!.y).toBe(beforeBox.cardY)

        await firstCard.hover()
        const toggleBtn = firstCard.getByTestId('card-select-toggle')
        await expect(toggleBtn).toBeVisible()
        await toggleBtn.click()
        await expect(selected).toHaveCount(1)
        await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
        await expect(page.getByTestId('lightbox')).toHaveCount(0)
        await toggleBtn.click()
        await expect(selected).toHaveCount(0)
        await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
        await expect(page.getByTestId('lightbox')).toHaveCount(0)

        // (c) Double-click in Lightbox with 3px micro-move zooms small image (fit ≈ 1.0), second dblclick resets to fit.
        const smallItem = (await listAssets(page, 10)).items.find(i => i.fileName === 'small.png')!
        const smallCard = page.locator(`[data-testid="asset-card"][data-asset-id="${smallItem.id}"]`)
        await smallCard.dblclick()
        const viewer = page.getByTestId('lightbox')
        const stage = page.getByTestId('viewer-stage')
        await expect(viewer).toHaveAttribute('data-asset-id', smallItem.id)
        await expect(stage).toHaveAttribute('data-ready', 'true')
        await expect(page.getByTestId('viewer-fit')).toHaveAttribute('aria-pressed', 'true')
        const initialZoom = parseInt((await page.getByTestId('viewer-zoom').innerText()).replace(/\D/g, ''), 10)
        const stageBox = (await stage.boundingBox())!
        const cx = stageBox.x + stageBox.width / 2
        const cy = stageBox.y + stageBox.height / 2
        await page.mouse.move(cx, cy)
        await page.mouse.down({ clickCount: 1 })
        await page.mouse.move(cx + 3, cy + 2)
        await page.mouse.up({ clickCount: 1 })
        await page.mouse.move(cx + 1, cy + 1)
        await page.mouse.down({ clickCount: 2 })
        await page.mouse.up({ clickCount: 2 })
        await expect(page.getByTestId('viewer-fit')).toHaveAttribute('aria-pressed', 'false')
        await expect.poll(async () =>
          parseInt((await page.getByTestId('viewer-zoom').innerText()).replace(/\D/g, ''), 10),
        ).toBeGreaterThan(initialZoom)
        await page.mouse.dblclick(cx, cy)
        await expect(page.getByTestId('viewer-fit')).toHaveAttribute('aria-pressed', 'true')
        await page.getByTestId('viewer-close').click()
        await expect(viewer).toHaveCount(0)

        // (d) Mouse4 closes Lightbox without folder goBack; Mouse4/5 navigate C1 folder history in main window.
        const { folderA, folderB } = await page.evaluate(async assetId => {
          const api = (window as Window & { photoCrow: PhotoAPI }).photoCrow
          const a = await api.createFolder({ name: 'FolderA', parentId: null })
          const b = await api.createFolder({ name: 'FolderB', parentId: null })
          await api.setAssetsFolder([assetId], b.id, true)
          return { folderA: a.id, folderB: b.id }
        }, smallItem.id)
        await page.reload()
        const btnA = page.getByTestId(`folder-row-${folderA}`).locator('.sidebar-item-btn')
        const btnB = page.getByTestId(`folder-row-${folderB}`).locator('.sidebar-item-btn')
        await expect(btnA).toBeVisible()
        await expect(btnB).toBeVisible()
        await btnA.click()
        await expect(btnA).toHaveAttribute('aria-current', 'page')
        await btnB.click()
        await expect(btnB).toHaveAttribute('aria-current', 'page')
        await waitForGridReady(page, 1)

        await page.locator(`[data-testid="asset-card"][data-asset-id="${smallItem.id}"]`).dblclick()
        await expect(viewer).toBeVisible()
        await page.evaluate(() => {
          window.dispatchEvent(new MouseEvent('mousedown', { button: 3, bubbles: true, cancelable: true }))
          window.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true }))
        })
        await expect(viewer).toHaveCount(0)
        await expect(btnB).toHaveAttribute('aria-current', 'page')

        await page.evaluate(() => {
          window.dispatchEvent(new MouseEvent('mousedown', { button: 3, bubbles: true, cancelable: true }))
          window.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true }))
        })
        await expect(btnA).toHaveAttribute('aria-current', 'page')

        await page.evaluate(() => {
          window.dispatchEvent(new MouseEvent('mousedown', { button: 4, bubbles: true, cancelable: true }))
          window.dispatchEvent(new MouseEvent('mouseup', { button: 4, bubbles: true, cancelable: true }))
        })
        await expect(btnB).toHaveAttribute('aria-current', 'page')

        // (e) Duplicate import -> dismiss import-result keeps duplicates; DiagnosticsPanel links to duplicates tab.
        await setDialogPlan([{ canceled: false, filePaths: [dupPath] }])
        await toolbar.getByRole('button', { name: 'Импорт файлов' }).click()
        const capture = page.getByTestId('capture')
        await expect(capture).toBeVisible()
        await expect(capture.getByTestId('duplicate-incoming')).toBeVisible()
        await capture.getByRole('button', { name: 'Закрыть окно' }).click()
        await expect(capture).toHaveCount(0)

        await expect(page.getByTestId('import-result')).toBeVisible()
        await page.getByTestId('btn-dismiss-import-result').click()
        await expect(page.getByTestId('import-result')).toHaveCount(0)
        expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(1)

        await page.getByTestId('btn-diagnostics').click()
        const openDupBtn = page.getByTestId('diagnostics-modal').locator('[data-testid^="diag-open-duplicates-"]')
        await expect(openDupBtn).toBeVisible()
        await openDupBtn.click()
        await expect(capture).toBeVisible()
        await expect(capture.getByTestId('duplicate-incoming')).toBeVisible()

        // (h) btn-open-extension-folder (moved to Settings -> Clipper in T2/076) calls shell.openPath on dir with manifest.json; rejects extra args & unfocused.
        await capture.getByRole('button', { name: 'По ссылке', exact: true }).click()
        await capture.getByTestId('btn-capture-open-clipper-settings').click()
        const settingsModal = page.getByTestId('settings-modal')
        await expect(settingsModal).toBeVisible()
        await app.evaluate(({ shell, BrowserWindow }) => {
          const g = globalThis as {
            __pc065OrigOpenPath?: typeof shell.openPath
            __pc065OpenedPath?: string
            __pc065OrigIsFocused?: () => boolean
          }
          if (!g.__pc065OrigOpenPath) g.__pc065OrigOpenPath = shell.openPath.bind(shell)
          g.__pc065OpenedPath = ''
          shell.openPath = (async (p: string) => {
            g.__pc065OpenedPath = p
            return ''
          }) as typeof shell.openPath
          const win = BrowserWindow.getAllWindows()[0]
          if (win && !g.__pc065OrigIsFocused) g.__pc065OrigIsFocused = win.isFocused.bind(win)
          if (win) win.isFocused = () => true
        })
        await settingsModal.getByTestId('btn-open-extension-folder').click()
        await expect.poll(() => app.evaluate(() => (globalThis as { __pc065OpenedPath?: string }).__pc065OpenedPath ?? '')).not.toBe('')
        const openedPath = await app.evaluate(() => (globalThis as { __pc065OpenedPath?: string }).__pc065OpenedPath ?? '')
        expect(statSync(openedPath).isDirectory()).toBe(true)
        expect(existsSync(join(openedPath, 'manifest.json'))).toBe(true)

        await expect(page.evaluate(() => (window.photoCrow as unknown as { openExtensionFolder: (...a: unknown[]) => Promise<boolean> }).openExtensionFolder('extra'))).rejects.toThrow(/IPC_DENIED/)

        await app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0]
          const g = globalThis as { __pc065OrigIsFocused?: () => boolean }
          if (win) {
            if (!g.__pc065OrigIsFocused) g.__pc065OrigIsFocused = win.isFocused.bind(win)
            win.isFocused = () => false
          }
        })
        await expect(page.evaluate(() => window.photoCrow.openExtensionFolder())).rejects.toThrow(/IPC_DENIED/)
        await expect(settingsModal.getByTestId('btn-open-extension-folder')).toBeVisible()
      } finally {
        await app.evaluate(({ dialog, shell, BrowserWindow }) => {
          const g = globalThis as {
            __pc065OrigOpen?: typeof dialog.showOpenDialog
            __pc065Calls?: unknown
            __pc065Plan?: unknown
            __pc065OrigOpenPath?: typeof shell.openPath
            __pc065OpenedPath?: unknown
            __pc065OrigIsFocused?: () => boolean
          }
          if (g.__pc065OrigOpen) { dialog.showOpenDialog = g.__pc065OrigOpen; delete g.__pc065OrigOpen }
          delete g.__pc065Calls
          delete g.__pc065Plan
          if (g.__pc065OrigOpenPath) { shell.openPath = g.__pc065OrigOpenPath; delete g.__pc065OrigOpenPath }
          delete g.__pc065OpenedPath
          const win = BrowserWindow.getAllWindows()[0]
          if (win && g.__pc065OrigIsFocused) { win.isFocused = g.__pc065OrigIsFocused; delete g.__pc065OrigIsFocused }
        })
      }
    })
  })
})
