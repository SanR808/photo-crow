import { execFile } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright'
import { sha256Hex } from './test-images'

// Run only on a free interactive Windows desktop, in a synthetic test Vault.
// Chromium's simulated pointer events alone don't hold the OS button for OLE.
export async function checkNativeDrop(page: Page, app: ElectronApplication, expectedPaths: string[]): Promise<void> {
  if (process.platform !== 'win32' || process.env.PHOTO_CROW_NATIVE_DROP !== '1') {
    throw new Error('Native drop needs PHOTO_CROW_NATIVE_DROP=1 on a free Windows desktop')
  }
  const selected = page.locator('[data-testid="asset-card"][aria-selected="true"]')
  await app.evaluate(({ BrowserWindow }) => {
    const testWindow = BrowserWindow.getAllWindows()[0]
    testWindow.restore()
    testWindow.center()
    testWindow.show()
    testWindow.focus()
  })
  await expect(selected).toHaveCount(expectedPaths.length)
  const point = await selected.first().getByTestId('card-drag-out').evaluate(card => {
    const rect = card.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    if (!card.contains(document.elementFromPoint(x, y))) throw new Error('Drag-Out grip is not visible')
    return { x, y }
  })
  const source = await app.evaluate(({ app, BrowserWindow, screen }, { x, y }) => {
    const window = BrowserWindow.getFocusedWindow()
    if (!app.isPackaged || !window || window.webContents.getURL() !== 'app://ui/index.html') {
      throw new Error('Expected the installed test window in foreground')
    }
    const bounds = window.getContentBounds()
    const zoom = window.webContents.getZoomFactor()
      const hwndBuf = window.getNativeWindowHandle()
      return {
        profile: app.getPath('userData'),
        pid: process.pid,
        hwnd: hwndBuf.length >= 8 ? hwndBuf.readBigInt64LE(0).toString() : String(hwndBuf.readUInt32LE(0)),
        ...screen.dipToScreenPoint({ x: Math.round(bounds.x + x * zoom), y: Math.round(bounds.y + y * zoom) }),
      }
  }, point)
  expect(relative(resolve('.scratch'), realpathSync.native(source.profile))).toMatch(/^desktop-[\w-]{6}\\profile$/)
  const paths = expectedPaths.map(path => realpathSync.native(path)).sort()
  for (const path of paths) {
    expect(relative(join(source.profile, 'Vault'), path)).toMatch(/^\d{4}\\\d{2}\\[^\\]+$/)
  }
  const hashes = () => paths.map(path => sha256Hex(readFileSync(path))).sort()
  const before = hashes()
  const { stdout } = await promisify(execFile)(
    join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', `
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      Add-Type -Path ./tests/drop-target.cs -ReferencedAssemblies System.Windows.Forms,System.Drawing
      # Windows PowerShell 5.1 returns a JSON array as one pipeline object.
      $files = [string[]](ConvertFrom-Json -InputObject $env:PC_DROP_PATHS)
      [PhotoCrowDropTarget]::Receive([long]$env:PC_DROP_HWND, [int]$env:PC_DROP_PID,
        [int]$env:PC_DROP_X, [int]$env:PC_DROP_Y, $files)
    `],
    {
      windowsHide: true, timeout: 20_000,
      env: {
        ...process.env, PC_DROP_PATHS: JSON.stringify(paths), PC_DROP_HWND: String(source.hwnd),
        PC_DROP_PID: String(source.pid), PC_DROP_X: String(source.x), PC_DROP_Y: String(source.y),
      },
    },
  )
  // The recipient only reads a FileDrop after matching its complete path set.
  expect(stdout.trim().split(/\s+/).sort()).toEqual(before)
  expect(hashes()).toEqual(before)
  console.log(JSON.stringify({ nativeDrop: 'WinForms OLE FileDrop', files: paths.length, pathsAndBytesMatch: true }))
}
