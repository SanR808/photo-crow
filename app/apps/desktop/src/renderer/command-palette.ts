import { translate, type MessageKey } from './i18n'
import { localizedUndoLabel } from './i18n'
import { formatShortcutCombo, resolveShortcut, type AppLocale, type AssetScope, type ShortcutActionId } from '@photo-crow/shared-types'

export type CommandId =
  | 'view-asset'
  | 'view-fullscreen'
  | 'assign-folder'
  | 'assign-tags'
  | 'mark-reviewed'
  | 'return-to-inbox'
  | 'set-rating-1'
  | 'set-rating-2'
  | 'set-rating-3'
  | 'set-rating-4'
  | 'set-rating-5'
  | 'set-rating-0'
  | 'reveal-asset'
  | 'relink-asset'
  | 'trash-selection'
  | 'restore-selection'
  | 'purge-selection'
  | 'empty-trash'
  | 'select-all'
  | 'clear-selection'
  | 'undo'
  | 'redo'
  | 'focus-search'
  | 'scope-all'
  | 'scope-inbox'
  | 'scope-untagged'
  | 'scope-unfoldered'
  | 'scope-missing'
  | 'scope-trash'
  | 'toggle-subfolders'
  | 'reset-filters'
  | 'import-files'
  | 'import-folder'
  | 'import-eagle'
  | 'open-capture'
  | 'open-settings'
  | 'create-folder'
  | 'create-tag'
  | 'create-vault'
  | 'open-vault'
  | 'reconcile-quick'
  | 'open-diagnostics'
  | 'open-import-history'
  | 'export-json'
  | 'export-os-folders'
  | 'regenerate-thumbs'
  | 'create-snapshot'

export type CommandCategory = Extract<MessageKey, `palette.cat.${string}`>

export type CommandFocusTarget = 'grid' | 'dialog' | 'search' | 'viewer'

export type CommandPaletteContext = {
  ready: boolean
  readOnly: boolean
  viewing: boolean
  importing: boolean
  reconciling: boolean
  regenerating: boolean
  purging: boolean
  selectingAll: boolean
  queryLoading: boolean
  scope: AssetScope
  hasFilters: boolean
  includeSubfolders: boolean
  total: number
  firstAssetId: string | null
  selectedCount: number
  activeAssetId: string | null
  activeAssetStatus: 'ok' | 'missing' | null
  activeAssetReviewed: boolean | null
  activeAssetTrashed: boolean
  selectedInboxCount: number
  selectedReviewedCount: number
  canUndo: boolean
  canRedo: boolean
  undoLabel: string | null
  redoLabel: string | null
  attentionCount: number
}

export type ResolvedCommand = {
  id: CommandId
  label: string
  category: string
  shortcut?: string
  keywords: readonly string[]
  focusTarget: CommandFocusTarget
}

export type CommandHandlers = Record<CommandId, () => void>

type CommandDescriptor = {
  id: CommandId
  label: MessageKey | ((ctx: CommandPaletteContext, locale: AppLocale) => string)
  category: CommandCategory
  shortcut?: string
  shortcutAction?: ShortcutActionId
  keywords: readonly string[]
  focusTarget: CommandFocusTarget
}

