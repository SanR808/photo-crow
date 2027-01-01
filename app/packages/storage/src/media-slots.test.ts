import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { BackgroundScheduler } from './background'
import { openVault } from './index'
import { createMediaSlots } from './media-slots'

describe('WEB-03 · W5.2 and the shared F1 scheduler', () => {
  const scope = { vaultId: 'v', sessionId: 's' }

  it('shares the actual limit with other consumers until Main releases the process', async () => {
    const scheduler = new BackgroundScheduler(scope, 1)
    const slots = createMediaSlots(scheduler)
    const compute = vi.fn(async () => 1)
    const other = scheduler.worker({
      algorithmVersion: () => '1', current: () => true, compute, publish: () => 'ok',
    })
    await slots.acquireMediaSlot('a')
    await expect(slots.acquireMediaSlot('a')).rejects.toThrow('OP_CONFLICT')
    const queued = other.enqueue({ assetId: 'a', contentRev: 1, variant: 'preview' })
    slots.releaseMediaSlot('foreign')
    await setImmediate()
    expect(scheduler.progress).toEqual({ running: 1, pending: 1 })
    expect(compute).not.toHaveBeenCalled()
    slots.releaseMediaSlot('a')
    await expect(queued).resolves.toBe('ok')
    await setImmediate()
    expect(scheduler.progress).toEqual({ running: 0, pending: 0 })
  })

  it('cancels a waiter, allows immediate retry and settles every slot at close', async () => {
    const scheduler = new BackgroundScheduler(scope, 1)
    const slots = createMediaSlots(scheduler)
    await slots.acquireMediaSlot('a')
    const cancelled = slots.acquireMediaSlot('b')
    slots.releaseMediaSlot('b')
    const retry = slots.acquireMediaSlot('b')
    await expect(cancelled).rejects.toThrow()
    expect(scheduler.progress).toEqual({ running: 1, pending: 1 })
    slots.releaseMediaSlot('a')
    await retry
    const waiting = slots.acquireMediaSlot('c')
    scheduler.stop()
    await expect(waiting).rejects.toThrow()
    await expect(slots.acquireMediaSlot('d')).rejects.toThrow(/stopped/)
    await setImmediate()
    expect(scheduler.progress).toEqual({ running: 0, pending: 0 })
  })

  it.runIf(process.platform === 'win32')('denies reservations in a real read-only snapshot', async () => {
    const scratch = resolve('.scratch')
    mkdirSync(scratch, { recursive: true })
    expect(realpathSync.native(scratch)).toBe(scratch)
    const dir = mkdtempSync(join(scratch, 'media-slots-'))
    const root = join(dir, 'vault')
    try {
      const vault = openVault(root)
      let fileName: string
      try {
        await vault.acquireMediaSlot('a')
        vault.releaseMediaSlot('a')
        fileName = vault.createSnapshot().fileName
      } finally { vault.close() }
      const ro = openVault(root, { readOnlySnapshot: fileName })
      try {
        await expect(ro.acquireMediaSlot('a')).rejects.toMatchObject({ code: 'READ_ONLY' })
        expect(() => ro.releaseMediaSlot('a')).toThrow(/read-only/)
      } finally { ro.close() }
    } finally {
      expect(dirname(realpathSync.native(dir))).toBe(scratch)
      rmSync(dir, { recursive: true, maxRetries: 5 })
    }
  })
})
