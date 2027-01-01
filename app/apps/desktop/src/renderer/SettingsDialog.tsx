import { useEffect, useRef, useState } from 'react'
import {
  ACCENT_PRESETS,
  SHORTCUT_ACTIONS,
  SUPPORTED_LOCALES,
  applyShortcutOverride,
  comboFromKeyboardEvent,
  deriveAccentText,
  findShortcutConflict,
  formatOklch,
  formatShortcutCombo,
  hexToOklch,
  isBareModifierCode,
  oklchToSrgb,
  parseAccentInput,
  resolveShortcut,
  themeDefaults,
  type AppLocale,
  type AppTheme,
  type BridgeAction,
  type BridgeState,
  type MediaToolState,
  type ShortcutActionDef,
  type ShortcutActionId,
  type ViewHistoryAction,
  type ViewHistoryStatus,
  type ViewerDefaultBg,
} from '@photo-crow/shared-types'
import { CrowIcon } from './CrowIcon'
import { ModalFrame } from './Dialogs'
import type { MessageKey } from './i18n'
import { useI18n, usePreferencesStore } from './preferences-store'
import { useAppStore } from './store'
import './settings.css'

export type SettingsTab = 'general' | 'appearance' | 'shortcuts' | 'viewer' | 'clipper'

const TAB_ORDER: readonly SettingsTab[] = ['general', 'appearance', 'shortcuts', 'viewer', 'clipper']

