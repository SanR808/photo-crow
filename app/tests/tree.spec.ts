import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { mkdirSync, readFileSync, renameSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { importFiles, withInstalledDesktop } from './helpers/installed'
import { generateSinglePng, sha256Hex } from './test-images'

test('WEB-02 / ERR-071 · duplicate copy and open report unavailable files and allow retry', async () => {
  await withInstalledDesktop(async ({ page, app, dir, profile }) => {
    const image = await generateSinglePng(join(dir, 'duplicate.png'), 17, 35, 41)
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, image.path)
    const original = await page.evaluate(() => window.photoCrow.importFiles())
    const duplicate = await page.evaluate(() => window.photoCrow.importFiles())
    if (!original || !duplicate) throw new Error('Unexpected import cancellation')
    expect(duplicate.attention).toBe(1)
    const vault = join(profile, 'Vault')
    const temp = join(vault, '.photocrow', 'staging', duplicate.items[0].opId, 'part')
    await page.getByTestId('btn-capture').click()
    const dialog = page.getByTestId('capture')
    await dialog.getByRole('button', { name: /Совпадения/ }).click()
    for (const [name, path] of [
      ['Сохранить копию', temp], ['Открыть', join(vault, original.items[0].relPath!)],
    ]) {
      const held = join(dir, 'held')
      renameSync(path, held)
      mkdirSync(path)
      writeFileSync(join(path, 'keep'), 'sentinel', { flag: 'wx' })
      await dialog.getByRole('button', { name, exact: true }).click()
      await expect(dialog.getByRole('alert')).toHaveText('Файл недоступен на диске. Проверьте совпадение ещё раз.')
      expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('sentinel')
      expect(readFileSync(held)).toEqual(readFileSync(image.path))
      renameSync(path, join(dir, name))
      renameSync(held, path)
    }
    await dialog.getByRole('button', { name: 'Сохранить копию' }).click()
    await expect(dialog).toContainText('Нет совпадений')
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(2)
  })
})

test('WEB-02 / ERR-072 · Diagnostics badge follows outstanding duplicates without reopening the panel', async () => {
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const first = await generateSinglePng(join(dir, 'first.png'), 21, 37, 49)
    const second = await generateSinglePng(join(dir, 'second.png'), 52, 64, 78)
    await importFiles(page, app, [first.path, second.path])
    const badge = page.getByTestId('diagnostics-badge')
    const capture = page.getByTestId('capture')
    const panel = page.getByTestId('diagnostics-modal')
    const review = async () => {
      await page.getByTestId('btn-diagnostics').click()
      await expect(panel.getByRole('button', { name: 'Обновить', exact: true })).toBeVisible()
      await panel.getByRole('button', { name: 'Закрыть', exact: true }).click()
    }
    // Cache an empty report, then a report with both pending choices.
    await review()
    await page.getByRole('toolbar').getByRole('button', { name: 'Импорт файлов' }).click()
    await expect(capture.getByRole('button', { name: 'Пропустить' })).toBeVisible()
    await capture.getByRole('button', { name: 'Закрыть окно' }).click()
    await expect(badge).toHaveText('2')
    await review()
    await page.getByTestId('btn-capture').click()
    await capture.getByRole('button', { name: /Совпадения/ }).click()
    await capture.getByRole('button', { name: 'Пропустить' }).click()
    await expect(badge).toHaveText('1')
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(1)
    await capture.getByRole('button', { name: 'Сохранить копию' }).click()
    await expect(capture).toContainText('Нет совпадений')
    await capture.getByRole('button', { name: 'Закрыть окно' }).click()
    await expect(badge).toHaveCount(0)
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(3)
  })
})

test('WEB-02 / ERR-072 · Diagnostics counts a pending duplicate from pasted PNG data', async () => {
  await withInstalledDesktop(async ({ page, app, dir }) => {
    const image = await generateSinglePng(join(dir, 'paste.png'), 21, 37, 49)
    await importFiles(page, app, [image.path])
    await page.getByTestId('btn-diagnostics').focus()
    // Supply a synthetic event without reading or writing the system clipboard.
    await page.evaluate(raw => {
      const data = new DataTransfer()
      data.items.add(new File([Uint8Array.from(atob(raw), c => c.charCodeAt(0))], 'paste.png', { type: 'image/png' }))
      document.activeElement!.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: data, bubbles: true, cancelable: true,
      }))
    }, readFileSync(image.path).toString('base64'))
    const capture = page.getByTestId('capture')
    await expect(capture.getByRole('button', { name: 'Пропустить' })).toBeVisible()
    await capture.getByRole('button', { name: 'Закрыть окно' }).click()
    expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(1)
    await expect(page.getByTestId('diagnostics-badge')).toHaveText('1')
  })
})

test('TREE-01 / FS-08 · virtual branches, rejected file, nested Vault and junction, reopen and duplicate choice', async () => {
  await withInstalledDesktop(async desktop => {
    const { page, app, dir, profile } = desktop
    const root = join(dir, 'Подборка')
    const left = join(root, 'Зима', 'Ночь')
    const right = join(root, 'Лето', 'Ночь')
    const hidden = join(root, 'Другая')
    const outside = join(dir, 'outside')
    for (const path of [left,right,join(hidden,'.photocrow'),outside]) mkdirSync(path,{recursive:true})
    const input = await generateSinglePng(join(left,'ref.png'),1,56,80)
    const second = await generateSinglePng(join(right,'ref.png'),2,68,72)
    const excluded = await generateSinglePng(join(outside,'foreign.png'),3,64,64)
    await generateSinglePng(join(hidden,'private.png'),4,42,58)
    writeFileSync(join(left,'bad.jpg'),Buffer.from('broken'))
    writeFileSync(join(root,'readme.txt'),'text')
    const link = join(root,'link')
    symlinkSync(outside,link,'junction')
    try {
      await app.evaluate(({dialog},root)=>{
        dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]})
      },root)
      await page.getByRole('toolbar').getByRole('button',{name:'Импорт папки'}).click()
      const status=page.getByTestId('import-result')
      await expect(status).toContainText('Импортировано: 2')
      await expect(status).toContainText('Ошибки: 1')
      await expect(status).toContainText('Вложенных библиотек: 1')
      await expect(page.locator('.sidebar-item-btn[title="Ночь"]')).toHaveCount(2)
      await status.getByText('Подробности').click()
      const history=page.getByTestId('import-history-modal')
      await expect(history).toContainText('Другая')
      await expect(history).toContainText('Пропущено ссылок — 1')
      await history.getByLabel(/Только проблемы/).check()
      await expect(history.locator('.history-item-row')).toHaveCount(1)
      await expect(history.locator('.history-item-row')).toContainText('Файл повреждён')
      await expect(history.locator('.history-item-row')).toContainText('Зима / Ночь')
      await page.keyboard.press('Escape')
      const verify=async () => {
        const tax=await desktop.page.evaluate(()=>window.photoCrow.getTaxonomy())
        expect(tax.counts).toMatchObject({all:2,inbox:2,unfoldered:0})
        expect(tax.folders).toHaveLength(5)
        const top=tax.folders.find(f=>f.name==='Подборка')!
        for(const [branch,sample] of [['Зима',input],['Лето',second]] as const){
          const parent=tax.folders.find(f=>f.parentId===top.id && f.name===branch)!
          const leaf=tax.folders.find(f=>f.parentId===parent.id && f.name==='Ночь')!
          const result=await desktop.page.evaluate(folderId=>window.photoCrow.queryAssets({scope:'folder',folderId}),leaf.id)
          expect(result.total).toBe(1)
          expect(result.items[0].sha256).toBe(sample.sha256)
          expect(sha256Hex(readFileSync(join(profile,'Vault',result.items[0].relPath)))).toBe(sample.sha256)
          expect(sha256Hex(readFileSync(sample.path))).toBe(sample.sha256)
        }
        expect(sha256Hex(readFileSync(excluded.path))).toBe(excluded.sha256)
      }
      await verify()
      await desktop.restartDesktop()
      await verify()
      await desktop.app.evaluate(({dialog},root)=>{
        dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]})
      },root)
      const repeat=await desktop.page.evaluate(()=>window.photoCrow.importFolder())
      expect(repeat).toMatchObject({total:3,imported:0,attention:2,failed:1})
      const dups=await desktop.page.evaluate(()=>window.photoCrow.listDuplicates())
      expect(dups).toHaveLength(2)
      for(const item of dups) await desktop.page.evaluate(opId=>window.photoCrow.resolveDuplicate({opId,action:'skip'}),item.opId)
      await verify()
      console.log('PROBE_TREE',JSON.stringify({ok:true,assetCount:2,excluded:2,branches:2,failed:1}))
    } finally { unlinkSync(link) }
  })
})

test('ERR-067 · after a restart an NFC sibling does not acquire the NFD branch', async () => {
  await withInstalledDesktop(async desktop => {
    const root = join(desktop.dir, 'Works')
    const keep = join(root, 'e\u0301')
    const other = join(root, 'é')
    for (const path of [keep, other]) mkdirSync(path, { recursive: true })
    const first = await generateSinglePng(join(keep, 'a.png'), 40, 20, 25)
    const second = await generateSinglePng(join(other, 'b.png'), 41, 22, 27)
    async function importTree() {
      await desktop.app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      }, root)
      return desktop.page.evaluate(() => window.photoCrow.importFolder())
    }
    const memberships = () => desktop.page.evaluate(async () => {
      const api = window.photoCrow
      const { folders } = await api.getTaxonomy()
      return Promise.all(folders.filter(f => f.parentId).map(async f => {
        const list = await api.queryAssets({ scope: 'folder', folderId: f.id })
        return { id: f.id, hashes: list.items.map(i => i.sha256).sort() }
      }))
    })
    expect(await importTree()).toMatchObject({ imported: 2, attention: 0 })
    const before = await memberships()
    expect(before).toHaveLength(2)
    const original = before.find(f => f.hashes.includes(first.sha256))!
    const sibling = before.find(f => f.hashes.includes(second.sha256))!
    expect(original.id).not.toBe(sibling.id)
    renameSync(other, join(desktop.dir, 'removed'))
    renameSync(first.path, join(desktop.dir, 'first.png'))
    const added = await generateSinglePng(join(keep, 'new.png'), 42, 29, 23)
    await desktop.restartDesktop()
    expect(await importTree()).toMatchObject({ imported: 1, attention: 0 })
    await desktop.restartDesktop()
    const after = await memberships()
    expect(after).toHaveLength(2)
    expect(after).toContainEqual({ id: original.id, hashes: [first.sha256, added.sha256].sort() })
    expect(after).toContainEqual(sibling)
  })
})

test('ERR-069 · the incoming branch identifies the operation selected for copy or skip', async () => {
  await withInstalledDesktop(async desktop => {
    const { dir, page, app } = desktop
    const image = await generateSinglePng(join(dir, 'original.png'), 17, 35, 41)
    const root = join(dir, 'Album')
    for (const side of ['A', 'B']) {
      mkdirSync(join(root, side), { recursive: true })
      writeFileSync(join(root, side, 'same.png'), readFileSync(image.path), { flag: 'wx' })
    }
    const select = (path: string) => app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, path)
    await select(image.path)
    expect(await page.evaluate(() => window.photoCrow.importFiles())).toMatchObject({ imported: 1 })
    await select(root)
    expect(await page.evaluate(() => window.photoCrow.importFolder())).toMatchObject({ attention: 2 })
    const next = await desktop.restartDesktop()
    const choices = await next.evaluate(() => window.photoCrow.listDuplicates())
    expect(choices.map(c => c.treePath)).toEqual([['Album', 'A'], ['Album', 'B']])
    await next.getByTestId('btn-capture').click()
    const dialog = next.getByTestId('capture')
    await dialog.getByRole('button', { name: /Совпадения/ }).click()
    const branch = dialog.getByTestId('duplicate-branch')
    await expect(branch).toContainText('Album / A')
    await expect(branch).not.toContainText(dir)
    await dialog.getByRole('button', { name: /Далее/ }).click()
    await expect(branch).toContainText('Album / B')
    await dialog.getByRole('button', { name: 'Сохранить копию' }).click()
    await expect(branch).toContainText('Album / A')
    await dialog.getByRole('button', { name: 'Пропустить' }).click()
    await expect(dialog).toContainText('Нет совпадений')
    const reopened = await desktop.restartDesktop()
    const taxonomy = await reopened.evaluate(() => window.photoCrow.getTaxonomy())
    expect(taxonomy.counts.all).toBe(2)
    expect(taxonomy.folders.filter(f => f.parentId)).toMatchObject([{ name: 'B', assetCount: 1 }])
    expect(await reopened.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)
  })
})

test('C1 · UX-01 · ERR-075 · long paths distinguish same-named folders before keyboard and mouse selection', async () => {
  await withInstalledDesktop(async ({ page }) => {
    const prefix = 'Материалы выставки графического дизайна и иллюстрации за осенний сезон'
    await page.evaluate(async name => {
      const root = await window.photoCrow.createFolder({ name })
      for (const branch of ['Зима', 'Лето']) {
        const parent = await window.photoCrow.createFolder({ name: branch, parentId: root.id })
        await window.photoCrow.createFolder({ name: 'Ночь', parentId: parent.id })
      }
    }, prefix)
    await page.reload()
    const open = page.getByTestId('btn-folder-jump')
    const input = page.getByTestId('folder-jump-input')
    const paths = page.locator('.folder-jump-path')
    const heading = page.locator('.filter-heading')
    await expect(open).toBeEnabled()
    await page.mouse.move(2, 2)
    await open.focus()
    await page.keyboard.press('Control+j')
    await input.fill('ноч')
    await expect(paths).toHaveCount(2)
    const [first, second] = await paths.allTextContents()
    expect([first, second].sort()).toEqual(['Зима', 'Лето'].map(branch => `${prefix} / ${branch} / Ночь`))

    // A clipped label still exposes its full text to DOM and accessibility queries.
    for (const path of await paths.all()) {
      await expect(path).toBeInViewport({ ratio: 1 })
      expect(await path.evaluate(el =>
        el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
      )).toBe(true)
    }

    await input.press('ArrowDown')
    await input.press('Enter')
    await expect(heading).toHaveText(`Папка: ${second}`)
    await open.click()
    await input.fill('ноч')
    await paths.first().click()
    await expect(heading).toHaveText(`Папка: ${first}`)
  })
})

