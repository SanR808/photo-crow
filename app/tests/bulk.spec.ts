import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { importFiles, withInstalledDesktop } from './helpers/installed'
import { generateSinglePng } from './test-images'

async function importPair(page: Page, app: ElectronApplication, dir: string) {
  const files = await Promise.all([1, 2].map(i => generateSinglePng(join(dir, `pair-${i}.png`), i)))
  const rows = await importFiles(page, app, files.map(f => f.path))
  await expect(page.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
  return rows.map(row => row.id)
}

function readNotes(page: Page, ids: string[]) {
  return page.evaluate(keys => Promise.all(keys.map(async id => {
    const { notes, modifiedAt } = (await window.photoCrow.getAssetDetail(id))!
    return { notes, modifiedAt }
  })), ids)
}

test('ERR-065 · untouched notes follow Undo and Redo and survive Tab and restart', async () => {
  await withInstalledDesktop(async ({ page, app, dir, restartDesktop }) => {
    const ids = await importPair(page, app, dir)
    await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { notes: 'Прежний текст' }), ids[1])
    const initial = [{ notes: '' }, { notes: 'Прежний текст' }]
    const appended = [{ notes: 'oak033' }, { notes: 'Прежний текст\noak033' }]
    const grid = page.locator('.grid-scroll')
    const panel = page.getByTestId('inspector-multi')
    const field = page.getByLabel('Заметки', { exact: true })
    async function tabWithoutEditing(index: number, expected: typeof initial) {
      await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', ids[index])
      await expect(field).toHaveValue(expected[index].notes)
      const before = await readNotes(page, ids)
      expect(before).toMatchObject(expected)
      await field.click()
      await field.press('Tab')
      await expect(field).not.toBeFocused()
      expect(await readNotes(page, ids)).toEqual(before)
    }

    await grid.press('Control+a')
    await panel.getByLabel('Добавить к заметкам').fill('oak033')
    await panel.getByRole('button', { name: 'Добавить ко всем (2)' }).click()
    await expect(panel).toContainText('Заметки дополнены')
    await grid.press('Control+z')
    await expect.poll(() => readNotes(page, ids)).toMatchObject(initial)
    await grid.press('Escape')
    await grid.press('ArrowRight')
    await expect(field).toHaveValue('')
    await grid.press('Control+Shift+z')
    await tabWithoutEditing(0, appended)
    await grid.press('ArrowRight')
    await expect(field).toHaveValue(appended[1].notes)
    await grid.press('Control+z')
    await tabWithoutEditing(1, initial)
    await grid.press('Control+Shift+z')
    await tabWithoutEditing(1, appended)

    const reopened = await restartDesktop()
    expect(await readNotes(reopened, ids)).toMatchObject(appended)
    expect(await reopened.evaluate(async () =>
      (await window.photoCrow.queryAssets({ scope: 'all', search: 'oak033' })).total,
    )).toBe(2)
  })
})

test('ERR-065 · refreshing the same card preserves an active draft until the user saves it', async () => {
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const [id] = await importPair(page, app, dir)
    await page.locator('.grid-scroll').press('ArrowRight')
    const field = page.getByLabel('Заметки', { exact: true })
    await field.fill('Черновик')
    // Refresh detail without moving focus or triggering a blur first.
    await page.evaluate(async key => {
      await window.photoCrow.updateAssetMeta(key, { title: 'Новое название', notes: 'Обновление' })
      document.querySelector<HTMLButtonElement>('[data-testid=nav-inbox]')!.click()
    }, id)
    await expect(page.getByLabel('Название работы')).toHaveValue('Новое название')
    await expect(field).toBeFocused()
    await expect(field).toHaveValue('Черновик')
    expect(await readNotes(page, [id])).toMatchObject([{ notes: 'Обновление' }])
    await field.fill('Готовая заметка')
    await field.press('Tab')
    await expect.poll(() => readNotes(page, [id])).toMatchObject([{ notes: 'Готовая заметка' }])
  })
})

test('ERR-065 · clicking another card commits the draft to its original card before switching', async () => {
  await withInstalledDesktop(async ({ page, app, dir, restartDesktop }) => {
    const ids = await importPair(page, app, dir)
    const card = (id: string) => page.locator(`article[data-asset-id="${id}"]`)
    const note = page.getByLabel('Заметки', { exact: true })
    await card(ids[0]).click()
    await note.fill('Первая работа')
    await card(ids[1]).click()
    await expect(page.getByTestId('inspector-detail')).toHaveAttribute('data-asset-id', ids[1])
    await expect(note).toHaveValue('')
    const expected = [{ notes: 'Первая работа' }, { notes: '' }]
    await expect.poll(() => readNotes(page, ids)).toMatchObject(expected)
    expect(await readNotes(await restartDesktop(), ids)).toMatchObject(expected)
  })
})

