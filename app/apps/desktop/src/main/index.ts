import { searchHistory } from './search-history'
import { configurePortable } from './portable'
import { viewHistory } from './view-history'
import { createFolderStyleHandlers } from './folder-styles'
import { createDynamicIconService } from './dynamic-icon'
import { createPreferencesStore, getTitleBarOverlayColors, getWindowBackgroundColor } from './preferences'
import { readClipboardFilePaths } from './clipboard-files'
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, protocol, screen, session, shell } from 'electron'
import { createCompactViewer } from './compact-viewer'
import { createLoginSetting, forwardedLaunch, parseLaunch, viewerSaveResult, type Launch } from './system-launch'
import { attachSystemTray } from './system-tray'
import { systemLabels } from '../system-labels'
import { createStandalone, type ViewerTarget } from './standalone'
import { randomUUID } from 'node:crypto'
import { createBridge } from './bridge'
import { createClipping } from './clipping'
import { createMediaTool } from './media-tool'
import { createMediaDownload } from './media-download'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import type {
  AppEvent,
  CopyAssetImageResult,
  ImportBatchResult,
  MoveTrashCandidate,
  PurgeDispatchGrant,
  PurgeResult,
  RestoreReport,
  RevealResult,
  VaultOpenFailure,
  VaultSwitchResult,
} from '@photo-crow/shared-types'
import {
  PENDING_TRASH_REL_RE,
  SNAPSHOT_NAME_RE,
  pathKey,
  safePath,
  trashVerifiedImportSources,
} from '../../../../packages/storage/src/index'
import { ThumbGrants } from './thumb-grants'
import { DragGrants } from './drag-grants'
import { createPasteImporter } from './paste'
import { connectData, type Locations } from './data-port'
import { VaultRegistry, type VaultRegistryEntry } from './vaults'
import {
  addAssetSourceChannel,
  addTagByNameChannel,
  assertNoArgs,
  assertSender,
  assertStatusRequest,
  cancelAttentionOpChannel,
  createFolderChannel,
  createSnapshotChannel,
  clearSearchHistoryChannel,
  listSearchHistoryChannel,
  rememberSearchChannel,
  parseViewHistoryArgs,
  viewHistoryChannel,
  listSmartFoldersChannel,
  getSmartFolderChannel,
  createSmartFolderChannel,
  renameSmartFolderChannel,
  deleteSmartFolderChannel,
  createTagGroupChannel,
  renameTagGroupChannel,
  deleteTagGroupChannel,
  setTagGroupChannel,
  createTagChannel,
  createVaultChannel,
  deleteFolderChannel,
  deleteTagChannel,
  eventChannel,
  exportFolderCollectionChannel,
  exportMetadataJsonChannel,
  exportOsFoldersChannel,
  cancelOsFolderExportChannel,
  parseExportOsFoldersArgs,
  getAssetDetailChannel,
  getDiagnosticsChannel,
  getImportBatchItemsChannel,
  getTaxonomyChannel,
  getUndoStateChannel,
  importFilesChannel,
  clipChannels,
  importDropChannel,
  parseDuplicate,
  parseImportDropArgs,
  parseKeepCopies,
  importFolderChannel,
  eagleChannel,
  importPngChannel,
  listAssetsChannel,
  listConflictsChannel,
  listImportHistoryChannel,
  listVaultsChannel,
  moveFolderChannel,
  openExistingVaultChannel,
  openReadOnlySnapshotChannel,
  parseAddAssetSourceArgs,
  parseAddTagByNameArgs,
  parseCreateFolderArgs,
  parseCreateSnapshotArgs,
  parseCreateSmartArgs,
  parseRememberSearchArgs,
  parseRenameSmartArgs,
  parseCreateTagGroupArgs,
  parseRenameTagGroupArgs,
  parseSetTagGroupArgs,
  parseCreateTagArgs,
  parseDragArgs,
  parseGroupedUuidArrayArgs,
  parseListAssetsArgs,
  parseMoveFolderArgs,
  parseOptionalLimitArgs,
  parseOptionalUuidArrayArgs,
  parsePrioritizeArgs,
  parseQueryAssetsArgs,
  parseSimilarPageArgs,
  parseCancelSimilarArgs,
  parseInspectSimilarArgs,
  parseVideoProxyArgs,
  parseVideoFrameArgs,
  parseRuleArgs,
  parseExactArgs,
  parsePreviewMergeArgs,
  parseConfirmMergeArgs,
  parseCancelMergeArgs,
  parsePaletteArgs,
  parsePixelArgs,
  parseHexArgs,
  parseCompactViewerArgs,
  similarPageChannel,
  cancelSimilarChannel,
  inspectSimilarChannel,
  previewMergeChannel,
  confirmMergeChannel,
  cancelMergeChannel,
  getPaletteChannel,
  samplePixelChannel,
  copyHexChannel,
  compactViewerChannel,
  getPreferencesChannel,
  setPreferencesChannel,
  openExternalLinkChannel,
  parseOpenExternalLinkArgs,
  getFolderStylesChannel,
  setFolderStyleChannel,
  parsePreferencesPatchArgs,
  parseReconcileArgs,
  parseRenameFolderArgs,
  parseRenameTagArgs,
  parseResolveConflictArgs,
  parseResolvePurgeAttentionArgs,
  parseRestoreSnapshotArgs,
  parseRunMaintenanceArgs,
  parseSetAssetsFolderArgs,
  parseSetAssetsRatingArgs,
  parseAppendAssetNotesArgs,
  appendAssetNotesChannel,
  parseSetAssetsReviewedArgs,
  assignTagChannel,
  parseAssignTagArgs,
  parseSetAssetsTagArgs,
  parseSingleIdArgs,
  parseMediaIds,
  parseSnapshotRefArgs,
  parseUpdateAssetMetaArgs,
  parseUpdateAssetSourceArgs,
  parseUuidArrayArgs,
  prepareDragChannel,
  previewDeleteFolderChannel,
  previewPurgeChannel,
  prioritizeThumbsChannel,
  purgeAssetsChannel,
  purgeMissingAssetsChannel,
  queryAssetsChannel,
  reconcileChannel,
  redoChannel,
  regenThumbsChannel,
  relinkMissingAssetChannel,
  removeAssetSourceChannel,
  removeVaultFromListChannel,
  renameFolderChannel,
  renameTagChannel,
  resolveConflictChannel,
  resolvePurgeAttentionChannel,
  restoreAssetsChannel,
  restoreReturnedTrashChannel,
  restoreSnapshotChannel,
  retryAttentionOpChannel,
  revealAssetChannel,
  copyAssetImageChannel,
  parseCopyAssetImageArgs,
  pasteClipboardFilesChannel,
  parsePasteClipboardFilesArgs,
  runMaintenanceChannel,
  setAssetsFolderChannel,
  setAssetsRatingChannel,
  setAssetsReviewedChannel,
  setAssetsTagChannel,
  startDragChannel,
  statusChannel,
  switchVaultChannel,
  upgradeVaultChannel,
  trashAssetsChannel,
  uiURL,
  undoChannel,
  updateAssetMetaChannel,
  updateAssetSourceChannel,
} from './ipc'
import { matchesOriginal, serveMedia } from './media'
import { canOpenExternal } from '@photo-crow/shared-types'

let portableRoot: string | undefined
if (__PHOTO_CROW_PORTABLE__) {
  try {
    portableRoot = configurePortable(app)
  } catch {
    dialog.showErrorBox('Photo Crow Portable', 'Не удалось открыть папку Data рядом с приложением. Проверьте права записи и отсутствие ссылок.')
    process.exit(1)
  }
}

const privileges = { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges },
  { scheme: 'crow-media', privileges: { ...privileges, stream: true } },
])

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
}

