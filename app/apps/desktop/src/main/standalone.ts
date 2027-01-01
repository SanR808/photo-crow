import { BrowserWindow, ipcMain, screen, session } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { StandaloneFrame, ViewerSaveResult } from '../standalone-types'
import { readViewedFile, type ViewedFile } from './view-file'

const url = 'app://ui/standalone.html'
export type ViewerTarget = { sessionId: string; save(file: ViewedFile): Promise<ViewerSaveResult> }

export function createStandalone(
  serve: (request: Request) => Promise<Response>,
  locale: () => StandaloneFrame['locale'],
  target: () => ViewerTarget | undefined,
) {
  const partition = session.fromPartition('photo-crow-standalone')
  partition.protocol.handle('app', serve)
  partition.on('will-download', e => e.preventDefault())
  partition.setPermissionCheckHandler(() => false)
  partition.setPermissionRequestHandler((_sender, _permission, respond) => respond(false))
  partition.webRequest.onBeforeRequest(({ url: request }, respond) => {
    respond({ cancel: request !== url && !request.startsWith('app://ui/assets/') && !request.startsWith('blob:app://ui/') })
  })

  let window: BrowserWindow | undefined
  let current: ViewedFile | undefined
  let grant: { id: string; sessionId?: string; used: boolean } | undefined
  let stopped = false

  function trusted(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
    return !stopped && window && !window.isDestroyed() && event.sender === window.webContents &&
      event.senderFrame === event.sender.mainFrame && event.senderFrame?.url === url
  }

  ipcMain.on('standalone:close', (event, ...args) => {
    if (trusted(event) && !args.length) window?.close()
  })
  ipcMain.handle('standalone:get', (event, ...args): StandaloneFrame => {
    if (!trusted(event) || args.length || !current) throw new Error('IPC_DENIED')
    const sessionId = target()?.sessionId
    if (!grant || grant.sessionId !== sessionId) grant = { id: randomUUID(), sessionId, used: false }
    return { id: grant.id, bytes: current.bytes, mime: current.mime, locale: locale(), canSave: !!sessionId }
  })
  ipcMain.handle('standalone:save', async (event, ...args) => {
    if (!trusted(event) || !window?.isFocused() || !current || !grant || grant.used ||
        args.length !== 1 || args[0] !== grant.id) return false
    const active = target()
    if (!active || active.sessionId !== grant.sessionId) return false
    const issued = grant
    issued.used = true
    const saved = await active.save(current).catch(() => false)
    issued.used = saved !== false
    return saved
  })

  function createWindow() {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const width = Math.min(1120, Math.round(workArea.width * 0.9))
    const height = Math.min(800, Math.round(workArea.height * 0.9))
    const viewer = new BrowserWindow({
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.round((workArea.height - height) / 2),
      width, height, minWidth: 420, minHeight: 260, frame: false, show: false,
      alwaysOnTop: true, backgroundColor: '#101012', autoHideMenuBar: true,
      webPreferences: {
        session: partition, preload: join(__dirname, '../preload/standalone.js'),
        sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false,
      },
    })
    viewer.removeMenu()
    const wc = viewer.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', e => e.preventDefault())
    wc.on('will-frame-navigate', e => e.preventDefault())
    wc.on('will-redirect', e => e.preventDefault())
    wc.on('render-process-gone', () => viewer.destroy())
    viewer.once('closed', () => {
      window = current = grant = undefined
    })
    return viewer
  }

  return {
    async open(path: string) {
      const file = await readViewedFile(path)
      if (stopped) return
      const viewer = window ??= createWindow()
      // Revoke before navigation. Only the committed document gets the new file.
      current = grant = undefined
      viewer.webContents.once('did-navigate', (_event, href) => {
        if (href === url && window === viewer && !stopped) current = file
      })
      try {
        await viewer.loadURL(url)
        if (!stopped && !viewer.isDestroyed()) {
          if (viewer.isMinimized()) viewer.restore()
          viewer.show()
          viewer.focus()
        }
      } catch {
        if (!viewer.isDestroyed()) viewer.destroy()
      }
    },
    refresh() {
      if (!current || !window || stopped) return
      if (grant?.sessionId !== target()?.sessionId) grant = undefined
      window.webContents.send('standalone:refresh')
    },
    stop() {
      stopped = true
      current = grant = undefined
    },
  }
}
