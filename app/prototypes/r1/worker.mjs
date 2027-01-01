// Separate process: the test driver terminates us without running finally or closing SQLite.
import { openVault } from './journal.mjs'
import { walk } from './lock.mjs'

let owner
process.on('message', ({ action, root, request, stop }) => {
  if (action === 'open') {
    owner = openVault(root)
    process.send('open')
  } else if (action === 'walk') {
    process.send(walk(root))
  } else if (action === 'run') {
    owner.run(request, (point) => {
      if (point !== stop) return
      // Synchronous stop prevents any progress while the parent schedules SIGKILL.
      process.send(point)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
      throw new Error('Parent did not terminate the worker')
    })
    throw new Error('Fault point not reached: ' + stop)
  } else {
    throw new Error('Unexpected worker action')
  }
})
