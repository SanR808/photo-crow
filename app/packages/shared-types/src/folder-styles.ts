export const FOLDER_ICONS = [
  'default', 'portrait', 'landscape', 'games', 'architecture', 'transport', 'leaf',
  'paw', 'sun', 'brush', 'cube', 'video', 'layout', 'type', 'palette', 'shirt',
  'sword', 'book', 'music', 'star', 'heart', 'fire', 'bolt', 'bookmark', 'archive', 'globe',
] as const

export const FOLDER_COLORS = {
  default: null, blue: '#659DFF', teal: '#33C3BA', green: '#73C46A',
  amber: '#EFB744', orange: '#FF9248', coral: '#FA746F', pink: '#E77DBA',
  purple: '#AB8BFA', neutral: '#96A1B5',
} as const

export type FolderIconId = typeof FOLDER_ICONS[number]
export type FolderStyle = {
  iconId: FolderIconId
  colorHex: typeof FOLDER_COLORS[keyof typeof FOLDER_COLORS]
}
export type FolderStyles = Record<string, FolderStyle>

export function isFolderStyle(value: unknown): value is FolderStyle {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const style = value as FolderStyle
  return Object.keys(style).length === 2 && Object.hasOwn(value, 'iconId') &&
    Object.hasOwn(value, 'colorHex') && FOLDER_ICONS.includes(style.iconId) &&
    Object.values(FOLDER_COLORS).includes(style.colorHex)
}
