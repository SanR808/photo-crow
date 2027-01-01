import { checkInputs, packagingOptions } from './packaging.mjs'
import { mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { build } from 'electron-builder'

// Keep the previous installer until a complete replacement is available.
checkInputs('win32', 'x64')
const app = await realpath(resolve(import.meta.dirname, '..'))
const release = resolve(app, '../release')
await mkdir(release, { recursive: true })
if (await realpath(release) !== release) throw new Error('Unexpected release directory')
const stage = await mkdtemp(join(app, '.pack-'))
try {
  const files = await build({
    projectDir: app,
    ...packagingOptions('win32', 'x64', { output: stage }),
  })
  const installers = files.filter(file => dirname(file) === stage && file.endsWith('.exe'))
  if (installers.length !== 1) throw new Error('Expected one Windows installer')
  const name = basename(installers[0])
  const target = join(release, name)
  await rename(installers[0], target)
  for (const entry of await readdir(release)) {
    if (entry !== name && /^Photo-Crow-.*\.exe$/i.test(entry)) {
      await rm(join(release, entry), { force: true })
    }
  }
  console.log('Installer:', target)
} finally {
  if (dirname(stage) === app && await realpath(stage) === stage) {
    await rm(stage, { recursive: true, maxRetries: 5 })
  }
}
