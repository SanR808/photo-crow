import { join } from 'node:path'
import { isFolderStyle, isQueryUuid, type FolderStyles } from '@photo-crow/shared-types'
import { parseFolderStyleArgs, parseSingleIdArgs } from './ipc'
import { vaultProfile } from './vault-profile'

type Scope = { sessionId: string; vaultId: string; readOnly: boolean }

function validStyles(value: unknown): value is FolderStyles {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([id, style]) => isQueryUuid(id) && isFolderStyle(style))
}

export function createFolderStyleHandlers(
  profile: string,
  current: () => Scope | null,
  folders: () => Promise<ReadonlySet<string>>,
) {
  const file = vaultProfile(join(profile, 'folder-styles-v1.json'), validStyles, 'FOLDER_STYLES_UNAVAILABLE')
  function scope(session: string, write = false) {
    const active = current()
    if (!active || active.sessionId !== session || !isQueryUuid(active.vaultId)) throw new Error('IPC_DENIED')
    if (write && active.readOnly) throw new Error('READ_ONLY')
    return active.vaultId
  }

  return {
    get(args: readonly unknown[]): FolderStyles {
      const id = scope(parseSingleIdArgs(args))
      return file.read().vaults[id] ?? {}
    },
    async set(args: readonly unknown[]) {
      const [session, folder, style] = parseFolderStyleArgs(args)
      const id = scope(session, true)
      const live = await folders()
      // Recheck after the catalog query. No yield between read and replacement.
      if (scope(session, true) !== id || !live.has(folder)) throw new Error('IPC_DENIED')
      const data = file.read()
      const styles = data.vaults[id] ?? {}
      if (style.iconId === 'default' && style.colorHex === null) delete styles[folder]
      else styles[folder] = style
      if (Object.keys(styles).length) data.vaults[id] = styles
      else delete data.vaults[id]
      file.replace(data)
    },
  }
}
