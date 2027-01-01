import { expect, test } from '@playwright/test'
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { withInstalledDesktop } from './helpers/installed'

test('093 A2 · upgrade legacy copy, keep v1 and backup, reject snapshot and stale session', async () => {
  test.setTimeout(120_000)
  await withInstalledDesktop(async ({ dir, app, page, restartDesktop }) => {
    const { build } = await import('vite')
    await build({
      configFile: false, logLevel: 'silent',
      build: { ssr: resolve('tests/helpers/upgrade-vault.ts'), target: 'node22', outDir: dir, emptyOutDir: false,
        rollupOptions: { external: [/^node:/, 'better-sqlite3', 'sharp'], output: { format: 'cjs', entryFileNames: 'seed.cjs' } } },
    })
    const seed: typeof import('./helpers/upgrade-vault') = createRequire(join(dir, 'seed.cjs'))('./seed.cjs')
    const root = join(dir, 'legacy')
    const { id, vaultId } = await seed.seedLegacy(root, resolve('fixtures/plate.png'))
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, root)
    await page.getByRole('button', { name: 'Открыть библиотеку…', exact: true }).click()
    await expect(page.getByText('Схема 1', { exact: true })).toBeVisible()
    const first = await page.evaluate(() => window.photoCrow.status())
    await page.getByTestId('btn-diagnostics').click()
    await expect(page.getByTestId('upgrade-vault')).toBeEnabled()
    await page.getByRole('button', { name: 'Открыть только для чтения' }).first().click()
    await expect(page.getByTestId('diagnostics-modal')).toBeHidden()
    await page.getByTestId('btn-diagnostics').click()
    await expect(page.getByTestId('upgrade-vault')).toBeDisabled()
    await expect(page.evaluate(async () => window.photoCrow.upgradeVault((await window.photoCrow.status()).sessionId)))
      .rejects.toThrow(/IPC_DENIED/)
    page = await restartDesktop()
    await expect(page.getByText('Схема 1', { exact: true })).toBeVisible()
    await expect(page.evaluate(s => window.photoCrow.upgradeVault(s), first.sessionId)).rejects.toThrow(/IPC_DENIED/)
    await page.getByTestId('btn-diagnostics').click()
    await page.getByTestId('upgrade-vault').click()
    await expect(page.getByText('Схема 2', { exact: true })).toBeVisible({ timeout: 45_000 })
    await expect(page.getByTestId('asset-card')).toHaveCount(1)
    await expect.poll(() => page.evaluate(async () => {
      const api = window.photoCrow
      const item = (await api.listAssets()).items[0]
      return (await api.getPalette((await api.status()).sessionId, item.id, item.contentRev)).length
    }), { timeout: 15_000 }).toBeGreaterThan(0)
    expect(readdirSync(join(root, '.photocrow', 'backups')).some(name => name.includes('-pre-migration-'))).toBe(true)
    const source = new DatabaseSync(join(root, '.photocrow', 'library.db'), { readOnly: true })
    try { expect(source.prepare('PRAGMA user_version').get()?.user_version).toBe(1) }
    finally { source.close() }
    page = await restartDesktop()
    expect(await page.evaluate(() => window.photoCrow.status())).toMatchObject({ schema: 2, vaultId })
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).items[0].id)).toBe(id)
  })
})