test('ERR-065 · returning to the original text before the first save replies queues the final edit', async () => {
  await withInstalledDesktop(async ({ page, app, dir, restartDesktop }) => {
    const [id] = await importPair(page, app, dir)
    await page.locator('.grid-scroll').press('ArrowRight')
    const field = page.getByLabel('Заметки', { exact: true })
    await expect(field).toHaveValue('')
    const depth = await page.evaluate(async () => (await window.photoCrow.getUndoState()).undoCount)
    await field.evaluate(element => {
      const area = element as HTMLTextAreaElement
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      for (const text of ['Черновая запись', '']) {
        area.focus()
        set.call(area, text)
        area.dispatchEvent(new Event('input', { bubbles: true }))
        area.blur()
      }
    })
    await expect.poll(() => page.evaluate(async () => (await window.photoCrow.getUndoState()).undoCount))
      .toBe(depth + 2)
    await expect(field).toHaveValue('')
    expect(await readNotes(await restartDesktop(), [id])).toMatchObject([{ notes: '' }])
  })
})

test('ERR-068 · submitting during a filter change keeps the group draft for a manual retry', async () => {
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const ids = await importPair(page, app, dir)
    await page.locator('.grid-scroll').press('Control+a')
    const panel = page.getByTestId('inspector-multi')
    const field = panel.getByLabel('Добавить к заметкам')
    const submit = panel.getByRole('button', { name: 'Добавить ко всем (2)' })
    await field.fill('pending033')
    await expect(submit).toBeEnabled()
    // Both clicks in one turn, before the new query can resolve over IPC.
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('[data-testid=nav-inbox]')!.click()
      document.querySelector<HTMLTextAreaElement>('#group-note')!.form!
        .querySelector<HTMLButtonElement>('button[type=submit]')!.click()
    })
    await expect(page.getByTestId('nav-inbox')).toHaveAttribute('aria-current', 'page')
    await expect(page.locator('main')).toHaveAttribute('aria-busy', 'false')
    await expect(panel).not.toContainText('Заметки дополнены')
    await expect(field).toHaveValue('pending033')
    expect(await readNotes(page, ids)).toMatchObject([{ notes: '' }, { notes: '' }])
    await submit.click()
    await expect(panel).toContainText('Заметки дополнены')
    await expect(field).toHaveValue('')
    expect(await readNotes(page, ids)).toMatchObject([{ notes: 'pending033' }, { notes: 'pending033' }])
  })
})

