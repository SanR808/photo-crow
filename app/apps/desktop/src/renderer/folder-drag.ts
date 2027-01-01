import type { FolderItem } from '@photo-crow/shared-types'
import { CARD_DRAG_MIME } from './card-drag'

export const FOLDER_DRAG_MIME = 'application/x-photocrow-folder'

export type FolderDragPayload = {
  token: string
  vaultId: string
  sessionId: string
  folderId: string
  currentParentId: string | null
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

export function getFolderDescendantIds(
  folderId: string,
  folders: readonly FolderItem[],
): Set<string> {
  const childrenByParent = new Map<string, string[]>()
  for (const folder of folders) {
    if (folder.parentId === null) continue
    let children = childrenByParent.get(folder.parentId)
    if (!children) {
      children = []
      childrenByParent.set(folder.parentId, children)
    }
    children.push(folder.id)
  }

  const visited = new Set<string>([folderId])
  const descendants = new Set<string>()
  const stack = [...(childrenByParent.get(folderId) ?? [])]

  while (stack.length > 0) {
    const id = stack.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    descendants.add(id)
    const children = childrenByParent.get(id)
    if (children) {
      for (const childId of children) {
        if (!visited.has(childId)) stack.push(childId)
      }
    }
  }

  return descendants
}

export function isInternalFolderDragTransfer(
  types: readonly string[] | DOMStringList | null | undefined,
): boolean {
  if (!types) return false
  return (
    hasTransferType(types, FOLDER_DRAG_MIME) &&
    !hasTransferType(types, 'Files') &&
    !hasTransferType(types, CARD_DRAG_MIME)
  )
}

export type FolderDropReason =
  | 'inactive'
  | 'readonly'
  | 'session_mismatch'
  | 'source_missing'
  | 'target_missing'
  | 'self'
  | 'descendant'
  | 'same_parent'
  | 'invalid_transfer'
  | 'token_mismatch'

export type FolderDropVerdict =
  | { allowed: true }
  | { allowed: false; reason: FolderDropReason }

export type CanAcceptFolderDropOptions = {
  ready: boolean
  readOnly: boolean
  purging: boolean
  vaultId: string | null
  sessionId: string | null
  targetParentId: string | null
  folders: readonly FolderItem[]
  transferTypes?: readonly string[] | DOMStringList | null
  transferToken?: string | null
  requireTokenMatch?: boolean
}

export function evaluateFolderDrop(
  drag: FolderDragPayload | null,
  opts: CanAcceptFolderDropOptions,
): FolderDropVerdict {
  if (!drag) {
    return { allowed: false, reason: 'inactive' }
  }
  if (!opts.ready || opts.readOnly || opts.purging) {
    return { allowed: false, reason: 'readonly' }
  }
  if (
    opts.vaultId === null ||
    opts.sessionId === null ||
    drag.vaultId !== opts.vaultId ||
    drag.sessionId !== opts.sessionId
  ) {
    return { allowed: false, reason: 'session_mismatch' }
  }
  if (opts.transferTypes !== undefined && !isInternalFolderDragTransfer(opts.transferTypes)) {
    return { allowed: false, reason: 'invalid_transfer' }
  }
  if (opts.requireTokenMatch) {
    if (
      typeof opts.transferToken !== 'string' ||
      opts.transferToken.length === 0 ||
      opts.transferToken !== drag.token
    ) {
      return { allowed: false, reason: 'token_mismatch' }
    }
  } else if (
    opts.transferToken !== undefined &&
    opts.transferToken !== null &&
    opts.transferToken !== '' &&
    opts.transferToken !== drag.token
  ) {
    return { allowed: false, reason: 'token_mismatch' }
  }

  const byId = new Map<string, FolderItem>()
  for (const folder of opts.folders) {
    byId.set(folder.id, folder)
  }

  const source = byId.get(drag.folderId)
  if (!source) {
    return { allowed: false, reason: 'source_missing' }
  }

  if (opts.targetParentId === null) {
    if (source.parentId === null) {
      return { allowed: false, reason: 'same_parent' }
    }
    return { allowed: true }
  }

  if (opts.targetParentId === drag.folderId) {
    return { allowed: false, reason: 'self' }
  }
  if (!byId.has(opts.targetParentId)) {
    return { allowed: false, reason: 'target_missing' }
  }
  if (source.parentId === opts.targetParentId) {
    return { allowed: false, reason: 'same_parent' }
  }
  if (getFolderDescendantIds(drag.folderId, opts.folders).has(opts.targetParentId)) {
    return { allowed: false, reason: 'descendant' }
  }

  const visited = new Set<string>()
  let cursor: string | null = opts.targetParentId
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor)
    if (cursor === drag.folderId) {
      return { allowed: false, reason: 'descendant' }
    }
    cursor = byId.get(cursor)?.parentId ?? null
  }

  return { allowed: true }
}

export function canAcceptFolderDrop(
  drag: FolderDragPayload | null,
  opts: CanAcceptFolderDropOptions,
): boolean {
  return evaluateFolderDrop(drag, opts).allowed
}