test('C1 · UX-01 · folder quick jump, recent folders and back/forward history pilot', async () => {
  await withInstalledDesktop(async desktop => {
    const { page, app, dir } = desktop
    const root = join(dir, 'Подборка')
    const branchA = join(root, 'Зима', 'Ночь')
    const branchB = join(root, 'Лето', 'Ночь')
    const vault2Dir = join(dir, 'VaultTwo')
    for (const path of [branchA, branchB, vault2Dir]) mkdirSync(path, { recursive: true })

    for (let i = 1; i <= 18; i += 1) {
      const name = `winter-${String(i).padStart(2, '0')}.png`
      await generateSinglePng(join(branchA, name), 100 + i, 200, 260 + (i % 4) * 30)
    }
    for (let i = 1; i <= 4; i += 1) {
      const name = `summer-${String(i).padStart(2, '0')}.png`
      await generateSinglePng(join(branchB, name), 200 + i, 200, 240 + (i % 3) * 20)
    }

    await app.evaluate(({ dialog }, folderPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folderPath] })
    }, root)
    const imported = await page.evaluate(() => window.photoCrow.importFolder())
    expect(imported).toMatchObject({ imported: 22, failed: 0 })

    const tax = await page.evaluate(() => window.photoCrow.getTaxonomy())
    const top = tax.folders.find(f => f.name === 'Подборка')!
    const winter = tax.folders.find(f => f.parentId === top.id && f.name === 'Зима')!
    const summer = tax.folders.find(f => f.parentId === top.id && f.name === 'Лето')!
    const folderA = tax.folders.find(f => f.parentId === winter.id && f.name === 'Ночь')!
    const folderB = tax.folders.find(f => f.parentId === summer.id && f.name === 'Ночь')!

    const readMemberships = async () => {
      const [a, b] = await page.evaluate(async ([aId, bId]) => {
        const qa = await window.photoCrow.queryAssets({ scope: 'folder', folderId: aId })
        const qb = await window.photoCrow.queryAssets({ scope: 'folder', folderId: bId })
        return [qa.items.map(i => i.id).sort(), qb.items.map(i => i.id).sort()]
      }, [folderA.id, folderB.id])
      return { a, b }
    }
    const initialMemberships = await readMemberships()
    expect(initialMemberships.a).toHaveLength(18)
    expect(initialMemberships.b).toHaveLength(4)

    const heading = page.locator('.filter-heading')
    const grid = page.getByTestId('masonry-grid')
    const scrollEl = page.locator('.grid-scroll')
    const searchInput = page.locator('.search-input')
    const sortSelect = page.getByLabel('Сортировка')
    const recentSection = page.getByTestId('sidebar-recent-folders')
    const recentIds = () =>
      recentSection.locator('button[data-folder-id]').evaluateAll(els =>
        els.map(el => el.getAttribute('data-folder-id')),
      )
    const backBtn = page.getByTestId('btn-nav-back')
    const forwardBtn = page.getByTestId('btn-nav-forward')

    // Pre-step: open B via sidebar tree, then return to root "Все".
    const nightTreeBtns = page.locator('.sidebar-item-btn[title="Ночь"]')
    await expect(nightTreeBtns).toHaveCount(2)
    await nightTreeBtns.nth(0).click()
    if ((await heading.textContent()) !== 'Папка: Подборка / Лето / Ночь') {
      await nightTreeBtns.nth(1).click()
    }
    await expect(heading).toHaveText('Папка: Подборка / Лето / Ночь')
    await page.getByTestId('nav-all').click()
    await expect(heading).toHaveText('Все работы')

    // C1.1: Ctrl+J quick jump, empty query guard, single Escape close, disambiguation of same-named folders.
    await scrollEl.focus()
    await page.keyboard.press('Control+j')
    const jumpModal = page.getByTestId('folder-jump-modal')
    const jumpInput = page.getByTestId('folder-jump-input')
    await expect(jumpModal).toBeVisible()
    await expect(jumpInput).toBeFocused()
    await jumpInput.fill('несуществующая-папка-xyz')
    await page.keyboard.press('Enter')
    await expect(jumpModal).toBeVisible()
    await expect(page.getByTestId('folder-jump-empty')).toContainText('Папка не найдена. Переход не выполнен.')
    await expect(heading).toHaveText('Все работы')
    await page.keyboard.press('Escape')
    await expect(jumpModal).toBeHidden()

    await page.getByTestId('btn-folder-jump').click()
    await expect(jumpInput).toBeFocused()
    await jumpInput.fill('ночь')
    const optA = page.getByTestId(`folder-jump-item-${folderA.id}`)
    const optB = page.getByTestId(`folder-jump-item-${folderB.id}`)
    await expect(optA).toContainText('Подборка / Зима / Ночь')
    await expect(optB).toContainText('Подборка / Лето / Ночь')
    for (let step = 0; step < 3; step += 1) {
      if ((await optA.getAttribute('aria-selected')) === 'true') break
      await page.keyboard.press('ArrowDown')
    }
    await expect(optA).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')
    await expect(jumpModal).toBeHidden()
    await expect(heading).toHaveText('Папка: Подборка / Зима / Ночь')
    await expect(grid).toHaveAttribute('data-total-items', '18')

    // Verify F still opens "Назначить папку" (not jump).
    await page.getByTestId('asset-card').first().click()
    await page.keyboard.press('f')
    await expect(page.getByRole('heading', { name: /Назначить папку/ })).toBeVisible()
    await page.keyboard.press('Escape')
    expect(await readMemberships()).toEqual(initialMemberships)

    // Configure rich view state in A: search + sort + scroll > 150px + 2 selected cards.
    await searchInput.fill('winter')
    await searchInput.press('Enter')
    await expect(page.locator('main.app-main')).toHaveAttribute('data-search', 'winter')
    await expect(grid).toHaveAttribute('data-total-items', '18')
    await sortSelect.selectOption('name_asc')
    await expect(sortSelect).toHaveValue('name_asc')

    const scrollable = await scrollEl.evaluate(el => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }))
    if (scrollable.scrollHeight - scrollable.clientHeight <= 160) {
      // Narrower cards via slider guarantees overflow on small test viewports too.
      const maxTop = await scrollEl.evaluate(el => {
        el.scrollTop = el.scrollHeight
        return el.scrollTop
      })
      if (maxTop <= 150) {
        const slider = page.getByLabel('Размер карточек')
        await slider.fill('320')
        await slider.dispatchEvent('change')
        await expect.poll(() =>
          scrollEl.evaluate(el => el.scrollHeight - el.clientHeight),
        ).toBeGreaterThan(160)
      }
    }

    const savedScrollTop = await scrollEl.evaluate(async el => {
      el.scrollTop = Math.min(280, Math.max(160, el.scrollHeight - el.clientHeight - 20))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      return el.scrollTop
    })
    expect(savedScrollTop).toBeGreaterThan(150)

    const mountedIds = await page.getByTestId('asset-card').evaluateAll(els => {
      const scroller = document.querySelector('.grid-scroll')!.getBoundingClientRect()
      return els
        .filter(el => {
          const r = el.getBoundingClientRect()
          return r.top >= scroller.top + 8 && r.bottom <= scroller.bottom - 8
        })
        .map(el => el.getAttribute('data-asset-id')!)
    })
    expect(mountedIds.length).toBeGreaterThanOrEqual(2)
    const selectedInA = [mountedIds[0], mountedIds[1]].sort()
    await page.locator(`[data-testid="asset-card"][data-asset-id="${mountedIds[0]}"]`).click()
    await page.locator(`[data-testid="asset-card"][data-asset-id="${mountedIds[1]}"]`).click({ modifiers: ['Control'] })
    await expect(page.locator('.selection-actions')).toContainText('Выбрано: 2')

    const scrollBeforeLeave = await scrollEl.evaluate(el => el.scrollTop)
    expect(scrollBeforeLeave).toBeGreaterThan(150)

    // C1.2: recent folders show [A, B] with parent paths, then clicking B deduplicates to [B, A].
    await expect(recentSection).toBeVisible()
    expect(await recentIds()).toEqual([folderA.id, folderB.id])
    await expect(page.getByTestId(`recent-folder-${folderA.id}`)).toContainText('Подборка / Зима')
    await expect(page.getByTestId(`recent-folder-${folderB.id}`)).toContainText('Подборка / Лето')

    await page.getByTestId(`recent-folder-${folderB.id}`).click()
    await expect(heading).toHaveText('Папка: Подборка / Лето / Ночь')
    await expect.poll(recentIds).toEqual([folderB.id, folderA.id])

    await sortSelect.selectOption('added_asc')
    await searchInput.fill('summer')
    await searchInput.press('Enter')
    await expect(page.locator('main.app-main')).toHaveAttribute('data-search', 'summer')
    await expect(grid).toHaveAttribute('data-total-items', '4')
    const firstB = page.getByTestId('asset-card').first()
    const selectedInB = (await firstB.getAttribute('data-asset-id'))!
    await firstB.click()

    // C1.3: Back restores A's query, sort, search draft, 2 selected IDs and scrollTop (±4px).
    await backBtn.click()
    await expect(heading).toHaveText('Папка: Подборка / Зима / Ночь')
    await expect(searchInput).toHaveValue('winter')
    await expect(sortSelect).toHaveValue('name_asc')
    await expect(page.locator('.selection-actions')).toContainText('Выбрано: 2')
    await expect.poll(() =>
      scrollEl.evaluate(el => el.scrollTop),
    ).toBeGreaterThanOrEqual(scrollBeforeLeave - 4)
    const restoredScrollTop = await scrollEl.evaluate(el => el.scrollTop)
    expect(Math.abs(restoredScrollTop - scrollBeforeLeave)).toBeLessThanOrEqual(4)
    const restoredSelected = await page.locator('[data-testid="asset-card"][aria-selected="true"]').evaluateAll(els =>
      els.map(el => el.getAttribute('data-asset-id')!).sort(),
    )
    expect(restoredSelected).toEqual(selectedInA)

    // 0.0.3 regression: Space -> Lightbox -> Esc preserves selection & scroll.
    await scrollEl.focus()
    await page.keyboard.press('Space')
    await expect(page.getByTestId('viewer-stage')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('viewer-stage')).toBeHidden()
    await expect(page.locator('.selection-actions')).toContainText('Выбрано: 2')
    const scrollAfterLightbox = await scrollEl.evaluate(el => el.scrollTop)
    expect(Math.abs(scrollAfterLightbox - scrollBeforeLeave)).toBeLessThanOrEqual(4)

    // Alt+ArrowRight forward to B with modified view, Alt+ArrowLeft back to A.
    await scrollEl.focus()
    await page.keyboard.press('Alt+ArrowRight')
    await expect(heading).toHaveText('Папка: Подборка / Лето / Ночь')
    await expect(searchInput).toHaveValue('summer')
    await expect(sortSelect).toHaveValue('added_asc')
    await expect(page.locator(`[data-testid="asset-card"][data-asset-id="${selectedInB}"]`)).toHaveAttribute('aria-selected', 'true')

    await scrollEl.focus()
    await page.keyboard.press('Alt+ArrowLeft')
    await expect(heading).toHaveText('Папка: Подборка / Зима / Ночь')
    await expect.poll(() =>
      scrollEl.evaluate((el, target) => Math.abs(el.scrollTop - target), scrollBeforeLeave),
    ).toBeLessThanOrEqual(4)

    // ERR-076: cross A twice before the first page response can reach the window.
    await forwardBtn.click()
    await expect(grid).toHaveAttribute('data-total-items', '4')
    await scrollEl.focus()
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', {
          code: 'ArrowLeft', key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    await expect(heading).toHaveText('Все работы')
    await expect(grid).toHaveAttribute('data-total-items', '22')
    await forwardBtn.click()
    await expect(heading).toHaveText('Папка: Подборка / Зима / Ночь')
    await expect(searchInput).toHaveValue('winter')
    await expect(sortSelect).toHaveValue('name_asc')
    await expect.poll(() =>
      scrollEl.evaluate((el, target) => Math.abs(el.scrollTop - target), scrollBeforeLeave),
    ).toBeLessThanOrEqual(4)
    const selectedAfterSkip = page.locator('[data-testid="asset-card"][aria-selected="true"]')
    expect(await selectedAfterSkip.evaluateAll(els => els.map(el => el.getAttribute('data-asset-id')).sort()))
      .toEqual(selectedInA)

    // Negative C1.3: trash 1 of the 2 selected cards while in B, go Back to A.
    await forwardBtn.click()
    await expect(heading).toHaveText('Папка: Подборка / Лето / Ночь')
    const trashedId = selectedInA[0]
    const survivingId = selectedInA[1]
    await page.evaluate(id => window.photoCrow.trashAssets([id]), trashedId)
    await expect(page.getByTestId('count-trash')).toHaveText('1')
    await backBtn.click()
    await expect(heading).toHaveText('Папка: Подборка / Зима / Ночь')
    await expect(grid).toHaveAttribute('data-total-items', '17')
    await expect(page.locator(`[data-testid="asset-card"][data-asset-id="${trashedId}"]`)).toHaveCount(0)
    await expect(page.locator('.selection-actions')).toContainText('Выбрано: 1')
    await expect(page.locator(`[data-testid="asset-card"][data-asset-id="${survivingId}"]`)).toHaveAttribute('aria-selected', 'true')

    // Negative C1.2 / C1.3: visit A -> C -> B, delete C -> removed from recents, Back skips C and lands on A.
    await page.getByRole('button', { name: '+ Папка', exact: true }).click()
    await page.getByRole('textbox', { name: 'Название новой папки' }).fill('Временная')
    await page.getByRole('button', { name: 'Создать', exact: true }).click()
    await expect(page.locator('dialog[open]')).toBeHidden()
    const folderC = (await page.evaluate(() => window.photoCrow.getTaxonomy())).folders.find(f => f.name === 'Временная')!
    expect(folderC).toBeTruthy()
    await page.getByTestId('btn-folder-jump').click()
    await jumpInput.fill('Временная')
    await expect(page.getByTestId(`folder-jump-item-${folderC.id}`)).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(heading).toHaveText('Папка: Временная')
    await expect(page.getByTestId(`recent-folder-${folderC.id}`)).toBeVisible()
    await page.getByTestId(`recent-folder-${folderB.id}`).click()
    await expect(heading).toHaveText('Папка: Подборка / Лето / Ночь')

    const rowC = page.locator('.sidebar-row').filter({ hasText: 'Временная' })
    await rowC.hover()
    await rowC.getByRole('button', { name: 'Удалить папку Временная' }).click()
    await page.getByRole('button', { name: 'Удалить папку', exact: true }).click()
    await expect(page.getByTestId(`recent-folder-${folderC.id}`)).toHaveCount(0)
    await backBtn.click()
    await expect(heading).toHaveText('Папка: Подборка / Зима / Ночь')

    // Negative C1.2 / C1.3: Vault switch & restart clear recents and history stacks.
    await app.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] })
    }, vault2Dir)
    await page.getByRole('button', { name: 'Создать библиотеку' }).click()
    await expect(page.getByRole('heading', { name: 'Библиотека пока пуста' })).toBeVisible()
    await expect(recentSection).toHaveCount(0)
    await expect(backBtn).toBeDisabled()
    await expect(forwardBtn).toBeDisabled()

    const restarted = await desktop.restartDesktop()
    await expect(restarted.getByTestId('sidebar-recent-folders')).toHaveCount(0)
    await expect(restarted.getByTestId('btn-nav-back')).toBeDisabled()
    await expect(restarted.getByTestId('btn-nav-forward')).toBeDisabled()

    console.log('PROBE_C1', JSON.stringify({
      ok: true,
      savedScrollTop: scrollBeforeLeave,
      restoredScrollTop,
      scrollAfterLightbox,
      trashedSkipped: true,
      deletedFolderSkipped: true,
      vaultSwitchReset: true,
    }))
  })
})