export function SettingsDialog({
  initialTab = 'general',
  sessionId,
  readOnly,
  onBridgeState,
  onClose,
}: {
  initialTab?: SettingsTab
  sessionId: string
  readOnly: boolean
  onBridgeState?: (state: BridgeState) => void
  onClose: () => void
}) {
  const { locale, t } = useI18n()
  const prefs = usePreferencesStore(s => s.preferences)
  const updatePreferences = usePreferencesStore(s => s.updatePreferences)
  const resetPreferences = usePreferencesStore(s => s.resetPreferences)
  const saving = usePreferencesStore(s => s.saving)
  const [saveFailed, setSaveFailed] = useState(false)
  const saveGeneral = (pending: Promise<unknown>) => {
    setSaveFailed(false)
    void pending.catch(() => setSaveFailed(true))
  }
  const [tab, setTab] = useState<SettingsTab>(initialTab)
  const [recordingShortcut, setRecordingShortcut] = useState(false)
  const tabRefs = useRef(new Map<SettingsTab, HTMLButtonElement | null>())

  const switchTab = (next: SettingsTab) => {
    setRecordingShortcut(false)
    setTab(next)
  }

  const tabLabel = (id: SettingsTab): string => {
    switch (id) {
      case 'general': return t('settings.tab.general')
      case 'appearance': return t('settings.tab.appearance')
      case 'shortcuts': return t('settings.tab.shortcuts')
      case 'viewer': return t('settings.tab.viewer')
      case 'clipper': return t('settings.tab.clipper')
    }
  }

  const handleTabKeyDown = (e: React.KeyboardEvent, current: SettingsTab) => {
    const idx = TAB_ORDER.indexOf(current)
    let next: SettingsTab | undefined
    if (e.key === 'ArrowRight') next = TAB_ORDER[(idx + 1) % TAB_ORDER.length]
    else if (e.key === 'ArrowLeft') next = TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length]
    else if (e.key === 'Home') next = TAB_ORDER[0]
    else if (e.key === 'End') next = TAB_ORDER[TAB_ORDER.length - 1]
    if (!next) return
    e.preventDefault()
    switchTab(next)
    tabRefs.current.get(next)?.focus()
  }

  return (
    <ModalFrame
      title={t('settings.title')}
      titleId="settings-title"
      testId="settings-modal"
      wide
      preventCancel={recordingShortcut}
      onClose={onClose}
    >
      <div className="settings-shell">
        <div
          className="settings-tablist"
          role="tablist"
          aria-label={t('settings.tabsLabel')}
        >
          {TAB_ORDER.map(id => {
            const selected = tab === id
            return (
              <button
                key={id}
                ref={el => {
                  if (el) tabRefs.current.set(id, el)
                  else tabRefs.current.delete(id)
                }}
                type="button"
                role="tab"
                id={`settings-tab-${id}`}
                data-testid={`settings-tab-${id}`}
                className="settings-tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onKeyDown={e => handleTabKeyDown(e, id)}
                onClick={() => switchTab(id)}
              >
                {tabLabel(id)}
              </button>
            )
          })}
        </div>

        <div
          className="settings-panel"
          role="tabpanel"
          aria-labelledby={`settings-tab-${tab}`}
          data-testid={`settings-panel-${tab}`}
        >
          {tab === 'general' && (
            <div className="settings-sections">
              <section className="settings-section">
                <h2 className="settings-heading">{t('settings.general.languageTitle')}</h2>
                <p className="settings-desc">{t('settings.general.languageDesc')}</p>
                <div className="settings-choice-row" role="group" aria-label={t('settings.general.languageTitle')}>
                  {SUPPORTED_LOCALES.map(language => (
                    <button
                      key={language}
                      type="button"
                      lang={language}
                      className={`settings-choice-btn${locale === language ? ' is-selected' : ''}`}
                      data-testid={`lang-${language}`}
                      aria-pressed={locale === language}
                      onClick={() => saveGeneral(updatePreferences({ locale: language }))}
                    >
                      <strong>{t(`settings.general.${language}`)}</strong>
                    </button>
                  ))}
                </div>
                <p className="settings-note">{t('settings.general.futureLocales')}</p>
              </section>

              <section className="settings-section">
                <h2 className="settings-heading">{t('settings.general.importModeTitle')}</h2>
                <p className="settings-desc">{t('settings.general.importModeDesc')}</p>
                <div className="settings-choice-row" role="group" aria-label={t('settings.general.importModeTitle')}>
                  <button
                    type="button"
                    className={`settings-choice-btn${prefs.importMode === 'copy' ? ' is-selected' : ''}`}
                    data-testid="import-mode-copy"
                    aria-pressed={prefs.importMode === 'copy'}
                    disabled={saving}
                    onClick={() => saveGeneral(updatePreferences({ importMode: 'copy' }))}
                  >
                    <strong>{t('settings.general.importModeCopy')}</strong>
                  </button>
                  <button
                    type="button"
                    className={`settings-choice-btn${prefs.importMode === 'move' ? ' is-selected' : ''}`}
                    data-testid="import-mode-move"
                    aria-pressed={prefs.importMode === 'move'}
                    disabled={saving}
                    onClick={() => saveGeneral(updatePreferences({ importMode: 'move' }))}
                  >
                    <strong>{t('settings.general.importModeMove')}</strong>
                  </button>
                </div>
                <p className="settings-note">{t('settings.general.importModeHint')}</p>
              </section>

              <LibraryList readOnly={readOnly} />

              <section className="settings-section">
                <h2 className="settings-heading">{t('header.toolbar')}</h2>
                <div className="toolbar-options">
                  {([
                    ['showImportFiles', 'header.importFiles'],
                    ['showImportFolder', 'header.importFolder'],
                    ['showImportUrl', 'header.importUrl'],
                    ['showImportEagle', 'header.importEagle'],
                    ['showReconcile', 'header.reconcile'],
                    ['showDiagnostics', 'header.diagnostics'],
                    ['showExportJson', 'header.exportJson'],
                    ['showCommands', 'header.commands'],
                    ['showRegenThumbs', 'header.regenThumbs'],
                  ] as const).map(([field, label]) => (
                    <label key={field} className="settings-toggle-row">
                      <input type="checkbox" checked={prefs[field]} disabled={saving} data-testid={field}
                        onChange={e => saveGeneral(updatePreferences({ [field]: e.target.checked }))} />
                      {t(label)}
                    </label>
                  ))}
                </div>
              </section>

              <section className="settings-section">
                <h2 className="settings-heading">{t('settings.general.trayTitle')}</h2>
                <label className="settings-toggle-row">
                  <input
                    type="checkbox"
                    data-testid="pref-close-to-tray"
                    checked={prefs.closeToTray}
                    disabled={saving}
                    onChange={e => saveGeneral(updatePreferences({ closeToTray: e.target.checked }))}
                  />
                  <span>{t('settings.general.closeToTray')}</span>
                </label>
                {navigator.userAgent.includes('Windows') && (
                  <label className="settings-toggle-row">
                    <input
                      type="checkbox"
                      data-testid="pref-launch-at-login"
                      checked={prefs.launchAtLogin}
                      disabled={saving || __PHOTO_CROW_PORTABLE__}
                      onChange={e => saveGeneral(updatePreferences({ launchAtLogin: e.target.checked }))}
                    />
                    <span>{t(__PHOTO_CROW_PORTABLE__ ? 'settings.general.portableLogin' : 'settings.general.launchAtLogin')}</span>
                  </label>
                )}
                <p className="settings-note">{t('settings.general.trayHint')}</p>
              </section>

              {saveFailed && <p role="alert" className="status-err">{t('settings.general.saveFailed')}</p>}

              <section className="settings-section">
                <h2 className="settings-heading">{t('settings.general.resetTitle')}</h2>
                <p className="settings-desc">{t('settings.general.resetDesc')}</p>
                <div className="settings-actions">
                  <button
                    type="button"
                    className="btn"
                    data-testid="btn-reset-preferences"
                    disabled={saving}
                    onClick={() => saveGeneral(resetPreferences())}
                  >
                    {t('settings.general.resetBtn')}
                  </button>
                </div>
              </section>

              <AboutSection />
            </div>
          )}

          {tab === 'appearance' && (
            <AppearancePanel
              locale={locale}
              theme={prefs.theme}
              accentHex={prefs.accentHex}
              onThemeChange={theme => void updatePreferences({ theme })}
              onAccentChange={accentHex => updatePreferences({ accentHex })}
            />
          )}

          {tab === 'shortcuts' && <ShortcutsPanel onRecordingChange={setRecordingShortcut} />}

          {tab === 'viewer' && (
            <>
            <section className="settings-section">
              <label className="settings-toggle-row">
                <input type="checkbox" data-testid="whole-card-drag" checked={prefs.wholeCardDrag}
                  onChange={e => void updatePreferences({ wholeCardDrag: e.target.checked })} />
                {t('ux.whole')}
              </label>
              <p className="settings-note">{t('ux.dragHint')}</p>
            </section>
            <ViewerAndHistoryPanel
              sessionId={sessionId}
              readOnly={readOnly}
              viewerDefaultBg={prefs.viewerDefaultBg}
              hoverPreview={prefs.hoverPreview}
              mouseBackClosesViewer={prefs.mouseBackClosesViewer}
              mouseSideNavFolders={prefs.mouseSideNavFolders}
              mouseForwardReopensViewer={prefs.mouseForwardReopensViewer}
              onPatch={patch => void updatePreferences(patch)}
            />
            </>
          )}

          {tab === 'clipper' && <ClipperPanel readOnly={readOnly} onBridgeState={onBridgeState} />}
        </div>
      </div>
    </ModalFrame>
  )
}