const COMMAND_DESCRIPTORS: readonly CommandDescriptor[] = [
  // Выбор и правка
  {
    id: 'view-asset',
    label: 'shell.command.view-asset',
    category: 'palette.cat.selection',
    shortcutAction: 'openViewer',
    keywords: ['просмотр', 'открыть', 'карточка', 'превью', 'view', 'preview', 'open'],
    focusTarget: 'viewer',
  },
  {
    id: 'view-fullscreen',
    label: 'shell.command.view-fullscreen',
    category: 'palette.cat.selection',
    shortcutAction: 'fullscreen',
    keywords: ['просмотр', 'полный экран', 'на весь экран', 'превью', 'fullscreen', 'view'],
    focusTarget: 'viewer',
  },
  {
    id: 'assign-folder',
    label: 'settings.shortcuts.assignFolder',
    category: 'palette.cat.edit',
    shortcutAction: 'assignFolder',
    keywords: ['папка', 'папки', 'переместить', 'раздел', 'folder', 'move'],
    focusTarget: 'dialog',
  },
  {
    id: 'assign-tags',
    label: 'settings.shortcuts.assignTags',
    category: 'palette.cat.edit',
    shortcutAction: 'assignTags',
    keywords: ['тег', 'теги', 'метка', 'метки', 'tag', 'tags', 'label'],
    focusTarget: 'dialog',
  },
  {
    id: 'mark-reviewed',
    label: 'shell.command.mark-reviewed',
    category: 'palette.cat.edit',
    shortcutAction: 'markReviewed',
    keywords: ['разобрано', 'проверено', 'разобрать', 'входящие', 'review', 'reviewed'],
    focusTarget: 'grid',
  },
  {
    id: 'return-to-inbox',
    label: 'shell.command.return-to-inbox',
    category: 'palette.cat.edit',
    keywords: ['входящие', 'вернуть', 'неразобранное', 'inbox', 'unreview'],
    focusTarget: 'grid',
  },
  {
    id: 'set-rating-1',
    label: 'shell.command.set-rating-1',
    category: 'palette.cat.edit',
    shortcut: '1',
    keywords: ['рейтинг', 'звезды', 'оценка', 'rating', 'star', '1'],
    focusTarget: 'grid',
  },
  {
    id: 'set-rating-2',
    label: 'shell.command.set-rating-2',
    category: 'palette.cat.edit',
    shortcut: '2',
    keywords: ['рейтинг', 'звезды', 'оценка', 'rating', 'star', '2'],
    focusTarget: 'grid',
  },
  {
    id: 'set-rating-3',
    label: 'shell.command.set-rating-3',
    category: 'palette.cat.edit',
    shortcut: '3',
    keywords: ['рейтинг', 'звезды', 'оценка', 'rating', 'star', '3'],
    focusTarget: 'grid',
  },
  {
    id: 'set-rating-4',
    label: 'shell.command.set-rating-4',
    category: 'palette.cat.edit',
    shortcut: '4',
    keywords: ['рейтинг', 'звезды', 'оценка', 'rating', 'star', '4'],
    focusTarget: 'grid',
  },
  {
    id: 'set-rating-5',
    label: 'shell.command.set-rating-5',
    category: 'palette.cat.edit',
    shortcut: '5',
    keywords: ['рейтинг', 'звезды', 'оценка', 'rating', 'star', '5'],
    focusTarget: 'grid',
  },
  {
    id: 'set-rating-0',
    label: 'shell.command.set-rating-0',
    category: 'palette.cat.edit',
    shortcut: '0',
    keywords: ['рейтинг', 'звезды', 'сброс', 'очистить', 'оценка', 'rating', 'clear', 'reset', '0'],
    focusTarget: 'grid',
  },
  {
    id: 'reveal-asset',
    label: 'shell.command.reveal-asset',
    category: 'palette.cat.selection',
    keywords: ['показать', 'файл', 'папка', 'проводник', 'открыть', 'reveal', 'explorer', 'finder'],
    focusTarget: 'grid',
  },
  {
    id: 'relink-asset',
    label: 'shell.command.relink-asset',
    category: 'palette.cat.edit',
    keywords: ['перепривязать', 'привязать', 'потерян', 'файл', 'найти', 'relink', 'missing'],
    focusTarget: 'grid',
  },
  {
    id: 'trash-selection',
    label: 'settings.shortcuts.trash',
    category: 'palette.cat.edit',
    shortcutAction: 'trash',
    keywords: ['корзина', 'удалить', 'убрать', 'trash', 'delete', 'remove'],
    focusTarget: 'grid',
  },
  {
    id: 'restore-selection',
    label: 'shell.command.restore-selection',
    category: 'palette.cat.edit',
    keywords: ['восстановить', 'вернуть', 'корзина', 'restore', 'trash'],
    focusTarget: 'grid',
  },
  {
    id: 'purge-selection',
    label: 'shell.command.purge-selection',
    category: 'palette.cat.edit',
    keywords: ['удалить', 'навсегда', 'очистить', 'корзина', 'purge', 'delete', 'permanent'],
    focusTarget: 'dialog',
  },
  {
    id: 'empty-trash',
    label: 'shell.command.empty-trash',
    category: 'palette.cat.edit',
    keywords: ['очистить', 'корзина', 'удалить', 'навсегда', 'empty', 'trash', 'purge'],
    focusTarget: 'dialog',
  },
  {
    id: 'select-all',
    label: 'shell.command.select-all',
    category: 'palette.cat.selection',
    shortcut: 'Ctrl+A',
    keywords: ['выбрать', 'выделить', 'все', 'select', 'all'],
    focusTarget: 'grid',
  },
  {
    id: 'clear-selection',
    label: 'shell.command.clear-selection',
    category: 'palette.cat.selection',
    shortcutAction: 'clearSelection',
    keywords: ['снять', 'выделение', 'сброс', 'отменить', 'clear', 'selection', 'deselect'],
    focusTarget: 'grid',
  },
  {
    id: 'undo',
    label: (ctx, locale) => ctx.undoLabel
      ? translate(locale, 'shell.command.undo', { label: localizedUndoLabel(locale, ctx.undoLabel) })
      : translate(locale, 'header.undo'),
    category: 'palette.cat.edit',
    shortcut: 'Ctrl+Z',
    keywords: ['отмена', 'отменить', 'назад', 'undo'],
    focusTarget: 'grid',
  },
  {
    id: 'redo',
    label: (ctx, locale) => ctx.redoLabel
      ? translate(locale, 'shell.command.redo', { label: localizedUndoLabel(locale, ctx.redoLabel) })
      : translate(locale, 'header.redo'),
    category: 'palette.cat.edit',
    shortcut: 'Ctrl+Shift+Z',
    keywords: ['повтор', 'повторить', 'вернуть', 'вперед', 'redo'],
    focusTarget: 'grid',
  },

  // Навигация и фильтры
  {
    id: 'focus-search',
    label: 'shell.command.focus-search',
    category: 'palette.cat.navigation',
    shortcutAction: 'focusSearch',
    keywords: ['поиск', 'найти', 'фильтр', 'search', 'find'],
    focusTarget: 'search',
  },
  {
    id: 'scope-all',
    label: 'shell.command.scope-all',
    category: 'palette.cat.navigation',
    keywords: ['все', 'раздел', 'библиотека', 'работы', 'all', 'scope'],
    focusTarget: 'grid',
  },
  {
    id: 'scope-inbox',
    label: 'shell.command.scope-inbox',
    category: 'palette.cat.navigation',
    keywords: ['входящие', 'неразобранное', 'раздел', 'inbox', 'review'],
    focusTarget: 'grid',
  },
  {
    id: 'scope-untagged',
    label: 'shell.command.scope-untagged',
    category: 'palette.cat.navigation',
    keywords: ['без тегов', 'тег', 'раздел', 'untagged', 'tag'],
    focusTarget: 'grid',
  },
  {
    id: 'scope-unfoldered',
    label: 'shell.command.scope-unfoldered',
    category: 'palette.cat.navigation',
    keywords: ['без папки', 'папка', 'раздел', 'unfoldered', 'folder'],
    focusTarget: 'grid',
  },
  {
    id: 'scope-missing',
    label: 'shell.command.scope-missing',
    category: 'palette.cat.navigation',
    keywords: ['потерянные', 'отсутствуют', 'файлы', 'раздел', 'missing', 'relink'],
    focusTarget: 'grid',
  },
  {
    id: 'scope-trash',
    label: 'shell.command.scope-trash',
    category: 'palette.cat.navigation',
    keywords: ['корзина', 'удаленные', 'раздел', 'trash'],
    focusTarget: 'grid',
  },
  {
    id: 'toggle-subfolders',
    label: (ctx, locale) => translate(locale, ctx.includeSubfolders ? 'shell.command.hide' : 'shell.command.show'),
    category: 'palette.cat.filters',
    keywords: ['подпапки', 'вложенные', 'папка', 'фильтр', 'subfolders', 'folder'],
    focusTarget: 'grid',
  },
  {
    id: 'reset-filters',
    label: 'empty.resetFilters',
    category: 'palette.cat.filters',
    keywords: ['сброс', 'сбросить', 'очистить', 'фильтры', 'поиск', 'reset', 'clear', 'filters'],
    focusTarget: 'grid',
  },

  // Библиотека
  {
    id: 'import-files',
    label: 'shell.command.import-files',
    category: 'palette.cat.library',
    keywords: ['импорт', 'добавить', 'файлы', 'import', 'files'],
    focusTarget: 'grid',
  },
  {
    id: 'import-folder',
    label: 'shell.command.import-folder',
    category: 'palette.cat.library',
    keywords: ['импорт', 'добавить', 'папка', 'import', 'folder'],
    focusTarget: 'grid',
  },
  {
    id: 'import-eagle',
    label: 'eagle.title',
    category: 'palette.cat.library',
    keywords: ['импорт', 'перенос', 'библиотека', 'import', 'library', 'eagle'],
    focusTarget: 'dialog',
  },
  {
    id: 'open-capture',
    label: 'shell.command.open-capture',
    category: 'palette.cat.library',
    keywords: ['импорт', 'захват', 'ссылка', 'url', 'буфер', 'расширение', 'capture', 'clip'],
    focusTarget: 'dialog',
  },
  {
    id: 'open-settings',
    label: 'cmd.openSettings',
    category: 'palette.cat.navigation',
    shortcutAction: 'openSettings',
    keywords: ['настройки', 'параметры', 'язык', 'тема', 'акцент', 'клиппер', 'settings', 'preferences', 'language', 'theme', 'clipper', 'oklch'],
    focusTarget: 'dialog',
  },
  {
    id: 'create-folder',
    label: 'shell.command.create-folder',
    category: 'palette.cat.library',
    shortcutAction: 'createFolder',
    keywords: ['создать', 'новая', 'папка', 'folder', 'create'],
    focusTarget: 'dialog',
  },
  {
    id: 'create-tag',
    label: 'shell.command.create-tag',
    category: 'palette.cat.library',
    keywords: ['создать', 'новый', 'тег', 'метка', 'tag', 'create'],
    focusTarget: 'dialog',
  },
  {
    id: 'create-vault',
    label: 'header.createVault',
    category: 'palette.cat.library',
    keywords: ['библиотека', 'хранилище', 'создать', 'новая', 'vault', 'create', 'library'],
    focusTarget: 'grid',
  },
  {
    id: 'open-vault',
    label: 'shell.command.open-vault',
    category: 'palette.cat.library',
    keywords: ['библиотека', 'хранилище', 'открыть', 'выбрать', 'vault', 'open', 'library'],
    focusTarget: 'grid',
  },

  // Обслуживание
  {
    id: 'reconcile-quick',
    label: 'shell.command.reconcile-quick',
    category: 'palette.cat.maintenance',
    keywords: ['сверка', 'проверка', 'файлы', 'обновить', 'reconcile', 'sync'],
    focusTarget: 'grid',
  },
  {
    id: 'open-diagnostics',
    label: (ctx, locale) => ctx.attentionCount > 0
      ? translate(locale, 'shell.command.openDiagnostics', { count: ctx.attentionCount })
      : translate(locale, 'shell.openDiagnostics'),
    category: 'palette.cat.maintenance',
    keywords: ['диагностика', 'ошибки', 'внимание', 'проблемы', 'проверка', 'diagnostics', 'attention'],
    focusTarget: 'dialog',
  },
  {
    id: 'open-import-history',
    label: 'sidebar.importHistory',
    category: 'palette.cat.maintenance',
    keywords: ['история', 'импорт', 'пакеты', 'import', 'history'],
    focusTarget: 'dialog',
  },
  {
    id: 'export-json',
    label: 'shell.command.export-json',
    category: 'palette.cat.maintenance',
    keywords: ['экспорт', 'json', 'метаданные', 'сохранить', 'export'],
    focusTarget: 'grid',
  },
  {
    id: 'export-os-folders',
    label: 'shell.command.export-os-folders',
    category: 'palette.cat.maintenance',
    keywords: ['экспорт', 'папки', 'ос', 'дерево', 'оригиналы', 'zero', 'lock-in', 'export', 'folders', 'os'],
    focusTarget: 'dialog',
  },
  {
    id: 'regenerate-thumbs',
    label: 'header.regenThumbs',
    category: 'palette.cat.maintenance',
    keywords: ['превью', 'миниатюры', 'пересоздать', 'обновить', 'thumbnail', 'thumbs', 'regenerate'],
    focusTarget: 'grid',
  },
  {
    id: 'create-snapshot',
    label: 'shell.command.create-snapshot',
    category: 'palette.cat.maintenance',
    keywords: ['снимок', 'бэкап', 'резервная копия', 'библиотека', 'snapshot', 'backup'],
    focusTarget: 'grid',
  },
]

