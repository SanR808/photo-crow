import { appendFileSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isQueryUuid } from '@photo-crow/shared-types'

// Bound cold reads in Main. Never discard existing entries to make room.
const MAX_LOG_BYTES = 64 * 1024 * 1024

function exists(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('INVALID_VIEW_HISTORY')
  return stat
}

// Main owns one cache per active session. A normal visit only appends one line.
export function viewHistory(profile: string, vaultId: string) {
  if (!isQueryUuid(vaultId)) throw new Error('INVALID_VAULT')
  const base = join(profile, 'view-history-v1-' + vaultId)
  const log = base + '.log'
  const temp = base + '.tmp'
  const disabled = base + '.disabled'
  const seen = new Map<string, number>()
  let loaded = false
  let compact = false
  let rows = 0
  let generation = 0

  function load() {
    if (loaded) return
    seen.clear()
    rows = 0
    compact = false
    const file = exists(log)
    if (file) {
      if (file.size > MAX_LOG_BYTES) throw new Error('INVALID_VIEW_HISTORY')
      const text = readFileSync(log, 'utf8')
      // An interrupted append can only leave an incomplete final line. Repair
      // it on the next permitted write, never while reading a snapshot.
      const end = text.lastIndexOf('\n') + 1
      compact = end !== text.length
      for (const line of text.slice(0, end).split('\n')) {
        if (!line) continue
        const [stamp, id, extra] = line.split(' ')
        const time = Number(stamp)
        if (!isQueryUuid(id) || extra !== undefined || !stamp || !Number.isSafeInteger(time) || time < 0) {
          throw new Error('INVALID_VIEW_HISTORY')
        }
        seen.set(id, time)
        rows++
      }
    }
    loaded = true
  }

  function status() {
    load()
    return { enabled: !exists(disabled), count: seen.size }
  }

  function rewrite() {
    if (exists(temp)) unlinkSync(temp)
    const lines = Array.from(seen, ([id, time]) => time + ' ' + id + '\n')
    const text = lines.join('')
    if (text.length > MAX_LOG_BYTES) throw new Error('INVALID_VIEW_HISTORY')
    writeFileSync(temp, text, { flag: 'wx', flush: true })
    renameSync(temp, log)
    rows = seen.size
    compact = false
  }

  return {
    status,
    recentIds(before: number) {
      load()
      const result: string[] = []
      for (const [id, time] of seen) if (time >= before) result.push(id)
      return result
    },
    setEnabled(enabled: boolean) {
      generation++
      if (enabled && exists(disabled)) unlinkSync(disabled)
      if (!enabled && !exists(disabled)) writeFileSync(disabled, '', { flag: 'wx' })
      return status()
    },
    clear() {
      generation++
      if (exists(temp)) unlinkSync(temp)
      if (exists(log)) unlinkSync(log)
      loaded = false
      return status()
    },
    async record(id: string, authorize: () => Promise<boolean>) {
      if (!isQueryUuid(id)) throw new Error('INVALID_ASSET')
      if (!status().enabled) return status()
      const started = generation
      if (!await authorize()) throw new Error('IPC_DENIED')
      if (started !== generation || exists(disabled)) return status()
      const time = Date.now()
      try {
        const present = exists(log)
        const line = time + ' ' + id + '\n'
        if (compact || (present && present.size + line.length > MAX_LOG_BYTES) || rows >= Math.max(4096, seen.size * 2)) {
          seen.set(id, time)
          rewrite()
        } else {
          appendFileSync(log, line, { flag: present ? 'a' : 'wx' })
          seen.set(id, time)
          rows++
        }
      } catch (error) {
        loaded = false
        throw error
      }
      return status()
    },
  }
}
