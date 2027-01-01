import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { AppPreferences } from '@photo-crow/shared-types'
import { systemLabels } from '../system-labels'
import type { DynamicIconService } from './dynamic-icon'

export function attachSystemTray(window: BrowserWindow, hidden: boolean, icons: DynamicIconService,
  preferences: () => AppPreferences) {
  let tray: Tray | undefined
  let quitting = false
  let revision = 0

  function show() {
    if (window.isDestroyed() || quitting) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    if (!preferences().closeToTray) dispose()
  }

  function dispose() {
    ++revision
    tray?.destroy()
    tray = undefined
  }

  function update() {
    const prefs = preferences()
    if (quitting || (!prefs.closeToTray && window.isVisible())) return dispose()
    if (!tray) {
      const resources = app.isPackaged ? process.resourcesPath : join(__dirname, '../..')
      const fallback = nativeImage.createFromPath(join(resources, 'extension/icons/icon-32.png'))
      tray = new Tray(fallback)
      tray.setToolTip('Photo Crow')
      tray.on('click', show)
    }
    const t = systemLabels[prefs.locale]
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: t.open, click: show },
      { label: t.quit, click: () => app.quit() },
    ]))
    const version = ++revision
    void icons.getDragIcon(prefs.accentHex).then(icon => {
      if (version === revision && !icon.isEmpty()) tray?.setImage(icon)
    }).catch(() => { /* Keep the bundled Photo Crow icon. */ })
  }

  app.on('before-quit', () => { quitting = true })
  app.once('will-quit', dispose)
  window.on('close', event => {
    if (quitting) return
    if (tray && preferences().closeToTray) {
      event.preventDefault()
      window.hide()
    }
  })
  window.once('closed', () => {
    if (!quitting) app.quit()
  })
  if (hidden || preferences().closeToTray) update()
  return { show, update }
}