const DESCRIPTOR_BY_ID: Record<CommandId, CommandDescriptor> = COMMAND_DESCRIPTORS.reduce(
  (acc, descriptor) => {
    acc[descriptor.id] = descriptor
    return acc
  },
  {} as Record<CommandId, CommandDescriptor>,
)

export function foldCommandText(value: string): string {
  return value.normalize('NFC').toLowerCase().normalize('NFC').replaceAll('ё', 'е')
}

export function isCommandAvailable(id: CommandId, ctx: CommandPaletteContext): boolean {
  if (!ctx.ready || ctx.viewing) return false

  const isTrash = ctx.scope === 'trash'
  const canMutate = !ctx.readOnly && !ctx.purging
  const hasTarget = ctx.selectedCount > 0 || Boolean(ctx.activeAssetId)
  const canEditSelection = canMutate && !isTrash && !ctx.selectingAll && !ctx.queryLoading && hasTarget

  switch (id) {
    case 'view-asset':
    case 'view-fullscreen':
      return !isTrash && !ctx.selectingAll && !ctx.queryLoading && Boolean(ctx.activeAssetId ?? ctx.firstAssetId)
    case 'assign-folder':
    case 'assign-tags':
    case 'set-rating-1':
    case 'set-rating-2':
    case 'set-rating-3':
    case 'set-rating-4':
    case 'set-rating-5':
    case 'set-rating-0':
    case 'trash-selection':
      return canEditSelection
    case 'mark-reviewed':
      return canEditSelection && (ctx.selectedCount > 1 ? ctx.selectedInboxCount > 0 : ctx.activeAssetReviewed !== true)
    case 'return-to-inbox':
      return canEditSelection && (ctx.selectedCount > 1 ? ctx.selectedReviewedCount > 0 : ctx.activeAssetReviewed === true)
    case 'reveal-asset':
      return (
        !isTrash &&
        !ctx.selectingAll &&
        !ctx.queryLoading &&
        ctx.selectedCount === 1 &&
        Boolean(ctx.activeAssetId) &&
        ctx.activeAssetStatus === 'ok' &&
        !ctx.activeAssetTrashed
      )
    case 'relink-asset':
      return (
        canMutate &&
        !isTrash &&
        !ctx.selectingAll &&
        !ctx.queryLoading &&
        ctx.selectedCount === 1 &&
        Boolean(ctx.activeAssetId) &&
        ctx.activeAssetStatus === 'missing' &&
        !ctx.activeAssetTrashed
      )
    case 'restore-selection':
    case 'purge-selection':
      return canMutate && isTrash && !ctx.selectingAll && !ctx.queryLoading && ctx.selectedCount > 0
    case 'empty-trash':
      return canMutate && isTrash && !ctx.selectingAll && !ctx.queryLoading && ctx.total > 0
    case 'select-all':
      return !ctx.selectingAll && !ctx.queryLoading && ctx.total > 0 && ctx.selectedCount < ctx.total
    case 'clear-selection':
      return ctx.selectedCount > 0 || ctx.selectingAll
    case 'undo':
      return !ctx.readOnly && ctx.canUndo
    case 'redo':
      return !ctx.readOnly && ctx.canRedo
    case 'focus-search':
    case 'open-settings':
    case 'open-diagnostics':
    case 'open-import-history':
    case 'export-json':
    case 'export-os-folders':
      return true
    case 'scope-all':
      return ctx.scope !== 'all'
    case 'scope-inbox':
      return ctx.scope !== 'inbox'
    case 'scope-untagged':
      return ctx.scope !== 'untagged'
    case 'scope-unfoldered':
      return ctx.scope !== 'unfoldered'
    case 'scope-missing':
      return ctx.scope !== 'missing'
    case 'scope-trash':
      return ctx.scope !== 'trash'
    case 'toggle-subfolders':
      return ctx.scope === 'folder'
    case 'reset-filters':
      return ctx.hasFilters
    case 'import-files':
    case 'import-folder':
      return !ctx.readOnly && !ctx.importing
    case 'import-eagle':
      return canMutate && !ctx.importing
    case 'open-capture':
      return !ctx.importing
    case 'create-folder':
    case 'create-tag':
      return !ctx.readOnly
    case 'create-vault':
    case 'open-vault':
      return !ctx.purging
    case 'reconcile-quick':
      return canMutate && !ctx.reconciling
    case 'regenerate-thumbs':
      return !ctx.readOnly && !ctx.regenerating
    case 'create-snapshot':
      return canMutate
  }
}

