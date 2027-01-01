import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { safePath } from '../../../../packages/storage/src/path'

// Chromium opens existing cache entries itself. Check each component before
// descending, including cache files with a second name outside the session.
function checkSessionTree(session: string) {
  const pending = [session]
  while (pending.length) {
    const parent = pending.pop()!
    for (const name of readdirSync(parent)) {
      const path = safePath(parent, name)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) continue // A running first instance may evict entries.
      if (stat.isDirectory()) pending.push(path)
      else if (!stat.isFile() || stat.nlink !== 1) throw Error('INVALID_PORTABLE_FILE')
    }
  }
}

export function portablePaths(executable: string) {
  const root = dirname(realpathSync.native(executable))
  function directory(name: string) {
    const path = safePath(root, name)
    mkdirSync(path, { recursive: true })
    // An existing directory alone does not imply a writable portable drive.
    const probe = join(path, '.write-' + randomUUID())
    writeFileSync(probe, '', { flag: 'wx' })
    unlinkSync(probe)
    return path
  }
  const paths = {
    root, appData: directory('Data'), userData: directory('Data/Profile'),
    sessionData: directory('Data/Session'), temp: directory('Data/Temp'),
    logs: directory('Data/Logs'), crashDumps: directory('Data/CrashDumps'),
  }
  checkSessionTree(paths.sessionData)
  for (const file of ['Data/Profile/clip-bridge.json', 'Data/Logs/electron.log']) {
    const stat = lstatSync(safePath(root, file), { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('INVALID_PORTABLE_FILE')
  }
  return paths
}

// Must run synchronously before requestSingleInstanceLock, ready and any partitions.
export function configurePortable(app: Electron.App) {
  const { root, ...paths } = portablePaths(process.execPath)
  Object.assign(process.env, {
    APPDATA: paths.appData, LOCALAPPDATA: paths.appData, TEMP: paths.temp, TMP: paths.temp,
    TMPDIR: paths.temp, ELECTRON_LOG_FILE: join(paths.logs, 'electron.log'),
  })
  for (const [key, path] of Object.entries(paths)) {
    if (key === 'logs') app.setAppLogsPath(path)
    else app.setPath(key, path)
  }
  for (const [name, path] of Object.entries({
    'user-data-dir': paths.userData, 'disk-cache-dir': paths.sessionData,
    'log-file': process.env.ELECTRON_LOG_FILE!,
  })) {
    app.commandLine.removeSwitch(name)
    app.commandLine.appendSwitch(name, path)
  }
  app.setAppUserModelId('local.photocrow.portable')
  return root
}