test('UX-01 · F/T/R EN + RU, filtered Ctrl+A, 501 selected, single Undo, Redo and a new edit · B1 D1 partial and full repeats', async () => {
  test.setTimeout(180_000)
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const paths: string[] = []
    for (let i = 0; i < 503; i++) {
      // The fixture pattern repeats every 256 seeds. Vary width as well.
      const image = await generateSinglePng(join(dir, `bulk-${i}.png`), i, 24 + (i >> 8), 24)
      paths.push(image.path)
    }
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    }, paths)
    await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
    const grid = page.getByTestId('masonry-grid')
    const scroll = page.locator('.grid-scroll')
    const panel = page.getByTestId('inspector-multi')
    const inbox = page.getByTestId('count-inbox')
    const folder = page.getByRole('searchbox', { name: 'Поиск папки' })
    const tag = page.getByRole('textbox', { name: 'Поиск или новый тег' })
    const history = () => page.evaluate(() => window.photoCrow.getUndoState())
    await expect(inbox).toHaveText('503', { timeout: 90_000 })
    await page.getByTestId('nav-inbox').click()
    await expect(grid).toHaveAttribute('data-total-items', '503')
    await scroll.focus()
    const start = Date.now()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Shift+ArrowRight')
    await expect(panel).toContainText('Выбрано работ: 2')

    // Playwright sends EN. For RU dispatch the same physical codes with
    // Cyrillic key values, without changing the user's OS keyboard layout.
    async function key(code: 'F' | 'T' | 'R', ru: boolean) {
      if (!ru) return page.keyboard.press(code.toLowerCase())
      await scroll.dispatchEvent('keydown', {
        code: 'Key' + code, key: { F: 'а', T: 'е', R: 'к' }[code], bubbles: true, cancelable: true,
      })
    }

    async function classify(name: string, ru: boolean) {
      await key('F', ru)
      await expect(folder).toBeFocused()
      await folder.fill(name)
      await folder.press('Enter')
      await expect(folder).toBeHidden()
      await expect(scroll).toBeFocused()
      await key('T', ru)
      await expect(tag).toBeFocused()
      await tag.fill(name)
      await tag.press('Enter')
      await expect(tag).toHaveValue('')
      await tag.press('Escape')
      await expect(scroll).toBeFocused()
      await key('R', ru)
    }

    await classify('Pair', false)
    await expect(inbox).toHaveText('501')
    await expect(page.getByTestId('inspector-detail')).toBeVisible()
    const enMs = Date.now() - start
    const ruStart = Date.now()
    await scroll.focus()
    await page.keyboard.press('Control+a')
    await expect(panel).toContainText('Выбрано работ: 501')
    await expect(grid).toHaveAttribute('data-loaded-items', '501')
    const top = await scroll.evaluate(el => {
      el.scrollTop = Math.round(el.scrollHeight * 0.57)
      return el.scrollTop
    })
    expect(top).toBeGreaterThan(100)
    await page.keyboard.press('4')
    await expect(panel).toContainText('Рейтинг · 4/5')
    await classify('Эскизы', true)
    await expect(inbox).toHaveText('0')
    await expect(grid).toHaveCount(0)
    const ruMs = Date.now() - ruStart
    const taxonomy = () => page.evaluate(async () => {
      const { folders, tags } = await window.photoCrow.getTaxonomy()
      return {
        folder: folders.find(f => f.name === 'Эскизы')?.assetCount,
        tag: tags.find(t => t.name === 'Эскизы')?.assetCount,
      }
    })
    expect(await taxonomy()).toEqual({ folder: 501, tag: 501 })
    const depth = (await history()).undoCount
    const undoStart = Date.now()
    async function undoReview() {
      await page.keyboard.press('Control+z')
      await expect(panel).toContainText('Выбрано работ: 501')
      await expect(inbox).toHaveText('501')
      await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(top)
      await expect.poll(history).toMatchObject({ undoCount: depth - 1, redoCount: 1 })
    }
    await undoReview()
    const undoMs = Date.now() - undoStart
    await page.keyboard.press('Control+Shift+z')
    await expect(inbox).toHaveText('0')
    await expect(grid).toHaveCount(0)
    await undoReview()
    console.log({ enMs, ruMs, undoMs, selected: 501, before: top, after: await scroll.evaluate(el => el.scrollTop) })

    await scroll.focus()
    await page.keyboard.press('0')
    await expect(panel).toContainText('Рейтинг · 0/5')
    await expect.poll(history).toMatchObject({ undoCount: depth, canRedo: false })
    await key('F', false)
    await folder.fill('Эскизы')
    await folder.press('Control+Enter')
    await expect(scroll).toBeFocused()
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 501 })
    await key('T', false)
    await tag.fill('Эскизы')
    await tag.press('Control+Enter')
    await expect(tag).toHaveValue('')
    await tag.press('Escape')
    await expect(scroll).toBeFocused()
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 0 })
    await page.keyboard.press('Control+z')
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 501 })
    await page.keyboard.press('Control+z')
    await expect.poll(taxonomy).toEqual({ folder: 501, tag: 501 })

    await panel.getByLabel('Добавить к заметкам').fill('Группа эскизов')
    await panel.getByRole('button', { name: 'Добавить ко всем (501)' }).click()
    await expect(panel).toContainText('Заметки дополнены')
    const notes = () => page.evaluate(async () => {
      const first = await window.photoCrow.queryAssets({ scope: 'inbox' }, null, 500)
      const last = await window.photoCrow.queryAssets({ scope: 'inbox' }, first.nextCursor, 500)
      return Promise.all([first.items[0], last.items[0]].map(async a => (await window.photoCrow.getAssetDetail(a.id))?.notes))
    })
    expect(await notes()).toEqual(['Группа эскизов', 'Группа эскизов'])
    await scroll.focus()
    await page.keyboard.press('Control+z')
    await expect.poll(notes).toEqual(['', ''])
    await expect(panel).toContainText('Выбрано работ: 501')

    // Remove both links, then add them back using separate D1 actions.
    await key('F', false)
    await folder.fill('Эскизы')
    await folder.press('Control+Enter')
    await expect(scroll).toBeFocused()
    await key('T', false)
    await tag.fill('Эскизы')
    await tag.press('Control+Enter')
    await expect(tag).toHaveValue('')
    await tag.press('Escape')
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 0 })

    // Force the second packet to reuse the first key. The live writer must
    // reject it, leave the first 500 committed and allow one Undo.
    await page.evaluate(() => {
      const key = crypto.randomUUID()
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: () => key })
    })
    try {
      await panel.getByTestId('repeat-tag').click()
      await expect(page.getByText(/Обработано 500 из 501/)).toBeVisible()
    } finally {
      await page.evaluate(() => { Reflect.deleteProperty(crypto, 'randomUUID') })
    }
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 500 })
    await scroll.press('Control+z')
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 0 })
    await expect(panel).toContainText('Выбрано работ: 501')
    await panel.getByTestId('repeat-tag').click()
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 501 })
    await panel.getByTestId('repeat-folder').click()
    await expect.poll(taxonomy).toEqual({ folder: 501, tag: 501 })
    await scroll.press('Control+z')
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 501 })
    await scroll.press('Control+z')
    await expect.poll(taxonomy).toEqual({ folder: 0, tag: 0 })
  })
})

