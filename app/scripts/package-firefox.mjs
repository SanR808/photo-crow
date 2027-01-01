import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const source = join(root, 'extension')

export function buildFirefox(destination = join(root, 'dist/firefox')) {
  const { key, minimum_chrome_version, background, ...base } =
    JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'))
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (base.version !== version) throw new Error('Firefox extension version must match Photo Crow')
  const manifest = {
    ...base,
    background: { scripts: [background.service_worker], type: 'module' },
    browser_specific_settings: {
      gecko: { id: 'photo-crow@photo-crow.local', strict_min_version: '140.0' }
    }
  }
  // Include only runtime assets, even if a developer has local files in extension/.
  const files = [
    'background-storage.js', 'worker.js', 'protocol.js', 'queue.js',
    'i18n.js', 'sites.js', 'content.js',
    'batch.html', 'batch.css', 'batch.js', 'popup.html', 'popup.css', 'popup.js',
    ...Object.values(manifest.icons),
    ...['ru', 'en', 'ja', 'zh_CN', 'ko'].map(locale => '_locales/' + locale + '/messages.json')
  ]
  const cwd = resolve(destination, 'extension')
  mkdirSync(cwd, { recursive: true })
  for (const file of files) {
    mkdirSync(resolve(cwd, file, '..'), { recursive: true })
    copyFileSync(join(source, file), join(cwd, file))
  }
  writeFileSync(join(cwd, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  const stage = mkdtempSync(resolve(destination, '.pack-'))
  const output = resolve(destination, 'photo-crow.xpi')
  try {
    const zip = join(stage, 'photo-crow.zip')
    const entries = ['manifest.json', ...files]
    if (process.platform === 'win32') {
      execFileSync('tar.exe', ['-a', '-cf', zip, ...entries], { cwd, windowsHide: true })
    } else {
      execFileSync('zip', ['-q', zip, ...entries], { cwd })
    }
    renameSync(zip, output)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  return output
}

if (import.meta.main) console.log(buildFirefox())
