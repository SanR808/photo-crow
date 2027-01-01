import { test, expect } from '@playwright/test'
import type { TagAssignment } from '@photo-crow/shared-types'
import type { ElectronApplication, Page } from 'playwright'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { importFiles, withInstalledDesktop } from './helpers/installed'
import { generateCollidingPngs } from './test-images'

type Desktop = { page: Page; app: ElectronApplication; dir: string }

function fixture(run: (desktop: Desktop, request: TagAssignment, other: string) => Promise<void>) {
  return withInstalledDesktop(async desktop => {
    const { app, page, dir } = desktop
    const files = await generateCollidingPngs(dir, 2)
    const [first, second] = await importFiles(page, app, files.map(file => file.path))
    const { vaultId, sessionId } = await page.evaluate(() => window.photoCrow.status())
    const tag = await page.evaluate(() => window.photoCrow.createTag('Пейзаж'))
    await run(desktop, {
      vaultId, sessionId, requestId: randomUUID(), assetIds: [first.id], tagId: tag.id, undoGroupId: randomUUID(),
    }, second.id)
  })
}

const assign = (page: Page, request: TagAssignment) => page.evaluate(input => window.photoCrow.assignTag(input), request)
const tags = (page: Page, id: string) => page.evaluate(async id =>
  (await window.photoCrow.getAssetDetail(id))?.tags.map(tag => tag.id), id)
const history = (page: Page) => page.evaluate(() => window.photoCrow.getUndoState())

test('B1.1 B1.2 · concurrent retries, conflicts, retry after Undo and a fresh intent', async () => {
  await fixture(async ({ page }, request, other) => {
    const [id] = request.assetIds
    const anotherTag = await page.evaluate(() => window.photoCrow.createTag('Ночь'))
    const before = await history(page)
    const conflict = await page.evaluate(async ({ request, other }) => {
      const api = window.photoCrow
      const [, , result] = await Promise.all([
        api.assignTag(request),
        api.assignTag(request),
        api.assignTag({ ...request, assetIds: [other] }).then(() => 'accepted', error => String(error)),
      ])
      return result
    }, { request, other })
    expect(conflict).toMatch(/OP_CONFLICT/)
    for (const change of [{ tagId: anotherTag.id }, { assetIds: [id, other] }, { undoGroupId: randomUUID() }]) {
      await expect(assign(page, { ...request, ...change })).rejects.toThrow(/OP_CONFLICT/)
    }
    expect(await tags(page, id)).toEqual([request.tagId])
    expect(await tags(page, other)).toEqual([])
    expect((await history(page)).undoCount).toBe(before.undoCount + 1)
    expect(await page.evaluate(() => window.photoCrow.undo())).toMatchObject({
      applied: true, appliedGroupId: request.undoGroupId, affectedAssetIds: [id],
    })
    const undone = await history(page)
    expect(undone.canRedo).toBe(true)
    // A repeated INSERT alone would pass the original membership check, but would now reapply the tag.
    await assign(page, request)
    await assign(page, { ...request, requestId: request.requestId.toUpperCase() })
    expect(await tags(page, id)).toEqual([])
    expect(await history(page)).toEqual(undone)
    await assign(page, { ...request, requestId: randomUUID(), undoGroupId: randomUUID() })
    expect(await tags(page, id)).toEqual([request.tagId])
    expect((await history(page)).canRedo).toBe(false)
  })
})

test('B1.1 · malformed requests, packet limit and a deleted tag fail without a write', async () => {
  await fixture(async ({ page }, request) => {
    const before = await history(page)
    for (const change of [
      { requestId: 'bad' }, { undoGroupId: undefined }, { assetIds: [] }, { assetIds: ['bad'] },
      { assetIds: [...request.assetIds, ...Array.from({ length: 500 }, () => randomUUID())] }, { extra: true },
    ]) {
      await expect(assign(page, { ...request, ...change } as TagAssignment)).rejects.toThrow(/IPC_INVALID_ARGS/)
    }
    expect(await tags(page, request.assetIds[0])).toEqual([])
    expect(await history(page)).toEqual(before)
    await page.evaluate(id => window.photoCrow.deleteTag(id), request.tagId)
    const replacement = await page.evaluate(() => window.photoCrow.createTag('Пейзаж'))
    expect(replacement.id).not.toBe(request.tagId)
    const afterDelete = await history(page)
    await expect(assign(page, request)).rejects.toThrow(/NOT_FOUND/)
    expect(await tags(page, request.assetIds[0])).toEqual([])
    expect(await history(page)).toEqual(afterDelete)
  })
})

test('B1.3 · a clone with the same IDs, returning to the original Vault and a read-only snapshot', async () => {
  await fixture(async ({ page, app, dir }, request) => {
    const [id] = request.assetIds
    const entry = await page.getByTestId('vault-switcher').inputValue()
    const { fileName } = await page.evaluate(() => window.photoCrow.createSnapshot('manual'))
    await assign(page, request)
    expect((await page.evaluate(() => window.photoCrow.undo())).applied).toBe(true)
    const dest = join(dir, 'Клон')
    mkdirSync(dest)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, dest)
    const report = await page.evaluate(({ entry, fileName }) =>
      window.photoCrow.restoreSnapshot(entry, fileName, true), { entry, fileName })
    const clone = await page.evaluate(entry => window.photoCrow.switchVault(entry), report!.registeredVaultEntryId!)
    if (!clone.ok) throw Error('Cannot open clone')
    expect(clone.snapshot.vaultId).not.toBe(request.vaultId)
    await expect(assign(page, request)).rejects.toThrow(/VAULT_CHANGED/)
    // Isolate the Vault check by presenting the current session with the original Vault ID.
    await expect(assign(page, { ...request, sessionId: clone.snapshot.sessionId })).rejects.toThrow(/VAULT_CHANGED/)
    expect(await tags(page, id)).toEqual([])
    expect((await history(page)).canUndo).toBe(false)
    await assign(page, {
      ...request, sessionId: clone.snapshot.sessionId, vaultId: clone.snapshot.vaultId, requestId: randomUUID(),
    })
    expect(await tags(page, id)).toEqual([request.tagId])

    const back = await page.evaluate(entry => window.photoCrow.switchVault(entry), entry)
    if (!back.ok) throw Error('Cannot reopen original Vault')
    expect(back.snapshot.vaultId).toBe(request.vaultId)
    expect(back.snapshot.sessionId).not.toBe(request.sessionId)
    await expect(assign(page, request)).rejects.toThrow(/VAULT_CHANGED/)
    await expect(assign(page, { ...request, requestId: randomUUID() })).rejects.toThrow(/VAULT_CHANGED/)
    expect(await tags(page, id)).toEqual([])
    expect((await history(page)).canUndo).toBe(false)

    const snap = await page.evaluate(({ entry, fileName }) =>
      window.photoCrow.openReadOnlySnapshot(entry, fileName), { entry, fileName })
    if (!snap.ok) throw Error('Cannot open snapshot')
    expect(snap.snapshot.readOnly).toBe(true)
    await expect(assign(page, {
      ...request, vaultId: snap.snapshot.vaultId, sessionId: snap.snapshot.sessionId, requestId: randomUUID(),
    })).rejects.toThrow(/READ_ONLY/)
    expect(await tags(page, id)).toEqual([])
  })
})
