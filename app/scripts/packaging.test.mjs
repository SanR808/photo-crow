import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { Arch } from 'electron-builder'
import { minimatch } from 'minimatch'
import { mediaToolPath } from '../apps/desktop/src/main/media-tools.ts'
import { packagingOptions } from './packaging.mjs'

const metadata = { homepage: 'https://example.org', maintainer: 'Photo Crow <build@example.org>' }
for (const [os, arch, key, formats] of [
  ['win32', 'x64', 'win', ['nsis']],
  ['darwin', 'arm64', 'mac', ['dmg', 'zip']],
  ['darwin', 'x64', 'mac', ['dmg', 'zip']],
  ['linux', 'x64', 'linux', ['AppImage', 'deb']],
]) {
  test(os + '-' + arch + ' native packaging', () => {
    const { targets, publish, config } = packagingOptions(os, arch, {}, metadata)
    const [[platform, map]] = targets
    assert.equal(platform.nodeName, os)
    assert.deepEqual(map.get(Arch[arch]), formats)
    assert.equal(publish, 'never')
    const [resource] = config[key].extraResources
    const suffix = os === 'win32' ? '.exe' : ''
    assert.equal(resource.to, 'tools/ffmpeg' + suffix)
    assert.equal(resource.from, os === 'win32' ? 'node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe' : '.scratch/tools/ffmpeg')
    for (const name of ['ffmpeg', 'ffprobe']) {
      assert.equal(mediaToolPath('resources', name, os), join('resources', 'tools', name + suffix))
    }
    assert.equal(config.files[0], 'out/**/*')
    const included = file => config.files.slice(1).every(pattern => minimatch('node_modules/' + file, pattern))
    for (const id of ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linuxmusl-x64']) {
      const keep = id === os + '-' + arch
      assert.equal(included('better-sqlite3/prebuilds/' + id + '.node'), keep)
      assert.equal(included('@img/sharp-' + id + '/lib/sharp.node'), keep)
      assert.equal(included('@img/sharp-libvips-' + id + '/lib/vips.so'), keep)
    }
    assert.ok(included('@img/colour/index.js'))
    assert.ok(!included('@ffprobe-installer/win32-x64/ffprobe.exe'))
  })
}

test('portable remains a Windows directory and deb needs metadata', () => {
  const options = packagingOptions('win32', 'x64', {}, { portable: true })
  assert.deepEqual([...options.targets.values()][0].get(Arch.x64), ['dir'])
  assert.throws(() => packagingOptions('linux', 'x64', {}), /MAINTAINER/)
  assert.throws(() => packagingOptions('win32', 'arm64', {}), /Unsupported/)
})
