import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isQueryUuid } from '@photo-crow/shared-types'

const MAX_BYTES = 16 * 1024 * 1024
type VaultFile<T> = { version: 1; vaults: Record<string, T> }

export function vaultProfile<T>(path: string, validate: (value: unknown) => value is T, error: string) {
  function unavailable(): never {
    throw new Error(error)
  }

  // Validate *every* vault before replacement. In particular, an unreadable
  // file is never an empty library to be overwritten by the next edit.
  function read(): VaultFile<T> {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return { version: 1, vaults: {} }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) unavailable()
      const bytes = readFileSync(path)
      if (bytes.length !== stat.size) unavailable()
      const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (parsed?.version !== 1 || Object.keys(parsed).length !== 2 ||
          !parsed.vaults || typeof parsed.vaults !== 'object' || Array.isArray(parsed.vaults)) unavailable()
      for (const [id, collection] of Object.entries(parsed.vaults)) {
        if (!isQueryUuid(id) || !validate(collection)) unavailable()
      }
      return parsed
    } catch {
      unavailable()
    }
  }

  function replace(data: VaultFile<T>) {
    const temp = path + '.' + randomUUID() + '.tmp'
    let created = false
    try {
      const text = JSON.stringify(data) + '\n'
      if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) unavailable()
      const fd = openSync(temp, 'wx', 0o600)
      created = true
      try {
        writeFileSync(fd, text, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temp, path)
    } catch {
      if (created) {
        try { unlinkSync(temp) } catch { /* Preserve the previous file and hide private paths. */ }
      }
      unavailable()
    }
  }

  return { read, replace }
}