function AboutSection() {
  const { t } = useI18n()
  const links: { testId: string; url: string; labelKey: MessageKey; display: string }[] = [
    {
      testId: 'about-link-github',
      url: 'https://github.com/SanR808/photo-crow',
      labelKey: 'settings.about.github',
      display: 'github.com/SanR808/photo-crow',
    },
    {
      testId: 'about-link-issues',
      url: 'https://github.com/SanR808/photo-crow/issues',
      labelKey: 'settings.about.issues',
      display: 'github.com/SanR808/photo-crow/issues',
    },
    {
      testId: 'about-link-support',
      url: 'https://sanr808.itch.io',
      labelKey: 'settings.about.support',
      display: 'sanr808.itch.io',
    },
  ]
  return (
    <section className="settings-section settings-about" data-testid="settings-about">
      <h2 className="settings-heading">{t('settings.about.title')}</h2>
      <div className="about-head">
        <CrowIcon size={24} className="about-icon" />
        <div className="about-title-block">
          <strong className="about-app-name">Photo Crow v1.0.1</strong>
          <span className="about-meta-line">{t('settings.about.meta')}</span>
        </div>
      </div>
      <p className="settings-desc">{t('settings.about.desc')}</p>
      <div className="about-links" role="group" aria-label={t('settings.about.title')}>
        {links.map(link => (
          <button
            key={link.testId}
            type="button"
            className="about-link-btn"
            data-testid={link.testId}
            data-url={link.url}
            onClick={() => void window.photoCrow.openExternalLink(link.url).catch(() => {})}
          >
            <span className="about-link-text">
              <span className="about-link-label">{t(link.labelKey)}</span>
              <span className="about-link-url">{link.display}</span>
            </span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              <polyline points="15 3 21 3 21 9" />
              <line x1="10" y1="14" x2="21" y2="3" />
            </svg>
          </button>
        ))}
      </div>
    </section>
  )
}

function LibraryList({ readOnly }: { readOnly: boolean }) {
  const { t } = useI18n()
  const vaults = useAppStore(s => s.vaults)
  const loadVaults = useAppStore(s => s.loadVaults)
  const removeVault = useAppStore(s => s.removeVaultFromList)
  const [busy, setBusy] = useState(false)

  useEffect(() => { void loadVaults() }, [loadVaults])

  return (
    <section className="settings-section">
      <h2 className="settings-heading">{t('settings.general.libraries')}</h2>
      {vaults.map(vault => (
        <div key={vault.id} className="settings-library" data-testid="vault-entry">
          <span>{vault.name}{!vault.exists && t('header.vaultMissing')}</span>
          {vault.isActive ? (
            <span className="settings-note">{t('header.activeVault')}</span>
          ) : (
            <button
              type="button"
              className="btn-mini"
              data-testid="vault-remove"
              aria-label={t('settings.general.removeLibrary') + ' ' + vault.name}
              disabled={readOnly || busy || vaults.length < 2}
              onClick={() => {
                setBusy(true)
                void removeVault(vault.id).finally(() => setBusy(false))
              }}
            >
              {t('settings.general.removeLibrary')}
            </button>
          )}
        </div>
      ))}
      {vaults.length > 1 && <p className="settings-note">{t('settings.general.keepFiles')}</p>}
    </section>
  )
}

function ThemeColors() {
  const { t } = useI18n()
  const { theme, canvasHex, panelHex } = usePreferencesStore(s => s.preferences)
  const save = usePreferencesStore(s => s.updatePreferences)
  const saving = usePreferencesStore(s => s.saving)
  const defaults = themeDefaults(theme)
  const [resetCount, setResetCount] = useState(0)
  const [failed, setFailed] = useState(false)

  async function reset() {
    setFailed(false)
    try {
      await save({ canvasHex: null, panelHex: null })
      setResetCount(n => n + 1)
    } catch {
      setFailed(true)
    }
  }

  return (
    <section className="settings-section">
      <div className="theme-colors-heading">
        <h2 className="settings-heading">{t('settings.appearance.colorsTitle')}</h2>
        <button type="button" className="btn" data-testid="reset-theme-colors"
          disabled={saving} onClick={() => void reset()}>{t('settings.appearance.resetColors')}</button>
      </div>
      <p className="settings-desc">{t('settings.appearance.colorsDesc')}</p>
      {failed && <p role="alert" className="status-err">{t('settings.general.saveFailed')}</p>}
      <div className="theme-color-fields" key={resetCount}>
        <ThemeColorField id="canvas" value={canvasHex ?? defaults.canvas} />
        <ThemeColorField id="panel" value={panelHex ?? defaults.panel} />
      </div>
    </section>
  )
}

function ThemeColorField({ id, value }: { id: 'canvas' | 'panel'; value: string }) {
  const { t } = useI18n()
  const label = t(`settings.appearance.${id}`)
  const picker = label + ' · ' + t('settings.appearance.nativePicker')
  const save = usePreferencesStore(s => s.updatePreferences)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [clipped, setClipped] = useState(false)

  async function apply(input: string) {
    const parsed = parseAccentInput(input)
    setClipped(false)
    if (!parsed.ok) {
      setError(parsed.reason === 'EMPTY' ? t('settings.appearance.errEmpty')
        : parsed.reason === 'OUT_OF_RANGE' ? t('settings.appearance.errRange') : t('settings.appearance.errFormat'))
      return
    }
    setError('')
    setDraft(null)
    try {
      await save(id === 'canvas' ? { canvasHex: parsed.hex } : { panelHex: parsed.hex })
      setClipped(parsed.clipped)
    } catch {
      setDraft(input)
      setError(t('settings.general.saveFailed'))
    }
  }

  return (
    <form className="accent-input-row" aria-label={label}
      onSubmit={e => { e.preventDefault(); void apply(draft ?? value) }}>
      <label className="accent-input-wrap">
        <span className="settings-field-label">{label}</span>
        <input type="text" className="modal-input accent-text-input" data-testid={id + '-input'}
          aria-invalid={Boolean(error)} aria-describedby={error ? id + '-error' : undefined}
          placeholder={t('settings.appearance.inputPlaceholder')} maxLength={80} value={draft ?? value}
          onChange={e => {
            setDraft(e.target.value)
            setError('')
            setClipped(false)
          }} />
      </label>
      <input type="color" className="accent-native-picker" data-testid={id + '-native-picker'}
        aria-label={picker} title={picker} value={value} onChange={e => void apply(e.target.value)} />
      <button type="submit" className="btn" data-testid={id + '-apply'}>{t('settings.appearance.apply')}</button>
      {error && <p id={id + '-error'} role="alert" className="status-err settings-feedback"
        data-testid={id + '-error'}>{error}</p>}
      {clipped && <p role="status" className="status-warn settings-feedback">{t('settings.appearance.gamutNote')}</p>}
    </form>
  )
}

