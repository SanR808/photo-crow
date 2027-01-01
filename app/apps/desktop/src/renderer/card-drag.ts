import type { AssetScope } from '@photo-crow/shared-types'

export const CARD_DRAG_MIME = 'application/x-photocrow-cards'
const FOLDER_DRAG_MIME = 'application/x-photocrow-folder'

export type CardDragPayload = {
  token: string
  vaultId: string
  sessionId: string
  assetIds: string[]
  sourceCardId: string | null
}

function dedupePreserveOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

export function resolveCardDragIds(
  selectedIds: readonly string[],
  anchorAssetId?: string | null,
): string[] {
  const uniqueSelected = dedupePreserveOrder(selectedIds)
  if (anchorAssetId !== null && anchorAssetId !== undefined) {
    if (uniqueSelected.includes(anchorAssetId)) {
      return uniqueSelected
    }
    return [anchorAssetId]
  }
  return uniqueSelected
}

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

export function isInternalCardDragTransfer(
  types: readonly string[] | DOMStringList | null | undefined,
): boolean {
  if (!types) return false
  return (
    hasTransferType(types, CARD_DRAG_MIME) &&
    !hasTransferType(types, 'Files') &&
    !hasTransferType(types, FOLDER_DRAG_MIME)
  )
}

export type CanAcceptCardDropOptions = {
  ready: boolean
  readOnly: boolean
  purging: boolean
  scope: AssetScope
  vaultId: string | null
  sessionId: string | null
  targetFolderId: string
  validFolderIds: ReadonlySet<string>
  transferTypes?: readonly string[] | DOMStringList | null
  transferToken?: string | null
  requireTokenMatch?: boolean
}

export function canAcceptCardDrop(
  drag: CardDragPayload | null,
  opts: CanAcceptCardDropOptions,
): boolean {
  if (!drag || drag.assetIds.length === 0) return false
  if (!opts.ready || opts.readOnly || opts.purging || opts.scope === 'trash') return false
  if (
    opts.vaultId === null ||
    opts.sessionId === null ||
    drag.vaultId !== opts.vaultId ||
    drag.sessionId !== opts.sessionId
  ) {
    return false
  }
  if (!opts.validFolderIds.has(opts.targetFolderId)) return false
  if (opts.transferTypes !== undefined && !isInternalCardDragTransfer(opts.transferTypes)) {
    return false
  }
  if (opts.requireTokenMatch) {
    return (
      typeof opts.transferToken === 'string' &&
      opts.transferToken.length > 0 &&
      opts.transferToken === drag.token
    )
  }
  if (opts.transferToken !== undefined && opts.transferToken !== null && opts.transferToken !== '') {
    return opts.transferToken === drag.token
  }
  return true
}