test('H4 · WEB-02 · side-by-side duplicate previews, action guides, batch disambiguation, missing preview & late-preview race', async () => {
  await withInstalledDesktop(async ({ page, app, dir, profile }) => {
    const orig = await generateSinglePng(join(dir, 'orig.png'), 77, 120, 90)
    const copy2Path = join(dir, 'copy2.png')
    const trashedPath = join(dir, 'trashed.png')
    const svgPath = join(dir, 'vector.svg')
    const origBytes = readFileSync(orig.path)
    const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" fill="#3a7bd5"/></svg>'
    writeFileSync(copy2Path, origBytes, { flag: 'wx' })
    writeFileSync(trashedPath, origBytes, { flag: 'wx' })
    writeFileSync(svgPath, svgMarkup, { flag: 'wx' })

    const setDialog = (filePaths: string[]) =>
      app.evaluate(({ dialog }, paths) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths })
      }, filePaths)

    // 1. Import original, annotate title/notes/tag/folder.
    await setDialog([orig.path])
    const origImported = await page.evaluate(() => window.photoCrow.importFiles())
    expect(origImported).toMatchObject({ imported: 1, failed: 0 })
    const origItem = origImported!.items[0]
    const origId = origItem.assetId!
    const origRelPath = origItem.relPath!

    await page.evaluate(async id => {
      await window.photoCrow.updateAssetMeta(id, { title: 'Оригинал', notes: 'Важная заметка' })
      const folder = await window.photoCrow.createFolder({ name: 'База' })
      await window.photoCrow.setAssetsFolder([id], folder.id, true)
      const tag = await window.photoCrow.createTag('Оригинал')
      await window.photoCrow.setAssetsTag([id], tag.id, true)
    }, origId)

    // 2. Import 2nd identical copy (keepCopies=true).
    await setDialog([copy2Path])
    const copy2Imported = await page.evaluate(() => window.photoCrow.importFiles(true))
    expect(copy2Imported).toMatchObject({ imported: 1, failed: 0 })
    const copy2Id = copy2Imported!.items[0].assetId!
    const copy2RelPath = copy2Imported!.items[0].relPath!

    // 3. Import 3rd identical copy (keepCopies=true), then trash it.
    await setDialog([trashedPath])
    const trashedImported = await page.evaluate(() => window.photoCrow.importFiles(true))
    expect(trashedImported).toMatchObject({ imported: 1, failed: 0 })
    const trashedId = trashedImported!.items[0].assetId!
    await page.evaluate(id => window.photoCrow.trashAssets([id]), trashedId)

    // 4. Import valid static SVG.
    await setDialog([svgPath])
    const svgImported = await page.evaluate(() => window.photoCrow.importFiles())
    expect(svgImported).toMatchObject({ imported: 1, failed: 0 })

    // 5. Create folder tree Album/{A/same.png, B/same.png, C/vector.svg} and importFolder.
    const albumRoot = join(dir, 'Album')
    for (const sub of ['A', 'B', 'C']) mkdirSync(join(albumRoot, sub), { recursive: true })
    writeFileSync(join(albumRoot, 'A', 'same.png'), origBytes, { flag: 'wx' })
    writeFileSync(join(albumRoot, 'B', 'same.png'), origBytes, { flag: 'wx' })
    writeFileSync(join(albumRoot, 'C', 'vector.svg'), svgMarkup, { flag: 'wx' })
    await setDialog([albumRoot])
    const batch = await page.evaluate(() => window.photoCrow.importFolder())
    expect(batch).toMatchObject({ total: 3, imported: 0, attention: 3, failed: 0 })

    const dups = await page.evaluate(() => window.photoCrow.listDuplicates())
    expect(dups).toHaveLength(3)
    const dupA = dups.find(d => d.treePath?.join('/') === 'Album/A')!
    const dupB = dups.find(d => d.treePath?.join('/') === 'Album/B')!
    const dupC = dups.find(d => d.treePath?.join('/') === 'Album/C')!
    expect(dupA).toBeTruthy()
    expect(dupB).toBeTruthy()
    expect(dupC).toBeTruthy()
    expect(dupA.matches.filter(m => m.available)).toHaveLength(2)
    expect(dupA.matches.filter(m => m.isTrashed)).toHaveLength(1)

    const sessionId = (await page.evaluate(() => window.photoCrow.status())).sessionId
    const vault = join(profile, 'Vault')

    // Install main-process webRequest observer + optional hold on photo-crow partition
    // (Playwright page.route / page.on('request') do not observe crow-media:// in Electron 45).
    await app.evaluate(({ session, BrowserWindow }) => {
      const g = globalThis as unknown as {
        __h4MediaUrls: string[]
        __h4HoldOpId: string | null
        __h4HeldCount: number
        __h4HoldRelease: Array<() => void>
      }
      g.__h4MediaUrls = []
      g.__h4HoldOpId = null
      g.__h4HeldCount = 0
      g.__h4HoldRelease = []
      const contentsId = BrowserWindow.getAllWindows()[0].webContents.id
      const view = session.fromPartition('photo-crow')
      view.webRequest.onBeforeRequest((details, respond) => {
        const local = details.url.startsWith('app://ui/')
        const media =
          details.url.startsWith('crow-media://') &&
          (details.webContentsId === undefined || details.webContentsId === contentsId)
        if (media) {
          g.__h4MediaUrls.push(details.url)
          if (
            g.__h4HoldOpId &&
            details.url.startsWith(`crow-media://duplicate/${g.__h4HoldOpId}?`)
          ) {
            g.__h4HeldCount += 1
            g.__h4HoldRelease.push(() => respond({ cancel: false }))
            return
          }
        }
        respond({ cancel: !local && !media })
      })
    })

    try {
      // Helper: open CaptureDialog -> Совпадения
      const openDuplicates = async () => {
        await page.getByTestId('btn-capture').click()
        const dlg = page.getByTestId('capture')
        await dlg.getByRole('button', { name: /Совпадения/ }).click()
        await expect(dlg.getByTestId('duplicate-counter')).toBeVisible()
        return dlg
      }

      // Deterministic late-preview race check via main-process webRequest hold
      // BEFORE Album / A is ever fetched into Blink's per-document MemoryCache.
      // dupA is 120x90 PNG, dupC is 80x80 SVG.
      await app.evaluate((_electron, opId) => {
        const g = globalThis as unknown as { __h4HoldOpId: string | null; __h4HeldCount: number }
        g.__h4HeldCount = 0
        g.__h4HoldOpId = opId
      }, dupA.opId)

      const dialog = await openDuplicates()

      // Core side-by-side assertions + no external path leak + pre-click guides
      await expect(dialog.getByTestId('duplicate-incoming').getByRole('heading', { name: 'Добавляете' })).toBeVisible()
      await expect(dialog.getByTestId('duplicate-existing').getByRole('heading', { name: 'Уже в библиотеке' })).toBeVisible()
      await expect(dialog.getByTestId('duplicate-counter')).toContainText('1 из 3')

      const queue = dialog.getByTestId('duplicate-queue')
      const queueItems = queue.locator('button')
      await expect(queueItems).toHaveCount(3)
      await expect(queue).toContainText('Album / A')
      await expect(queue).toContainText('Album / B')
      await expect(queue).toContainText('Album / C')
      await expect(dialog.getByTestId('duplicate-branch')).toContainText('Album / A')

      const consequences = dialog.getByTestId('duplicate-consequences')
      await expect(consequences.locator('[data-action-guide="skip"]')).toBeVisible()
      await expect(consequences.locator('[data-action-guide="open"]')).toBeVisible()
      await expect(consequences.locator('[data-action-guide="copy"]')).toBeVisible()

      expect(await dialog.textContent()).not.toContain(dir)

      // Confirm dupA request is actually held in loading state
      await expect.poll(() =>
        app.evaluate(() => (globalThis as unknown as { __h4HeldCount: number }).__h4HeldCount),
      ).toBeGreaterThanOrEqual(1)
      const incomingPreview = dialog.getByTestId('duplicate-incoming-preview')
      const incomingImg = dialog.getByTestId('duplicate-incoming-img')
      await expect(incomingPreview).toHaveAttribute('data-status', 'loading')

      // While dupA is still held, switch to Album / C (vector.svg, 80x80)
      await queueItems.filter({ hasText: 'Album / C' }).click()
      await expect(dialog.getByTestId('duplicate-branch')).toContainText('Album / C')
      await expect(incomingImg).toHaveAttribute('data-op-id', dupC.opId)
      expect(await incomingImg.getAttribute('src')).toContain(dupC.opId)
      await expect(incomingPreview).toHaveAttribute('data-status', 'loaded')
      await expect.poll(() =>
        incomingImg.evaluate((el: HTMLImageElement) => ({
          complete: el.complete,
          width: el.naturalWidth,
          height: el.naturalHeight,
        })),
      ).toEqual({ complete: true, width: 80, height: 80 })

      // Release delayed dupA request and verify dupC stays intact
      const heldCountBeforeRelease = await app.evaluate(() => {
        const g = globalThis as unknown as {
          __h4HoldOpId: string | null
          __h4HeldCount: number
          __h4HoldRelease: Array<() => void>
        }
        g.__h4HoldOpId = null
        const pending = g.__h4HoldRelease.splice(0)
        pending.forEach(fn => fn())
        return g.__h4HeldCount
      })
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150)))))
      await expect(incomingImg).toHaveAttribute('data-op-id', dupC.opId)
      expect(await incomingImg.getAttribute('src')).toContain(dupC.opId)
      await expect(incomingPreview).toHaveAttribute('data-status', 'loaded')
      expect(await incomingImg.evaluate((el: HTMLImageElement) => ({
        width: el.naturalWidth,
        height: el.naturalHeight,
      }))).toEqual({ width: 80, height: 80 })

      // HEAD check for Album / C (vector.svg)
      const headResult = await page.evaluate(async url => {
        const res = await fetch(url, { method: 'HEAD' })
        return {
          status: res.status,
          contentType: res.headers.get('content-type'),
          cacheControl: res.headers.get('cache-control'),
        }
      }, `crow-media://duplicate/${dupC.opId}?session=${sessionId}`)
      expect(headResult).toEqual({
        status: 200,
        contentType: 'image/webp',
        cacheControl: 'no-store',
      })

      // Navigate back to Album / A for multi-match checks
      await queueItems.filter({ hasText: 'Album / A' }).click()
      await expect(dialog.getByTestId('duplicate-branch')).toContainText('Album / A')

      // Multi-match check: Открыть disabled initially (no radio checked)
      const openBtn = dialog.getByRole('button', { name: 'Открыть', exact: true })
      await expect(openBtn).toBeDisabled()
      const radios = dialog.locator('.capture-matches input[type="radio"]')
      await expect(radios).toHaveCount(3)
      for (let i = 0; i < 3; i += 1) {
        await expect(radios.nth(i)).not.toBeChecked()
      }

      // Trashed radio disabled & labelled "в корзине"
      const trashedLabel = dialog.locator('.capture-matches label').filter({ hasText: 'в корзине' })
      await expect(trashedLabel).toHaveCount(1)
      await expect(trashedLabel.locator('input[type="radio"]')).toBeDisabled()

      // Pick 1st available radio, then 2nd available radio
      const matchById = new Map(dupA.matches.map(m => [m.id, m]))
      const availableLabels = dialog.locator('.capture-matches label').filter({ hasNotText: 'в корзине' })
      await expect(availableLabels).toHaveCount(2)

      await availableLabels.nth(0).locator('input[type="radio"]').check()
      await expect(openBtn).toBeEnabled()
      const existingImg = dialog.getByTestId('duplicate-existing-img')
      await expect.poll(() =>
        incomingImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
      ).toBe(true)
      await expect.poll(() =>
        existingImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
      ).toBe(true)
      const firstId = (await existingImg.getAttribute('data-asset-id'))!
      const firstMatch = matchById.get(firstId)!
      await expect(dialog.getByTestId('duplicate-existing-id')).toContainText(firstId)
      await expect(dialog.getByTestId('duplicate-existing-path')).toContainText(firstMatch.relPath)

      await availableLabels.nth(1).locator('input[type="radio"]').check()
      const secondId = (await existingImg.getAttribute('data-asset-id'))!
      expect(secondId).not.toBe(firstId)
      expect([origId, copy2Id]).toContain(firstId)
      expect([origId, copy2Id]).toContain(secondId)
      const secondMatch = matchById.get(secondId)!
      await expect(dialog.getByTestId('duplicate-existing-id')).toContainText(secondId)
      await expect(dialog.getByTestId('duplicate-existing-path')).toContainText(secondMatch.relPath)

      // Missing staged preview check for Album / A
      const stagedA = join(vault, '.photocrow', 'staging', dupA.opId, 'part')
      const sentinel = join(dir, 'staged-a-sentinel')
      renameSync(stagedA, sentinel)
      try {
        await dialog.getByRole('button', { name: 'Закрыть окно' }).click()
        await expect(dialog).toBeHidden()
        const reopened = await openDuplicates()
        await reopened.getByTestId('duplicate-queue').locator('button').filter({ hasText: 'Album / A' }).click()
        await expect(reopened.getByTestId('duplicate-branch')).toContainText('Album / A')
        const fallback = reopened.getByTestId('duplicate-incoming-fallback')
        await expect(fallback).toBeVisible()
        await expect(fallback).toContainText('same.png')
        await expect(fallback.locator('.compare-fallback-reason')).toContainText(/[А-Яа-яЁё]/)
      } finally {
        renameSync(sentinel, stagedA)
      }

      // Copy preservation check on Album / B
      const dlgAfterRestore = page.getByTestId('capture')
      await dlgAfterRestore.getByTestId('duplicate-queue').locator('button').filter({ hasText: 'Album / B' }).click()
      await expect(dlgAfterRestore.getByTestId('duplicate-branch')).toContainText('Album / B')
      await dlgAfterRestore.getByRole('button', { name: 'Сохранить копию', exact: true }).click()
      await expect(dlgAfterRestore).toContainText('Отдельная копия добавлена в Inbox.')

      // Verify original card untouched (disk bytes/SHA-256, title, notes, folder База, tag Оригинал)
      const origCheck = await page.evaluate(async id => {
        const detail = await window.photoCrow.getAssetDetail(id)
        if (!detail) throw new Error('Missing original asset detail')
        const tax = await window.photoCrow.getTaxonomy()
        const folderById = new Map(tax.folders.map(f => [f.id, f.name]))
        const folderB = tax.folders.find(f => f.name === 'B')
        const inbox = await window.photoCrow.queryAssets({ scope: 'inbox' })
        const inB = folderB ? await window.photoCrow.queryAssets({ scope: 'folder', folderId: folderB.id }) : null
        return {
          title: detail.title,
          notes: detail.notes,
          relPath: detail.relPath,
          folders: detail.folderIds.map(fid => folderById.get(fid)).filter((n): n is string => Boolean(n)),
          tags: detail.tags.map(t => t.name),
          folderBCount: inB?.total ?? 0,
          inboxShas: inbox.items.map(i => i.sha256),
          folderBIds: inB?.items.map(i => i.id) ?? [],
        }
      }, origId)
      expect(origCheck.title).toBe('Оригинал')
      expect(origCheck.notes).toBe('Важная заметка')
      expect(origCheck.relPath).toBe(origRelPath)
      expect(origCheck.folders).toEqual(['База'])
      expect(origCheck.tags).toEqual(['Оригинал'])
      expect(origCheck.folderBCount).toBe(1)
      expect(origCheck.folderBIds).not.toContain(origId)
      expect(origCheck.folderBIds).not.toContain(copy2Id)
      expect(sha256Hex(readFileSync(join(vault, origRelPath)))).toBe(orig.sha256)
      expect(sha256Hex(readFileSync(join(vault, copy2RelPath)))).toBe(orig.sha256)

      // Resolve remaining items (Album / A and Album / C) via skip
      await dlgAfterRestore.getByRole('button', { name: 'Пропустить', exact: true }).click()
      await expect(dlgAfterRestore.getByTestId('duplicate-counter')).toContainText('1 из 1')
      await dlgAfterRestore.getByRole('button', { name: 'Пропустить', exact: true }).click()
      await expect(dlgAfterRestore).toContainText('Нет совпадений')
      expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)

      // Host-verified EXP-010 proof from Electron main webRequest observer
      const observedUrls = await app.evaluate(() => (globalThis as unknown as { __h4MediaUrls: string[] }).__h4MediaUrls)
      expect(observedUrls.length).toBeGreaterThan(0)
      expect(observedUrls.some(u => u.includes(dupA.opId))).toBe(true)
      expect(observedUrls.some(u => u.includes(dupC.opId))).toBe(true)
      const trashedRequests = observedUrls.filter(url => url.includes(trashedId))
      expect(trashedRequests).toEqual([])

      console.log('PROBE_H4', JSON.stringify({
        ok: true,
        heldOpA: heldCountBeforeRelease,
        svgSize: '80x80',
        svgHead: headResult,
        observedMediaRequests: observedUrls.length,
        trashedRequests: trashedRequests.length,
        origPreserved: true,
        folderBCount: origCheck.folderBCount,
      }))
    } finally {
      await app.evaluate(({ session, BrowserWindow }) => {
        const g = globalThis as unknown as {
          __h4HoldOpId?: string | null
          __h4HoldRelease?: Array<() => void>
        }
        g.__h4HoldOpId = null
        g.__h4HoldRelease?.splice(0).forEach(fn => fn())
        const win = BrowserWindow.getAllWindows()[0]
        const contentsId = win?.webContents.id
        const view = session.fromPartition('photo-crow')
        view.webRequest.onBeforeRequest((details, respond) => {
          const local = details.url.startsWith('app://ui/')
          const media =
            details.url.startsWith('crow-media://') &&
            (details.webContentsId === undefined || details.webContentsId === contentsId)
          respond({ cancel: !local && !media })
        })
      })
    }
  })
})

