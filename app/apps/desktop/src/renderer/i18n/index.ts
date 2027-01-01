import type { AppLocale } from '@photo-crow/shared-types'
import { ja } from './ja'
import { zhCN } from './zh-CN'
import { ko } from './ko'
import { en } from './en'
import { ru, type MessageKey } from './ru'

export type { MessageKey }

export const DICTIONARIES: Record<AppLocale, Record<MessageKey, string>> = {
  ru,
  en,
  ja,
  'zh-CN': zhCN,
  ko,
}

export type TranslateParams = Record<string, string | number>

export function translate(locale: AppLocale, key: MessageKey, params?: TranslateParams): string {
  const dict = DICTIONARIES[locale] ?? ru
  const text = dict[key] ?? ru[key] ?? key
  if (!params) return text
  // Filenames and notes may themselves contain replacement tokens or braces.
  return text.replace(/\{(\w+)\}/g, (token, name) => {
    if (!Object.hasOwn(params, name)) return token
    const value = params[name]
    // Ports, shuffle seeds and version identifiers must remain copyable.
    if (typeof value !== 'number' || ['port', 'seed', 'version'].includes(name)) return String(value)
    return value.toLocaleString(locale)
  })
}

export function formatBytes(locale: AppLocale, bytes: number): string {
  const units = locale === 'ru' ? ['Б', 'КБ', 'МБ', 'ГБ'] : ['B', 'KB', 'MB', 'GB']
  const index = bytes < 1024 ? 0 : bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3
  const digits = Math.min(index, 2)
  const amount = (bytes / 1024 ** index).toLocaleString(locale, {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  })
  return `${amount} ${units[index]}`
}

export function formatDate(locale: AppLocale, ms: number): string {
  return new Date(ms).toLocaleString(locale)
}

export function pluralForm(locale: AppLocale, n: number, one: string, few: string, many: string): string {
  const form = new Intl.PluralRules(locale).select(n)
  return form === 'one' ? one : form === 'few' ? few : many
}

// Match only known validator and Main messages. User-provided names stay intact.
function messageKeys(prefix: string) {
  return new Map<string, MessageKey>((Object.keys(ru) as MessageKey[])
    .filter(key => key.startsWith(prefix)).map(key => [ru[key], key]))
}

const queryErrors = messageKeys('catalog.query.')
const vaultFailures = messageKeys('shell.failure.')

export function queryErrorMessage(locale: AppLocale, error: { message: string }): string {
  if (locale === 'ru') return error.message
  return translate(locale, queryErrors.get(error.message) ?? 'catalog.query.other')
}

export function localizedVaultFailure(locale: AppLocale, message: string): string {
  if (locale === 'ru') return message
  return translate(locale, vaultFailures.get(message) ?? 'shell.openFailed')
}

const undoTemplates = (Object.keys(ru) as MessageKey[])
  .filter(key => key.startsWith('shell.undo.'))

export function localizedUndoLabel(locale: AppLocale, label: string): string {
  for (const key of undoTemplates) {
    // Trash operations originate in English. Metadata edits originate in Russian.
    const from = key.startsWith('shell.undo.trash') || key.startsWith('shell.undo.restore') ? en : ru
    const to = DICTIONARIES[locale]
    if (from === to) continue
    const [prefix, suffix] = from[key].split('{value}')
    if (suffix === undefined) {
      if (label === prefix) return to[key]
    } else if (label.startsWith(prefix) && label.endsWith(suffix)) {
      return to[key].replace('{value}', () => label.slice(prefix.length, label.length - suffix.length))
    }
  }
  return label
}