test('C3 · UX-01 · drag 500 and 501 cards onto folder with pre-existing link, repeat and single Undo', async () => {
  test.setTimeout(180_000)
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const paths: string[] = []
    for (let i = 0; i < 501; i++) {
      // Pattern repeats every 256 seeds; vary width as well for 501 unique PNGs.
      const image = await generateSinglePng(join(dir, `c3-bulk-${i}.png`), i, 24 + (i >> 8), 24)
      paths.push(image.path)
    }
    await app.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    }, paths)
    await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()

    const grid = page.getByTestId('masonry-grid')
    const scroll = page.locator('.grid-scroll')
    const inbox = page.getByTestId('count-inbox')
    const dragStatus = page.getByTestId('drag-status')
    const notice = page.getByTestId('notice-banner')
    const selectionBar = page.locator('.selection-actions')

    await expect(inbox).toHaveText('501', { timeout: 90_000 })
    await expect(grid).toHaveAttribute('data-total-items', '501')

    const card1 = await page.evaluate(async () => (await window.photoCrow.listAssets()).items[0].id)
    const { f500, f501 } = await page.evaluate(async id => {
      const a = await window.photoCrow.createFolder({ name: 'Пятьсот' })
      const b = await window.photoCrow.createFolder({ name: 'ПятьсотОдин' })
      await window.photoCrow.setAssetsFolder([id], b.id, true)
      return { f500: a.id, f501: b.id }
    }, card1)
    await page.reload()
    await expect(grid).toHaveAttribute('data-total-items', '501')

    const row500 = page.getByTestId(`folder-row-${f500}`)
    const row501 = page.getByTestId(`folder-row-${f501}`)
    await expect(row500.locator('.sidebar-count')).toHaveText('0')
    await expect(row501.locator('.sidebar-count')).toHaveText('1')

    const dragAndDropFolder = async (sourceSel: string, folderId: string, expectedCount: number) => {
      const started = await page.evaluate(sel => {
        const el = document.querySelector(sel)
        if (!el) throw new Error(`Missing drag source: ${sel}`)
        const dt = new DataTransfer()
        ;(window as unknown as { __c3BulkDt: DataTransfer | null }).__c3BulkDt = dt
        el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
        return { types: Array.from(dt.types), token: dt.getData('application/x-photocrow-cards') }
      }, sourceSel)
      expect(started.types).toContain('application/x-photocrow-cards')
      expect(started.token.length).toBeGreaterThan(0)
      await expect(dragStatus).toContainText(`Перетащите на папку в боковой панели (${expectedCount})`)
      await page.evaluate(fId => {
        const target = document.querySelector(`[data-testid="folder-row-${fId}"]`)
        if (!target) throw new Error(`Missing folder target: folder-row-${fId}`)
        const dt = (window as unknown as { __c3BulkDt: DataTransfer }).__c3BulkDt
        target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, folderId)
      await expect(page.getByTestId(`folder-row-${folderId}`)).toHaveAttribute('data-drop-target', 'true')
      await page.evaluate(([sel, fId]) => {
        const target = document.querySelector(`[data-testid="folder-row-${fId}"]`)!
        const dt = (window as unknown as { __c3BulkDt: DataTransfer }).__c3BulkDt
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
        const src = document.querySelector(sel) ?? window
        src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
        ;(window as unknown as { __c3BulkDt: DataTransfer | null }).__c3BulkDt = null
      }, [sourceSel, folderId] as const)
    }

    // 1. Select 500 cards (Ctrl+A -> Ctrl+click one card to deselect), drag via selection-folder-drag
    await scroll.focus()
    await page.keyboard.press('Control+a')
    await expect(selectionBar).toContainText('Выбрано: 501')
    await expect(grid).toHaveAttribute('data-loaded-items', '501')
    const deselectId = await page.getByTestId('asset-card').evaluateAll((els, keepId) => {
      const scroller = document.querySelector('.grid-scroll')!.getBoundingClientRect()
      const hit = els.find(el => {
        const r = el.getBoundingClientRect()
        return el.getAttribute('data-asset-id') !== keepId && r.top >= scroller.top && r.bottom <= scroller.bottom
      })
      return hit?.getAttribute('data-asset-id') ?? els.find(el => el.getAttribute('data-asset-id') !== keepId)!.getAttribute('data-asset-id')!
    }, card1)
    await page.locator(`[data-testid="asset-card"][data-asset-id="${deselectId}"]`).click({ modifiers: ['Control'] })
    await expect(selectionBar).toContainText('Выбрано: 500')

    await dragAndDropFolder('[data-testid="selection-folder-drag"]', f500, 500)
    await expect(row500.locator('.sidebar-count')).toHaveText('500')
    await expect(notice).toContainText('Добавлено в папку «Пятьсот»: 500.')
    await scroll.focus()
    await page.keyboard.press('Control+z')
    await expect(row500.locator('.sidebar-count')).toHaveText('0')

    // 2. Select 501 cards -> plain drag on card body (since 501 > MAX_DRAG_ITEMS) onto ПятьсотОдин
    await scroll.focus()
    await page.keyboard.press('Control+a')
    await expect(selectionBar).toContainText('Выбрано: 501')
    await expect(dragStatus).toHaveAttribute('data-state', 'unavailable')
    const bodyCardId = await page.getByTestId('asset-card').evaluateAll(els => {
      const scroller = document.querySelector('.grid-scroll')!.getBoundingClientRect()
      const hit = els.find(el => {
        const r = el.getBoundingClientRect()
        return r.top >= scroller.top && r.bottom <= scroller.bottom
      })
      return (hit ?? els[0]).getAttribute('data-asset-id')!
    })
    const bodyCardSel = `[data-testid="asset-card"][data-asset-id="${bodyCardId}"]`

    await dragAndDropFolder(bodyCardSel, f501, 501)
    await expect(row501.locator('.sidebar-count')).toHaveText('501')
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(501)
    await expect(notice).toContainText('Добавлено в папку «ПятьсотОдин»: 500 (уже были в папке: 1).')

    // Repeat drop -> count stays 501, undoCount unchanged
    const undoBeforeRepeat = await page.evaluate(async () => (await window.photoCrow.getUndoState()).undoCount)
    await dragAndDropFolder(bodyCardSel, f501, 501)
    await expect(row501.locator('.sidebar-count')).toHaveText('501')
    await expect(notice).toContainText('Все выбранные работы уже в папке «ПятьсотОдин».')
    expect(await page.evaluate(async () => (await window.photoCrow.getUndoState()).undoCount)).toBe(undoBeforeRepeat)

    // Single Ctrl+Z -> leaves exactly 1 card in ПятьсотОдин (card1 preserved!)
    await scroll.focus()
    await page.keyboard.press('Control+z')
    await expect(row501.locator('.sidebar-count')).toHaveText('1')
    const afterUndoIds = await page.evaluate(async fId => {
      const res = await window.photoCrow.queryAssets({ scope: 'folder', folderId: fId }, null, 500)
      return res.items.map(i => i.id)
    }, f501)
    expect(afterUndoIds).toEqual([card1])

    // Ctrl+Shift+Z restores all 501
    await page.keyboard.press('Control+Shift+z')
    await expect(row501.locator('.sidebar-count')).toHaveText('501')
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(501)

    console.log('PROBE_C3_BULK', JSON.stringify({
      ok: true,
      drag500UndoZero: true,
      drag501TotalAssets: 501,
      repeatUndoUnchanged: true,
      singleUndoPreservedCard1: true,
      redoRestored501: true,
    }))
  })
})
