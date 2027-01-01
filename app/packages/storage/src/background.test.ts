import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { BackgroundScheduler } from './background'

function gate() {
  let release!: () => void
  const wait = new Promise<void>(ok => { release = ok })
  return { wait, release }
}

const item = { assetId: 'a', contentRev: 1, variant: 'small' }
const session = { vaultId: 'v', sessionId: 's' }

describe('F1 · shared background execution', () => {
  it('F1.1 bounds two consumers together, shares duplicate work and promotes visible items', async () => {
    expect(() => new BackgroundScheduler(session, 0)).toThrow()
    const scheduler = new BackgroundScheduler(session, 2)
    const latch = gate()
    const started: string[] = []
    const create = (kind: string) => scheduler.worker<typeof item, string, string>({
      algorithmVersion: () => '1',
      current: () => true,
      async compute({ assetId }) {
        started.push(kind + assetId)
        await latch.wait
        return assetId
      },
      publish: (_, value) => value,
    })
    const thumbs = create('T'), other = create('O')
    const first = thumbs.enqueue(item)
    expect(thumbs.enqueue(item)).toBe(first)
    const jobs = [first, other.enqueue(item), thumbs.enqueue({ ...item, assetId: 'b' }),
      other.enqueue({ ...item, assetId: 'c' })]
    expect(other.enqueue({ ...item, assetId: 'c' }, true)).toBe(jobs[3])
    await setImmediate()
    expect(scheduler.progress).toEqual({ running: 2, pending: 2 })
    expect(started).toEqual(['Oc', 'Ta'])
    latch.release()
    await expect(Promise.all(jobs)).resolves.toEqual(['a', 'a', 'b', 'c'])
    expect(started).toEqual(['Oc', 'Ta', 'Oa', 'Tb'])
    expect(scheduler.progress).toEqual({ running: 0, pending: 0 })
  })

  it('F1.2 releases waiters on cancellation but never recycles a busy native slot early', async () => {
    const scheduler = new BackgroundScheduler(session, 1)
    const latch = gate()
    const publish = vi.fn(() => 'ok')
    const compute = vi.fn(async () => latch.wait)
    const worker = scheduler.worker({ algorithmVersion: () => '1', current: () => true, compute, publish })
    const old = Promise.allSettled([worker.enqueue(item), worker.enqueue({ ...item, variant: 'other' })])
    await setImmediate()
    worker.cancel()
    expect((await old).map(r => r.status)).toEqual(['rejected', 'rejected'])
    const next = worker.enqueue(item)
    await setImmediate()
    expect(scheduler.progress).toEqual({ running: 1, pending: 1 })
    expect(compute).toHaveBeenCalledTimes(1)
    latch.release()
    await expect(next).resolves.toBe('ok')
    await setImmediate()
    expect(publish).toHaveBeenCalledTimes(1)
    expect(worker.size).toBe(0)
    expect(scheduler.progress).toEqual({ running: 0, pending: 0 })
    scheduler.stop()
    await expect(worker.enqueue(item)).rejects.toThrow(/stopped/)
  })

  it('F1.2 retries transient compute once, then frees the key after failure and admits the next item', async () => {
    const scheduler = new BackgroundScheduler(session)
    let attempts = 0
    const publish = vi.fn(() => 'ok')
    const worker = scheduler.worker({
      algorithmVersion: () => '1', current: () => true, publish,
      compute: async () => { if (++attempts <= 3) throw Error('transient') },
      retryable: () => true,
    })
    await expect(worker.enqueue(item)).rejects.toThrow('transient')
    expect(attempts).toBe(2)
    await expect(worker.enqueue(item)).resolves.toBe('ok')
    expect(attempts).toBe(4)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it.each(['vaultId', 'sessionId', 'contentRev', 'algorithmVersion'] as const)(
    'F1.3 invalidates a result on %s change between computation and commit', async key => {
      const state = { ...session, contentRev: 1, algorithmVersion: 'v1' }
      const scheduler = new BackgroundScheduler(state)
      const latch = gate()
      const publish = vi.fn(() => 'ok')
      const worker = scheduler.worker({
        algorithmVersion: () => state.algorithmVersion,
        current: job => state.contentRev === job.contentRev,
        compute: async () => latch.wait, publish,
      })
      const old = worker.enqueue(item)
      await setImmediate()
      if (key === 'contentRev') state.contentRev++
      else state[key] = 'v2'
      latch.release()
      await expect(old).rejects.toThrow(/Stale/)
      expect(publish).not.toHaveBeenCalled()
      if (key === 'algorithmVersion') {
        await expect(worker.enqueue(item)).resolves.toBe('ok')
        expect(publish).toHaveBeenCalledWith(expect.objectContaining({ algorithmVersion: 'v2' }), undefined)
      }
    })
})
