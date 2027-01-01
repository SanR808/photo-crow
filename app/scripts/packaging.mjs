import { createHash } from 'node:crypto'
import { accessSync, constants, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Arch, Platform, build } from 'electron-builder'
import { load } from 'js-yaml'
import { listPackage } from '@electron/asar'

const base = load(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))

const stagedEncoder = '.scratch/tools/ffmpeg'
const digestOf = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const platforms = {
  win32: [Platform.WINDOWS, ['nsis']],
  darwin: [Platform.MAC, ['dmg', 'zip']],
  linux: [Platform.LINUX, ['AppImage', 'deb']],
}

export function packagingOptions(os, arch, directories, { portable = false, homepage, maintainer } = {}) {
  if (!Object.hasOwn(platforms, os) || !(arch === 'x64' || (os === 'darwin' && arch === 'arm64'))
    || (portable && os !== 'win32')) throw Error('Unsupported package target')
  const [platform, formats] = platforms[os]
  const native = os + '-' + arch
  const from = os === 'win32' ? 'node_modules/@ffmpeg-installer/' + native + '/ffmpeg.exe' : stagedEncoder
  const to = os === 'win32' ? 'tools/ffmpeg.exe' : 'tools/ffmpeg'
  // A platform-only negative files list would implicitly include **/*.
  const config = {
    directories,
    files: [
      ...base.files,
      '!node_modules/better-sqlite3/prebuilds/!(' + native + ').node',
      '!node_modules/@img/!(colour|sharp-' + native + '|sharp-libvips-' + native + ')/**/*',
    ],
    [platform.buildConfigurationKey]: { extraResources: [{ from, to }] },
    async afterPack({ appOutDir }) {
      const resources = os === 'darwin'
        ? join(appOutDir, 'Photo Crow.app/Contents/Resources') : join(appOutDir, 'resources')
      accessSync(join(resources, to), constants.X_OK)
      accessSync(join(resources, 'extension/manifest.json'))
      const files = listPackage(join(resources, 'app.asar')).map(file => file.replaceAll('\\', '/').slice(1))
      const unexpected = files.find(file => !/^(out|node_modules)(\/|$)|^package\.json$/.test(file))
      if (unexpected) throw Error('Unexpected ASAR entry: ' + unexpected)
      const sqlite = files.filter(file => file.startsWith('node_modules/better-sqlite3/prebuilds/') && file.endsWith('.node'))
      if (sqlite.length !== 1 || !sqlite[0].endsWith('/' + native + '.node')
        || !files.some(file => file.startsWith('node_modules/@img/sharp-' + native + '/') && file.endsWith('.node'))) {
        throw Error('Unexpected native modules for ' + native)
      }
      return join(resources, to)
    },
  }
  if (os === 'linux') {
    if (!homepage || !maintainer) throw Error('Set PHOTO_CROW_HOMEPAGE and PHOTO_CROW_MAINTAINER for deb')
    config.extraMetadata = { homepage }
    config.linux.maintainer = maintainer
  }
  return {
    targets: platform.createTarget(portable ? 'dir' : formats, Arch[arch]),
    publish: 'never',
    config,
  }
}

export function checkInputs(os, arch) {
  if (process.platform !== os || process.arch !== arch) throw Error('Use a native Electron distribution')
  const native = os + '-' + arch
  accessSync('node_modules/better-sqlite3/prebuilds/' + native + '.node')
  if (!readdirSync('node_modules/@img/sharp-' + native + '/lib').some(file => file.endsWith('.node'))) {
    throw Error('Missing sharp prebuild for ' + native)
  }
  if (os !== 'win32') accessSync('node_modules/@img/sharp-libvips-' + native + '/lib')
  else accessSync('node_modules/@ffmpeg-installer/' + native + '/ffmpeg.exe')
}

export async function packageUnix(os) {
  const arch = process.arch
  checkInputs(os, arch)
  const options = packagingOptions(os, arch, { output: resolve('dist', os) }, {
    homepage: process.env.PHOTO_CROW_HOMEPAGE,
    maintainer: process.env.PHOTO_CROW_MAINTAINER,
  })
  accessSync(stagedEncoder, constants.X_OK)
  const digest = digestOf(stagedEncoder)
  const { build: bundle } = await import('electron-vite')
  await bundle({ define: { __PHOTO_CROW_ENCODER_SHA256__: JSON.stringify(digest) } })
  const embedded = readdirSync('out/main', { recursive: true }).some(file =>
    file.endsWith('.js') && readFileSync(join('out/main', file), 'utf8').includes(digest))
  if (!embedded) throw Error('Missing encoder digest')
  let packedPath
  const verify = options.config.afterPack
  options.config.afterPack = async context => {
    packedPath = await verify(context)
  }
  await build(options)
  if (digestOf(packedPath) !== digest) throw Error('Packaged encoder changed')
}
