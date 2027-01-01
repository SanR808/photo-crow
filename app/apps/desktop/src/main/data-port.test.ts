import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { connectData } from './data-port'

const mock = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const child = Object.assign(new EventEmitter(), { postMessage: vi.fn() })
  const port = Object.assign(new EventEmitter(), { start: vi.fn(), close: vi.fn(), postMessage: vi.fn() })
  return { child, port }
})
vi.mock('electron', () => ({
  utilityProcess: { fork: () => mock.child },
  MessageChannelMain: class { port1 = mock.port; port2 = {} },
}))

it('H2 · a slow COMMIT holds the session until reply or writer exit, ordinary reads still time out', async () => {
  vi.useFakeTimers()
  try {
    const owner = connectData({ root: 'isolated' }, vi.fn(), vi.fn())
    const session = randomUUID()
    const read = expect(owner.similarPage(session, 8, null)).rejects.toThrow('STORAGE_TIMEOUT')
    const outcome = vi.fn()
    const commit = owner.confirmMerge(session, randomUUID()).then(outcome, outcome)
    const { seq, command } = mock.port.postMessage.mock.calls.at(-1)![0]
    expect(command.type).toBe('confirm-merge')
    await vi.advanceTimersByTimeAsync(310_000)
    await read
    expect(outcome).not.toHaveBeenCalled()
    mock.port.emit('message', { data: { kind: 'reply', type: 'confirm-merge', seq, result: { primary: 'saved' } } })
    await commit
    expect(outcome).toHaveBeenCalledWith({ primary: 'saved' })
    const interrupted = owner.confirmMerge(session, randomUUID())
    mock.child.emit('exit', 1)
    await expect(interrupted).rejects.toThrow('STORAGE_UNAVAILABLE')
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('ERR-110 · export-os-folders does not abort with STORAGE_TIMEOUT after 5 minutes', async () => {
  vi.useFakeTimers()
  try {
    const owner = connectData({ root: 'isolated' }, vi.fn(), vi.fn())
    const outcome = vi.fn()
    const exportPromise = owner.exportLibraryToOsFolders('C:\\export-target', 'first', '_Unfoldered').then(outcome, outcome)
    const { seq, command } = mock.port.postMessage.mock.calls.at(-1)![0]
    expect(command.type).toBe('export-os-folders')

    // Advance well past the 300s LONG_COMMANDS timeout (10 minutes).
    await vi.advanceTimersByTimeAsync(600_000)
    expect(outcome).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const mockResult = {
      destDir: 'C:\\export-target',
      exportedFiles: 42,
      foldersCreated: 5,
      unfolderedFiles: 3,
      skippedMissing: 0,
      cancelled: false,
      errors: [],
    }
    mock.port.emit('message', { data: { kind: 'reply', type: 'os-folders-export', seq, result: mockResult } })
    await exportPromise
    expect(outcome).toHaveBeenCalledWith(mockResult)

    // Worker crash still rejects cleanly.
    const interrupted = owner.exportLibraryToOsFolders('C:\\export-target-2', 'all', '_Unfoldered')
    mock.child.emit('exit', 1)
    await expect(interrupted).rejects.toThrow('STORAGE_UNAVAILABLE')
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