test('C3 · UX-01 · drag single card and series onto folder, repeat, single Undo, cancel, deleted folder, external drop & Vault switch', async () => {
  await withInstalledDesktop(async ({ page, app, dir, profile }) => {
    const p1 = await generateSinglePng(join(dir, 'c3-1.png'), 201, 80, 80)
    const p2 = await generateSinglePng(join(dir, 'c3-2.png'), 202, 96, 72)
    const p3 = await generateSinglePng(join(dir, 'c3-3.png'), 203, 72, 96)
    const vault2Dir = join(dir, 'VaultTwo')
    mkdirSync(vault2Dir, { recursive: true })

    await importFiles(page, app, [p1.path, p2.path, p3.path])
    const grid = page.getByTestId('masonry-grid')
    await expect(grid).toHaveAttribute('data-total-items', '3')

    const initialAssets = await page.evaluate(async () => (await window.photoCrow.listAssets()).items)
    const bySha = new Map(initialAssets.map(a => [a.sha256, a]))
    const asset1 = bySha.get(p1.sha256)!
    const asset2 = bySha.get(p2.sha256)!
    const asset3 = bySha.get(p3.sha256)!
    expect(asset1 && asset2 && asset3).toBeTruthy()
    const [card1, card2, card3] = [asset1.id, asset2.id, asset3.id]
    const vault = join(profile, 'Vault')
    const card1DiskPath = join(vault, asset1.relPath)
    expect(sha256Hex(readFileSync(card1DiskPath))).toBe(p1.sha256)

    const { alphaId, betaId, tempId } = await page.evaluate(async () => {
      const alpha = await window.photoCrow.createFolder({ name: 'Альфа' })
      const beta = await window.photoCrow.createFolder({ name: 'Бета' })
      const temp = await window.photoCrow.createFolder({ name: 'Временная' })
      return { alphaId: alpha.id, betaId: beta.id, tempId: temp.id }
    })
    await page.evaluate(([id, fId]) => window.photoCrow.setAssetsFolder([id], fId, true), [card1, betaId] as const)
    await page.reload()
    await expect(grid).toHaveAttribute('data-total-items', '3')
    await expect(page.getByTestId(`folder-row-${betaId}`).locator('.sidebar-count')).toHaveText('1')
    await expect(page.getByTestId(`folder-row-${alphaId}`).locator('.sidebar-count')).toHaveText('0')
    await expect(page.getByTestId(`folder-row-${tempId}`).locator('.sidebar-count')).toHaveText('0')

    const dragStatus = page.getByTestId('drag-status')
    const notice = page.getByTestId('notice-banner')
    const alphaRow = page.getByTestId(`folder-row-${alphaId}`)
    const betaRow = page.getByTestId(`folder-row-${betaId}`)
    const tempRow = page.getByTestId(`folder-row-${tempId}`)
    const cardEl = (id: string) => page.locator(`[data-testid="asset-card"][data-asset-id="${id}"]`)
    const cardGrip = (id: string) => cardEl(id).getByTestId('card-folder-drag')

    const readFolderIds = (folderId: string) =>
      page.evaluate(async fId => {
        const res = await window.photoCrow.queryAssets({ scope: 'folder', folderId: fId })
        return res.items.map(i => i.id).sort()
      }, folderId)

    const startSyntheticDrag = (selector: string, opts?: { altKey?: boolean }) =>
      page.evaluate(([sel, altKey]) => {
        const el = document.querySelector(sel)
        if (!el) throw new Error(`Missing drag source: ${sel}`)
        const dt = new DataTransfer()
        ;(window as unknown as { __c3Dt: DataTransfer | null }).__c3Dt = dt
        el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt, altKey }))
        return { types: Array.from(dt.types), token: dt.getData('application/x-photocrow-cards') }
      }, [selector, Boolean(opts?.altKey)] as const)

    const hoverSyntheticFolder = (folderId: string) =>
      page.evaluate(fId => {
        const el = document.querySelector(`[data-testid="folder-row-${fId}"]`)
        if (!el) throw new Error(`Missing drop target: folder-row-${fId}`)
        const dt = (window as unknown as { __c3Dt: DataTransfer | null }).__c3Dt
        if (!dt) throw new Error('No active __c3Dt')
        el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
        el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, folderId)

    const dropSyntheticFolder = (folderId: string) =>
      page.evaluate(fId => {
        const el = document.querySelector(`[data-testid="folder-row-${fId}"]`)
        if (!el) throw new Error(`Missing drop target: folder-row-${fId}`)
        const dt = (window as unknown as { __c3Dt: DataTransfer | null }).__c3Dt
        if (!dt) throw new Error('No active __c3Dt')
        el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, folderId)

    const endSyntheticDrag = (selector?: string) =>
      page.evaluate(sel => {
        const target = (sel && document.querySelector(sel)) || window
        const dt = (window as unknown as { __c3Dt: DataTransfer | null }).__c3Dt ?? new DataTransfer()
        target.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
        ;(window as unknown as { __c3Dt: DataTransfer | null }).__c3Dt = null
      }, selector ?? null)

    const defaultHint = await dragStatus.textContent()
    expect(defaultHint).not.toContain('Перетащите на папку в боковой панели')

    // C3.1: Real pointer dragTo on card image -> folder-row-${alphaId}
    await cardEl(card1).hover()
    await expect(cardGrip(card1)).toBeVisible()
    const gridTop = () => page.locator('.grid-scroll').evaluate(el => el.getBoundingClientRect().top)
    await cardEl(card1).click()
    const beforeDrag = await gridTop()
    await cardEl(card1).dragTo(alphaRow)
    await expect(alphaRow.locator('.sidebar-count')).toHaveText('1')
    expect(await readFolderIds(alphaId)).toEqual([card1])
    expect(await readFolderIds(betaId)).toEqual([card1])
    await expect(page.getByTestId('count-inbox')).toHaveText('3')
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(3)
    expect(sha256Hex(readFileSync(card1DiskPath))).toBe(p1.sha256)
    await expect(notice).toContainText('Карточка добавлена в папку «Альфа».')
    expect(await gridTop()).toBe(beforeDrag)

    // C3.2: Select Card 1 + Card 2, drag via selection-folder-drag onto Альфа (mixed pre-existing link)
    await cardEl(card1).click()
    await cardEl(card2).click({ modifiers: ['Control'] })
    await expect(page.locator('.selection-actions')).toContainText('Выбрано: 2')
    const startedSeries = await startSyntheticDrag('[data-testid="selection-folder-drag"]')
    expect(startedSeries.types).toContain('application/x-photocrow-cards')
    expect(startedSeries.token.length).toBeGreaterThan(0)
    await expect(dragStatus).toContainText('Перетащите на папку в боковой панели (2)')
    await hoverSyntheticFolder(alphaId)
    await expect(alphaRow).toHaveAttribute('data-drop-target', 'true')
    await dropSyntheticFolder(alphaId)
    await endSyntheticDrag('[data-testid="selection-folder-drag"]')

    await expect(alphaRow.locator('.sidebar-count')).toHaveText('2')
    expect(await readFolderIds(alphaId)).toEqual([card1, card2].sort())
    expect(await readFolderIds(betaId)).toEqual([card1])
    expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(3)
    await expect(notice).toContainText('Добавлено в папку «Альфа»: 1 (уже были в папке: 1).')

    // C3.3: Repeat exact same drag -> link preserved, undoCount unchanged, single Ctrl+Z preserves Card 1
    const undoBeforeRepeat = await page.evaluate(async () => (await window.photoCrow.getUndoState()).undoCount)
    await startSyntheticDrag('[data-testid="selection-folder-drag"]')
    await hoverSyntheticFolder(alphaId)
    await expect(alphaRow).toHaveAttribute('data-drop-target', 'true')
    await dropSyntheticFolder(alphaId)
    await endSyntheticDrag('[data-testid="selection-folder-drag"]')

    await expect(alphaRow.locator('.sidebar-count')).toHaveText('2')
    await expect(notice).toContainText('Все выбранные работы уже в папке «Альфа».')
    expect(await page.evaluate(async () => (await window.photoCrow.getUndoState()).undoCount)).toBe(undoBeforeRepeat)

    await page.locator('.grid-scroll').focus()
    await page.keyboard.press('Control+z')
    await expect(alphaRow.locator('.sidebar-count')).toHaveText('1')
    expect(await readFolderIds(alphaId)).toEqual([card1])
    expect(await readFolderIds(betaId)).toEqual([card1])

    await page.keyboard.press('Control+Shift+z')
    await expect(alphaRow.locator('.sidebar-count')).toHaveText('2')
    expect(await readFolderIds(alphaId)).toEqual([card1, card2].sort())

    // Negative 1: Cancel mid-drag via Escape + stale drop rejected
    await page.keyboard.press('Escape')
    await expect(page.locator('.selection-actions')).toHaveCount(0)
    await expect(dragStatus).toHaveText(defaultHint!)
    await cardEl(card3).hover()
    const card3GripSel = `[data-testid="asset-card"][data-asset-id="${card3}"] [data-testid="card-folder-drag"]`
    await startSyntheticDrag(card3GripSel)
    await expect(dragStatus).toContainText('Перетащите на папку в боковой панели (1)')
    await hoverSyntheticFolder(tempId)
    await expect(tempRow).toHaveAttribute('data-drop-target', 'true')
    await page.keyboard.press('Escape')
    await expect(dragStatus).toHaveText(defaultHint!)
    await expect(tempRow).not.toHaveAttribute('data-drop-target', 'true')
    await dropSyntheticFolder(tempId)
    await endSyntheticDrag(card3GripSel)
    await expect(tempRow.locator('.sidebar-count')).toHaveText('0')

    // Negative 2: Drop outside folders -> 0 changes
    await startSyntheticDrag(card3GripSel)
    await expect(dragStatus).toContainText('Перетащите на папку в боковой панели (1)')
    await page.evaluate(() => {
      const target = document.querySelector('.grid-scroll')!
      const dt = (window as unknown as { __c3Dt: DataTransfer | null }).__c3Dt!
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await endSyntheticDrag(card3GripSel)
    await expect(dragStatus).toHaveText(defaultHint!)
    await expect(tempRow.locator('.sidebar-count')).toHaveText('0')
    await expect(alphaRow.locator('.sidebar-count')).toHaveText('2')
    await expect(betaRow.locator('.sidebar-count')).toHaveText('1')

    // Negative 3: External 'Files' dragover/drop on folder-row-${tempId} -> never highlighted, 0 changes
    const externalHadHighlight = await page.evaluate(fId => {
      const el = document.querySelector(`[data-testid="folder-row-${fId}"]`)!
      const dt = new DataTransfer()
      dt.items.add(new File(['png-bytes'], 'outside.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      const highlighted = el.getAttribute('data-drop-target') === 'true'
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return { types: Array.from(dt.types), highlighted }
    }, tempId)
    expect(externalHadHighlight.types).toContain('Files')
    expect(externalHadHighlight.highlighted).toBe(false)
    await expect(tempRow.locator('.sidebar-count')).toHaveText('0')

    // Negative 4: Target folder Временная deleted mid-drag -> highlight cleared, drop rejected cleanly, 0 changes
    await startSyntheticDrag(card3GripSel)
    await hoverSyntheticFolder(tempId)
    await expect(tempRow).toHaveAttribute('data-drop-target', 'true')
    await page.evaluate(id => window.photoCrow.deleteFolder(id), tempId)
    await dropSyntheticFolder(tempId)
    await endSyntheticDrag(card3GripSel)
    await expect(tempRow).toHaveCount(0)
    await expect(page.getByRole('alert')).toBeVisible()
    await page.getByRole('button', { name: 'Скрыть сообщение' }).click()
    await expect(alphaRow.locator('.sidebar-count')).toHaveText('2')
    await expect(betaRow.locator('.sidebar-count')).toHaveText('1')

    // Negative 5: regular drag on Card 3 body onto Бета adds Card 3 WITHOUT calling webContents.startDrag
    await cardEl(card3).click()
    await expect(dragStatus).toHaveAttribute('data-state', 'ready')
    await app.evaluate(({ BrowserWindow }) => {
      const g = globalThis as unknown as {
        __c3StartDragCalls: number
        __c3OrigStartDrag: typeof BrowserWindow.prototype.webContents.startDrag
      }
      const wc = BrowserWindow.getAllWindows()[0].webContents
      g.__c3StartDragCalls = 0
      g.__c3OrigStartDrag = wc.startDrag.bind(wc)
      wc.startDrag = () => {
        g.__c3StartDragCalls += 1
      }
    })
    let startDragCalls = -1
    try {
      const card3BodySel = `[data-testid="asset-card"][data-asset-id="${card3}"]`
      const bodyStarted = await startSyntheticDrag(card3BodySel)
      expect(bodyStarted.types).toContain('application/x-photocrow-cards')
      await expect(dragStatus).toContainText('Перетащите на папку в боковой панели (1)')
      await hoverSyntheticFolder(betaId)
      await expect(betaRow).toHaveAttribute('data-drop-target', 'true')
      await dropSyntheticFolder(betaId)
      await endSyntheticDrag(card3BodySel)
      await expect(betaRow.locator('.sidebar-count')).toHaveText('2')
      expect(await readFolderIds(betaId)).toEqual([card1, card3].sort())
      startDragCalls = await app.evaluate(() => (globalThis as unknown as { __c3StartDragCalls: number }).__c3StartDragCalls)
      expect(startDragCalls).toBe(0)
    } finally {
      await app.evaluate(({ BrowserWindow }) => {
        const g = globalThis as unknown as {
          __c3OrigStartDrag?: typeof BrowserWindow.prototype.webContents.startDrag
        }
        const wc = BrowserWindow.getAllWindows()[0]?.webContents
        if (wc && g.__c3OrigStartDrag) wc.startDrag = g.__c3OrigStartDrag
      })
    }

    // Negative 6: Vault switch mid-drag clears cardDrag with 0 changes in Vault 1 or Vault 2
    await startSyntheticDrag(card3GripSel)
    await expect(dragStatus).toContainText('Перетащите на папку в боковой панели (1)')
    await app.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] })
    }, vault2Dir)
    await page.getByRole('button', { name: 'Создать библиотеку' }).click()
    await expect(page.getByRole('heading', { name: 'Библиотека пока пуста' })).toBeVisible()
    await expect(dragStatus).not.toContainText('Перетащите на папку в боковой панели')
    const vault2Stats = await page.evaluate(async () => ({
      total: (await window.photoCrow.listAssets()).total,
      folders: (await window.photoCrow.getTaxonomy()).folders.length,
    }))
    expect(vault2Stats).toEqual({ total: 0, folders: 0 })
    await endSyntheticDrag()

    // Switch back to Vault 1 and confirm counts untouched
    const switcher = page.getByTestId('vault-switcher')
    const vault1Option = await switcher.locator('option').evaluateAll(opts =>
      opts.find(o => o.textContent && !o.textContent.includes('VaultTwo'))?.getAttribute('value') ?? '',
    )
    expect(vault1Option).not.toBe('')
    await switcher.selectOption(vault1Option)
    await expect(grid).toHaveAttribute('data-total-items', '3')
    await expect(alphaRow.locator('.sidebar-count')).toHaveText('2')
    await expect(betaRow.locator('.sidebar-count')).toHaveText('2')
    expect(await readFolderIds(alphaId)).toEqual([card1, card2].sort())
    expect(await readFolderIds(betaId)).toEqual([card1, card3].sort())
    expect(sha256Hex(readFileSync(card1DiskPath))).toBe(p1.sha256)

    console.log('PROBE_C3', JSON.stringify({
      ok: true,
      alphaCount: 2,
      betaCount: 2,
      totalAssets: 3,
      sha256Unchanged: true,
      externalHighlighted: externalHadHighlight.highlighted,
      deletedFolderRejected: true,
      bodyDragStartDragCalls: startDragCalls,
      vaultSwitchCleared: true,
    }))
  })
})

