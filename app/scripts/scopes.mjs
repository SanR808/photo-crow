// IDs refer to TESTPLAN. Playwright matches titles, Vitest matches file names.
function scope(ids, tests, grep) {
  return { ids: ids.split(' '), tests: tests.split(' ').map(name => name + '.test.ts'), grep }
}

const web = 'H3|WEB-0[123]|paste PNG|active-filter paste'
const media = 'G2|ART-03|I2|I3|I1|ART-01|H1|H2|ART-02|G1|MED-0[12]|JPEG|selection, original|cached preview|ERR-019|FileDrop|trusted drag'
const trash = 'FS-05|ERR-0(22|23|29|43|44|53)|soft delete'
const scan = 'FS-0[349]|ERR-0(24|26|29|38|48)'
const backup = 'DB-0[123]|WAL checkpoint|ERR-0(24|29|35|46|47|49)|compatible with a closed'

export const scopes = {
  portable: scope('SYS-02', 'portable preferences vaults portable-copy system-launch', 'P1\\.2'),
  system: scope('SYS-01', 'system-launch preferences ipc dynamic-icon i18n viewer media-probe import data-port', 'R1\\.1'),
  bridge: scope('WEB-01 WEB-02 WEB-03',
    'bridge bridge.chrome bridge.w1 bridge.w2 bridge.w3.chrome bridge.w4.chrome bridge.cancel download media-network media-download media-tool media-tool.cleanup media-slots MediaImport background background-races ipc paste import duplicate-compare media-probe store', web),
  import: scope('FS-01 FS-02 FS-04 FS-07 FS-08 WEB-02',
    'exact import duplicate-compare tree path media-probe metadata fts-query vault-switch paste ipc store external-drop',
    web + '|colliding files|refresh beyond|JPEG|FS-0[478]|folder dialog|TREE-01'),
  media: scope('ART-01 ART-02 ART-03 MED-01 MED-02 FS-07 FS-08 FS-09',
    'video-cover video-step video-proxy phash mih similar palette pixel media media-capabilities media-probe thumbs thumb-grants background background-races import reconcile comparison compact-viewer viewer useGif drag-grants ipc store masonry',
    media + '|FS-0[789]|colliding files'),
  trash: scope('FS-05 FS-07 DB-03 UX-01',
    'trash reconcile backup-export metadata fts-query vault-switch ipc store keyboard',
    trash + '|DB-03'),
  scan: scope('FS-03 FS-04 FS-06 FS-07 FS-08 FS-09',
    'reconcile path import trash thumbs media-probe vault-switch vaults store',
    scan + '|FS-0[78]'),
  backup: scope('FS-02 FS-06 FS-07 FS-08 DB-01 DB-02 DB-03',
    'video-proxy admission preflight migration migration-crash export-contract portable-copy backup-export catalog fts-query path vault-switch vaults trash import store',
    backup + '|FS-0[78]'),
  catalog: scope('B1 D1 ART-01 P03 DB-01 DB-02 DB-03 FS-06 FS-08 WEB-02',
    'admission preflight migration migration-crash export-contract portable-copy catalog discovery color-index phash mih similar merge exact tag-assignment ipc data-port palette metadata fts-query smart-folders tag-groups query-model advanced advanced-query import trash reconcile backup-export vault-switch vaults store',
    backup + '|B1|D1|T1|J3|ART-01|H1|H2|J2|K1|FTS5|F/T/R|folder dialog|WEB-0[12]|FS-08'),
  ui: scope('B1 D1 T2 UX-01 MED-01 MED-02 FS-05 FS-07 WEB-02',
    'keyboard tag-assignment masonry discovery view-history comparison compact-viewer viewer useGif store advanced query-model data-port search-history smart-folders tag-groups paste drag-grants card-drag folder-drag external-drop ipc metadata duplicate-compare theme-color preferences dynamic-icon i18n',
    [web, media, trash, 'T2|UX-01|B1|D1|T1|J3|J2|K1|TREE-01|F/T/R|FTS5|folder dialog|colliding files|refresh beyond|Diagnostics|recovery screen|FS-07'].join('|')),
  tooling: { ids: [], tests: [], grep: '' },
}
// An empty filter in core means all tests. Tooling is handled separately by the runner.
scopes.core = { ids: [...new Set(Object.values(scopes).flatMap(s => s.ids))].sort(), tests: [], grep: '' }