export function getAvailableCommands(
  ctx: CommandPaletteContext,
  locale: AppLocale = 'ru',
  customShortcuts?: Record<string, string>,
): ResolvedCommand[] {
  const result: ResolvedCommand[] = []
  const spaceLabel = translate(locale, 'shell.command.space')
  for (const descriptor of COMMAND_DESCRIPTORS) {
    if (!isCommandAvailable(descriptor.id, ctx)) continue
    const label = typeof descriptor.label === 'function'
      ? descriptor.label(ctx, locale)
      : translate(locale, descriptor.label)
    const category = translate(locale, descriptor.category)
    const shortcut = descriptor.shortcutAction
      ? formatShortcutCombo(resolveShortcut(descriptor.shortcutAction, customShortcuts), spaceLabel)
      : descriptor.shortcut === 'Space' ? spaceLabel : descriptor.shortcut
    result.push({
      id: descriptor.id,
      label,
      category,
      ...(shortcut !== undefined ? { shortcut } : {}),
      keywords: descriptor.keywords,
      focusTarget: descriptor.focusTarget,
    })
  }
  return result
}

export function filterCommands(commands: readonly ResolvedCommand[], query: string): ResolvedCommand[] {
  const foldedQuery = foldCommandText(query.trim())
  if (!foldedQuery) return commands.slice()

  const tokens = foldedQuery.split(/\s+/).filter(Boolean)
  const ranked: Array<{ command: ResolvedCommand; tier: number; index: number }> = []

  for (let index = 0; index < commands.length; index++) {
    const command = commands[index]!
    const label = foldCommandText(command.label)
    const labelWords = label.split(/[\s:()/-]+/).filter(Boolean)
    const category = foldCommandText(command.category)
    const shortcut = command.shortcut ? foldCommandText(command.shortcut) : ''
    const keywords = command.keywords.map(foldCommandText)

    let allMatch = true
    let labelMatches = 0
    let labelWordPrefixes = 0

    for (const token of tokens) {
      const inLabel = label.includes(token)
      const inCategory = category.includes(token)
      const inShortcut = shortcut.includes(token)
      const inKeywords = keywords.some((keyword) => keyword.includes(token))

      if (!inLabel && !inCategory && !inShortcut && !inKeywords) {
        allMatch = false
        break
      }
      if (inLabel) {
        labelMatches++
        if (labelWords.some((word) => word.startsWith(token))) {
          labelWordPrefixes++
        }
      }
    }

    if (!allMatch) continue

    let tier = 4
    if (label.startsWith(foldedQuery)) {
      tier = 0
    } else if (labelWordPrefixes === tokens.length) {
      tier = 1
    } else if (labelMatches === tokens.length) {
      tier = 2
    } else if (labelMatches > 0) {
      tier = 3
    }

    ranked.push({ command, tier, index })
  }

  ranked.sort((a, b) => a.tier - b.tier || a.index - b.index)
  return ranked.map((entry) => entry.command)
}

export function executeCommand(
  id: CommandId,
  getContext: () => CommandPaletteContext,
  handlers: CommandHandlers,
): { executed: boolean; focusTarget?: CommandFocusTarget } {
  const live = getContext()
  if (!isCommandAvailable(id, live)) {
    return { executed: false }
  }
  handlers[id]()
  return { executed: true, focusTarget: DESCRIPTOR_BY_ID[id].focusTarget }
}