test('C4 · UX-01 · drag folder subtree to new parent and root, cycle rejection, cancel, deleted target, Vault switch & C3/FileDrop non-regression', async () => {
  await withInstalledDesktop(async desktop => {
    const { page, app, dir, profile } = desktop
    const pA = await generateSinglePng(join(dir, 'c4-a.png'), 211, 84, 84)
    const pG = await generateSinglePng(join(dir, 'c4-g.png'), 212, 92, 76)
    const vault2Dir = join(dir, 'VaultTwo')
    mkdirSync(vault2Dir, { recursive: true })

    await importFiles(page, app, [pA.path, pG.path])
    const grid = page.getByTestId('masonry-grid')
    await expect(grid).toHaveAttribute('data-total-items', '2')

    const imported = await page.evaluate(async () => (await window.photoCrow.listAssets()).items)
    const bySha = new Map(imported.map(a => [a.sha256, a]))
    const imgA = bySha.get(pA.sha256)!
    const imgG = bySha.get(pG.sha256)!
    expect(imgA && imgG).toBeTruthy()
    const vault = join(profile, 'Vault')
    const imgADiskPath = join(vault, imgA.relPath)
    const imgGDiskPath = join(vault, imgG.relPath)
    expect(sha256Hex(readFileSync(imgADiskPath))).toBe(pA.sha256)
    expect(sha256Hex(readFileSync(imgGDiskPath))).toBe(pG.sha256)

    const ids = await page.evaluate(async ([assetAId, assetGId]) => {
      const folderA = await window.photoCrow.createFolder({ name: 'A' })
      const child = await window.photoCrow.createFolder({ name: 'Child', parentId: folderA.id })
      const grandchild = await window.photoCrow.createFolder({ name: 'Grandchild', parentId: child.id })
      const nightInA = await window.photoCrow.createFolder({ name: 'Ночь', parentId: folderA.id })
      const target = await window.photoCrow.createFolder({ name: 'Target' })
      const nightInTarget = await window.photoCrow.createFolder({ name: 'Ночь', parentId: target.id })
      const temp = await window.photoCrow.createFolder({ name: 'Temp' })
      await window.photoCrow.setAssetsFolder([assetAId], folderA.id, true)
      await window.photoCrow.setAssetsFolder([assetGId], grandchild.id, true)
      return {
        aId: folderA.id,
        childId: child.id,
        grandchildId: grandchild.id,
        nightInAId: nightInA.id,
        targetId: target.id,
        nightInTargetId: nightInTarget.id,
        tempId: temp.id,
      }
    }, [imgA.id, imgG.id] as const)
    expect(ids.nightInAId).not.toBe(ids.nightInTargetId)

    await page.reload()
    await expect(grid).toHaveAttribute('data-total-items', '2')
    await expect(page.getByTestId(`folder-row-${ids.aId}`)).toBeVisible()
    await expect(page.getByTestId(`folder-row-${ids.childId}`)).toBeVisible()
    await expect(page.getByTestId(`folder-row-${ids.grandchildId}`)).toBeVisible()
    await expect(page.getByTestId(`folder-row-${ids.targetId}`)).toBeVisible()
    await expect(page.getByTestId(`folder-row-${ids.tempId}`)).toBeVisible()

    const readHierarchy = (targetPage = page) =>
      targetPage.evaluate(async () => {
        const tax = await window.photoCrow.getTaxonomy()
        const folders = tax.folders
          .map(f => ({ id: f.id, name: f.name, parentId: f.parentId, assetCount: f.assetCount }))
          .sort((x, y) => x.id.localeCompare(y.id))
        const memberships: Record<string, string[]> = {}
        for (const f of tax.folders) {
          const res = await window.photoCrow.queryAssets({ scope: 'folder', folderId: f.id, includeSubfolders: false })
          memberships[f.id] = res.items.map(i => i.id).sort()
        }
        return { counts: tax.counts, folders, memberships }
      })

    const baseline = await readHierarchy()
    const folderMap = (snap: Awaited<ReturnType<typeof readHierarchy>>) =>
      new Map(snap.folders.map(f => [f.id, f]))

    const dragStatus = page.getByTestId('drag-status')
    const notice = page.getByTestId('notice-banner')
    const alert = page.getByRole('alert')
    const dismissError = async () => {
      await page.getByRole('button', { name: 'Скрыть сообщение' }).click()
      await expect(alert).toHaveCount(0)
    }

    const rowSel = (folderId: string) => `[data-testid="folder-row-${folderId}"]`
    const rowLoc = (folderId: string) => page.getByTestId(`folder-row-${folderId}`)
    const rootDropzone = page.getByTestId('folder-root-dropzone')
    const defaultHint = await dragStatus.textContent()
    expect(defaultHint).not.toContain('Перетащите папку на нового родителя')

    const startSyntheticFolderDrag = (folderId: string) =>
      page.evaluate(fId => {
        const el = document.querySelector(`[data-testid="folder-row-${fId}"]`)
        if (!el) throw new Error(`Missing folder drag source: ${fId}`)
        const dt = new DataTransfer()
        ;(window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt = dt
        el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
        return { types: Array.from(dt.types), token: dt.getData('application/x-photocrow-folder') }
      }, folderId)

    const hoverSyntheticTarget = (selector: string) =>
      page.evaluate(sel => {
        const el = document.querySelector(sel)
        if (!el) throw new Error(`Missing drop target: ${sel}`)
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt
        if (!dt) throw new Error('No active __c4Dt')
        el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
        el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, selector)

    const leaveSyntheticTarget = (selector: string) =>
      page.evaluate(sel => {
        const el = document.querySelector(sel)
        if (!el) throw new Error(`Missing leave target: ${sel}`)
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt ?? new DataTransfer()
        el.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt, relatedTarget: document.body }))
      }, selector)

    const dropSyntheticTarget = (selector: string) =>
      page.evaluate(sel => {
        const el = document.querySelector(sel)
        if (!el) throw new Error(`Missing drop target: ${sel}`)
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt
        if (!dt) throw new Error('No active __c4Dt')
        el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, selector)

    const endSyntheticFolderDrag = (folderId?: string) =>
      page.evaluate(fId => {
        const target = (fId && document.querySelector(`[data-testid="folder-row-${fId}"]`)) || window
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt ?? new DataTransfer()
        target.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
        ;(window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt = null
      }, folderId ?? null)

    // C4.1: Highlight & cycle rejection (valid Target, invalid self / Child / Grandchild)
    const startedA = await startSyntheticFolderDrag(ids.aId)
    expect(startedA.types).toContain('application/x-photocrow-folder')
    expect(startedA.token.length).toBeGreaterThan(0)
    await expect(rowLoc(ids.aId)).toHaveAttribute('data-folder-dragging', 'true')
    await expect(dragStatus).toContainText('Перетащите папку на нового родителя или на «Папки» для корня')

    await hoverSyntheticTarget(rowSel(ids.targetId))
    await expect(rowLoc(ids.targetId)).toHaveAttribute('data-folder-drop-target', 'valid')
    await expect(rowLoc(ids.targetId)).toHaveClass(/sidebar-row-drop-target/)
    await leaveSyntheticTarget(rowSel(ids.targetId))

    for (const invalidId of [ids.aId, ids.childId, ids.grandchildId]) {
      await hoverSyntheticTarget(rowSel(invalidId))
      await expect(rowLoc(invalidId)).toHaveAttribute('data-folder-drop-target', 'invalid')
      await expect(rowLoc(invalidId)).toHaveClass(/sidebar-row-drop-invalid/)
      await leaveSyntheticTarget(rowSel(invalidId))
    }

    // Dropping A onto self rejects with alert
    await hoverSyntheticTarget(rowSel(ids.aId))
    await dropSyntheticTarget(rowSel(ids.aId))
    await endSyntheticFolderDrag(ids.aId)
    await expect(alert).toContainText('Нельзя переместить папку внутрь самой себя или своей подпапки.')
    await dismissError()

    // Dropping A onto Grandchild rejects with alert
    await startSyntheticFolderDrag(ids.aId)
    await hoverSyntheticTarget(rowSel(ids.grandchildId))
    await dropSyntheticTarget(rowSel(ids.grandchildId))
    await endSyntheticFolderDrag(ids.aId)
    await expect(alert).toContainText('Нельзя переместить папку внутрь самой себя или своей подпапки.')
    await dismissError()

    const afterCycleReject = await readHierarchy()
    expect(folderMap(afterCycleReject).get(ids.aId)?.parentId).toBeNull()
    expect(folderMap(afterCycleReject).get(ids.childId)?.parentId).toBe(ids.aId)
    expect(folderMap(afterCycleReject).get(ids.grandchildId)?.parentId).toBe(ids.childId)

    // C4.2: Real pointer drags from .tree-toggle and .sidebar-row-actions MUST NOT initiate folder drag or move folders
    await rowLoc(ids.aId).getByRole('button', { name: 'Свернуть A' }).dragTo(rowLoc(ids.targetId).locator('.sidebar-item-label'))
    await expect(notice).toHaveCount(0)
    expect(folderMap(await readHierarchy()).get(ids.aId)?.parentId).toBeNull()
    await rowLoc(ids.targetId).hover()
    await rowLoc(ids.targetId).getByRole('button', { name: 'Переименовать папку Target' }).dragTo(rowLoc(ids.aId).locator('.sidebar-item-label'))
    await expect(notice).toHaveCount(0)
    expect(folderMap(await readHierarchy()).get(ids.targetId)?.parentId).toBeNull()

    // Collapse Target, then real pointer dragTo moving A subtree onto Target -> auto-expands & preserves all IDs/assets/SHA-256
    const collapseTargetBtn = rowLoc(ids.targetId).getByRole('button', { name: 'Свернуть Target' })
    if ((await collapseTargetBtn.count()) > 0) {
      await collapseTargetBtn.click()
    }
    await expect(rowLoc(ids.nightInTargetId)).toHaveCount(0)
    await expect(rowLoc(ids.targetId).getByRole('button', { name: 'Раскрыть Target' })).toHaveAttribute('aria-expanded', 'false')

    await rowLoc(ids.aId).locator('.sidebar-item-label').dragTo(rowLoc(ids.targetId).locator('.sidebar-item-label'))
    await expect(notice).toContainText('Папка «A» перемещена в «Target».')
    await expect(rowLoc(ids.targetId).getByRole('button', { name: 'Свернуть Target' })).toHaveAttribute('aria-expanded', 'true')
    await expect(rowLoc(ids.aId)).toBeVisible()
    await expect(rowLoc(ids.nightInTargetId)).toBeVisible()

    const afterMoveToTarget = await readHierarchy()
    const afterTargetMap = folderMap(afterMoveToTarget)
    expect(afterTargetMap.get(ids.aId)?.parentId).toBe(ids.targetId)
    expect(afterTargetMap.get(ids.childId)?.parentId).toBe(ids.aId)
    expect(afterTargetMap.get(ids.grandchildId)?.parentId).toBe(ids.childId)
    expect(afterTargetMap.get(ids.nightInAId)?.parentId).toBe(ids.aId)
    expect(afterTargetMap.get(ids.nightInTargetId)?.parentId).toBe(ids.targetId)
    expect(afterTargetMap.get(ids.nightInAId)?.id).not.toBe(afterTargetMap.get(ids.nightInTargetId)?.id)
    expect(afterMoveToTarget.folders.map(f => f.id)).toEqual(baseline.folders.map(f => f.id))
    expect(afterMoveToTarget.memberships).toEqual(baseline.memberships)
    const targetRecursiveIds = await page.evaluate(async fId => {
      const res = await window.photoCrow.queryAssets({ scope: 'folder', folderId: fId, includeSubfolders: true })
      return res.items.map(i => i.id).sort()
    }, ids.targetId)
    expect(targetRecursiveIds).toEqual([imgA.id, imgG.id].sort())
    expect(afterMoveToTarget.counts).toEqual(baseline.counts)
    expect(afterMoveToTarget.folders.filter(f => f.name === 'Ночь')).toHaveLength(2)
    expect(sha256Hex(readFileSync(imgADiskPath))).toBe(pA.sha256)
    expect(sha256Hex(readFileSync(imgGDiskPath))).toBe(pG.sha256)

    // Dropping A onto Target again (same_parent) is a silent no-op with 0 error
    await startSyntheticFolderDrag(ids.aId)
    await hoverSyntheticTarget(rowSel(ids.targetId))
    await expect(rowLoc(ids.targetId)).not.toHaveAttribute('data-folder-drop-target', /.+/)
    await dropSyntheticTarget(rowSel(ids.targetId))
    await endSyntheticFolderDrag(ids.aId)
    await expect(alert).toHaveCount(0)
    expect(folderMap(await readHierarchy()).get(ids.aId)?.parentId).toBe(ids.targetId)

    // C4.3: Root dropzone shows "↳ В корень" with zero layout shift (height delta <= 1px), real pointer dragTo returns A to root
    const headerBoxBefore = await rootDropzone.boundingBox()
    expect(headerBoxBefore).toBeTruthy()
    await startSyntheticFolderDrag(ids.aId)
    await expect(rootDropzone).toContainText('↳ В корень')
    const headerBoxDuring = await rootDropzone.boundingBox()
    expect(headerBoxDuring).toBeTruthy()
    const rootHeaderHeightDelta = Math.abs(headerBoxDuring!.height - headerBoxBefore!.height)
    expect(rootHeaderHeightDelta).toBeLessThanOrEqual(1)
    await hoverSyntheticTarget('[data-testid="folder-root-dropzone"]')
    await expect(rootDropzone).toHaveAttribute('data-folder-drop-target', 'valid')
    await endSyntheticFolderDrag(ids.aId)

    await rowLoc(ids.aId).locator('.sidebar-item-label').dragTo(rootDropzone)
    await expect(notice).toContainText('Папка «A» перемещена в корень библиотеки.')
    const afterMoveToRoot = await readHierarchy()
    expect(afterMoveToRoot).toEqual(baseline)
    expect(sha256Hex(readFileSync(imgADiskPath))).toBe(pA.sha256)
    expect(sha256Hex(readFileSync(imgGDiskPath))).toBe(pG.sha256)

    // Also verify real pointer drag from recent-folder-row-<id> onto Target and back to folder-root-dropzone
    await rowLoc(ids.aId).locator('.sidebar-item-btn').click()
    const recentARow = page.getByTestId(`recent-folder-row-${ids.aId}`)
    await expect(recentARow).toBeVisible()
    await recentARow.locator('.sidebar-recent-btn').dragTo(rowLoc(ids.targetId).locator('.sidebar-item-label'))
    await expect(notice).toContainText('Папка «A» перемещена в «Target».')
    expect(folderMap(await readHierarchy()).get(ids.aId)?.parentId).toBe(ids.targetId)
    await recentARow.locator('.sidebar-recent-btn').dragTo(rootDropzone)
    await expect(notice).toContainText('Папка «A» перемещена в корень библиотеки.')
    expect(folderMap(await readHierarchy()).get(ids.aId)?.parentId).toBeNull()

    // Restart persistence check
    const restarted = await desktop.restartDesktop()
    await expect(restarted.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
    const afterRestart = await readHierarchy(restarted)
    expect(afterRestart).toEqual(baseline)
    expect(sha256Hex(readFileSync(imgADiskPath))).toBe(pA.sha256)
    expect(sha256Hex(readFileSync(imgGDiskPath))).toBe(pG.sha256)

    const rPage = restarted
    const rDragStatus = rPage.getByTestId('drag-status')
    const rNotice = rPage.getByTestId('notice-banner')
    const rAlert = rPage.getByRole('alert')
    const rRow = (id: string) => rPage.getByTestId(`folder-row-${id}`)
    const rCard = (id: string) => rPage.locator(`[data-testid="asset-card"][data-asset-id="${id}"]`)

    const rStartFolderDrag = (folderId: string) =>
      rPage.evaluate(fId => {
        const el = document.querySelector(`[data-testid="folder-row-${fId}"]`)
        if (!el) throw new Error(`Missing folder drag source: ${fId}`)
        const dt = new DataTransfer()
        ;(window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt = dt
        el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
        return { types: Array.from(dt.types), token: dt.getData('application/x-photocrow-folder') }
      }, folderId)
    const rHover = (sel: string) =>
      rPage.evaluate(s => {
        const el = document.querySelector(s)!
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt!
        el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
        el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, sel)
    const rDrop = (sel: string) =>
      rPage.evaluate(s => {
        const el = document.querySelector(s)!
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt!
        el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      }, sel)
    const rEnd = (folderId?: string) =>
      rPage.evaluate(fId => {
        const target = (fId && document.querySelector(`[data-testid="folder-row-${fId}"]`)) || window
        const dt = (window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt ?? new DataTransfer()
        target.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
        ;(window as unknown as { __c4Dt: DataTransfer | null }).__c4Dt = null
      }, folderId ?? null)

    // Negative 1: Select 2 cards, start folder drag on A, press Escape -> cancels drag, preserves 2 selected cards, stale drop rejected
    await rCard(imgA.id).click()
    await rCard(imgG.id).click({ modifiers: ['Control'] })
    await expect(rPage.locator('.selection-actions')).toContainText('Выбрано: 2')
    await rStartFolderDrag(ids.aId)
    await expect(rDragStatus).toContainText('Перетащите папку на нового родителя или на «Папки» для корня')
    await rHover(rowSel(ids.targetId))
    await expect(rRow(ids.targetId)).toHaveAttribute('data-folder-drop-target', 'valid')
    await rPage.keyboard.press('Escape')
    await expect(rDragStatus).not.toContainText('Перетащите папку на нового родителя')
    await expect(rPage.locator('.selection-actions')).toContainText('Выбрано: 2')
    await expect(rRow(ids.targetId)).not.toHaveAttribute('data-folder-drop-target', /.+/)
    await rDrop(rowSel(ids.targetId))
    await rEnd(ids.aId)
    expect(folderMap(await readHierarchy(rPage)).get(ids.aId)?.parentId).toBeNull()

    // Negative 2: Drop outside sidebar (.grid-scroll) -> 0 move
    await rStartFolderDrag(ids.aId)
    await rDrop('.grid-scroll')
    await rEnd(ids.aId)
    expect(folderMap(await readHierarchy(rPage)).get(ids.aId)?.parentId).toBeNull()

    // Negative 3: Delete Temp mid-drag -> drop on Temp rejected with alert, Temp disappears, A unchanged
    await rStartFolderDrag(ids.aId)
    await rHover(rowSel(ids.tempId))
    await expect(rRow(ids.tempId)).toHaveAttribute('data-folder-drop-target', 'valid')
    await rPage.evaluate(id => window.photoCrow.deleteFolder(id), ids.tempId)
    await rDrop(rowSel(ids.tempId))
    await rEnd(ids.aId)
    await expect(rAlert).toContainText('Запись не найдена или уже удалена.')
    await expect(rRow(ids.tempId)).toHaveCount(0)
    await rPage.getByRole('button', { name: 'Скрыть сообщение' }).click()
    await expect(rAlert).toHaveCount(0)
    expect(folderMap(await readHierarchy(rPage)).get(ids.aId)?.parentId).toBeNull()

    // Negative 4: External 'Files' dragover/drop on folder row -> no data-folder-drop-target or data-drop-target, 0 changes
    const externalResult = await rPage.evaluate(fId => {
      const el = document.querySelector(`[data-testid="folder-row-${fId}"]`)!
      const dt = new DataTransfer()
      dt.items.add(new File(['ext'], 'external.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      const folderAttr = el.getAttribute('data-folder-drop-target')
      const cardAttr = el.getAttribute('data-drop-target')
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return { types: Array.from(dt.types), folderAttr, cardAttr }
    }, ids.targetId)
    expect(externalResult.types).toContain('Files')
    expect(externalResult.folderAttr).toBeNull()
    expect(externalResult.cardAttr).toBeNull()
    expect(folderMap(await readHierarchy(rPage)).get(ids.aId)?.parentId).toBeNull()

    // Negative 5: Hybrid MIME (application/x-photocrow-folder + application/x-photocrow-cards) rejected by both C4 and C3 (even during active drag!)
    await rStartFolderDrag(ids.aId)
    const hybridResult = await rPage.evaluate(([aId, targetId]) => {
      const el = document.querySelector(`[data-testid="folder-row-${targetId}"]`)!
      const dt = new DataTransfer()
      dt.setData('application/x-photocrow-folder', 'forged-folder-token')
      dt.setData('application/x-photocrow-cards', 'forged-card-token')
      el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      const folderAttr = el.getAttribute('data-folder-drop-target')
      const cardAttr = el.getAttribute('data-drop-target')
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return { types: Array.from(dt.types), folderAttr, cardAttr, aId }
    }, [ids.aId, ids.targetId] as const)
    await rEnd(ids.aId)
    expect(hybridResult.types).toContain('application/x-photocrow-folder')
    expect(hybridResult.types).toContain('application/x-photocrow-cards')
    expect(hybridResult.folderAttr).toBeNull()
    expect(hybridResult.cardAttr).toBeNull()
    expect(folderMap(await readHierarchy(rPage)).get(ids.aId)?.parentId).toBeNull()

    // Negative 6: Vault switch mid-drag clears folderDrag and leaves both Vaults clean
    await rStartFolderDrag(ids.aId)
    await expect(rDragStatus).toContainText('Перетащите папку на нового родителя или на «Папки» для корня')
    await desktop.app.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] })
    }, vault2Dir)
    await rPage.getByRole('button', { name: 'Создать библиотеку' }).click()
    await expect(rPage.getByRole('heading', { name: 'Библиотека пока пуста' })).toBeVisible()
    await expect(rDragStatus).not.toContainText('Перетащите папку на нового родителя')
    const v2Stats = await rPage.evaluate(async () => ({
      total: (await window.photoCrow.listAssets()).total,
      folders: (await window.photoCrow.getTaxonomy()).folders.length,
    }))
    expect(v2Stats).toEqual({ total: 0, folders: 0 })
    await rEnd()

    // Switch back to Vault 1
    const switcher = rPage.getByTestId('vault-switcher')
    const vault1Option = await switcher.locator('option').evaluateAll(opts =>
      opts.find(o => o.textContent && !o.textContent.includes('VaultTwo'))?.getAttribute('value') ?? '',
    )
    expect(vault1Option).not.toBe('')
    await switcher.selectOption(vault1Option)
    await expect(rPage.getByTestId('masonry-grid')).toHaveAttribute('data-total-items', '2')
    const afterSwitchBack = await readHierarchy(rPage)
    expect(folderMap(afterSwitchBack).get(ids.aId)?.parentId).toBeNull()
    expect(folderMap(afterSwitchBack).get(ids.childId)?.parentId).toBe(ids.aId)
    expect(folderMap(afterSwitchBack).get(ids.grandchildId)?.parentId).toBe(ids.childId)
    expect(afterSwitchBack.memberships[ids.targetId]).toEqual([])

    // C3 & FileDrop non-regression: drag imgA via card-folder-drag onto Target, and verify selecting imgA gives drag-status[data-state="ready"]
    await rCard(imgA.id).hover()
    await rCard(imgA.id).getByTestId('card-folder-drag').dragTo(rRow(ids.targetId))
    await expect(rRow(ids.targetId).locator('.sidebar-count')).toHaveText('1')
    await expect(rNotice).toContainText('Карточка добавлена в папку «Target».')
    expect((await readHierarchy(rPage)).memberships[ids.targetId]).toEqual([imgA.id])
    await rCard(imgA.id).click()
    await expect(rDragStatus).toHaveAttribute('data-state', 'ready')
    expect(sha256Hex(readFileSync(imgADiskPath))).toBe(pA.sha256)
    expect(sha256Hex(readFileSync(imgGDiskPath))).toBe(pG.sha256)

    console.log('PROBE_C4', JSON.stringify({
      ok: true,
      cycleRejected: true,
      toggleAndActionDragBlocked: true,
      recentSourceMoved: true,
      collapsedAutoExpanded: true,
      sameNamePreserved: true,
      rootHeaderHeightDelta,
      restartPersisted: true,
      escapeKeptSelection: true,
      deletedTargetRejected: true,
      externalRejected: true,
      hybridRejected: true,
      vaultSwitchCleared: true,
      c3AndFileDropOk: true,
      assetCount: 2,
      folderCount: afterSwitchBack.folders.length,
    }))
  })
})

test('C2 · FS-08 / WEB-02 · external drag-and-drop files and folder trees into Inbox and target folder, duplicates, errors and security guards', async () => {
  await withInstalledDesktop(async ({ page, app, dir, profile }) => {
    const cdp = await page.context().newCDPSession(page)
    const dispatchOsHover = async (locator: import('@playwright/test').Locator, files: string[]) => {
      const box = (await locator.boundingBox())!
      expect(box).toBeTruthy()
      const x = Math.round(box.x + box.width / 2)
      const y = Math.round(box.y + box.height / 2)
      const data = { items: [], files, dragOperationsMask: 1 }
      await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data })
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data })
      return { x, y, data }
    }
    const dispatchOsDrop = async (locator: import('@playwright/test').Locator, files: string[]) => {
      const { x, y, data } = await dispatchOsHover(locator, files)
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', x, y, data })
    }

    const vault = join(profile, 'Vault')
    const vault2Dir = join(dir, 'VaultTwo')
    mkdirSync(vault2Dir, { recursive: true })

    // Prepare baseline asset imported via normal file dialog
    const orig = await generateSinglePng(join(dir, 'orig.png'), 31, 90, 72)
    await importFiles(page, app, [orig.path])
    const grid = page.getByTestId('masonry-grid')
    await expect(grid).toHaveAttribute('data-total-items', '1')
    const origAsset = (await page.evaluate(async () => (await window.photoCrow.listAssets()).items))[0]
    const origId = origAsset.id
    const origRelPath = origAsset.relPath
    const origDiskPath = join(vault, origRelPath)
    expect(sha256Hex(readFileSync(origDiskPath))).toBe(orig.sha256)

    // Create Target and Temp sidebar folders
    const { targetId, tempId } = await page.evaluate(async () => {
      const target = await window.photoCrow.createFolder({ name: 'Target' })
      const temp = await window.photoCrow.createFolder({ name: 'Temp' })
      return { targetId: target.id, tempId: temp.id }
    })
    await page.reload()
    const appMain = page.locator('main.app-main')
    const targetRow = page.getByTestId(`folder-row-${targetId}`)
    const tempRow = page.getByTestId(`folder-row-${tempId}`)
    const overlay = page.getByTestId('external-drop-overlay')
    const status = page.getByTestId('import-result')
    await expect(targetRow).toBeVisible()
    await expect(tempRow).toBeVisible()

    // Prepare C2.1 files
    const newPng = await generateSinglePng(join(dir, 'new.png'), 32, 84, 84)
    const dupPath = join(dir, 'dup.png')
    writeFileSync(dupPath, readFileSync(orig.path), { flag: 'wx' })
    const corruptPath = join(dir, 'corrupt.jpg')
    writeFileSync(corruptPath, Buffer.from('broken'), { flag: 'wx' })
    const missingPath = join(dir, 'does-not-exist.png')

    // Prepare C2.2 external folder tree + junction
    const albumRoot = join(dir, 'Подборка')
    const leafDir = join(albumRoot, 'Зима', 'Ночь')
    const nestedVaultDir = join(albumRoot, 'Другая')
    const outsideDir = join(dir, 'outside')
    for (const p of [leafDir, join(nestedVaultDir, '.photocrow'), outsideDir]) {
      mkdirSync(p, { recursive: true })
    }
    const refPng = await generateSinglePng(join(leafDir, 'ref.png'), 33, 96, 64)
    const excludedPng = await generateSinglePng(join(outsideDir, 'foreign.png'), 34, 64, 64)
    await generateSinglePng(join(nestedVaultDir, 'private.png'), 35, 64, 64)
    writeFileSync(join(albumRoot, 'readme.txt'), 'not an image', { flag: 'wx' })
    const linkPath = join(albumRoot, 'link')
    symlinkSync(outsideDir, linkPath, 'junction')

    // Prepare C2.3 duplicate + negative test image
    const dupInTargetPath = join(dir, 'dupInTarget.png')
    writeFileSync(dupInTargetPath, readFileSync(orig.path), { flag: 'wx' })
    const afterDeletePng = await generateSinglePng(join(dir, 'after-delete.png'), 36, 70, 70)

    try {
      // === C2.1: Drop files onto .app-main -> Inbox ===
      const c21Files = [newPng.path, dupPath, corruptPath, origDiskPath, missingPath]
      const c21Hover = await dispatchOsHover(appMain, c21Files)
      await expect(overlay).toBeVisible()
      await expect(overlay).toContainText('Inbox')
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: c21Hover.x, y: c21Hover.y, data: c21Hover.data })

      await expect(overlay).toBeHidden()
      await expect(status).toContainText('Импортировано: 1')
      await expect(status).toContainText('Требует внимания: 1')
      await expect(status).toContainText('Ошибки: 3')

      // CaptureDialog (H4 side-by-side) should open automatically for dup.png and not leak dir
      const capture = page.getByTestId('capture')
      await expect(capture).toBeVisible()
      await expect(capture.getByTestId('duplicate-incoming').getByRole('heading', { name: 'Добавляете' })).toBeVisible()
      await expect(capture.getByTestId('duplicate-existing').getByRole('heading', { name: 'Уже в библиотеке' })).toBeVisible()
      expect(await capture.textContent()).not.toContain(dir)
      await capture.getByRole('button', { name: 'Пропустить', exact: true }).click()
      await expect(capture).toContainText('Нет совпадений')
      await capture.getByRole('button', { name: 'Закрыть окно' }).click()
      await expect(capture).toBeHidden()

      // Verify ImportHistoryView («Только проблемы») shows all 3 errors
      const c21Batch = (await page.evaluate(() => window.photoCrow.listImportHistory()))[0]
      const c21Items = await page.evaluate(id => window.photoCrow.getImportBatchItems(id), c21Batch.batchId)
      const c21ErrorCodes = c21Items.filter(i => i.errorCode).map(i => i.errorCode).sort()
      expect(c21ErrorCodes).toEqual(['CORRUPT_IMAGE', 'ENOENT', 'SOURCE_INSIDE_VAULT'])

      await page.getByRole('button', { name: /История импорта/ }).click()
      const history = page.getByTestId('import-history-modal')
      await expect(history).toBeVisible()
      await history.getByLabel(/Только проблемы/).check()
      const problemRows = history.locator('.history-item-row')
      await expect(problemRows).toHaveCount(3)
      const historyText = await history.textContent()
      expect(historyText).toContain('corrupt.jpg')
      expect(historyText).toContain('does-not-exist.png')
      expect(historyText).toContain(origRelPath.split('/').pop()!)
      expect(historyText).toContain('Файл повреждён')
      expect(historyText).toContain('Файл уже в библиотеке')
      expect(historyText).toContain('Файл не найден')
      await page.keyboard.press('Escape')
      await expect(history).toBeHidden()

      // Original disk files unchanged
      expect(sha256Hex(readFileSync(newPng.path))).toBe(newPng.sha256)
      expect(sha256Hex(readFileSync(orig.path))).toBe(orig.sha256)
      expect(sha256Hex(readFileSync(origDiskPath))).toBe(orig.sha256)
      const taxAfterC21 = await page.evaluate(() => window.photoCrow.getTaxonomy())
      expect(taxAfterC21.counts).toMatchObject({ all: 2, inbox: 2 })

      // === C2.2: Drop folder tree onto sidebar folder Target ===
      const c22Hover = await dispatchOsHover(targetRow, [albumRoot])
      await expect(targetRow).toHaveAttribute('data-external-drop-target', 'true')
      expect(await targetRow.getAttribute('data-drop-target')).toBeNull()
      expect(await targetRow.getAttribute('data-folder-drop-target')).toBeNull()
      await expect(overlay).toBeVisible()
      await expect(overlay).toContainText('Target')
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: c22Hover.x, y: c22Hover.y, data: c22Hover.data })

      await expect(overlay).toBeHidden()
      await expect(targetRow).not.toHaveAttribute('data-external-drop-target', 'true')
      await expect(status).toContainText('Импортировано: 1')
      await expect(status).toContainText('Вложенных библиотек: 1')

      const taxAfterC22 = await page.evaluate(() => window.photoCrow.getTaxonomy())
      const top = taxAfterC22.folders.find(f => f.name === 'Подборка')!
      expect(top).toBeTruthy()
      expect(top.parentId).toBe(targetId)
      const winter = taxAfterC22.folders.find(f => f.parentId === top.id && f.name === 'Зима')!
      const night = taxAfterC22.folders.find(f => f.parentId === winter.id && f.name === 'Ночь')!
      expect(winter && night).toBeTruthy()

      const nightAssets = await page.evaluate(fId => window.photoCrow.queryAssets({ scope: 'folder', folderId: fId }), night.id)
      expect(nightAssets.total).toBe(1)
      expect(nightAssets.items[0].sha256).toBe(refPng.sha256)
      expect(sha256Hex(readFileSync(join(vault, nightAssets.items[0].relPath)))).toBe(refPng.sha256)
      expect(sha256Hex(readFileSync(refPng.path))).toBe(refPng.sha256)
      expect(sha256Hex(readFileSync(excludedPng.path))).toBe(excludedPng.sha256)

      // Confirm nested Vault and junction outside were NOT imported
      const allAfterC22 = await page.evaluate(async () => (await window.photoCrow.listAssets()).items)
      expect(allAfterC22).toHaveLength(3)
      expect(allAfterC22.some(a => a.sha256 === excludedPng.sha256)).toBe(false)
      expect(taxAfterC22.folders.some(f => f.name === 'Другая')).toBe(false)

      // Verify ScanReport in ImportHistoryView
      await status.getByText('Подробности').click()
      await expect(history).toBeVisible()
      await expect(history).toContainText('Другая')
      await expect(history).toContainText('Пропущено ссылок — 1. Неподдерживаемых файлов — 1.')
      await page.keyboard.press('Escape')
      await expect(history).toBeHidden()

      // === C2.3: Duplicate resolution virtual path & report parity ===
      await dispatchOsDrop(targetRow, [dupInTargetPath])
      await expect(status).toContainText('Требует внимания: 1')
      const c23Dups = await page.evaluate(() => window.photoCrow.listDuplicates())
      expect(c23Dups).toHaveLength(1)
      expect(c23Dups[0].treePath).toEqual(['Target'])

      await expect(capture).toBeVisible()
      await expect(capture.getByTestId('duplicate-branch')).toContainText('Target')
      expect(await capture.textContent()).not.toContain(dir)
      await capture.getByRole('button', { name: 'Сохранить копию', exact: true }).click()
      await expect(capture).toContainText('Нет совпадений')
      await capture.getByRole('button', { name: 'Закрыть окно' }).click()
      await expect(capture).toBeHidden()

      const targetDirect = await page.evaluate(
        fId => window.photoCrow.queryAssets({ scope: 'folder', folderId: fId, includeSubfolders: false }),
        targetId,
      )
      expect(targetDirect.total).toBe(1)
      expect(targetDirect.items[0].id).not.toBe(origId)
      expect(targetDirect.items[0].sha256).toBe(orig.sha256)
      const origAfterC23 = await page.evaluate(id => window.photoCrow.getAssetDetail(id), origId)
      expect(origAfterC23?.relPath).toBe(origRelPath)
      expect(sha256Hex(readFileSync(origDiskPath))).toBe(orig.sha256)
      expect(await page.evaluate(() => window.photoCrow.listDuplicates())).toHaveLength(0)

      // === Negatives & security guards ===
      const totalBeforeNeg = await page.evaluate(async () => (await window.photoCrow.listAssets()).total)
      const foldersBeforeNeg = await page.evaluate(async () => (await window.photoCrow.getTaxonomy()).folders.length)

      // 1. Untrusted synthetic DragEvent('drop') with File onto .app-main and folder-row-${targetId}
      const synthResult = await page.evaluate(fId => {
        const dispatchFake = (el: Element) => {
          const dt = new DataTransfer()
          dt.items.add(new File(['fake-png'], 'untrusted.png', { type: 'image/png' }))
          el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
          el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
          const hasOverlay = Boolean(document.querySelector('[data-testid="external-drop-overlay"]'))
          const hasHighlight = el.getAttribute('data-external-drop-target') === 'true'
          el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
          return { hasOverlay, hasHighlight }
        }
        return {
          main: dispatchFake(document.querySelector('main.app-main')!),
          target: dispatchFake(document.querySelector(`[data-testid="folder-row-${fId}"]`)!),
        }
      }, targetId)
      expect(synthResult.main).toEqual({ hasOverlay: false, hasHighlight: false })
      expect(synthResult.target).toEqual({ hasOverlay: false, hasHighlight: false })
      expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(totalBeforeNeg)

      // 2. Direct importDropped({ sessionId }) outside trusted drop event -> IPC_DENIED
      const directCallError = await page.evaluate(async () => {
        const { sessionId } = await window.photoCrow.status()
        try {
          await window.photoCrow.importDropped({ sessionId, targetFolderId: null })
          return null
        } catch (err) {
          return String(err)
        }
      })
      expect(directCallError).toContain('IPC_DENIED')

      // 3. Direct junction dropped onto .app-main -> skippedLinks: 1, 0 imports
      await dispatchOsDrop(appMain, [linkPath])
      await expect(status).toContainText('Импортировано: 0')
      await expect(status).toContainText('Вне импорта: 1')
      await status.getByText('Подробности').click()
      await expect(history).toBeVisible()
      await expect(history).toContainText('Пропущено ссылок — 1. Неподдерживаемых файлов — 0.')
      await page.keyboard.press('Escape')
      await expect(history).toBeHidden()
      expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(totalBeforeNeg)

      // 4. targetFolderId deleted before drop -> clean error alert, 0 imported, 0 folders created
      const tempHover = await dispatchOsHover(tempRow, [afterDeletePng.path])
      await expect(tempRow).toHaveAttribute('data-external-drop-target', 'true')
      await page.evaluate(id => window.photoCrow.deleteFolder(id), tempId)
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: tempHover.x, y: tempHover.y, data: tempHover.data })
      const alert = page.getByRole('alert')
      await expect(alert).toBeVisible()
      await page.getByRole('button', { name: 'Скрыть сообщение' }).click()
      await expect(alert).toHaveCount(0)
      expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).total)).toBe(totalBeforeNeg)
      expect(await page.evaluate(async () => (await window.photoCrow.getTaxonomy()).folders.length)).toBe(foldersBeforeNeg - 1)

      // ERR-080: the open comparison must follow the target ID even without a source branch.
      await dispatchOsDrop(targetRow, [dupInTargetPath])
      await expect(capture.locator('#dup-guide-copy')).toContainText('Target')
      await page.evaluate(id => window.photoCrow.deleteFolder(id), targetId)
      await expect(capture.getByTestId('duplicate-branch')).toContainText('Inbox')
      await expect(capture.locator('#dup-guide-copy')).toContainText('Inbox')
      await capture.getByRole('button', { name: 'Закрыть окно' }).click()
      await page.getByRole('button', { name: /История импорта/ }).click()
      await expect(history.locator('.history-item-row')).toContainText('Копия попадёт в Inbox')
      await history.getByRole('button', { name: 'Совпадения', exact: true }).click()
      await expect(capture.locator('#dup-guide-copy')).toContainText('Inbox')
      await capture.getByRole('button', { name: 'Сохранить копию', exact: true }).click()
      await expect(capture).toContainText('Нет совпадений')
      await capture.getByRole('button', { name: 'Закрыть окно' }).click()
      await expect(capture).toBeHidden()

      // ERR-078: keep the same OS gesture over a stable point through the switch.
      const held = { x: 20, y: 20, data: { items: [], files: [afterDeletePng.path, albumRoot], dragOperationsMask: 1 } }
      await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...held })
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...held })
      await expect(overlay).toBeVisible()
      await app.evaluate(({ dialog }, targetPath) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] })
      }, vault2Dir)
      await page.getByRole('button', { name: 'Создать библиотеку' }).evaluate(el => (el as HTMLElement).click())
      await expect(page.getByRole('heading', { name: 'Библиотека пока пуста' })).toBeVisible()
      await expect(overlay).toBeHidden()
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...held })
      await expect(overlay).toBeHidden()
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...held })
      const vault2Stats = await page.evaluate(async () => ({
        total: (await window.photoCrow.listAssets()).total,
        folders: (await window.photoCrow.getTaxonomy()).folders.length,
        batches: (await window.photoCrow.listImportHistory()).length,
      }))
      expect(vault2Stats).toEqual({ total: 0, folders: 0, batches: 0 })
      await dispatchOsDrop(appMain, [afterDeletePng.path])
      await expect(grid).toHaveAttribute('data-total-items', '1')
      expect(await page.evaluate(async () => (await window.photoCrow.listAssets()).items[0].sha256))
        .toBe(afterDeletePng.sha256)

      console.log('PROBE_C2', JSON.stringify({
        ok: true,
        c21Imported: 1,
        c21Attention: 1,
        c21Failed: 3,
        c21ErrorCodes,
        c22TopParentIsTarget: true,
        c22NestedVaultExcluded: true,
        c22SkippedLinks: 1,
        c22Unsupported: 1,
        c23TreePath: ['Target'],
        c23CopyInTarget: true,
        untrustedBlocked: true,
        directIpcDenied: true,
        directJunctionSkipped: 1,
        deletedTargetRejected: true,
        vaultSwitchResetOverlay: true,
        staleGestureRejected: true,
        freshDropAfterSwitch: true,
      }))
    } finally {
      try { unlinkSync(linkPath) } catch { /* already removed */ }
    }
  })
})