// Match production modules and their co-located *.test.ts files identically.
// Shared contracts, build inputs and unknown files fall back to full coverage.
export function scopesFor(path) {
  if (/^app\/(?:tests\/portable\.spec\.ts|apps\/desktop\/src\/main\/portable(?:\.test)?\.ts)$/.test(path)) return ['portable']
  if (path === 'app/tests/system.spec.ts' ||
      /^app\/apps\/desktop\/src\/(?:(?:main|preload|renderer)\/)?(?:system-launch|system-labels|system-tray|standalone|standalone-types|view-file)\./.test(path)) return ['system']
  if (path === 'app/fixtures/metadata-export.schema.json' ||
      path === 'app/fixtures/metadata-export.example.json') return ['backup','catalog']
  if (path === 'app/tests/similar.spec.ts') return ['media', 'catalog', 'ui']
  if (path === 'app/tests/t2.spec.ts') return ['ui']
  if (path === 'app/tests/tree.spec.ts') return ['import','ui']
  if (/^app\/tests\/(bulk|b1|d1)\.spec\.ts$/.test(path)) return ['catalog','ui']
  if (path === 'app/tests/eyedropper.spec.ts' || path === 'app/tests/g2.spec.ts') return ['media', 'ui']
  if (path === 'app/tests/med01.spec.ts') return ['media']
  if (path === 'app/tests/helpers/upgrade-vault.ts') return ['backup', 'catalog']
  if (path === 'app/tests/helpers/chrome.ts' || path === 'app/tests/helpers/site-fixture.ts' ||
      path === 'app/tests/helpers/media-fixture.ts') return ['bridge']
  if (path.startsWith('app/tests/helpers/')) return ['bridge', 'media']
  if (path.startsWith('design/')) return ['ui']
  if (path.startsWith('app/extension/') || path === 'app/tests/clipper.spec.ts') return ['bridge']
  if (path === 'app/tests/media.spec.ts' || path === 'app/scripts/fixtures-media.mjs') return ['media']
  if (path === 'app/tests/recycle.spec.ts') return ['trash']
  if (/^app\/tests\/(native-drop\.ts|drop-target\.cs)$/.test(path)) return ['ui', 'media']
  if (/^app\/scripts\/(changes|scopes|verify|issues|issues\.test|tooling\.test)\.mjs$/.test(path)) return ['tooling']

  const file = path.replace(/\.test\.ts$/, '.ts')
  if (file.startsWith('app/apps/desktop/src/renderer/')) {
    if (file.endsWith('/ExactMerge.tsx')) return ['import', 'catalog', 'ui']
    if (file.endsWith('/useVideoProxy.ts')) return ['media', 'ui']
    if (/\/(CaptureDialog\.tsx|MediaImport\.tsx?|capture\.css|duplicate-compare\.ts)$/.test(file)) return ['bridge', 'import', 'ui']
    if (/\/ImportHistoryView\.tsx$/.test(file)) return ['import', 'ui']
    if (/\/external-drop\.ts$/.test(file)) return ['import', 'ui']
    if (/\/DiagnosticsPanel\.tsx$/.test(file)) return ['scan', 'trash', 'backup', 'ui']
    if (/\/(viewer|compare|comparison|video-step|VideoTools|useGif|useViewer|useDragOut|lightbox)\./i.test(file)) return ['media', 'ui']
    return ['ui']
  }
  if (file.startsWith('app/apps/desktop/src/main/')) {
    if (/\/media-(tool|tool\.cleanup|source|download|network)\.ts$/.test(file)) return ['bridge']
    if (/\/(bridge|bridge\.chrome|bridge\.w[12]|bridge\.w[34]\.chrome|bridge\.cancel|clipping|download)\.ts$/.test(file)) return ['bridge']
    if (file.endsWith('/tag-assignment.ts')) return ['catalog', 'ui']
    if (file.endsWith('/compact-viewer.ts')) return ['media', 'ui']
    if (file.endsWith('/preferences.ts') || file.endsWith('/dynamic-icon.ts')) return ['ui']
    if (file.endsWith('/search-history.ts') || file.endsWith('/view-history.ts')) return ['ui', 'catalog']
    if (file.endsWith('/paste.ts')) return ['bridge', 'import']
    if (/\/(media|thumb-grants|drag-grants)\.ts$/.test(file)) return ['media']
    if (file.endsWith('/vaults.ts')) return ['backup', 'scan']
  }
  if (file.startsWith('app/packages/storage/src/')) {
    if (file.endsWith('/media-slots.ts')) return ['bridge','media']
    if (/\/(catalog-image|admission|preflight|migration|migration-crash|migration-crash-worker|portable-copy|export-contract)\.ts$/.test(file)) return ['catalog','backup']
    if (/\/(phash[^/]*|mih(?:\.art01)?|similar)\.ts$/.test(file)) return ['media', 'catalog']
    if (file.endsWith('/exact.ts')) return ['import', 'catalog', 'ui']
    if (/\/(video-cover|video-proxy|video-encoder)\.ts$/.test(file)) return ['media', 'ui', 'backup']
    if (file.endsWith('/merge.ts')) return ['catalog', 'ui']
    if (file.endsWith('/tree.ts')) return ['import']
    if (file.endsWith('/med01-fixtures.ts')) return ['media']
    if (/\/(import|import-crash-worker|history)\.ts$/.test(file)) return ['import']
    if (/\/(display-p3|pixel|palette|palette-sample|thumbs|background|background-races|media-probe)\.ts$/.test(file)) return ['media']
    if (/\/(trash|undo)\.ts$/.test(file)) return ['trash']
    if (file.endsWith('/reconcile.ts')) return ['scan']
    if (/\/(backup|export|backup-export|diagnostics)\.ts$/.test(file)) return ['backup']
    if (/\/(discovery|advanced-query|color-index|catalog|metadata|fts|query|fts-query|smart-folders|tag-groups)\.ts$/.test(file)) return ['catalog']
    if (file.endsWith('/vault-switch.ts')) return ['backup', 'scan']
  }
  return ['core']
}
