import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { MAX_PASTE_BYTES, type ImportBatchResult } from '@photo-crow/shared-types'
import { importPastedPng } from './paste'

const png = new Uint8Array(readFileSync(resolve('fixtures/plate.png')))

it('accepts only a bounded PNG, never text, paths, extra arguments or invalid dimensions', async () => {
  const submit = vi.fn()
  const oversized = new Uint8Array(MAX_PASTE_BYTES + 1)
  oversized.set(png)
  const bad = png.slice()
  bad.fill(255, 16, 24)
  for (const args of [[], ['file.png'], ['https://example.org/'], [png, {}], [png.buffer],
    [png.slice(0, 20)], [oversized], [bad], [new Uint8Array(40)]]) {
    await expect(importPastedPng(args, submit)).rejects.toThrow('IPC_DENIED')
  }
  expect(submit).not.toHaveBeenCalled()
})

it('admits only one paste at a time and releases the slot after failure', async () => {
  const send = vi.fn(async () => ({} as ImportBatchResult))
  const first = importPastedPng([png], async () => { throw new Error('offline') })
  await expect(importPastedPng([png], send)).rejects.toThrow('IMPORT_BUSY')
  await expect(first).rejects.toThrow('offline')
  await importPastedPng([png], send)
  expect(send).toHaveBeenCalledExactlyOnceWith(png)
})