function AppearancePanel({
  locale,
  theme,
  accentHex,
  onThemeChange,
  onAccentChange,
}: {
  locale: AppLocale
  theme: AppTheme
  accentHex: string
  onThemeChange: (theme: AppTheme) => void
  onAccentChange: (hex: string) => Promise<unknown>
}) {
  const { t } = useI18n()
  const saved = usePreferencesStore(s => s.preferences.savedAccents)
  const cardBorder = usePreferencesStore(s => s.preferences.cardBorder)
  const saving = usePreferencesStore(s => s.saving)
  const save = usePreferencesStore(s => s.updatePreferences)
  const [draft, setDraft] = useState(accentHex)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [gamutClipped, setGamutClipped] = useState(false)
  const [oklch, setOklch] = useState(() => hexToOklch(accentHex))
  const accentTextHex = deriveAccentText(accentHex, theme)
  const accentTextAdjusted = accentTextHex.toUpperCase() !== accentHex.toUpperCase()

  useEffect(() => {
    setDraft(accentHex)
    setOklch(hexToOklch(accentHex))
  }, [accentHex])

  const commitHex = async (hex: string, clipped = false) => {
    setError('')
    setGamutClipped(clipped)
    const nextOklch = hexToOklch(hex)
    setOklch(nextOklch)
    await onAccentChange(hex)
    setStatus(t('settings.appearance.applied', { hex, oklch: formatOklch(nextOklch) }))
  }

  const applyDraft = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const parsed = parseAccentInput(draft)
    if (!parsed.ok) {
      setStatus('')
      setGamutClipped(false)
      setError(
        parsed.reason === 'EMPTY'
          ? t('settings.appearance.errEmpty')
          : parsed.reason === 'OUT_OF_RANGE'
            ? t('settings.appearance.errRange')
            : t('settings.appearance.errFormat'),
      )
      return
    }
    setError('')
    setGamutClipped(parsed.clipped)
    setOklch(parsed.oklch)
    await onAccentChange(parsed.hex)
    setStatus(t('settings.appearance.applied', { hex: parsed.hex, oklch: formatOklch(parsed.oklch) }))
  }

  const handleSlider = (field: 'l' | 'c' | 'h', value: number) => {
    const next = { ...oklch, [field]: value }
    setOklch(next)
    const srgb = oklchToSrgb(next.l, next.c, next.h)
    setDraft(formatOklch(next))
    setError('')
    setGamutClipped(srgb.clipped)
    void onAccentChange(srgb.hex)
  }

  return (
    <div className="settings-sections">
      <section className="settings-section">
        <h2 className="settings-heading">{t('settings.appearance.themeTitle')}</h2>
        <p className="settings-desc">{t('settings.appearance.themeDesc')}</p>
        <div className="settings-theme-grid" role="group" aria-label={t('settings.appearance.themeTitle')}>
          {([
            ['dark', t('settings.appearance.dark'), t('settings.appearance.darkDesc')],
            ['light', t('settings.appearance.light'), t('settings.appearance.lightDesc')],
            ['oled', t('settings.appearance.oled'), t('settings.appearance.oledDesc')],
          ] as const).map(([id, label, description]) => (
            <button
              key={id}
              type="button"
              className={`settings-theme-card${theme === id ? ' is-selected' : ''}`}
              data-testid={`theme-${id}`}
              aria-pressed={theme === id}
              onClick={() => onThemeChange(id)}
            >
              <span className={`theme-swatch theme-swatch-${id}`} aria-hidden="true" />
              <span className="theme-card-text">
                <strong>{label}</strong>
                <span>{description}</span>
              </span>
            </button>
          ))}
        </div>
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            data-testid="pref-card-border"
            checked={cardBorder}
            disabled={saving}
            onChange={e => void save({ cardBorder: e.target.checked })}
          />
          <span>{t('settings.appearance.cardBorder')}</span>
        </label>
        <p className="settings-note">{t('settings.appearance.cardBorderHint')}</p>
      </section>

      <ThemeColors />

      <section className="settings-section">
        <h2 className="settings-heading">{t('settings.appearance.accentTitle')}</h2>
        <p className="settings-desc">{t('settings.appearance.accentDesc')}</p>

        <div className="accent-presets" role="group" aria-label={t('settings.appearance.presets')}>
          {ACCENT_PRESETS.map(preset => {
            const label = preset.labels[locale]
            const active = accentHex.toUpperCase() === preset.hex.toUpperCase()
            return (
              <button
                key={preset.id}
                type="button"
                className={`accent-preset-btn${active ? ' is-selected' : ''}`}
                data-testid={`accent-preset-${preset.id}`}
                aria-pressed={active}
                title={`${label} (${preset.hex})`}
                onClick={() => {
                  setDraft(preset.hex)
                  void commitHex(preset.hex, false)
                }}
              >
                <span className="accent-dot" style={{ backgroundColor: preset.hex }} aria-hidden="true" />
                <span>{label}</span>
              </button>
            )
          })}
          {saved.map(hex => <span key={hex} className="saved-accent">
            <button type="button" className="accent-preset-btn" aria-pressed={hex === accentHex}
              onClick={() => void commitHex(hex, false)}>
              <span className="accent-dot" style={{ backgroundColor: hex }} />{hex}
            </button>
            <button type="button" className="btn-mini" aria-label={t('ux.remove') + ' ' + hex}
              onClick={() => void save({ savedAccents: saved.filter(c => c !== hex) })}>×</button>
          </span>)}
          <button type="button" className="btn" data-testid="save-accent"
            disabled={saved.includes(accentHex) || saved.length >= 32}
            onClick={() => void save({ savedAccents: [...saved, accentHex] })}>{t('ux.save')}</button>
        </div>

        <form className="accent-input-row" onSubmit={e => void applyDraft(e)}>
          <label className="accent-input-wrap">
            <span className="settings-field-label">{t('settings.appearance.inputLabel')}</span>
            <input
              type="text"
              className="modal-input accent-text-input"
              data-testid="accent-input"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'accent-error-msg' : undefined}
              placeholder={t('settings.appearance.inputPlaceholder')}
              value={draft}
              maxLength={80}
              onChange={e => {
                setDraft(e.target.value)
                setError('')
                setStatus('')
              }}
            />
          </label>
          <input
            type="color"
            className="accent-native-picker"
            data-testid="accent-native-picker"
            aria-label={t('settings.appearance.nativePicker')}
            title={t('settings.appearance.nativePicker')}
            value={accentHex}
            onChange={e => {
              const hex = e.target.value.toUpperCase()
              setDraft(hex)
              void commitHex(hex, false)
            }}
          />
          <button type="submit" className="btn btn-primary" data-testid="accent-apply">
            {t('settings.appearance.apply')}
          </button>
        </form>

        {error && (
          <p id="accent-error-msg" role="alert" className="status-err settings-feedback" data-testid="accent-error">
            {error}
          </p>
        )}
        {gamutClipped && !error && (
          <p role="status" className="status-warn settings-feedback" data-testid="accent-gamut-note">
            {t('settings.appearance.gamutNote')}
          </p>
        )}
        {status && !error && (
          <p role="status" className="status-ok settings-feedback" data-testid="accent-status">
            {status}
          </p>
        )}
        {accentTextAdjusted && !error && (
          <p role="status" className="settings-note settings-feedback" data-testid="accent-contrast-note">
            {t('settings.appearance.contrastNote', { hex: accentTextHex })}
          </p>
        )}

        <div className="oklch-sliders">
          <label className="oklch-slider-row">
            <span>{t('settings.appearance.lightness')}</span>
            <input
              type="range"
              min={0.25}
              max={0.92}
              step={0.01}
              value={Math.max(0.25, Math.min(0.92, oklch.l))}
              onChange={e => handleSlider('l', Number(e.target.value))}
            />
            <span className="oklch-value">{Math.round(oklch.l * 100)}%</span>
          </label>
          <label className="oklch-slider-row">
            <span>{t('settings.appearance.chroma')}</span>
            <input
              type="range"
              min={0}
              max={0.32}
              step={0.005}
              value={Math.max(0, Math.min(0.32, oklch.c))}
              onChange={e => handleSlider('c', Number(e.target.value))}
            />
            <span className="oklch-value">{oklch.c.toFixed(3)}</span>
          </label>
          <label className="oklch-slider-row">
            <span>{t('settings.appearance.hue')}</span>
            <input
              type="range"
              min={0}
              max={360}
              step={1}
              value={Math.round(oklch.h)}
              onChange={e => handleSlider('h', Number(e.target.value))}
            />
            <span className="oklch-value">{Math.round(oklch.h)}°</span>
          </label>
        </div>

        <div className="icon-preview-strip" data-testid="settings-icon-preview">
          <div className="icon-preview-head">
            <span className="settings-field-label">{t('settings.appearance.iconPreview')}</span>
          </div>
          <div className="icon-preview-items">
            <div className="icon-preview-item">
              <CrowIcon size={24} accentHex={accentHex} />
              <span>{t('settings.appearance.iconSmallNote')}</span>
            </div>
            <div className="icon-preview-item">
              <CrowIcon size={56} accentHex={accentHex} />
              <span>{t('settings.appearance.iconFullNote')}</span>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}

