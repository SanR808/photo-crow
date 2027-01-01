import { checkInputs, packagingOptions } from './packaging.mjs'
import { access, copyFile, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { build as pack } from 'electron-builder'
import { build } from 'electron-vite'

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Portable requires the local Windows x64 Electron distribution')
}
checkInputs('win32', 'x64')
const app = await realpath(resolve(import.meta.dirname, '..'))
const scratch = join(app, '.scratch')
await mkdir(scratch, { recursive: true })
if (await realpath(scratch) !== scratch) throw new Error('Unexpected scratch directory')

// Root the existing electron-builder.yml files glob at a private app, never the desktop output.
const stage = await mkdtemp(join(scratch, '.pack-'))
const source = join(stage, 'app')
const output = join(stage, 'build')
try {
  await mkdir(source)
  await copyFile(join(app, 'package.json'), join(source, 'package.json'))
  await build({
    define: { __PHOTO_CROW_PORTABLE__: 'true' },
    build: { outDir: join(source, 'out') },
  })
  await pack({
    projectDir: app,
    ...packagingOptions('win32', 'x64', { app: source, output }, { portable: true }),
  })

  const unpacked = join(output, 'win-unpacked')
  await access(join(unpacked, 'Photo Crow.exe'))
  await access(join(unpacked, 'resources', 'app.asar'))
  const destination = await mkdtemp(join(scratch, 'portable-'))
  await rename(unpacked, join(destination, 'win-unpacked'))
  console.log('Portable:', join(destination, 'win-unpacked', 'Photo Crow.exe'))
} finally {
  if (await realpath(stage) === stage) {
    await rm(stage, { recursive: true, maxRetries: 5 })
  }
}
