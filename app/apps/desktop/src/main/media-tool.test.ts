import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createMediaTool } from './media-tool'

const run = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile: run }))

const name = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
const version = '2026.12.01'
const checksum = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const release = { version, platform: process.platform, arch: process.arch, sha256: checksum('first') }
let root: string, profile: string, selected: string, tool: ReturnType<typeof createMediaTool>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crow-web03-tool-'))
  profile = join(root, 'profile')
  await mkdir(profile)
  selected = join(root, 'release.json')
  await writeFile(selected, JSON.stringify(release))
  await writeFile(join(root, name), 'first')
  tool = createMediaTool(profile)
  run.mockReset().mockImplementation((_file, _args, _options, done) => { queueMicrotask(() => done(null, version + '\n')); return {} })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('WEB-03 W5.1 · idle, absent pin, invalid platform, architecture or version never run the tool', async () => {
  await expect(tool.status()).resolves.toEqual({})
  await expect(tool.verified()).rejects.toThrow('TOOL_MISSING')
  for (const override of [{ platform: 'foreign' }, { arch: 'other' }, { version: '../x' },
    { sha256: 'not-a-digest' }, { path: name }]) {
    await writeFile(selected, JSON.stringify({ ...release, ...override }))
    await expect(tool.install(selected)).resolves.toEqual({ error: 'TOOL_MANIFEST' })
  }
  expect(await readdir(profile)).toEqual([])
  expect(run).not.toHaveBeenCalled()
})

it('WEB-03 W5.1 · no invocation before SHA-256 and no cached trust after a disk change', async () => {
  await writeFile(join(root, name), 'wrong')
  await expect(tool.install(selected)).resolves.toEqual({ error: 'TOOL_HASH' })
  expect(await readdir(join(profile, 'bin'))).toEqual([])
  expect(run).not.toHaveBeenCalled()
  await writeFile(join(root, name), 'first')
  expect(await tool.install(selected)).toEqual({ version })
  const file = await tool.verified()
  expect(basename(file)).toBe(name)
  expect(dirname(dirname(file))).toBe(join(profile, 'bin'))
  expect(run).toHaveBeenCalledWith(file, ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--version'],
    expect.objectContaining({ shell: false, windowsHide: true, cwd: dirname(file) }), expect.any(Function))
  expect(Object.keys(run.mock.calls[0][2].env).some(k => /proxy|cookie|token|authorization/i.test(k))).toBe(false)
  await writeFile(file, 'other')
  await expect(tool.verified()).rejects.toThrow('TOOL_HASH')
  await expect(createMediaTool(profile).status()).resolves.toEqual({ error: 'TOOL_HASH' })
  expect(run).toHaveBeenCalledTimes(1)
})

it('WEB-03 W5.3 · rejected update does not launch or change the active selection, explicit retry replaces it', async () => {
  expect(await tool.install(selected)).toEqual({ version })
  const old = await tool.verified()
  const bin = join(profile, 'bin')
  const entries = await readdir(bin)
  const pointer = await readFile(join(bin, 'yt-dlp.json'))
  await writeFile(join(root, name), 'second')
  const update = { ...release, version: '2026.12.02' }
  await writeFile(selected, JSON.stringify(update))
  expect(await tool.install(selected)).toEqual({ error: 'TOOL_HASH', version })
  expect(run).toHaveBeenCalledTimes(1)
  expect(await readdir(bin)).toEqual(entries)
  expect(await readFile(join(bin, 'yt-dlp.json'))).toEqual(pointer)
  expect(await createMediaTool(profile).verified()).toBe(old)
  expect(await readFile(old, 'utf8')).toBe('first')

  await writeFile(selected, JSON.stringify({ ...update, sha256: checksum('second') }))
  expect(await tool.install(selected)).toEqual({ error: 'TOOL_FAILED', version }) // mismatched --version
  expect(await readdir(bin)).toEqual(entries)
  expect(await tool.verified()).toBe(old)
  run.mockImplementationOnce((_file, _args, _options, done) => { queueMicrotask(() => done(null, update.version)); return {} })
  const installing = tool.install(selected)
  expect(await tool.install(selected)).toEqual({ error: 'TOOL_BUSY' })
  expect(await installing).toEqual({ version: update.version })
  const active = await createMediaTool(profile).verified()
  expect(active).not.toBe(old)
  expect(await readFile(active, 'utf8')).toBe('second')
  expect(await readdir(bin)).toHaveLength(2)
})

it('WEB-03 W5.3 · changes during version probe prevent publication and raw process errors stay private', async () => {
  run.mockImplementationOnce((file, _args, _options, done) => {
    void writeFile(file, 'other').then(() => done(null, version), done)
    return {}
  })
  expect(await tool.install(selected)).toEqual({ error: 'TOOL_HASH' })
  run.mockImplementationOnce((_file, _args, _options, done) => { queueMicrotask(() => done(new Error('private fixture'), 'private fixture')); return {} })
  expect(await tool.install(selected)).toEqual({ error: 'TOOL_FAILED' })
  expect(await readdir(join(profile, 'bin'))).toEqual([])
})
