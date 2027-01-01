import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export type TestProfile = { dir: string; profile: string }

// Use a new profile per case but keep its identity across simulated restarts.
export async function withTestProfile<T>(run: (files: TestProfile) => Promise<T>): Promise<T> {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  assert.equal(realpathSync.native(scratch), scratch)
  const dir = mkdtempSync(join(scratch, 'installed-'))
  const initial = lstatSync(dir, { bigint: true })
  const profile = join(dir, 'profile')
  try {
    mkdirSync(profile)
    return await run({ dir, profile })
  } finally {
    // A redirected or replaced workspace is not ours to remove.
    const current = lstatSync(dir, { bigint: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(dirname(dir), scratch)
    assert.match(basename(dir), /^installed-[\w-]{6}$/)
    assert(current.isDirectory() && current.dev === initial.dev && current.ino === initial.ino)
    rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 200 })
  }
}
