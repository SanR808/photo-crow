import { upgradeVaultCopy } from './migration'

type Trial = { root: string; vaultId: string; destDir: string; stop: string }

// Never unwind the transaction or let SQLite close its handles at the test point.
process.once('message', ({ root, vaultId, destDir, stop }: Trial) => {
  try {
    upgradeVaultCopy({
      root, vaultId, destDir,
      onPoint(point, version, run) {
        if (point !== stop || version !== 2) return
        process.send?.({ point, version, run })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
        throw new Error('Parent did not terminate the migration')
      },
    })
    throw new Error('Migration did not reach stop point')
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  }
})
