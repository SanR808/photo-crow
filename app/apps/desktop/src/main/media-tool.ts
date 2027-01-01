import { execFile, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

const executable = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
const maxBinary = 128 * 1024 * 1024
type State = { version?: string; error?: string }

// Only the user-selected release manifest supplies trust. Never learn a pin
// from the downloaded bytes, a subprocess, a URL or renderer-provided fields.
function manifest(value: unknown) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) throw new Error('TOOL_MANIFEST')
  const { version, platform, arch, sha256 } = value as Record<string, unknown>
  if (platform !== process.platform || arch !== process.arch ||
      typeof version !== 'string' || !/^\d{4}\.\d{2}\.\d{2}(?:\.\d{1,10})?$/.test(version) ||
      typeof sha256 !== 'string' || !/^[\da-f]{64}$/i.test(sha256)) throw new Error('TOOL_MANIFEST')
  return { version, platform, arch, sha256: sha256.toLowerCase() }
}

function local(path: string) {
  if (!isAbsolute(path) || path.startsWith('//') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/][^:]+$/i.test(path))) throw new Error('TOOL_MANIFEST')
}

async function regular(path: string, max: number) {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || !stat.size || stat.size > max) throw new Error('TOOL_FAILED')
  return stat
}

async function json(path: string) {
  await regular(path, 4096)
  return JSON.parse(await readFile(path, 'utf8'))
}

async function verify(path: string, expected: string) {
  const before = await regular(path, maxBinary)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  const after = await regular(path, maxBinary)
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs || hash.digest('hex') !== expected) throw new Error('TOOL_HASH')
  return path
}

// Do not inherit browser settings, credentials, proxies or plugin search paths.
export function mediaEnvironment(dir: string): NodeJS.ProcessEnv {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  return {
    ...(process.platform === 'win32'
      ? { SystemRoot: root, WINDIR: root, PATH: join(root, 'System32') }
      : { PATH: '/usr/bin:/bin' }),
    HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
  }
}

function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  // Windows standalone builds may have a bootloader and a worker.
  if (process.platform === 'win32') {
    execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 5000 },
      error => { if (error && child.exitCode === null) child.kill('SIGKILL') })
  } else child.kill('SIGKILL')
}

// A probe and a download share the same termination path. Only a successful
// version probe consumes stdout. Never propagate stderr or execFile errors.
export function executeMediaTool(path: string, args: string[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    let stopped = false
    let received = 0
    const stop = () => {
      if (!stopped) terminate(child)
      stopped = true
    }
    const child = execFile(path, args, {
      cwd, env: mediaEnvironment(cwd), windowsHide: true, shell: false, encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => {
      signal.removeEventListener('abort', stop)
      if (error || stopped || signal.aborted) reject(new Error('TOOL_FAILED'))
      else resolve(stdout.trim())
    })
    const count = (chunk: string) => {
      received += Buffer.byteLength(chunk)
      if (received > 65536) stop()
    }
    child.stdout?.on('data', count)
    child.stderr?.on('data', count)
    signal.addEventListener('abort', stop, { once: true })
  })
}

async function checkVersion(path: string, version: string) {
  const args = ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--version']
  const reported = await executeMediaTool(path, args, dirname(path), AbortSignal.timeout(15_000))
  if (reported !== version) throw new Error('TOOL_FAILED')
}

function code(error: unknown) {
  return error instanceof Error && ['TOOL_HASH', 'TOOL_MISSING', 'TOOL_MANIFEST'].includes(error.message)
    ? error.message : 'TOOL_FAILED'
}

export function createMediaTool(userData: string) {
  const bin = join(userData, 'bin')
  const pointer = join(bin, 'yt-dlp.json')
  const directory = (id: string) => join(bin, 'yt-dlp-' + id)
  let busy = false

  async function toolDirectory(id: string) {
    const stat = await lstat(directory(id), { bigint: true })
    if (!stat.isDirectory()) throw new Error('TOOL_FAILED')
    return { id, dev: stat.dev, ino: stat.ino }
  }

  async function selection() {
    try {
      if (!(await lstat(bin)).isDirectory()) throw new Error('TOOL_FAILED')
      const { id, release } = await json(pointer)
      if (typeof id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(id)) throw new Error('TOOL_MANIFEST')
      return { ...await toolDirectory(id), release: manifest(release), path: join(directory(id), executable) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('TOOL_MISSING')
      throw new Error(code(error))
    }
  }

  async function current() {
    const selected = await selection()
    // The stored version alone never authorizes a later invocation.
    await verify(selected.path, selected.release.sha256).catch(() => { throw new Error('TOOL_HASH') })
    return selected
  }

  async function status(): Promise<State> {
    try {
      return { version: (await current()).release.version }
    } catch (error) {
      return code(error) === 'TOOL_MISSING' ? {} : { error: code(error) }
    }
  }

  type Candidate = Awaited<ReturnType<typeof toolDirectory>>

  // Only the freshly created UUID or the validated previous selection is eligible.
  // Never follow a replacement junction or clean a different directory at that path.
  async function clean(candidate: Candidate, keepBinary = false) {
    if (!(await lstat(bin)).isDirectory()) throw new Error('TOOL_FAILED')
    const current = await toolDirectory(candidate.id)
    if (current.dev !== candidate.dev || current.ino !== candidate.ino) throw new Error('TOOL_FAILED')
    const dir = directory(candidate.id)
    const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }
    if (!keepBinary) return rm(dir, options)
    for (const entry of await readdir(dir)) {
      if (entry !== executable) await rm(join(dir, entry), options)
    }
  }

  async function install(manifestPath: string): Promise<State> {
    if (busy) return { error: 'TOOL_BUSY' }
    busy = true
    const id = randomUUID()
    const dir = directory(id)
    const next = dir + '.json'
    let staged: Candidate | undefined
    try {
      local(manifestPath)
      if (!/\.json$/i.test(manifestPath)) throw new Error('TOOL_MANIFEST')
      local(await realpath(dirname(manifestPath)))
      const release = await json(manifestPath).then(manifest).catch(() => { throw new Error('TOOL_MANIFEST') })
      const source = join(dirname(manifestPath), executable)
      await regular(source, maxBinary)
      await mkdir(bin, { recursive: true, mode: 0o700 })
      if (!(await lstat(bin)).isDirectory()) throw new Error('TOOL_FAILED')
      const old = await selection().catch(() => null)
      await mkdir(dir, { mode: 0o700 })
      staged = await toolDirectory(id)
      const path = join(dir, executable)
      await copyFile(source, path, constants.COPYFILE_EXCL)
      await chmod(path, 0o700)
      await verify(path, release.sha256)
      await checkVersion(path, release.version)
      await clean(staged, true)
      await verify(path, release.sha256)
      await writeFile(next, JSON.stringify({ id, release }), { flag: 'wx', mode: 0o600, flush: true })
      // The only commit is a same-volume rename after both checks. No failed
      // candidate can overwrite the current executable or active manifest.
      await rename(next, pointer)
      staged = undefined
      if (old) await clean(old)
      return { version: release.version }
    } catch (error) {
      if (staged) {
        const removed = await Promise.allSettled([clean(staged), rm(next, { force: true })])
        if (removed.some(result => result.status === 'rejected')) return { ...await status(), error: 'TOOL_FAILED' }
      }
      return { ...await status(), error: code(error) }
    } finally {
      busy = false
    }
  }

  return { status, install, verified: async () => (await current()).path }
}