async function serveUI(request: Request, standalone = false): Promise<Response> {
  // Match the complete serialized URL, excluding encodings and traversal.
  const match = /^app:\/\/ui\/(index\.html|standalone\.html|assets\/(?!.*\.\.)[\w.-]+\.(?:js|css|woff2|png|jpg|svg|webp))$/.exec(request.url)
  if (request.method !== 'GET' || !match || match[1] === (standalone ? 'index.html' : 'standalone.html')) {
    return new Response(null, { status: 403 })
  }
  const file = match[1]
  try {
    const bytes = await readFile(join(__dirname, '../renderer', file))
    return new Response(bytes, {
      headers: { 'Content-Type': contentTypes[extname(file)], 'X-Content-Type-Options': 'nosniff' },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}

function isInsidePhotocrowOtherThanPendingTrash(rel: string): boolean {
  const norm = rel.replace(/\\/g, '/').toLowerCase()
  if (!norm.startsWith('.photocrow/')) return false
  return !norm.startsWith('.photocrow/pending-trash/')
}

function isVaultBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = 'code' in err ? (err as { code?: unknown }).code : undefined
  const message = err instanceof Error ? err.message : undefined
  return code === 'VAULT_BUSY' || message === 'VAULT_BUSY'
}

function readManifestMeta(vaultRoot: string): { vaultId: string | null; name: string } {
  const fallbackName = basename(vaultRoot) || 'Photo Crow'
  try {
    const manifestPath = join(vaultRoot, '.photocrow', 'vault.json')
    const st = lstatSync(manifestPath)
    if (!st.isFile() || st.size > 4096) return { vaultId: null, name: fallbackName }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { vaultId?: unknown; name?: unknown }
    return {
      vaultId: typeof parsed.vaultId === 'string' && parsed.vaultId ? parsed.vaultId : null,
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : fallbackName,
    }
  } catch {
    return { vaultId: null, name: fallbackName }
  }
}

function startDesktop(hidden: boolean, prefsStore: ReturnType<typeof createPreferencesStore>,
  viewer: ReturnType<typeof createStandalone>) {
  const registry = new VaultRegistry(app.getPath('userData'), portableRoot)
  const initialEntry = registry.getActive()
  let locations: Locations = {
    root: initialEntry.path,
    vaultName: initialEntry.name,
    expectedVaultId: initialEntry.vaultId ?? undefined,
    allowCreate: !initialEntry.vaultId && initialEntry.path === join(app.getPath('userData'), 'Vault'),
  }
  let restoreJob: Promise<RestoreReport> | undefined
  let checkpointWarning: Promise<unknown> | undefined
  let lastImportDir: string | undefined

  function validImportDefaultPath(): string | undefined {
    if (!lastImportDir) return undefined
    try {
      return lstatSync(lastImportDir, { throwIfNoEntry: false })?.isDirectory() ? lastImportDir : undefined
    } catch {
      return undefined
    }
  }

  const initialPrefs = prefsStore.get()
  const dynamicIcons = createDynamicIconService()
  const loginSetting = createLoginSetting(
    !__PHOTO_CROW_PORTABLE__ && process.platform === 'win32' && app.isPackaged && !process.defaultApp &&
    !app.commandLine.hasSwitch('user-data-dir') && !process.env.PHOTO_CROW_EXE && process.env.NODE_ENV !== 'test',
    settings => app.setLoginItemSettings(settings),
  )

  const view = session.fromPartition('photo-crow')
  view.on('will-download', event => event.preventDefault())
  view.protocol.handle('app', serveUI)

  const window = new BrowserWindow({
    show: !hidden,
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 540,
    backgroundColor: initialPrefs.canvasHex ?? getWindowBackgroundColor(initialPrefs.theme),
    autoHideMenuBar: true,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: getTitleBarOverlayColors(initialPrefs.theme, initialPrefs.panelHex),
        }
      : process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const }
        : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      session: view,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      nodeIntegration: false,
    },
  })
  const contents = window.webContents
  const tray = attachSystemTray(window, hidden, dynamicIcons, prefsStore.get)
  const compactViewer = createCompactViewer(window, bounds => screen.getDisplayMatching(bounds).workArea)
  if (process.platform === 'win32') {
    window.on('leave-full-screen', () => {
      try {
        const { theme, panelHex } = prefsStore.get()
        window.setTitleBarOverlay(getTitleBarOverlayColors(theme, panelHex))
      } catch { /* ignore if window already closing */ }
    })
  }
  contents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) compactViewer(false)
  })
  contents.on('render-process-gone', () => compactViewer(false))
  // The viewer handles F11 and zoom itself, without browser menu accelerators.
  if (process.platform !== 'darwin') window.removeMenu()
  const canFullscreen = (sender: Electron.WebContents | null, permission: string, details: { isMainFrame: boolean; requestingUrl?: string }) =>
    permission === 'fullscreen' && sender === contents && !contents.isDestroyed() &&
    details.isMainFrame && details.requestingUrl === uiURL && contents.getURL() === uiURL
  view.setPermissionCheckHandler((sender, permission, _origin, details) =>
    canFullscreen(sender, permission, details))
  view.setPermissionRequestHandler((sender, permission, respond, details) =>
    respond(canFullscreen(sender, permission, details)))
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-frame-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  view.webRequest.onBeforeRequest((request, respond) => {
    const local = request.url.startsWith('app://ui/')
    const media =
      request.url.startsWith('crow-media://') &&
      (request.webContentsId === undefined || request.webContentsId === contents.id)
    respond({ cancel: !local && !media })
  })

  let owner: ReturnType<typeof connectData> | undefined
  let activeSessionId: string | null = null
  let lastScope: { vaultId: string; sessionId: string; thumbGen: number } | null = null
  let shuttingDown = false
  let switching = false
  let switchingOwner: Promise<void> | undefined
  let viewerImport: ReturnType<ViewerTarget['save']> | undefined
  let mergeInFlight = false
  let assignmentsInFlight = 0
  let failures = 0
  let requireRetry = false
  const thumbs = new ThumbGrants()
  const drag = new DragGrants(() => locations.root)
  const importPastedPng = createPasteImporter()
  contents.on('did-start-navigation', () => drag.reset())
  contents.on('render-process-gone', () => drag.reset())
  // Dynamic Photo Crow brand icon (T2.3): small optical for 16-32px, full for 64-256px.
  let dragIcon = nativeImage.createFromBitmap(
    Buffer.alloc(16 * 16 * 4, Buffer.from([248, 180, 138, 255])), { width: 16, height: 16 },
  )
  let iconUpdateSeq = 0
  function applyBrandIcons(accentHex: string) {
    const seq = ++iconUpdateSeq
    void Promise.all([
      dynamicIcons.getWindowIcon(accentHex),
      dynamicIcons.getDragIcon(accentHex),
    ]).then(([winIcon, nextDrag]) => {
      if (seq !== iconUpdateSeq || window.isDestroyed()) return
      if (!winIcon.isEmpty()) {
        try { window.setIcon(winIcon) } catch { /* unsupported platform */ }
        if (process.platform === 'darwin') {
          try { app.dock?.setIcon(winIcon) } catch { /* ignore */ }
        }
      }
      if (!nextDrag.isEmpty()) dragIcon = nextDrag
    }).catch(() => { /* Keep previous icon if Sharp fails temporarily. */ })
  }
  applyBrandIcons(initialPrefs.accentHex)

  ipcMain.handle(getPreferencesChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return prefsStore.get()
  })

  ipcMain.handle(setPreferencesChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const patch = parsePreferencesPatchArgs(args)
    const prev = prefsStore.get()
    const next = prefsStore.update(patch)
    try {
      if (next.closeToTray !== prev.closeToTray || next.locale !== prev.locale || next.accentHex !== prev.accentHex) tray.update()
      if (next.launchAtLogin !== prev.launchAtLogin) loginSetting(next.launchAtLogin)
    } catch {
      prefsStore.update(prev)
      tray.update()
      throw new Error('SETTINGS_UNAVAILABLE')
    }
    if (next.locale !== prev.locale) viewer.refresh()
    if (!window.isDestroyed() && (next.theme !== prev.theme || next.canvasHex !== prev.canvasHex || next.panelHex !== prev.panelHex)) {
      window.setBackgroundColor(next.canvasHex ?? getWindowBackgroundColor(next.theme))
      if (process.platform === 'win32') {
        try { window.setTitleBarOverlay(getTitleBarOverlayColors(next.theme, next.panelHex)) } catch { /* ignore */ }
      }
    }
    if (next.accentHex !== prev.accentHex) {
      applyBrandIcons(next.accentHex)
    }
    return next
  })

  ipcMain.handle(openExternalLinkChannel, async (event, ...args: unknown[]): Promise<boolean> => {
    assertSender(contents, event)
    const url = parseOpenExternalLinkArgs(args)
    try {
      await shell.openExternal(url)
      return true
    } catch {
      return false
    }
  })

  function handleWorkerEvent(event: AppEvent) {
    if (event.type === 'vault:changed') {
      drag.reset()
      if (event.revokeThumbs) thumbs.invalidate(event.revokeThumbs)
      thumbs.advance(event.thumbGen)
      if (lastScope && event.thumbGen > lastScope.thumbGen) {
        lastScope = { ...lastScope, thumbGen: event.thumbGen }
      }
    }
    if (event.type === 'thumb:progress') {
      thumbs.advance(event.progress.generation)
      if (lastScope && event.progress.generation > lastScope.thumbGen) {
        lastScope = { ...lastScope, thumbGen: event.progress.generation }
      }
    }
    if (event.type === 'reconcile:done') {
      drag.reset()
      thumbs.reconciled()
    }
    if (!shuttingDown && !contents.isDestroyed() && contents.getURL() === uiURL) {
      contents.send(eventChannel, event)
    }
  }

  function onWorkerExit(exitedOwner: ReturnType<typeof connectData>) {
    if (owner !== exitedOwner) return
    clipping.cancel('all')
    owner = undefined
    activeSessionId = null
    viewer.refresh()
    lastScope = null
    drag.reset()
    thumbs.reset()
    if (shuttingDown) return
    if (switching || contents.isDestroyed()) return
    // Discard old media URLs. Reopen once, then leave recovery to the retry UI.
    requireRetry = ++failures > 1
    contents.reload()
  }

  function startOwner(entryId: string) {
    const current = registry.getById(entryId)
    const readOnly = !!locations.readOnlySnapshot
    const worker = connectData({
      ...locations,
      lastWalCheckpointOk: current?.lastWalCheckpointOk,
    }, code => {
      // The data process exits with 3 if it never opened a writer.
      if (code !== 3 && current && !readOnly) {
        const ok = code === 0
        try {
          registry.updateMeta(entryId, { lastWalCheckpointOk: ok })
        } catch {
          console.error('Could not record Vault checkpoint status')
        }
        if (!ok) {
          checkpointWarning = dialog.showMessageBox({
            type: 'warning', title: 'Photo Crow',
            message: 'Перенос библиотеки «' + current.name + '» пока не подтверждён.',
            detail: 'Не переносите папку и не удаляйте WAL. Закройте другие подключения и повторно откройте и закройте библиотеку.',
          }).catch(() => {})
        }
      }
      onWorkerExit(worker)
    }, event => {
      if (worker === owner && !switching && !shuttingDown) handleWorkerEvent(event)
    })
    return worker
  }

  function getOwner() {
    if (shuttingDown || switching || requireRetry) {
      if (!shuttingDown && !switching) requireRetry = false
      throw new Error('STORAGE_UNAVAILABLE')
    }
    if (!owner) {
      owner = startOwner(registry.getActive().id)
    }
    return owner
  }

  function makeFailure(
    entry: { id: string; name: string; path: string; vaultId?: string | null },
    kind: VaultOpenFailure['kind'],
    message: string,
    includeSnapshots = true,
  ): VaultOpenFailure {
    const snapshots = includeSnapshots
      ? registry.safeListSnapshots(entry.path, entry.vaultId ?? undefined)
      : []
    return {
      kind,
      message,
      vaultEntryId: entry.id,
      vaultName: entry.name,
      canOpenReadOnlySnapshot: snapshots.some(s => s.verified),
      snapshots,
    }
  }

  function resolveForBoundaryCheck(targetPath: string): string {
    let current = targetPath
    const tail: string[] = []
    while (true) {
      const st = lstatSync(current, { throwIfNoEntry: false })
      if (st) {
        return join(realpathSync.native(current), ...tail.reverse())
      }
      const parent = dirname(current)
      if (parent === current) return targetPath
      tail.push(current.slice(parent.length).replace(/^[\\/]+/, ''))
      current = parent
    }
  }

  function isInsideOrEqual(basePath: string, candidatePath: string): boolean {
    const rel = relative(basePath, candidatePath)
    if (rel === '') return true
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return true
    if (process.platform === 'win32') {
      const folded = relative(pathKey(basePath), pathKey(candidatePath))
      return folded === '' || (!isAbsolute(folded) && folded !== '..' && !folded.startsWith('..' + sep))
    }
    return false
  }

  function hasSystemDirSegment(targetPath: string): boolean {
    return targetPath
      .split(/[\\/]+/)
      .some(seg => seg.length > 0 && pathKey(seg.replace(/[. ]+$/, '')) === '.photocrow')
  }

  // Reject service directories and any registered Vault root before forwarding export paths (ERR-035).
  function assertSafeExportPath(destPath: string): void {
    const fail = () => Object.assign(new Error('EXPORT_FAILED'), { code: 'EXPORT_FAILED' })
    if (!isAbsolute(destPath) || hasSystemDirSegment(destPath)) throw fail()
    let resolved: string
    try {
      resolved = resolveForBoundaryCheck(destPath)
    } catch {
      throw fail()
    }
    if (hasSystemDirSegment(resolved)) throw fail()
    const protectedRoots = new Set<string>([locations.root, ...registry.listPaths()])
    for (const rootPath of protectedRoots) {
      try {
        const vaultReal = realpathSync.native(rootPath)
        if (isInsideOrEqual(vaultReal, resolved)) throw fail()
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'EXPORT_FAILED') throw err
        if (isInsideOrEqual(rootPath, resolved)) throw fail()
      }
    }
  }

  async function performVaultSwitch(
    entry: VaultRegistryEntry,
    readOnlySnapshot?: string,
    allowCreate = false,
    upgrade = false,
  ): Promise<VaultSwitchResult> {
    if (shuttingDown) {
      throw new Error('STORAGE_UNAVAILABLE')
    }
    if (switching || mergeInFlight || assignmentsInFlight || viewerImport) {
      return {
        ok: false,
        failure: makeFailure(entry, 'busy', viewerImport ? systemLabels[prefsStore.get().locale].importing :
          assignmentsInFlight ? 'Выполняется назначение.' : mergeInFlight ? 'Выполняется перенос связей.' : 'Выполняется переключение библиотеки.', false),
        vaults: registry.list(),
      }
    }
    switching = true
    viewer.refresh()
    clipping.cancel('all')
    const prevOwner = owner
    const prevLocations = { ...locations }
    owner = undefined
    activeSessionId = null
    lastScope = null
    drag.reset()
    thumbs.reset()
    try {
      if (prevOwner) {
        switchingOwner = prevOwner.closeAndWait()
        await switchingOwner
        if (shuttingDown) throw new Error('STORAGE_UNAVAILABLE')
      }
      if (upgrade && entry.vaultId) {
        // A2 owns the source lock only after the active writer has exited.
        // Keep the registered path unchanged until the validated copy opens.
        const destDir = join(dirname(entry.path), basename(entry.path) + '.v2-' + randomUUID())
        try {
          const helper = connectData({ root: entry.path, expectedVaultId: entry.vaultId, allowCreate: false },
            () => {}, () => {})
          switchingOwner = helper.upgradeCopy(destDir).finally(() => helper.closeAndWait())
          await switchingOwner
          entry = { ...entry, path: destDir }
        } catch {
          // Reopen v1 with a new session so the renderer can safely retry.
        }
        if (shuttingDown) throw new Error('STORAGE_UNAVAILABLE')
      }
      locations = {
        root: entry.path,
        vaultName: entry.name,
        expectedVaultId: entry.vaultId ?? undefined,
        allowCreate,
        ...(readOnlySnapshot ? { readOnlySnapshot } : {}),
      }
      let nextOwner: ReturnType<typeof connectData> | undefined
      try {
        nextOwner = startOwner(entry.id)
        owner = nextOwner
        const snapshot = await nextOwner.status()
        if (owner !== nextOwner || shuttingDown) {
          throw new Error('STORAGE_UNAVAILABLE')
        }
        if (upgrade && entry.path !== prevLocations.root && snapshot.schema !== 2) {
          throw new Error('STORAGE_UNAVAILABLE')
        }
        if (!readOnlySnapshot) {
          locations.expectedVaultId = snapshot.vaultId
          locations.allowCreate = false
          registry.confirmOpen(entry, snapshot)
          // Upgrade replaces the registered path of the already active entry.
          // Avoid a second write that could fail after publication.
          if (!upgrade) registry.setActive(entry.id)
        }
        failures = 0
        requireRetry = false
        activeSessionId = snapshot.sessionId
        lastScope = { vaultId: snapshot.vaultId, sessionId: snapshot.sessionId, thumbGen: snapshot.thumbGen }
        thumbs.open(snapshot)
        handleWorkerEvent({
          type: 'vault:switched',
          vaultId: snapshot.vaultId,
          sessionId: snapshot.sessionId,
        })
        return { ok: true, snapshot, vaults: registry.list() }
      } catch (err) {
        if (owner === nextOwner) owner = undefined
        activeSessionId = null
        lastScope = null
        drag.reset()
        thumbs.reset()
        if (nextOwner) {
          switchingOwner = nextOwner.closeAndWait()
          await switchingOwner
        }
        // Restore locations to the registered active Vault so getOwner() never opens a failed target path.
        locations = upgrade ? { ...prevLocations, root: registry.getActive().path } : prevLocations
        const failure = isVaultBusyError(err)
          ? makeFailure(entry, 'busy', 'Эта библиотека уже открыта в другом окне или процессе.')
          : makeFailure(
              entry,
              'recovery',
              'Не удалось открыть библиотеку. Проверьте доступность папки или восстановите снимок базы.',
            )
        return { ok: false, failure, vaults: registry.list() }
      }
    } finally {
      switchingOwner = undefined
      switching = false
      viewer.refresh()
    }
  }

  async function dispatchPurgeGrant(
    active: ReturnType<typeof connectData>,
    expectedSessionId: string,
    vaultRoot: string,
    grant: PurgeDispatchGrant,
  ): Promise<PurgeResult> {
    if (!isCurrentSession(active, expectedSessionId) || locations.root !== vaultRoot) {
      return {
        purged: 0,
        attention: 0,
        skipped: 1,
        failed: 0,
        purgedIds: [],
        errors: [{ assetId: grant.assetId, errorCode: 'STORAGE_UNAVAILABLE' }],
      }
    }
    let ok = false
    if (
      PENDING_TRASH_REL_RE.test(grant.pendingRel) &&
      !grant.pendingRel.includes('..') &&
      !isInsidePhotocrowOtherThanPendingTrash(grant.pendingRel)
    ) {
      try {
        const stamp = await active.verifyDispatch(grant)
        const abs = safePath(vaultRoot, grant.pendingRel)
        const st = lstatSync(abs, { bigint: true })
        if (
          st.isFile() &&
          !st.isSymbolicLink() &&
          String(st.dev) === grant.dev &&
          String(st.ino) === grant.ino &&
          Number(st.size) === grant.size &&
          String(st.mtimeNs) === stamp.mtimeNs &&
          String(st.ctimeNs) === stamp.ctimeNs &&
          isCurrentSession(active, expectedSessionId) &&
          locations.root === vaultRoot
        ) {
          await shell.trashItem(abs)
          ok = true
        }
      } catch {
        ok = false
      }
    }
    if (!isCurrentSession(active, expectedSessionId) || locations.root !== vaultRoot) {
      return {
        purged: 0,
        attention: 0,
        skipped: 1,
        failed: 0,
        purgedIds: [],
        errors: [{ assetId: grant.assetId, errorCode: 'STORAGE_UNAVAILABLE' }],
      }
    }
    return active.completePurgeDispatch(grant.opId, ok)
  }

  function isCurrentSession(active: ReturnType<typeof connectData>, sessionId: string) {
    return !shuttingDown && !switching && owner === active && activeSessionId === sessionId &&
      !contents.isDestroyed() && contents.getURL() === uiURL
  }

  ipcMain.handle(statusChannel, async (event, ...args: unknown[]) => {
    assertStatusRequest(contents, event, args)
    const active = getOwner()
    try {
      const snapshot = await active.status()
      if (active !== owner || shuttingDown || switching) throw new Error('STORAGE_UNAVAILABLE')
      const sessionChanged = activeSessionId !== snapshot.sessionId
      if (sessionChanged) drag.reset()
      activeSessionId = snapshot.sessionId
      if (sessionChanged) viewer.refresh()
      lastScope = { vaultId: snapshot.vaultId, sessionId: snapshot.sessionId, thumbGen: snapshot.thumbGen }
      thumbs.open(snapshot)
      if (!locations.readOnlySnapshot) {
        locations.expectedVaultId = snapshot.vaultId
        locations.allowCreate = false
        registry.confirmOpen(registry.getActive(), snapshot)
      }
      return snapshot
    } catch (err) {
      if (isVaultBusyError(err)) throw new Error('VAULT_BUSY')
      throw new Error('STORAGE_UNAVAILABLE')
    }
  })

  ipcMain.handle(listAssetsChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { cursor, limit } = parseListAssetsArgs(args)
    return getOwner().listAssets(cursor, limit)
  })

  const tool = createMediaTool(app.getPath('userData'))
  const clipping = createClipping(app.getPath('temp'), sessionId => {
    if (!owner || !activeSessionId || (sessionId && sessionId !== activeSessionId) ||
        !isCurrentSession(owner, activeSessionId) || locations.readOnlySnapshot) throw new Error('VAULT_CHANGED')
    return owner
  }, result => handleWorkerEvent({ type: 'clip:changed', result }), undefined, createMediaDownload(tool))
  let installing = false
  let updateJob: ReturnType<typeof tool.install> | undefined
  let mediaJobs = 0
  ipcMain.handle(clipChannels.mediaTool, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    if (args.length !== 1) throw new Error('IPC_INVALID_ARGS')
    if (args[0] === 'status') return tool.status()
    if (args[0] !== 'install' || !window.isFocused() || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    if (installing || mediaJobs) return { error: 'TOOL_BUSY' }
    installing = true
    try {
      const picked = await dialog.showOpenDialog(window, {
        properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (picked.canceled || !picked.filePaths.length) return tool.status()
      if (locations.readOnlySnapshot || switching || shuttingDown) throw new Error('IPC_DENIED')
      updateJob = tool.install(picked.filePaths[0])
      return await updateJob
    } finally {
      installing = false
      updateJob = undefined
    }
  })
  function mediaScope(args: unknown[]) {
    const { sessionId, opId } = parseMediaIds(args)
    if (!lastScope || sessionId !== lastScope.sessionId || locations.readOnlySnapshot ||
        !owner || !isCurrentSession(owner, sessionId)) throw new Error('VAULT_CHANGED')
    return { vaultId: lastScope.vaultId, sessionId, opId }
  }
  ipcMain.handle(clipChannels.downloadMedia, async (event, url: unknown, ...args: unknown[]) => {
    assertSender(contents, event)
    if (!window.isFocused() || typeof url !== 'string') throw new Error('IPC_DENIED')
    if (installing) throw new Error('TOOL_BUSY')
    mediaJobs++
    try {
      return await clipping.downloadMedia({ ...mediaScope(args), url })
    } finally { mediaJobs-- }
  })
  ipcMain.handle(clipChannels.mediaProgress, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { vaultId, sessionId, opId } = mediaScope(args)
    return clipping.mediaProgress(vaultId, sessionId, opId)
  })
  ipcMain.handle(clipChannels.cancelMedia, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { vaultId, sessionId, opId } = mediaScope(args)
    return clipping.cancelMedia(vaultId, sessionId, opId)
  })
  const bridge = createBridge({
    ...clipping,
    async context(folderIds) {
      if (locations.readOnlySnapshot) throw new Error('READ_ONLY')
      return { ...await clipping.context(folderIds), locale: prefsStore.get().locale }
    },
  })
  const resumed = bridge.resume()

  ipcMain.handle(clipChannels.bridge, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const [action] = args
    if (args.length !== 1 || (action !== 'state' && action !== 'pair' && action !== 'revoke' &&
        action !== 'enable' && action !== 'disable')) throw new Error('IPC_INVALID_ARGS')
    await resumed
    if (action !== 'state' && !window.isFocused()) throw new Error('IPC_DENIED')
    if (action === 'disable' || action === 'revoke') clipping.cancel('extension')
    return bridge[action]()
  })
  ipcMain.handle(clipChannels.importUrl, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const [url, sessionId] = args
    if (args.length !== 2 || typeof url !== 'string' || !window.isFocused() ||
        !lastScope || sessionId !== lastScope.sessionId) throw new Error('IPC_DENIED')
    return clipping.clip({ vaultId: lastScope.vaultId, sessionId, opId: randomUUID(), url }, 'clipboard')
  })
  ipcMain.handle(clipChannels.cancel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    clipping.cancel('clipboard')
  })
  ipcMain.handle(clipChannels.duplicates, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().listDuplicates()
  })
  ipcMain.handle(clipChannels.getDuplicateRule, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = [parseSingleIdArgs(args)] as const
    const active = getOwner()
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    const result = await active.getDuplicateRule(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })
  ipcMain.handle(clipChannels.setDuplicateRule, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseRuleArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    if (mergeInFlight) throw new Error('IPC_DENIED')
    mergeInFlight = true
    try {
      const result = await active.setDuplicateRule(...input)
      if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
      return result
    } finally {
      mergeInFlight = false
    }
  })
  ipcMain.handle(clipChannels.previewExact, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseExactArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    const result = await active.previewExact(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })
  ipcMain.handle(clipChannels.cancelExact, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseCancelMergeArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    const result = await active.cancelExact(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })
  ipcMain.handle(clipChannels.confirmExact, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseConfirmMergeArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    if (mergeInFlight) throw new Error('IPC_DENIED')
    mergeInFlight = true
    try {
      const result = await active.confirmExact(...input)
      if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
      return result
    } finally {
      mergeInFlight = false
    }
  })
  ipcMain.handle(clipChannels.videoFrame, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const [session, request] = parseVideoFrameArgs(args)
    const active = getOwner()
    if (locations.readOnlySnapshot || !isCurrentSession(active, session) ||
        (request.action === 'copy' && !window.isFocused())) throw new Error('IPC_DENIED')
    // The data owner authorizes the original. Clipboard bytes stay in Main.
    const result = await active.videoFrame(session, request.action === 'copy'
      ? { action: 'copy', assetId: request.assetId, contentRev: request.contentRev } : request)
    if (!isCurrentSession(active, session)) throw new Error('IPC_DENIED')
    if (request.action !== 'copy') return result
    assertSender(contents, event)
    if (!window.isFocused()) throw new Error('IPC_DENIED')
    const { width, height, pixels } = request
    // NativeImage requires opaque BGRA on Windows. This is our IPC-owned copy.
    const bitmap = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)
    for (let i = 0; i < bitmap.length; i += 4) {
      const red = bitmap[i]
      bitmap[i] = bitmap[i + 2]
      bitmap[i + 2] = red
      bitmap[i + 3] = 255
    }
    const image = nativeImage.createFromBitmap(bitmap, { width, height })
    if (image.isEmpty()) throw new Error('FRAME_UNAVAILABLE')
    const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' })
    await clipboard.write([new ClipboardItem({ 'image/png': png })])
    return null
  })
  ipcMain.handle(clipChannels.videoProxy, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseVideoProxyArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    const result = await active.videoProxy(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })
  ipcMain.handle(clipChannels.resolve, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const active = getOwner()
    const result = await active.resolveDuplicate(parseDuplicate(args))
    if (owner !== active || switching) throw new Error('VAULT_CHANGED')
    return result
  })
  ipcMain.handle(clipChannels.openVideo, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const [id, rev] = args
    if (args.length !== 2 || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 ||
        !window.isFocused()) throw new Error('IPC_DENIED')
    const sessionId = activeSessionId
    const active = getOwner()
    if (!sessionId || !isCurrentSession(active, sessionId)) throw new Error('FILE_UNAVAILABLE')
    const grant = await active.authorizeAsset(sessionId, parseSingleIdArgs([id]), rev, 'original')
    if (!isCurrentSession(active, sessionId) || !window.isFocused() || grant.kind !== 'original' ||
        grant.rel.includes(':') || !canOpenExternal(grant.mime, extname(grant.rel))) throw new Error('FILE_UNAVAILABLE')
    const path = safePath(locations.root, grant.rel)
    const st = lstatSync(path, { bigint: true })
    if (!matchesOriginal(st, grant) || await shell.openPath(path)) throw new Error('FILE_UNAVAILABLE')
  })

  for (const channel of [clipChannels.openExtensionFolder, clipChannels.copyExtensionPath]) {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      assertNoArgs(contents, event, args)
      if (!window.isFocused()) throw new Error('IPC_DENIED')
      const candidate = app.isPackaged ? join(process.resourcesPath, 'extension') : join(__dirname, '../../extension')
      try {
        const dirStat = lstatSync(candidate)
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false
        const realDir = realpathSync.native(candidate)
        const manifestPath = join(realDir, 'manifest.json')
        const manifestStat = lstatSync(manifestPath)
        if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) return false
        const realManifest = realpathSync.native(manifestPath)
        const manifestParent = dirname(realManifest)
        const insideDirect = process.platform === 'win32'
          ? pathKey(manifestParent) === pathKey(realDir)
          : manifestParent === realDir
        if (!insideDirect) return false
        if (channel === clipChannels.copyExtensionPath) await clipboard.writeText(realDir)
        else shell.showItemInFolder(realDir)
        return true
      } catch {
        return false
      }
    })
  }

  async function finalizeMoveImport(
    active: ReturnType<typeof connectData>,
    sessionId: string | null,
    vaultRoot: string,
    payload: { result: ImportBatchResult; trashCandidates: MoveTrashCandidate[] },
  ): Promise<ImportBatchResult> {
    const { result, trashCandidates } = payload
    if (
      trashCandidates.length === 0 ||
      locations.readOnlySnapshot ||
      !sessionId ||
      !isCurrentSession(active, sessionId) ||
      locations.root !== vaultRoot
    ) {
      return result
    }
    const moved = await trashVerifiedImportSources(
      vaultRoot,
      [vaultRoot, ...registry.listPaths()],
      trashCandidates,
      abs => shell.trashItem(abs),
    )
    return {
      ...result,
      ...(moved.movedToTrash > 0 ? { movedToTrash: moved.movedToTrash } : {}),
      ...(moved.moveTrashFailed > 0 ? { moveTrashFailed: moved.moveTrashFailed } : {}),
    }
  }

  ipcMain.handle(importFilesChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const keepCopies = parseKeepCopies(args)
    const active = getOwner()
    const sessionId = activeSessionId
    const vaultRoot = locations.root
    const defaultPath = validImportDefaultPath()
    const picked = await dialog.showOpenDialog(window, {
      title: 'Импорт изображений и видео',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Изображения и видео', extensions: ['jpg', 'jpeg', 'jfif', 'png', 'webp', 'gif', 'avif', 'tif', 'tiff', 'svg', 'mp4', 'webm', 'mov'] }],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    if (active !== owner || switching) throw new Error('VAULT_CHANGED')
    lastImportDir = dirname(picked.filePaths[0])
    const moveSources = !locations.readOnlySnapshot && prefsStore.get().importMode === 'move'
    const payload = await active.importFiles(picked.filePaths, keepCopies, moveSources)
    return finalizeMoveImport(active, sessionId, vaultRoot, payload)
  })

  ipcMain.handle(importPngChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const active = owner
    const sessionId = activeSessionId
    if (!active || !sessionId || !window.isFocused() || !isCurrentSession(active, sessionId)) {
      throw new Error('IPC_DENIED')
    }
    return importPastedPng(args, bytes => {
      if (!isCurrentSession(active, sessionId)) throw new Error('STORAGE_UNAVAILABLE')
      return active.importPng(bytes)
    })
  })

  ipcMain.handle(pasteClipboardFilesChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { sessionId, targetFolderId } = parsePasteClipboardFilesArgs(args)
    const active = owner
    if (!active || !window.isFocused() || !isCurrentSession(active, sessionId)) {
      throw new Error('VAULT_CHANGED')
    }
    if (locations.readOnlySnapshot) {
      throw Object.assign(new Error('READ_ONLY'), { code: 'READ_ONLY' })
    }
    const paths = await readClipboardFilePaths(clipboard)
    if (owner !== active || switching || !isCurrentSession(active, sessionId)) {
      throw new Error('VAULT_CHANGED')
    }
    if (paths.length === 0) return null
    const payload = await active.importDrop(paths, { sessionId, targetFolderId }, false)
    if (owner !== active || switching || !isCurrentSession(active, sessionId)) {
      throw new Error('VAULT_CHANGED')
    }
    return payload.result
  })

  // Each writer owns one in-memory plan. Only its session can consume it once.
  const eaglePlans = new WeakMap<ReturnType<typeof connectData>, {
    state: 'picking' | 'scanning' | 'ready' | 'importing'
    token: string
    cancelled: boolean
  }>()
  ipcMain.handle(eagleChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const [action, session, token] = args
    const active = owner
    if (!active || typeof session !== 'string' || !isCurrentSession(active, session)) throw new Error('VAULT_CHANGED')
    if (locations.readOnlySnapshot) throw new Error('READ_ONLY')
    if (args.length !== (action === 'import' ? 3 : 2)) throw new Error('IPC_DENIED')
    const current = eaglePlans.get(active)
    if (action === 'cancel') {
      if (!current) return
      current.cancelled = true
      if (current.state === 'ready') eaglePlans.delete(active)
      if (current.state !== 'picking') await active.cancelEagle()
      return
    }
    if (action === 'import') {
      if (current?.state !== 'ready' || current.token !== token) throw new Error('OP_CONFLICT')
      current.state = 'importing'
      try {
        const result = await active.importEagle(randomUUID())
        if (!isCurrentSession(active, session)) throw new Error('VAULT_CHANGED')
        return result
      } finally {
        eaglePlans.delete(active)
      }
    }
    if (action !== 'preview') throw new Error('IPC_DENIED')
    if (current && current.state !== 'ready') throw new Error('OP_CONFLICT')
    const plan: NonNullable<typeof current> = { state: 'picking', token: randomUUID(), cancelled: false }
    eaglePlans.set(active, plan)
    try {
      if (current) await active.cancelEagle()
      const picked = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'treatPackageAsDirectory'] })
      if (!isCurrentSession(active, session)) throw new Error('VAULT_CHANGED')
      if (picked.canceled || plan.cancelled || !picked.filePaths.length) return null
      plan.state = 'scanning'
      const preview = await active.previewEagle(picked.filePaths[0])
      if (!isCurrentSession(active, session)) throw new Error('VAULT_CHANGED')
      if (plan.cancelled) return null
      plan.state = 'ready'
      return { ...preview, token: plan.token }
    } finally {
      if (plan.state !== 'ready') eaglePlans.delete(active)
    }
  })

  ipcMain.handle(importFolderChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const keepCopies = parseKeepCopies(args)
    const active = getOwner()
    const sessionId = activeSessionId
    const vaultRoot = locations.root
    const defaultPath = validImportDefaultPath()
    const picked = await dialog.showOpenDialog(window, {
      title: 'Импорт папки',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    if (active !== owner || switching) throw new Error('VAULT_CHANGED')
    lastImportDir = dirname(picked.filePaths[0]) || picked.filePaths[0]
    const moveSources = !locations.readOnlySnapshot && prefsStore.get().importMode === 'move'
    const payload = await active.importFolder(picked.filePaths[0], keepCopies, moveSources)
    return finalizeMoveImport(active, sessionId, vaultRoot, payload)
  })

  ipcMain.handle(importDropChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { paths, options } = parseImportDropArgs(args)
    if (!paths.every(p => isAbsolute(p))) throw new Error('IPC_INVALID_ARGS')
    const active = owner
    const sessionId = activeSessionId
    const vaultRoot = locations.root
    if (!active || !sessionId || options.sessionId !== sessionId || !isCurrentSession(active, sessionId)) {
      throw new Error('VAULT_CHANGED')
    }
    if (locations.readOnlySnapshot) {
      throw Object.assign(new Error('READ_ONLY'), { code: 'READ_ONLY' })
    }
    const moveSources = prefsStore.get().importMode === 'move'
    const payload = await active.importDrop(paths, options, moveSources)
    if (owner !== active || switching || !isCurrentSession(active, options.sessionId)) {
      throw new Error('VAULT_CHANGED')
    }
    return finalizeMoveImport(active, sessionId, vaultRoot, payload)
  })

  ipcMain.handle(regenThumbsChannel, async (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return thumbs.regenerate(() => getOwner().regenerateThumbnails())
  })

  ipcMain.handle(prioritizeThumbsChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, size } = parsePrioritizeArgs(args)
    if (assetIds.length === 0) return
    await getOwner().prioritizeThumbnails(assetIds, size)
  })

  ipcMain.handle(similarPageChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseSimilarPageArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    const result = await active.similarPage(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })

  ipcMain.handle(cancelSimilarChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseCancelSimilarArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    const result = await active.cancelSimilar(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })

  ipcMain.handle(inspectSimilarChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseInspectSimilarArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    const result = await active.inspectSimilar(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })

  ipcMain.handle(previewMergeChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parsePreviewMergeArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    const result = await active.previewMerge(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })

  ipcMain.handle(confirmMergeChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseConfirmMergeArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    if (mergeInFlight) throw new Error('IPC_DENIED')
    mergeInFlight = true
    try {
      const result = await active.confirmMerge(...input)
      if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
      return result
    } finally {
      mergeInFlight = false
    }
  })

  ipcMain.handle(cancelMergeChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseCancelMergeArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, input[0]) || locations.readOnlySnapshot) throw new Error('IPC_DENIED')
    const result = await active.cancelMerge(...input)
    if (!isCurrentSession(active, input[0])) throw new Error('IPC_DENIED')
    return result
  })

  ipcMain.handle(getPaletteChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { session, id, rev } = parsePaletteArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, session)) throw new Error('IPC_DENIED')
    const result = await active.getPalette(session, id, rev)
    if (!isCurrentSession(active, session)) throw new Error('FILE_UNAVAILABLE')
    return result
  })

  ipcMain.handle(samplePixelChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { session, id, rev, x, y } = parsePixelArgs(args)
    const active = getOwner()
    if (!isCurrentSession(active, session)) throw new Error('IPC_DENIED')
    const result = await active.samplePixel(session, id, rev, x, y)
    return isCurrentSession(active, session) ? result : null
  })

  ipcMain.handle(compactViewerChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    return compactViewer(parseCompactViewerArgs(args))
  })

  const profileScope = () => {
    if (!owner || !lastScope || !isCurrentSession(owner, lastScope.sessionId)) return null
    return { ...lastScope, readOnly: !!locations.readOnlySnapshot }
  }
  const styles = createFolderStyleHandlers(app.getPath('userData'), profileScope, async () => {
    const { folders } = await getOwner().getTaxonomy()
    return new Set(folders.map(folder => folder.id))
  })
  ipcMain.handle(getFolderStylesChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    return styles.get(args)
  })
  ipcMain.handle(setFolderStyleChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    return styles.set(args)
  })
  ipcMain.handle(copyHexChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    if (!window.isFocused() || !activeSessionId || !isCurrentSession(getOwner(), activeSessionId)) {
      throw new Error('IPC_DENIED')
    }
    clipboard.writeText(parseHexArgs(args))
  })

  let views: { sessionId: string; history: ReturnType<typeof viewHistory> } | undefined
  function activeViews(sessionId: string | undefined) {
    if (!owner || !sessionId || lastScope?.sessionId !== sessionId || !isCurrentSession(owner, sessionId)) {
      throw new Error('IPC_DENIED')
    }
    if (views?.sessionId !== sessionId) {
      views = { sessionId, history: viewHistory(app.getPath('userData'), lastScope.vaultId) }
    }
    return views.history
  }

  ipcMain.handle(viewHistoryChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const request = parseViewHistoryArgs(args)
    const { sessionId, action } = request
    const history = activeViews(sessionId)
    if (action !== 'status' && locations.readOnlySnapshot) throw new Error('READ_ONLY')
    try {
      if (action === 'status') return history.status()
      if (action === 'clear') return history.clear()
      if (action === 'enable' || action === 'disable') return history.setEnabled(action === 'enable')
      if (request.action === 'record') {
        const assetId = request.assetId
        const active = getOwner()
        return await history.record(assetId, async () => {
          const item = await active.getAssetDetail(assetId)
          return isCurrentSession(active, sessionId) && !locations.readOnlySnapshot &&
            item?.id === assetId && item.status === 'ok' && !item.isTrashed
        })
      }
    } catch {
      throw new Error('HISTORY_UNAVAILABLE')
    }
    throw new Error('IPC_DENIED')
  })

  ipcMain.handle(queryAssetsChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { query, cursor, limit } = parseQueryAssetsArgs(args)
    if (query.discovery?.kind === 'old') {
      const history = activeViews(query.discovery.sessionId)
      try {
        query.discovery.recentIds = history.recentIds(query.discovery.before)
      } catch {
        throw new Error('HISTORY_UNAVAILABLE')
      }
    }
    return getOwner().queryAssets(query, cursor, limit)
  })

  ipcMain.handle(getTaxonomyChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().getTaxonomy()
  })

  ipcMain.handle(getAssetDetailChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const assetId = parseSingleIdArgs(args)
    return getOwner().getAssetDetail(assetId)
  })

  ipcMain.handle(updateAssetMetaChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetId, patch } = parseUpdateAssetMetaArgs(args)
    return getOwner().updateAssetMeta(assetId, patch)
  })

  ipcMain.handle(appendAssetNotesChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, text, undoGroupId } = parseAppendAssetNotesArgs(args)
    return getOwner().appendAssetNotes(assetIds, text, undoGroupId)
  })

  ipcMain.handle(setAssetsRatingChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, rating, undoGroupId } = parseSetAssetsRatingArgs(args)
    return getOwner().setAssetsRating(assetIds, rating, undoGroupId)
  })

  ipcMain.handle(setAssetsReviewedChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, reviewed, undoGroupId } = parseSetAssetsReviewedArgs(args)
    return getOwner().setAssetsReviewed(assetIds, reviewed, undoGroupId)
  })

  ipcMain.handle(addAssetSourceChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetId, input } = parseAddAssetSourceArgs(args)
    return getOwner().addAssetSource(assetId, input)
  })

  ipcMain.handle(updateAssetSourceChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { sourceId, patch } = parseUpdateAssetSourceArgs(args)
    return getOwner().updateAssetSource(sourceId, patch)
  })

  ipcMain.handle(removeAssetSourceChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const sourceId = parseSingleIdArgs(args)
    return getOwner().removeAssetSource(sourceId)
  })

  ipcMain.handle(createFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const input = parseCreateFolderArgs(args)
    return getOwner().createFolder(input)
  })

  ipcMain.handle(renameFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { folderId, name } = parseRenameFolderArgs(args)
    return getOwner().renameFolder(folderId, name)
  })

  ipcMain.handle(moveFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { folderId, newParentId } = parseMoveFolderArgs(args)
    return getOwner().moveFolder(folderId, newParentId)
  })

  ipcMain.handle(previewDeleteFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const folderId = parseSingleIdArgs(args)
    return getOwner().previewDeleteFolder(folderId)
  })

  ipcMain.handle(deleteFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const folderId = parseSingleIdArgs(args)
    return getOwner().deleteFolder(folderId)
  })

  async function scopedAssignment(
    sessionId: string,
    apply: (active: ReturnType<typeof connectData>) => Promise<void>,
    vaultId?: string,
  ) {
    const active = owner
    if (!active || !isCurrentSession(active, sessionId) || (vaultId && lastScope?.vaultId !== vaultId)) {
      throw new Error('VAULT_CHANGED')
    }
    if (locations.readOnlySnapshot) throw new Error('READ_ONLY')
    assignmentsInFlight++
    try {
      await apply(active)
      if (!isCurrentSession(active, sessionId)) throw new Error('VAULT_CHANGED')
    } finally {
      assignmentsInFlight--
    }
  }

  ipcMain.handle(setAssetsFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, folderId, assign, undoGroupId, sessionId } = parseSetAssetsFolderArgs(args)
    if (sessionId) {
      return scopedAssignment(sessionId, active => active.setAssetsFolder(assetIds, folderId, assign, undoGroupId))
    }
    return getOwner().setAssetsFolder(assetIds, folderId, assign, undoGroupId)
  })

  function activeHistory<T>(mode: 'read' | 'write', access: (history: ReturnType<typeof searchHistory>) => T): T {
    if (!owner || !lastScope || !isCurrentSession(owner, lastScope.sessionId)) throw new Error('IPC_DENIED')
    if (mode === 'write' && locations.readOnlySnapshot) {
      throw Object.assign(new Error('READ_ONLY'), { code: 'READ_ONLY' })
    }
    try {
      return access(searchHistory(app.getPath('userData'), lastScope.vaultId))
    } catch {
      throw new Error('HISTORY_UNAVAILABLE')
    }
  }

  ipcMain.handle(listSearchHistoryChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return activeHistory('read', history => history.list())
  })

  ipcMain.handle(rememberSearchChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const query = parseRememberSearchArgs(args)
    return activeHistory('write', history => history.remember(query))
  })

  ipcMain.handle(clearSearchHistoryChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return activeHistory('write', history => history.clear())
  })

  ipcMain.handle(listSmartFoldersChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().listSmartFolders()
  })

  ipcMain.handle(getSmartFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const id = parseSingleIdArgs(args)
    return getOwner().getSmartFolder(id)
  })

  ipcMain.handle(createSmartFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { name, query } = parseCreateSmartArgs(args)
    return getOwner().createSmartFolder(name, query)
  })

  ipcMain.handle(renameSmartFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { id, name } = parseRenameSmartArgs(args)
    return getOwner().renameSmartFolder(id, name)
  })

  ipcMain.handle(deleteSmartFolderChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const id = parseSingleIdArgs(args)
    return getOwner().deleteSmartFolder(id)
  })

  ipcMain.handle(createTagGroupChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const name = parseCreateTagGroupArgs(args)
    return getOwner().createTagGroup(name)
  })

  ipcMain.handle(renameTagGroupChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { id, name } = parseRenameTagGroupArgs(args)
    return getOwner().renameTagGroup(id, name)
  })

  ipcMain.handle(deleteTagGroupChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const id = parseSingleIdArgs(args)
    return getOwner().deleteTagGroup(id)
  })

  ipcMain.handle(setTagGroupChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { tagId, groupId } = parseSetTagGroupArgs(args)
    return getOwner().setTagGroup(tagId, groupId)
  })

  ipcMain.handle(createTagChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const name = parseCreateTagArgs(args)
    return getOwner().createTag(name)
  })

  ipcMain.handle(renameTagChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { tagId, name } = parseRenameTagArgs(args)
    return getOwner().renameTag(tagId, name)
  })

  ipcMain.handle(deleteTagChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const tagId = parseSingleIdArgs(args)
    return getOwner().deleteTag(tagId)
  })

  ipcMain.handle(assignTagChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const request = parseAssignTagArgs(args)
    return scopedAssignment(request.sessionId, active => active.assignTag(request), request.vaultId)
  })

  ipcMain.handle(setAssetsTagChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, tagId, assign, undoGroupId } = parseSetAssetsTagArgs(args)
    return getOwner().setAssetsTag(assetIds, tagId, assign, undoGroupId)
  })

  ipcMain.handle(addTagByNameChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, name, undoGroupId } = parseAddTagByNameArgs(args)
    return getOwner().addTagByNameToAssets(assetIds, name, undoGroupId)
  })

  // --- v0.0.4: Reconciliation & conflicts ---

  ipcMain.handle(reconcileChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const mode = parseReconcileArgs(args)
    return getOwner().reconcile(mode)
  })

  ipcMain.handle(listConflictsChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().listConflicts()
  })

  ipcMain.handle(resolveConflictChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { conflictId, resolution } = parseResolveConflictArgs(args)
    return getOwner().resolveConflict(conflictId, resolution)
  })

  ipcMain.handle(relinkMissingAssetChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const assetId = parseSingleIdArgs(args)
    const active = getOwner()
    const picked = await dialog.showOpenDialog(window, {
      title: 'Указать файл для потерянной карточки',
      defaultPath: locations.root,
      properties: ['openFile'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return active.relinkMissingAsset(assetId, picked.filePaths[0])
  })

  // --- v0.0.4: Internal Trash, Purge & Recycle Bin return ---

  ipcMain.handle(trashAssetsChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, undoGroupId } = parseGroupedUuidArrayArgs(args)
    return getOwner().trashAssets(assetIds, undoGroupId)
  })

  ipcMain.handle(restoreAssetsChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { assetIds, undoGroupId } = parseGroupedUuidArrayArgs(args)
    return getOwner().restoreAssets(assetIds, undoGroupId)
  })

  ipcMain.handle(previewPurgeChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const assetIds = parseOptionalUuidArrayArgs(args)
    return getOwner().previewPurge(assetIds)
  })

  ipcMain.handle(purgeAssetsChannel, async (event, ...args: unknown[]): Promise<PurgeResult> => {
    assertSender(contents, event)
    const assetIds = parseUuidArrayArgs(args)
    const active = getOwner()
    const sessionId = activeSessionId
    const vaultRoot = locations.root
    if (!sessionId || !isCurrentSession(active, sessionId)) {
      throw new Error('STORAGE_UNAVAILABLE')
    }
    const idSet = new Set(assetIds)
    const beforeDiag = await active.getDiagnostics()
    const beforeAttn = new Set(beforeDiag.attentionOps.map(o => o.opId))
    const grants = await active.stagePurge(assetIds)
    const total: PurgeResult = {
      purged: 0,
      attention: 0,
      skipped: 0,
      failed: 0,
      purgedIds: [],
      errors: [],
    }
    for (const grant of grants) {
      const part = await dispatchPurgeGrant(active, sessionId, vaultRoot, grant)
      total.purged += part.purged
      total.attention += part.attention
      total.skipped += part.skipped
      total.failed += part.failed
      total.purgedIds.push(...part.purgedIds)
      total.errors.push(...part.errors)
    }
    if (isCurrentSession(active, sessionId) && locations.root === vaultRoot) {
      const afterDiag = await active.getDiagnostics()
      const newAttn = afterDiag.attentionOps.filter(
        o => o.kind === 'purge' && !beforeAttn.has(o.opId) && idSet.has(o.assetId),
      )
      for (const op of newAttn) {
        if (!total.errors.some(e => e.assetId === op.assetId)) {
          total.attention += 1
          total.errors.push({ assetId: op.assetId, errorCode: op.errorCode ?? 'PURGE_BLOCKED' })
        }
      }
    }
    return total
  })

  ipcMain.handle(purgeMissingAssetsChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const assetIds = parseUuidArrayArgs(args)
    return getOwner().purgeMissingAssets(assetIds)
  })

  ipcMain.handle(resolvePurgeAttentionChannel, async (event, ...args: unknown[]): Promise<PurgeResult> => {
    assertSender(contents, event)
    const { opId, action } = parseResolvePurgeAttentionArgs(args)
    const active = getOwner()
    const sessionId = activeSessionId
    const vaultRoot = locations.root
    const { result, dispatchGrant } = await active.resolvePurgeAttention(opId, action)
    if (action === 'retry_dispatch' && dispatchGrant) {
      if (!sessionId) throw new Error('STORAGE_UNAVAILABLE')
      return dispatchPurgeGrant(active, sessionId, vaultRoot, dispatchGrant)
    }
    return result
  })

  ipcMain.handle(restoreReturnedTrashChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const opId = parseSingleIdArgs(args)
    return getOwner().restoreReturnedTrash(opId)
  })

  // --- v0.0.4: Undo / Redo ---

  ipcMain.handle(getUndoStateChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().getUndoState()
  })

  ipcMain.handle(undoChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().undo()
  })

  ipcMain.handle(redoChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().redo()
  })

  // --- v0.0.4: Import history & attention ---

  ipcMain.handle(listImportHistoryChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const limit = parseOptionalLimitArgs(args)
    return getOwner().listImportHistory(limit)
  })

  ipcMain.handle(getImportBatchItemsChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const batchId = parseSingleIdArgs(args)
    return getOwner().getImportBatchItems(batchId)
  })

  ipcMain.handle(retryAttentionOpChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const opId = parseSingleIdArgs(args)
    return getOwner().retryAttentionOp(opId)
  })

  ipcMain.handle(cancelAttentionOpChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const opId = parseSingleIdArgs(args)
    return getOwner().cancelAttentionOp(opId)
  })

  // --- v0.0.4: Diagnostics, snapshots, maintenance & export ---

  ipcMain.handle(getDiagnosticsChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return getOwner().getDiagnostics()
  })

  ipcMain.handle(createSnapshotChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const kind = parseCreateSnapshotArgs(args)
    return getOwner().createSnapshot(kind)
  })

  ipcMain.handle(runMaintenanceChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const opts = parseRunMaintenanceArgs(args)
    return getOwner().runMaintenance(opts)
  })

  ipcMain.handle(exportMetadataJsonChannel, async (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    const active = getOwner()
    const picked = await dialog.showSaveDialog(window, {
      title: 'Экспорт метаданных (JSON)',
      defaultPath: 'metadata-export.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (picked.canceled || !picked.filePath) return null
    assertSafeExportPath(picked.filePath)
    return active.exportMetadataJson(picked.filePath)
  })

  ipcMain.handle(exportFolderCollectionChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const folderId = parseSingleIdArgs(args)
    const active = getOwner()
    const picked = await dialog.showOpenDialog(window, {
      title: 'Экспорт папки коллекции',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    assertSafeExportPath(picked.filePaths[0])
    return active.exportFolderCollection(folderId, picked.filePaths[0])
  })

  ipcMain.handle(exportOsFoldersChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const { multiFolderMode } = parseExportOsFoldersArgs(args)
    const active = getOwner()
    const sessionId = activeSessionId
    const picked = await dialog.showOpenDialog(window, {
      title: 'Экспорт в папки ОС',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    if (!sessionId || !isCurrentSession(active, sessionId)) throw new Error('VAULT_CHANGED')
    const destDir = picked.filePaths[0]
    assertSafeExportPath(destDir)
    const unfolderedFolderName = prefsStore.get().locale === 'ru' ? '_Без папки' : '_Unfoldered'
    return active.exportLibraryToOsFolders(destDir, multiFolderMode, unfolderedFolderName)
  })

  ipcMain.handle(cancelOsFolderExportChannel, async (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    if (owner) {
      await owner.cancelOsFolderExport().catch(() => {})
    }
  })

  // --- v0.0.4: Multi-Vault & recovery ---

  ipcMain.handle(listVaultsChannel, (event, ...args: unknown[]) => {
    assertNoArgs(contents, event, args)
    return registry.list()
  })

  ipcMain.handle(switchVaultChannel, async (event, ...args: unknown[]): Promise<VaultSwitchResult> => {
    assertSender(contents, event)
    const vaultEntryId = parseSingleIdArgs(args)
    const entry = registry.getById(vaultEntryId)
    if (!entry) throw new Error('NOT_FOUND')
    return performVaultSwitch(entry)
  })

  ipcMain.handle(upgradeVaultChannel, async (event, ...args: unknown[]): Promise<VaultSwitchResult> => {
    assertSender(contents, event)
    const sessionId = parseSingleIdArgs(args)
    const active = owner
    if (!active || locations.readOnlySnapshot || !isCurrentSession(active, sessionId)) throw new Error('IPC_DENIED')
    const current = await active.status()
    const entry = registry.getActive()
    if (!isCurrentSession(active, sessionId) || current.sessionId !== sessionId || current.readOnly ||
        current.schema !== 1 || current.vaultId !== entry.vaultId || entry.path !== locations.root ||
        restoreJob || mergeInFlight || assignmentsInFlight || viewerImport) throw new Error('IPC_DENIED')
    return performVaultSwitch(entry, undefined, false, true)
  })

  ipcMain.handle(createVaultChannel, async (event, ...args: unknown[]): Promise<VaultSwitchResult | null> => {
    assertNoArgs(contents, event, args)
    const picked = await dialog.showOpenDialog(window, {
      title: 'Создать новую библиотеку',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    const dir = picked.filePaths[0]
    const vaultName = basename(dir) || 'Photo Crow'
    const known = registry.byPath(dir)
    if (known?.vaultId) {
      return { ok: false, failure: makeFailure(known, 'recovery',
        'Путь уже связан с библиотекой. Откройте её или выберите другую папку.', false), vaults: registry.list() }
    }
    if (lstatSync(join(dir, '.photocrow'), { throwIfNoEntry: false })) {
      return {
        ok: false,
        failure: makeFailure(
          { id: '', name: vaultName, path: dir },
          'recovery',
          'В этой папке уже есть библиотека Photo Crow. Используйте «Открыть существующую библиотеку».',
          false,
        ),
        vaults: registry.list(),
      }
    }
    try {
      if (readdirSync(dir).length > 0) {
        return {
          ok: false,
          failure: makeFailure(
            { id: '', name: vaultName, path: dir },
            'recovery',
            'Для создания новой библиотеки выберите пустую папку.',
            false,
          ),
          vaults: registry.list(),
        }
      }
    } catch {
      return {
        ok: false,
        failure: makeFailure(
          { id: '', name: vaultName, path: dir },
          'recovery',
          'Не удалось прочитать выбранную папку.',
          false,
        ),
        vaults: registry.list(),
      }
    }

    if (switching) {
      return {
        ok: false,
        failure: makeFailure(
          { id: '', name: vaultName, path: dir },
          'busy',
          'Переключение библиотеки уже выполняется.',
          false,
        ),
        vaults: registry.list(),
      }
    }

    let entry: VaultRegistryEntry
    try {
      entry = registry.prepareCreation(dir, vaultName)
    } catch {
      return {
        ok: false,
        failure: makeFailure({ id: '', name: vaultName, path: dir }, 'recovery',
          'Не удалось подготовить папку или зарегистрировать библиотеку.', false),
        vaults: registry.list(),
      }
    }

    let opened = false
    try {
      const result = await performVaultSwitch(entry, undefined, true)
      opened = result.ok
      if (opened) return result
      if (!known) registry.remove(entry.id)
      return { ...result, vaults: registry.list() }
    } finally {
      // Exclusive creation needs a missing path. Never replace a concurrent writer's directory.
      if (!opened && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir)
    }
  })

  ipcMain.handle(openExistingVaultChannel, async (event, ...args: unknown[]): Promise<VaultSwitchResult | null> => {
    assertNoArgs(contents, event, args)
    const picked = await dialog.showOpenDialog(window, {
      title: 'Открыть существующую библиотеку',
      properties: ['openDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    const dir = picked.filePaths[0]
    const manifestStat = lstatSync(join(dir, '.photocrow', 'vault.json'), { throwIfNoEntry: false })
    if (!manifestStat || !manifestStat.isFile()) {
      return {
        ok: false,
        failure: makeFailure(
          { id: '', name: basename(dir) || 'Photo Crow', path: dir },
          'recovery',
          'В выбранной папке не найдена библиотека Photo Crow (.photocrow/vault.json).',
          false,
        ),
        vaults: registry.list(),
      }
    }
    const meta = readManifestMeta(dir)
    if (!meta.vaultId) throw new Error('STORAGE_UNAVAILABLE')
    const entry = registry.locateExisting(dir, meta.name, meta.vaultId)
    return performVaultSwitch(entry)
  })

  ipcMain.handle(removeVaultFromListChannel, (event, ...args: unknown[]) => {
    assertSender(contents, event)
    const vaultEntryId = parseSingleIdArgs(args)
    return registry.removeVaultEntry(vaultEntryId, {
      readOnly: !!locations.readOnlySnapshot,
      busy: switching || shuttingDown || !!restoreJob,
    })
  })

  ipcMain.handle(openReadOnlySnapshotChannel, async (event, ...args: unknown[]): Promise<VaultSwitchResult> => {
    assertSender(contents, event)
    const { vaultEntryId, snapshotFileName } = parseSnapshotRefArgs(args)
    if (!SNAPSHOT_NAME_RE.test(snapshotFileName)) throw new Error('INVALID_BACKUP')
    const entry = registry.getById(vaultEntryId)
    if (!entry) throw new Error('NOT_FOUND')
    return performVaultSwitch(entry, snapshotFileName)
  })

  ipcMain.handle(restoreSnapshotChannel, async (event, ...args: unknown[]): Promise<RestoreReport | null> => {
    assertSender(contents, event)
    const { vaultEntryId, snapshotFileName, asNewClone } = parseRestoreSnapshotArgs(args)
    if (!SNAPSHOT_NAME_RE.test(snapshotFileName)) throw new Error('INVALID_BACKUP')
    const entry = registry.getById(vaultEntryId)
    if (!entry) throw new Error('NOT_FOUND')
    const picked = await dialog.showOpenDialog(window, {
      title: 'Выберите пустую папку для восстановления копии',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    const destDir = picked.filePaths[0]
    if (shuttingDown || restoreJob || registry.byPath(destDir)) throw new Error('RESTORE_FAILED')
    const helper = connectData({ root: entry.path, expectedVaultId: entry.vaultId ?? undefined, allowCreate: false },
      () => {}, () => {})
    const job = helper.restoreCopy(snapshotFileName, destDir, asNewClone ?? false)
      .finally(() => helper.closeAndWait())
    restoreJob = job
    let report: RestoreReport
    try {
      report = await job
    } finally {
      restoreJob = undefined
    }
    const registered = registry.register(destDir, basename(destDir) || entry.name, report.vaultId)
    return { ...report, registeredVaultEntryId: registered.id }
  })

  ipcMain.handle(prepareDragChannel, async (event, ...args: unknown[]) => {
    assertSender(contents, event)
    drag.reset()
    const items = parseDragArgs(args)
    const active = owner
    const sessionId = activeSessionId
    if (!active || !sessionId || !isCurrentSession(active, sessionId)) return false
    try {
      const prepared = await drag.prepare(sessionId, items, () => active.authorizeDrag(sessionId, items))
      if (!prepared || !isCurrentSession(active, sessionId)) {
        drag.reset()
        return false
      }
      return true
    } catch {
      drag.reset()
      return false
    }
  })

  ipcMain.on(startDragChannel, (event, ...args: unknown[]) => {
    try {
      assertSender(contents, event)
      const active = owner
      const sessionId = activeSessionId
      if (!active || !sessionId || !isCurrentSession(active, sessionId) || dragIcon.isEmpty()) return
      const files = drag.files(sessionId, parseDragArgs(args))
      if (!files?.length) {
        handleWorkerEvent({ type: 'drag:unavailable' })
        return
      }
      try {
        contents.startDrag({ file: files[0], files, icon: dragIcon })
      } catch {
        drag.reset()
        handleWorkerEvent({ type: 'drag:unavailable' })
      }
    } catch {
      // Fire-and-forget IPC must fail closed without throwing out of the event loop.
    }
  })

  ipcMain.handle(revealAssetChannel, async (event, ...args: unknown[]): Promise<RevealResult> => {
    assertSender(contents, event)
    const assetId = parseSingleIdArgs(args)
    const active = owner
    const sessionId = activeSessionId
    if (!sessionId || shuttingDown || switching || !active) {
      return { ok: false, reason: 'FILE_UNAVAILABLE' }
    }
    try {
      const grant = await active.authorizeReveal(sessionId, assetId)
      if (!isCurrentSession(active, sessionId) || /^\.photocrow(?:\/|$)/i.test(grant.rel)) {
        return { ok: false, reason: 'FILE_UNAVAILABLE' }
      }
      const abs = safePath(locations.root, grant.rel)
      const st = lstatSync(abs, { bigint: true })
      if (!st.isFile() || String(st.dev) !== grant.dev || String(st.ino) !== grant.ino) {
        return { ok: false, reason: 'FILE_UNAVAILABLE' }
      }
      shell.showItemInFolder(abs)
      return { ok: true }
    } catch {
      return { ok: false, reason: 'FILE_UNAVAILABLE' }
    }
  })

  ipcMain.handle(copyAssetImageChannel, async (event, ...args: unknown[]): Promise<CopyAssetImageResult> => {
    assertSender(contents, event)
    const { sessionId, assetId } = parseCopyAssetImageArgs(args)
    const active = owner
    if (!active || shuttingDown || switching || !isCurrentSession(active, sessionId)) {
      return { ok: false, reason: 'FILE_UNAVAILABLE' }
    }
    try {
      const res = await active.copyAssetImage(sessionId, assetId)
      if (!isCurrentSession(active, sessionId)) {
        return { ok: false, reason: 'FILE_UNAVAILABLE' }
      }
      if (!res.ok) return { ok: false, reason: res.reason }
      const image = nativeImage.createFromBuffer(Buffer.from(res.png))
      if (image.isEmpty()) return { ok: false, reason: 'DECODE_FAILED' }
      const png = new Blob([new Uint8Array(res.png)], { type: 'image/png' })
      await clipboard.write([new ClipboardItem({ 'image/png': png })])
      return { ok: true }
    } catch {
      return { ok: false, reason: 'DECODE_FAILED' }
    }
  })

  view.protocol.handle('crow-media', request =>
    serveMedia(
      request,
      locations.root,
      async req => {
        const active = owner
        if (!active || !isCurrentSession(active, req.session)) {
          throw new Error('MEDIA_DENIED')
        }
        if (req.kind === 'thumb') {
          const grant = await thumbs.authorize(req, () => active.authorizeThumb(req.session, req.id, req.rev, req.size, req.recipe))
          const src = grant.source
          // Check the verified original both before and after opening the WebP.
          return { ...grant, current: () => grant.current() && !!src &&
            matchesOriginal(lstatSync(safePath(locations.root, src.rel), { bigint: true }), src) }
        }
        if (req.kind === 'proxy') {
          const grant = await active.authorizeProxy(req.session, req.id, req.rev, req.gen, req.recipe)
          const src = grant.source
          return { ...grant, current: () => isCurrentSession(active, req.session) && !!src &&
            matchesOriginal(lstatSync(safePath(locations.root, src.rel), { bigint: true }), src) }
        }
        const grant = await active.authorizeAsset(req.session, req.id, req.rev, req.kind)
        return { ...grant, current: () => isCurrentSession(active, req.session) }
      },
      async req => {
        const active = owner
        if (!active || !isCurrentSession(active, req.session)) {
          return { ok: false, kind: 'duplicate-preview', opId: req.opId, reason: 'STALE' }
        }
        const result = await active.renderDuplicatePreview(req.session, req.opId)
        return { ...result, current: () => isCurrentSession(active, req.session) }
      },
    ),
  )

  function target(): ViewerTarget | undefined {
    const active = owner
    const sessionId = activeSessionId
    if (!active || !sessionId || locations.readOnlySnapshot || !isCurrentSession(active, sessionId)) return
    return {
      sessionId,
      async save(file) {
        if (viewerImport || !isCurrentSession(active, sessionId) || locations.readOnlySnapshot) return false
        viewerImport = active.importViewed(file.path, file.stamp).then(viewerSaveResult)
        try { return await viewerImport } finally { viewerImport = undefined }
      },
    }
  }

  let drained = false
  app.on('before-quit', event => {
    if (drained) return
    event.preventDefault()
    if (shuttingDown) return
    shuttingDown = true
    bridge.shutdown()
    clipping.cancel('all')
    activeSessionId = null
    lastScope = null
    drag.reset()
    thumbs.reset()
    const closing = owner
    // Wait for close() in the owner and the utility process exit before quitting.
    void Promise.allSettled([viewerImport, switchingOwner, restoreJob, clipping.settle(), updateJob])
      .then(() => closing?.closeAndWait()).then(() => checkpointWarning).finally(() => {
        if (owner === closing) owner = undefined
        drained = true
        app.quit()
      })
  })
  void window.loadURL(uiURL)
  return { show: tray.show, target }
}

const initial = parseLaunch(process.argv.slice(process.defaultApp ? 2 : 1))
if (initial.mode === 'invalid' || !app.requestSingleInstanceLock(initial)) {
  app.quit()
} else {
  let desktop: ReturnType<typeof startDesktop> | undefined
  let quitting = false
  const ready = app.whenReady().then(() => {
    const prefs = createPreferencesStore(app.getPath('userData'), __PHOTO_CROW_PORTABLE__)
    const viewer = createStandalone(request => serveUI(request, true), () => prefs.get().locale, () => desktop?.target())
    app.on('before-quit', () => { quitting = true; viewer.stop() })
    app.on('window-all-closed', () => { if (!quitting) app.quit() })
    return { prefs, viewer }
  })

  // Serialize deliveries so a slow decode cannot replace a later selection.
  let queue = Promise.resolve()
  function dispatch(request: Launch) {
    if (request.mode === 'invalid') return
    queue = queue.then(async () => {
      const { prefs, viewer } = await ready
      if (quitting) return
      if (request.mode === 'view') {
        await viewer.open(request.path)
      } else if (!desktop) {
        try {
          desktop = startDesktop(request.mode === 'hidden', prefs, viewer)
        } catch (error) {
          if (__PHOTO_CROW_PORTABLE__) dialog.showErrorBox('Photo Crow Portable',
            'Не удалось открыть профиль. Проверьте Data/Profile/vaults.json, пути библиотек и права доступа.')
          throw error
        }
      } else if (request.mode === 'desktop') desktop.show()
    }).catch(() => {
      if (!BrowserWindow.getAllWindows().length) app.quit()
    })
  }
  app.on('second-instance', (_event, _argv, _cwd, data) => dispatch(forwardedLaunch(data)))
  dispatch(initial)
}