function ShortcutsPanel({ onRecordingChange }: { onRecordingChange?: (recording: boolean) => void }) {
  const { t } = useI18n()
  const customShortcuts = usePreferencesStore(s => s.preferences.customShortcuts)
  const updatePreferences = usePreferencesStore(s => s.updatePreferences)
  const saving = usePreferencesStore(s => s.saving)
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{
    actionId: ShortcutActionId
    combo: string
    other: ShortcutActionDef
  } | null>(null)

  const spaceLabel = t('shell.command.space')
  const customCount = Object.keys(customShortcuts).length

  useEffect(() => {
    onRecordingChange?.(recordingId !== null)
    return () => {
      onRecordingChange?.(false)
    }
  }, [recordingId, onRecordingChange])

  useEffect(() => {
    if (!recordingId) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.repeat) return
      if (e.code === 'Escape') {
        setRecordingId(null)
        return
      }
      if (isBareModifierCode(e.code)) return
      const combo = comboFromKeyboardEvent(e)
      if (!combo) {
        setConflict(null)
        setError(t('settings.shortcuts.forbidden'))
        setRecordingId(null)
        return
      }
      const latest = usePreferencesStore.getState().preferences.customShortcuts
      const other = findShortcutConflict(recordingId, combo, latest)
      if (other) {
        setError(null)
        setConflict({ actionId: recordingId, combo, other })
        setRecordingId(null)
        return
      }
      setError(null)
      setConflict(null)
      setRecordingId(null)
      const next = applyShortcutOverride(recordingId, combo, latest, false)
      void updatePreferences({ customShortcuts: next }).catch(() => {
        setError(t('settings.general.saveFailed'))
      })
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recordingId, t, updatePreferences])

  const resetOne = (id: ShortcutActionId) => {
    const def = SHORTCUT_ACTIONS.find(a => a.id === id)
    if (!def) return
    setError(null)
    setConflict(null)
    setRecordingId(null)
    const next = { ...customShortcuts }
    delete next[id]
    void updatePreferences({ customShortcuts: next }).catch(() => {
      setError(t('settings.general.saveFailed'))
    })
  }

  const resetAll = () => {
    setError(null)
    setConflict(null)
    setRecordingId(null)
    void updatePreferences({ customShortcuts: {} }).catch(() => {
      setError(t('settings.general.saveFailed'))
    })
  }

  const confirmReassign = () => {
    if (!conflict) return
    const latest = usePreferencesStore.getState().preferences.customShortcuts
    const next = applyShortcutOverride(conflict.actionId, conflict.combo, latest, true)
    setConflict(null)
    setError(null)
    void updatePreferences({ customShortcuts: next }).catch(() => {
      setError(t('settings.general.saveFailed'))
    })
  }

  const groups: Array<{
    key: 'grid' | 'nav' | 'viewer'
    title: string
    systemRows: Array<[string, string]>
  }> = [
    {
      key: 'grid',
      title: t('settings.shortcuts.gridTitle'),
      systemRows: [
        ['Ctrl+A', t('settings.shortcuts.selectAll')],
        ['Enter', t('settings.shortcuts.openViewer')],
        ['Esc', t('settings.shortcuts.clearSel')],
        ['1–5 / 0', t('settings.shortcuts.rating')],
        ['Ctrl+Z / Ctrl+Shift+Z', t('settings.shortcuts.undoRedo')],
        ['Ctrl+V', t('settings.shortcuts.paste')],
      ],
    },
    {
      key: 'nav',
      title: t('settings.shortcuts.navTitle'),
      systemRows: [
        ['Alt+← / Alt+→', t('settings.shortcuts.history')],
      ],
    },
    {
      key: 'viewer',
      title: t('settings.shortcuts.viewerTitle'),
      systemRows: [],
    },
  ]

  return (
    <div className="settings-sections">
      <div className="shortcuts-toolbar">
        <p className="settings-desc">{t('settings.shortcuts.editHint')}</p>
        <button
          type="button"
          className="btn"
          data-testid="shortcuts-reset-all"
          disabled={saving || customCount === 0}
          onClick={resetAll}
        >
          {t('settings.shortcuts.resetAll')}
        </button>
      </div>

      {error && (
        <p role="alert" className="status-err settings-feedback" data-testid="shortcut-error">
          {error}
        </p>
      )}

      {conflict && (
        <div role="alert" className="shortcut-conflict-box" data-testid="shortcut-conflict">
          <span>
            {t('settings.shortcuts.conflictMsg', {
              combo: formatShortcutCombo(conflict.combo, spaceLabel),
              action: t(conflict.other.labelKey as MessageKey),
            })}
          </span>
          <div className="shortcut-conflict-actions">
            <button
              type="button"
              className="btn btn-primary"
              data-testid="shortcut-conflict-reassign"
              onClick={confirmReassign}
            >
              {t('settings.shortcuts.reassign')}
            </button>
            <button
              type="button"
              className="btn"
              data-testid="shortcut-conflict-cancel"
              onClick={() => setConflict(null)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      {groups.map(group => {
        const actions = SHORTCUT_ACTIONS.filter(def => def.group === group.key)
        return (
          <section key={group.key} className="settings-section">
            <h2 className="settings-heading">{group.title}</h2>
            <dl className="shortcut-list">
              {actions.map(def => {
                const activeCombo = resolveShortcut(def.id, customShortcuts)
                const isCustom = activeCombo !== def.defaultCombo
                const isRecording = recordingId === def.id
                const display = isRecording
                  ? t('settings.shortcuts.recording')
                  : formatShortcutCombo(activeCombo, spaceLabel)
                return (
                  <div key={def.id} className="shortcut-row" data-testid={`shortcut-row-${def.id}`}>
                    <dt className="shortcut-controls">
                      <button
                        type="button"
                        className={`shortcut-btn${isCustom ? ' is-custom' : ''}${isRecording ? ' is-recording' : ''}`}
                        data-testid={`shortcut-btn-${def.id}`}
                        aria-pressed={isRecording}
                        aria-label={`${t(def.labelKey as MessageKey)}: ${display}`}
                        onClick={() => {
                          setError(null)
                          setConflict(null)
                          setRecordingId(prev => (prev === def.id ? null : def.id))
                        }}
                      >
                        {display}
                      </button>
                      {isCustom && !isRecording && (
                        <button
                          type="button"
                          className="btn-mini shortcut-reset-btn"
                          data-testid={`shortcut-reset-${def.id}`}
                          aria-label={`${t('settings.shortcuts.resetOne')}: ${t(def.labelKey as MessageKey)}`}
                          title={t('settings.shortcuts.resetOne')}
                          disabled={saving}
                          onClick={() => resetOne(def.id)}
                        >
                          ↺
                        </button>
                      )}
                    </dt>
                    <dd>{t(def.labelKey as MessageKey)}</dd>
                  </div>
                )
              })}
              {group.systemRows.map(([keys, desc]) => (
                <div key={keys} className="shortcut-row">
                  <dt><kbd className="shortcut-kbd is-system">{keys}</kbd></dt>
                  <dd>{desc}</dd>
                </div>
              ))}
            </dl>
          </section>
        )
      })}
      <p className="settings-note">{t('settings.shortcuts.note')}</p>
    </div>
  )
}

function ViewerAndHistoryPanel({
  sessionId,
  readOnly,
  viewerDefaultBg,
  hoverPreview,
  mouseBackClosesViewer,
  mouseSideNavFolders,
  mouseForwardReopensViewer,
  onPatch,
}: {
  sessionId: string
  readOnly: boolean
  viewerDefaultBg: ViewerDefaultBg
  hoverPreview: boolean
  mouseBackClosesViewer: boolean
  mouseSideNavFolders: boolean
  mouseForwardReopensViewer: boolean
  onPatch: (patch: {
    viewerDefaultBg?: ViewerDefaultBg
    hoverPreview?: boolean
    mouseBackClosesViewer?: boolean
    mouseSideNavFolders?: boolean
    mouseForwardReopensViewer?: boolean
  }) => void
}) {
  const { t } = useI18n()
  const [status, setStatus] = useState<ViewHistoryStatus>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)

  const runHistory = async (action: Exclude<ViewHistoryAction, 'record'>) => {
    setBusy(true)
    setError(false)
    try {
      const next = await window.photoCrow.viewHistory(sessionId, action)
      setStatus(next)
      setConfirm(false)
      const state = useAppStore.getState()
      if (action === 'clear' && state.snapshot?.sessionId === sessionId && state.query.discovery?.kind === 'old') {
        await state.refreshCurrentQuery()
      }
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void runHistory('status')
  }, [sessionId])

  const bgs: Array<{ id: ViewerDefaultBg; label: string; color: string }> = [
    { id: 'dark', label: t('viewer.darkBg'), color: '#101012' },
    { id: 'gray', label: t('viewer.grayBg'), color: '#808080' },
    { id: 'light', label: t('viewer.lightBg'), color: '#ffffff' },
  ]

  return (
    <div className="settings-sections">
      <section className="settings-section">
        <h2 className="settings-heading">{t('settings.viewer.defaultsTitle')}</h2>
        <div className="settings-field-label">{t('settings.viewer.bgLabel')}</div>
        <div className="settings-choice-row" role="group" aria-label={t('settings.viewer.bgLabel')}>
          {bgs.map(bg => (
            <button
              key={bg.id}
              type="button"
              className={`settings-choice-btn${viewerDefaultBg === bg.id ? ' is-selected' : ''}`}
              data-testid={`viewer-default-bg-${bg.id}`}
              aria-pressed={viewerDefaultBg === bg.id}
              onClick={() => onPatch({ viewerDefaultBg: bg.id })}
            >
              <span className="bg-dot" style={{ backgroundColor: bg.color }} aria-hidden="true" />
              <span>{bg.label}</span>
            </button>
          ))}
        </div>
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            data-testid="pref-hover-preview"
            checked={hoverPreview}
            onChange={e => onPatch({ hoverPreview: e.target.checked })}
          />
          <span>{t('settings.viewer.hoverPreview')}</span>
        </label>
      </section>

      <section className="settings-section">
        <h2 className="settings-heading">{t('settings.viewer.mouseTitle')}</h2>
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            data-testid="pref-mouse-back-viewer"
            checked={mouseBackClosesViewer}
            onChange={e => onPatch({ mouseBackClosesViewer: e.target.checked })}
          />
          <span>{t('settings.viewer.mouseBackViewer')}</span>
        </label>
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            data-testid="pref-mouse-side-folders"
            checked={mouseSideNavFolders}
            onChange={e => onPatch({ mouseSideNavFolders: e.target.checked })}
          />
          <span>{t('settings.viewer.mouseSideFolders')}</span>
        </label>
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            data-testid="pref-mouse-forward-reopen"
            checked={mouseForwardReopensViewer}
            onChange={e => onPatch({ mouseForwardReopensViewer: e.target.checked })}
          />
          <span>{t('settings.viewer.mouseForwardReopen')}</span>
        </label>
      </section>

      <section className="settings-section">
        <h2 className="settings-heading">{t('settings.viewer.historyTitle')}</h2>
        {status && (
          <>
            <label className="settings-toggle-row">
              <input
                type="checkbox"
                data-testid="settings-views-enabled"
                checked={status.enabled}
                disabled={readOnly || busy}
                onChange={e => void runHistory(e.target.checked ? 'enable' : 'disable')}
              />
              <span>{t('settings.viewer.historyEnable')}</span>
            </label>
            <p className="settings-desc" data-testid="settings-views-count">
              {t('settings.viewer.historyCount', { count: status.count })}{' '}
              {readOnly ? t('settings.viewer.historyReadOnly') : t('settings.viewer.historySeparate')}
            </p>
          </>
        )}
        {(status || error) && (
          confirm ? (
            <div className="settings-actions">
              <button type="button" className="btn" onClick={() => setConfirm(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-testid="settings-views-confirm"
                disabled={readOnly || busy}
                onClick={() => void runHistory('clear')}
              >
                {t('settings.viewer.historyConfirm')}
              </button>
            </div>
          ) : (
            <div className="settings-actions">
              <button
                type="button"
                className="btn-mini"
                data-testid="settings-views-clear"
                disabled={readOnly || busy}
                onClick={() => setConfirm(true)}
              >
                {t('settings.viewer.historyClear')}
              </button>
            </div>
          )
        )}
        {error && <p role="alert" className="status-err">{t('settings.viewer.historyError')}</p>}
      </section>
    </div>
  )
}

function ClipperPanel({ readOnly, onBridgeState }: { readOnly: boolean; onBridgeState?: (state: BridgeState) => void }) {
  const { t } = useI18n()
  const [bridge, setBridge] = useState<BridgeState>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')

  useEffect(() => {
    if (busy) return
    let disposed = false
    const poll = async () => {
      try {
        const result = await window.photoCrow.bridge('state')
        if (!disposed) {
          setBridge(result)
          onBridgeState?.(result)
        }
      } catch {
        if (!disposed) setProblem(t('settings.clipper.checkError'))
      }
    }
    void poll()
    const timer = window.setInterval(poll, 1500)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [busy, onBridgeState, t])

  const change = (action: BridgeAction) => {
    if (busy) return
    setBusy(true)
    setProblem('')
    void window.photoCrow.bridge(action)
      .then(result => {
        setBridge(result)
        onBridgeState?.(result)
      })
      .catch(() => setProblem(t('settings.clipper.enableError')))
      .finally(() => setBusy(false))
  }

  const [copied, setCopied] = useState(false)
  const openFolder = (copy = false) => {
    setCopied(false)
    if (busy) return
    setBusy(true)
    setProblem('')
    void (copy ? window.photoCrow.copyExtensionPath() : window.photoCrow.openExtensionFolder())
      .then(ok => {
        if (!ok) setProblem(t('settings.clipper.folderMissing'))
        else setCopied(copy)
      })
      .catch(() => setProblem(t('settings.clipper.folderMissing')))
      .finally(() => setBusy(false))
  }

  const tone = !bridge
    ? 'idle'
    : bridge.error
      ? 'err'
      : !bridge.enabled
        ? 'off'
        : bridge.paired
          ? 'ok'
          : 'warn'

  const statusText = !bridge
    ? t('settings.clipper.statusChecking')
    : !bridge.enabled
      ? t('settings.clipper.statusDisabled')
      : bridge.paired
        ? t('settings.clipper.statusPaired')
        : t('settings.clipper.statusWaiting')

  return (
    <div className="settings-sections">
      <section className="settings-section">
        <div className="clipper-head-row">
          <h2 className="settings-heading">{t('settings.clipper.title')}</h2>
          <span className={`clipper-status-pill is-${tone}`} data-testid="clipper-status-pill" role="status">
            <span className="clipper-status-dot" aria-hidden="true" />
            <span>{statusText}</span>
          </span>
        </div>

        {bridge?.enabled && bridge.port && (
          <p className="settings-meta" data-testid="clipper-port">
            {t('settings.clipper.port', { port: bridge.port })}
          </p>
        )}

        <p className="settings-desc">{t('settings.clipper.instructions')}</p>
        {bridge?.paired && <p className="settings-note">{t('settings.clipper.quick')}</p>}

        {bridge?.code && (
          <div className="clipper-code-box">
            <code className="capture-code" data-testid="pair-code">{bridge.code}</code>
            <p className="settings-note">{t('settings.clipper.codeHint')}</p>
          </div>
        )}

        {bridge?.error && (
          <p role="alert" className="status-err">
            {bridge.error === 'REVOKE_FAILED'
              ? t('settings.clipper.revokeError')
              : t('settings.clipper.enableError')}
          </p>
        )}

        <div className="settings-actions">
          <button
            type="button"
            className="btn"
            data-testid="btn-open-extension-folder"
            disabled={busy}
            onClick={() => openFolder()}
          >
            {t('settings.clipper.openFolder')}
          </button>
          <button type="button" className="btn" disabled={busy} data-testid="copy-extension-path"
            onClick={() => openFolder(true)}>{t(copied ? 'ux.copied' : 'ux.copy')}</button>
          {bridge && !bridge.enabled && bridge.error !== 'REVOKE_FAILED' && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="btn-clipper-enable"
              disabled={busy}
              onClick={() => change('enable')}
            >
              {t('settings.clipper.enable')}
            </button>
          )}
          {bridge?.enabled && (
            <button
              type="button"
              className="btn"
              data-testid="btn-clipper-disable"
              disabled={busy}
              onClick={() => change('disable')}
            >
              {t('settings.clipper.disable')}
            </button>
          )}
          {bridge?.paired ? (
            <button
              type="button"
              className="btn btn-danger"
              data-testid="btn-clipper-revoke"
              disabled={busy}
              onClick={() => change('revoke')}
            >
              {t('settings.clipper.revoke')}
            </button>
          ) : (
            bridge?.enabled && (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="btn-clipper-pair"
                disabled={busy}
                onClick={() => change('pair')}
              >
                {bridge.code ? t('settings.clipper.refreshCode') : t('settings.clipper.getCode')}
              </button>
            )
          )}
        </div>

        <p className="settings-note">{t('settings.clipper.securityNote')}</p>
        {problem && <p role="alert" className="status-err">{problem}</p>}
      </section>
      <MediaToolSettings readOnly={readOnly} />
    </div>
  )
}

export function MediaToolSettings({ readOnly }: { readOnly: boolean }) {
  const { t } = useI18n()
  const [tool, setTool] = useState<MediaToolState>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    void window.photoCrow.mediaTool('status').then(result => {
      if (active) setTool(result)
    }).catch(() => { if (active) setTool({ error: 'TOOL_FAILED' }) })
    return () => { active = false }
  }, [])

  async function install() {
    if (readOnly || busy || !tool) return
    setBusy(true)
    try {
      const result = await window.photoCrow.mediaTool('install')
      setTool(result.error ? { version: tool.version, ...result } : result)
    } catch {
      setTool({ version: tool.version, error: 'TOOL_FAILED' })
    } finally {
      setBusy(false)
    }
  }

  const error = tool?.error
  return <section className="settings-section" data-testid="media-tool">
    <h2 className="settings-heading">{t('mediaTool.title')}</h2>
    <p className="settings-meta" role="status">{!tool ? t('common.loading') : busy ? t('mediaTool.verifying')
      : tool.version ? t('mediaTool.version', { version: tool.version }) : t('mediaTool.notInstalled')}</p>
    <p className="settings-desc">{t('mediaTool.instructions')}</p>
    <p className="settings-note">{t('mediaTool.trust')}</p>
    {readOnly ? <p className="settings-note">{t('mediaUi.capture.snapshot')}</p> : <div className="settings-actions">
      <button type="button" className="btn" disabled={!tool || busy} onClick={() => void install()}>
        {t(tool?.version ? 'mediaTool.update' : 'mediaTool.install')}
      </button>
    </div>}
    {!busy && error && error !== 'TOOL_MISSING' && <p className="status-err" role="alert">
      {t(error === 'TOOL_HASH' ? 'mediaTool.hash' : error === 'TOOL_MANIFEST' ? 'mediaTool.manifest'
        : error === 'TOOL_BUSY' ? 'mediaTool.busy' : 'mediaTool.failed')}
    </p>}
  </section>
}
