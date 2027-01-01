import type { BackgroundScheduler } from './background'

// Main owns the process and temporary files. Only the operation ID crosses
// the port. A release cancels a waiter, or ends a reservation after child exit.
export function createMediaSlots(scheduler: BackgroundScheduler) {
  const reservations = new Map<string, () => void>()
  const worker = scheduler.worker({
    algorithmVersion: () => 'media-download-v1',
    current: job => reservations.has(job.assetId),
    compute({ assetId }, signal) {
      return new Promise<void>(done => {
        signal.addEventListener('abort', () => done(), { once: true })
        reservations.get(assetId)!()
      })
    },
    publish: () => {},
  })

  return {
    acquireMediaSlot(opId: string) {
      return new Promise<void>((ready, reject) => {
        if (reservations.has(opId)) throw new Error('OP_CONFLICT')
        reservations.set(opId, ready)
        const job = { assetId: opId, contentRev: 1, variant: 'download' }
        worker.enqueue(job, true).catch(error => {
          // The same operation may already have been retried.
          if (reservations.get(opId) === ready) reservations.delete(opId)
          reject(error)
        })
      })
    },
    releaseMediaSlot(opId: string) {
      if (reservations.delete(opId)) worker.cancel(new Set([opId]))
    },
  }
}