test('H3 · persist and reset a rule, cancel, reject stale metadata, merge into the original and reopen', async ({}, info) => {
  await withInstalledDesktop(async desktop => {
    const root = join(desktop.dir, 'Лето')
    mkdirSync(root)
    const png = await generateSinglePng(join(root, 'Набросок.png'), 42, 120, 96)
    const [original] = await importFiles(desktop.page, desktop.app, [png.path])
    const { id } = original
    const read = () => desktop.page.evaluate(id => window.photoCrow.getAssetDetail(id), id)
    await desktop.page.evaluate(async id => {
      const api = window.photoCrow
      await api.updateAssetMeta(id, { notes: 'Утро', title: 'Этюд', author: 'Анна', rating: 2 })
      await api.addTagByNameToAssets([id], 'Свет')
      await api.addAssetSource(id, { url: 'https://example.test/sketch' })
    }, id)
    const before = (await read())!
    async function open() {
      await desktop.page.getByTestId('btn-capture').click()
      const dialog = desktop.page.getByTestId('capture')
      await dialog.getByRole('button', { name: /Совпадения/ }).click()
      return { dialog, rule: dialog.getByLabel('При точном совпадении') }
    }
    const first = await open()
    await expect(first.rule).toHaveValue('ask')
    await first.rule.selectOption('copy')
    await expect(first.dialog.getByRole('button', { name: 'Сбросить правило' })).toBeEnabled()
    await first.dialog.getByRole('button', { name: 'Закрыть окно' }).click()

    const page = await desktop.restartDesktop()
    const saved = await open()
    await expect(saved.rule).toHaveValue('copy')
    await saved.dialog.getByRole('button', { name: 'Сбросить правило' }).click()
    await expect(saved.rule).toHaveValue('ask')
    await saved.dialog.getByRole('button', { name: 'Закрыть окно' }).click()
    await expect(saved.dialog).toHaveCount(0)
    await desktop.app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, root)
    expect(await page.evaluate(() => window.photoCrow.importFolder())).toMatchObject({ attention: 1, imported: 0 })
    const { dialog } = await open()
    const edit = dialog.getByRole('button', { name: 'Объединить метаданные' })
    const preview = dialog.getByRole('button', { name: 'Предпросмотр слияния' })
    const confirm = dialog.getByRole('button', { name: 'Подтвердить слияние' })
    const table = dialog.getByTestId('exact-preview')
    async function plan() {
      await edit.click()
      await dialog.getByLabel('Дополнить заметки').fill('Контровой свет')
      await dialog.getByLabel('Рейтинг').selectOption('5')
      await preview.click()
      await expect(table).toContainText('Утро Контровой свет')
      await expect(table).toContainText('Лето')
      await expect(table).toContainText('Рейтинг изменится с 2 на 5')
    }
    await plan()
    await dialog.getByRole('button', { name: 'Отмена' }).click()
    await expect(edit).toBeEnabled()
    expect(await read()).toEqual(before)
    expect(await page.evaluate(async () => (await window.photoCrow.getTaxonomy()).folders)).toHaveLength(0)
    await plan()
    await page.evaluate(id => window.photoCrow.updateAssetMeta(id, { title: 'Рассвет' }), id)
    await confirm.click()
    await expect(dialog.getByRole('alert')).toContainText('Проверьте совпадение ещё раз')
    expect(await read()).toMatchObject({ title: 'Рассвет', notes: before.notes, rating: 2, folderIds: [] })
    await preview.click()
    await expect(table).toContainText('Рассвет')
    await expect(confirm).toBeEnabled()
    if (process.env.PHOTO_CROW_KEEP_EVIDENCE === '1') await dialog.screenshot({ path: info.outputPath('exact.png') })
    await confirm.click()
    await expect(dialog.getByRole('status')).toContainText('Метаданные объединены')
    await expect(dialog).toContainText('Нет совпадений')
    const after = (await read())!
    expect(after).toMatchObject({
      id, relPath: before.relPath, sha256: png.sha256, contentRev: before.contentRev, title: 'Рассвет', author: 'Анна',
      notes: 'Утро\nКонтровой свет', rating: 5, tags: before.tags, sources: before.sources, isTrashed: false,
    })
    const folders = await page.evaluate(async () => (await window.photoCrow.getTaxonomy()).folders)
    expect(folders).toMatchObject([{ name: 'Лето' }])
    expect(after.folderIds).toEqual([folders[0].id])
    const next = await desktop.restartDesktop()
    expect(await read()).toEqual(after)
    expect(await next.evaluate(async () => {
      const api = window.photoCrow
      return {
        total: (await api.listAssets()).total,
        pending: (await api.listDuplicates()).length,
        rule: await api.getDuplicateRule((await api.status()).sessionId),
        hit: (await api.queryAssets({ scope: 'all', search: 'Контровой' })).items.map(item => item.id),
      }
    })).toEqual({ total: 1, pending: 0, rule: 'ask', hit: [id] })
    expect(sha256Hex(readFileSync(join(desktop.profile, 'Vault', before.relPath)))).toBe(png.sha256)
    console.log('PROBE_H3', JSON.stringify({ ok: true, cancelled: true, staleRejected: true, oneOriginal: true, reopened: true }))
  })
})
