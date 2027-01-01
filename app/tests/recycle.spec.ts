import { test, expect } from '@playwright/test'
import { _electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve, basename } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { generateSinglePng, sha256Hex } from './test-images'

// Opt-in only. Restore just the generated item with the exact expected original folder.
// A fresh operation ID and filename distinguish the fixture from all other Recycle Bin items.
function restoreViaWindows(file: string) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$bin=(New-Object -ComObject Shell.Application).Namespace(10)",
    "$found=@($bin.Items() | Where-Object { $_.ExtendedProperty('System.FileName') -eq $env:PC_ITEM -or $_.Name -eq $env:PC_ITEM -or $_.Name -eq [IO.Path]::GetFileNameWithoutExtension($env:PC_ITEM) } | Where-Object { $_.ExtendedProperty('System.Recycle.DeletedFrom') -eq $env:PC_FOLDER })",
    "if ($found.Count -ne 1) { throw 'Expected exactly one synthetic item' }",
    "$found[0].InvokeVerb('undelete')",
    "for ($i=0; $i -lt 100; $i++) { if (Test-Path -LiteralPath (Join-Path $env:PC_FOLDER $env:PC_ITEM)) { exit 0 }; Start-Sleep -Milliseconds 100 }",
    "throw 'Windows did not return the item'",
  ].join('\n')
  execFileSync(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      windowsHide: true, timeout: 25_000,
      env: { ...process.env, PC_ITEM: basename(file), PC_FOLDER: dirname(file) },
    })
}

test('FS-05 · actual Windows Recycle Bin return with free and occupied original paths', async () => {
  test.skip(process.env.PHOTO_CROW_VERIFY_RETURN !== '1', 'Requires a local Windows Recycle Bin')
  test.setTimeout(100_000)
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  expect(realpathSync.native(scratch)).toBe(scratch)
  const dir = mkdtempSync(join(scratch, 'recycle-'))
  const profile = join(dir, 'profile')
  const vault = join(profile, 'Vault')
  mkdirSync(profile)
  const app = await _electron.launch({ executablePath: process.env.PHOTO_CROW_EXE!, args: ['--user-data-dir='+profile] })
  let pending = false
  try {
    expect(await app.evaluate(({ app }) => app.isPackaged && app.getPath('userData'))).toBe(profile)
    const page = await app.firstWindow()
    await page.waitForURL('app://ui/index.html')
    await page.evaluate(() => window.photoCrow.status())
    for (const occupied of [false, true]) {
      const name = 'crow-' + randomUUID() + '.png'
      const src = join(dir, name)
      await generateSinglePng(src, occupied ? 32 : 31, 88, 77)
      const hash = sha256Hex(readFileSync(src))
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      }, src)
      const result = await page.evaluate(() => window.photoCrow.importFiles())
      const id = result!.items[0].assetId!
      const a = await page.evaluate(id => window.photoCrow.getAssetDetail(id), id)
      expect(a).toMatchObject({ sha256: hash, fileName: name })
      const original = join(vault, a!.relPath)
      expect(realpathSync.native(original)).toBe(original)
      await page.evaluate(id => window.photoCrow.trashAssets([id]), id)
      pending = true
      expect(await page.evaluate(id => window.photoCrow.purgeAssets([id]), id)).toMatchObject({ purged: 1 })
      const db = new DatabaseSync(join(vault, '.photocrow/library.db'), { readOnly: true })
      const row = db.prepare("SELECT op_id, payload_json FROM file_ops WHERE kind='purge' AND asset_id=? AND outcome='purged'").get(id)!
      db.close()
      const op = String(row.op_id)
      expect(op).toMatch(/^[0-9a-f-]{36}$/)
      const path = join(vault, '.photocrow', 'pending-trash', op, name)
      expect(JSON.parse(String(row.payload_json)).pendingRel).toBe('.photocrow/pending-trash/'+op+'/'+name)
      expect(existsSync(path)).toBe(false)
      expect(realpathSync.native(dirname(path))).toBe(dirname(path))
      if (occupied) writeFileSync(original, 'new work', { flag: 'wx' })
      restoreViaWindows(path)
      expect(sha256Hex(readFileSync(path))).toBe(hash)
      pending = false
      const diag = await page.evaluate(() => window.photoCrow.getDiagnostics())
      expect(diag.returnedTrash.some(t => t.opId === op)).toBe(true)
      const restored = await page.evaluate(op => window.photoCrow.restoreReturnedTrash(op), op)
      expect(restored.usedFallbackName).toBe(occupied)
      expect(restored.assetId).not.toBe(id)
      expect(sha256Hex(readFileSync(join(vault, restored.restoredPath)))).toBe(hash)
      if (occupied) expect(readFileSync(original,'utf8')).toBe('new work')
      console.log({ occupied, realReturn: true, hashMatches: true, newCard: true })
    }
  } finally {
    await app.close()
    if (!pending && dirname(realpathSync.native(dir)) === scratch && /^recycle-\w{6}$/.test(basename(dir))) {
      rmSync(dir, {recursive:true, maxRetries:5})
    }
  }
})
