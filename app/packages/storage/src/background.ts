type Session = { vaultId: string; sessionId: string }
type Input = { assetId: string; contentRev: number; variant: string }
type Job<T> = Readonly<T & Session & { generation: number; algorithmVersion: string }>

type Worker<T extends Input, Value, Result> = {
  algorithmVersion(): string
  current(job: Job<T>): boolean
  compute(job: Job<T>, signal: AbortSignal): Promise<Value>
  // Synchronous commit only. Never yield between validation and publication.
  publish(job: Job<T>, value: Value): Result extends PromiseLike<unknown> ? never : Result
  retryable?(error: unknown): boolean
}

type Work = {
  run(): Promise<void>
  cancel(): void
}

// One scheduler per open Vault. Each consumer owns its keys and generation,
// but even a cancelled native call occupies its slot until it actually exits.
export class BackgroundScheduler {
  private readonly scope: Session
  private readonly waiting = new Set<Work>()
  private readonly urgent = new Set<Work>()
  private readonly running = new Set<Work>()
  private scheduled = false
  private stopped = false

  constructor(private readonly session: Session, private readonly limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid concurrency')
    this.scope = { vaultId: session.vaultId, sessionId: session.sessionId }
  }

  get progress() {
    return { running: this.running.size, pending: this.waiting.size + this.urgent.size }
  }

  private pump() {
    if (this.scheduled || this.stopped || this.running.size >= this.limit || !this.progress.pending) return
    this.scheduled = true
    // Yield to import and user commands even when every job is a cache hit.
    setImmediate(() => {
      this.scheduled = false
      while (!this.stopped && this.running.size < this.limit) {
        const queue = this.urgent.size ? this.urgent : this.waiting
        const next = queue.values().next().value
        if (!next) break
        queue.delete(next)
        this.running.add(next)
        void next.run().finally(() => {
          this.running.delete(next)
          this.pump()
        })
      }
    })
  }

  stop() {
    this.stopped = true
    for (const work of [...this.waiting, ...this.urgent, ...this.running]) work.cancel()
  }

  worker<T extends Input, Value, Result>(handler: Worker<T, Value, Result>) {
    const jobs = new Map<string, Work & { job: Job<T>; promise: Promise<Result> }>()
    let generation = 1
    const promote = (task: Work) => {
      if (this.waiting.delete(task)) this.urgent.add(task)
    }
    const cancel = (ids?: ReadonlySet<string>) => {
      if (!ids) generation++
      for (const task of [...jobs.values()]) {
        if (!ids || ids.has(task.job.assetId)) task.cancel()
      }
    }
    const enqueue = (input: T, priority = false) => {
      if (this.stopped) return Promise.reject<Result>(new Error('Scheduler stopped'))
      const algorithmVersion = handler.algorithmVersion()
      const { assetId, contentRev, variant } = input
      const key = JSON.stringify([generation, assetId, contentRev, variant, algorithmVersion])
      const existing = jobs.get(key)
      if (existing) {
        if (priority) promote(existing)
        return existing.promise
      }
      const job: Job<T> = Object.freeze({ ...input, ...this.scope, generation, algorithmVersion })
      let resolve!: (value: Result) => void, reject!: (error: unknown) => void
      const promise = new Promise<Result>((ok, fail) => { resolve = ok; reject = fail })
      const controller = new AbortController()
      const check = () => {
        controller.signal.throwIfAborted()
        if (this.stopped || job.vaultId !== this.session.vaultId || job.sessionId !== this.session.sessionId ||
            job.generation !== generation || job.algorithmVersion !== handler.algorithmVersion() ||
            !handler.current(job)) throw new Error('Stale background task')
      }
      const task = {
        job, promise,
        cancel: () => {
          if (jobs.get(key) !== task) return
          jobs.delete(key)
          this.waiting.delete(task)
          this.urgent.delete(task)
          controller.abort()
          reject(controller.signal.reason)
        },
        run: async () => {
          try {
            check()
            let value: Value
            try {
              value = await handler.compute(job, controller.signal)
            } catch (error) {
              // One explicit retry for transient compute failures. Never retry a commit.
              if (!handler.retryable?.(error)) throw error
              check()
              value = await handler.compute(job, controller.signal)
            }
            check()
            resolve(handler.publish(job, value))
          } catch (error) {
            reject(error)
          } finally {
            if (jobs.get(key) === task) jobs.delete(key)
          }
        },
      }
      jobs.set(key, task)
      ;(priority ? this.urgent : this.waiting).add(task)
      this.pump()
      return promise
    }
    return {
      enqueue, cancel,
      get generation() { return generation },
      get size() { return jobs.size },
    }
  }
}
