// Separate process for SIGKILL crash tests: parent terminates us without
// running finally blocks or closing SQLite connections.
import { createImportEngine, type ImportMethod, type ImportRequest } from './import'
import { openCoreVault } from './vault'

type WorkerMessage =
  | { action: 'open'; root: string; method?: ImportMethod }
  | { action: 'run'; request: ImportRequest; stop: string }
  | { action: 'close' }

let vault: ReturnType<typeof openCoreVault> | undefined
let engine: ReturnType<typeof createImportEngine> | undefined

process.on('message', async (msg: WorkerMessage) => {
  try {
    if (msg.action === 'open') {
      vault = openCoreVault(msg.root, { method: msg.method })
      engine = createImportEngine(msg.root, vault.db)
      process.send?.('open')
    } else if (msg.action === 'run') {
      if (!engine) throw new Error('Vault not opened')
      await engine.runSingle(msg.request, point => {
        if (point !== msg.stop) return
        // Synchronously block so parent schedules SIGKILL at the exact fault point.
        process.send?.(point)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
        throw new Error('Parent did not terminate the worker')
      })
      throw new Error(`Fault point not reached: ${msg.stop}`)
    } else if (msg.action === 'close') {
      vault?.close()
      process.send?.('closed')
    } else {
      throw new Error('Unexpected worker action')
    }
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  }
})
