import { CARD_DRAG_MIME } from './card-drag'
import { FOLDER_DRAG_MIME } from './folder-drag'

function hasTransferType(
  types: readonly string[] | DOMStringList,
  target: string,
): boolean {
  if ('contains' in types && typeof types.contains === 'function') {
    return types.contains(target)
  }
  if ('includes' in types && typeof types.includes === 'function') {
    return types.includes(target)
  }
  return Array.from(types).includes(target)
}

export function isExternalFileDropTransfer(
  types: readonly string[] | DOMStringList | null | undefined,
): boolean {
  if (!types) return false
  return (
    hasTransferType(types, 'Files') &&
    !hasTransferType(types, CARD_DRAG_MIME) &&
    !hasTransferType(types, FOLDER_DRAG_MIME)
  )
}

export type CanAcceptExternalDropOptions = {
  ready: boolean
  readOnly: boolean
  purging: boolean
  importing: boolean
  hasActiveDialog: boolean
  viewing: boolean
  activeCardDrag: boolean
  activeFolderDrag: boolean
  transferTypes?: readonly string[] | DOMStringList | null
}

export function canAcceptExternalDrop(opts: CanAcceptExternalDropOptions): boolean {
  if (
    !opts.ready ||
    opts.readOnly ||
    opts.purging ||
    opts.importing ||
    opts.hasActiveDialog ||
    opts.viewing ||
    opts.activeCardDrag ||
    opts.activeFolderDrag
  ) {
    return false
  }
  if (opts.transferTypes !== undefined) {
    return isExternalFileDropTransfer(opts.transferTypes)
  }
  return true
}
