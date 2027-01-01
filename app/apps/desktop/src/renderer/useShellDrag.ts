import { useCallback, useEffect, useRef, useState } from 'react'
import { useDragOut } from './useDragOut'
import { CARD_DRAG_MIME } from './card-drag'
import { FOLDER_DRAG_MIME } from './folder-drag'
import { canAcceptExternalDrop, isExternalFileDropTransfer } from './external-drop'
import { useAppStore } from './store'
import type { ShellState } from './useShellState'

export function useShellDrag(shell: ShellState) {
  const {
    snapshot, assets, importing, purging, selectedIds, activeDialog, cardDrag, folderDrag,
    importDropped, beginCardDrag, cancelCardDrag, dropCardsOnFolder, beginFolderDrag, cancelFolderDrag,
    dropFolderOnTarget, viewing, viewingRef, isTrashView, ready, readOnly,
  } = shell
  const externalDropAllowed = canAcceptExternalDrop({
    ready,
    readOnly,
    purging,
    importing,
    hasActiveDialog: activeDialog !== null,
    viewing,
    activeCardDrag: cardDrag !== null,
    activeFolderDrag: folderDrag !== null,
  })
  const [externalDropActive, setExternalDropActive] = useState(false)
  const [externalDropFolderId, setExternalDropFolderId] = useState<string | null>(null)
  const externalDropDepthRef = useRef(0)
  const externalDropHandledRef = useRef(false)
  const vaultChange = useAppStore(s => s.vaultChange)
  const drag = useDragOut(isTrashView ? [] : assets, isTrashView ? [] : selectedIds, snapshot?.sessionId ?? '', vaultChange)

  const clearExternalDrop = useCallback(() => {
    externalDropDepthRef.current = 0
    setExternalDropActive(false)
    setExternalDropFolderId(null)
  }, [])

  const handleExternalHoverFolder = useCallback((folderId: string | null) => {
    setExternalDropFolderId(folderId)
  }, [])

  const handleExternalDropOnFolder = useCallback(
    (folderId: string) => {
      externalDropHandledRef.current = true
      queueMicrotask(() => {
        externalDropHandledRef.current = false
      })
      clearExternalDrop()
      void importDropped({ targetFolderId: folderId })
    },
    [clearExternalDrop, importDropped],
  )

  useEffect(() => {
    if (!externalDropAllowed) clearExternalDrop()
  }, [externalDropAllowed, clearExternalDrop])

  useEffect(() => {
    const checkAllowed = (types?: readonly string[] | DOMStringList | null) => {
      const state = useAppStore.getState()
      return canAcceptExternalDrop({
        ready: state.session === 'ready' && state.snapshot !== null,
        readOnly: Boolean(state.snapshot?.readOnly),
        purging: state.purging,
        importing: state.importing,
        hasActiveDialog: state.activeDialog !== null,
        viewing: viewingRef.current,
        activeCardDrag: state.cardDrag !== null,
        activeFolderDrag: state.folderDrag !== null,
        transferTypes: types,
      })
    }

    const onDragEnter = (event: DragEvent) => {
      if (!isExternalFileDropTransfer(event.dataTransfer?.types)) return
      if (event.isTrusted && checkAllowed(event.dataTransfer?.types)) {
        externalDropDepthRef.current += 1
        setExternalDropActive(true)
      }
    }

    const onDragOver = (event: DragEvent) => {
      if (!isExternalFileDropTransfer(event.dataTransfer?.types)) return
      // Always preventDefault so Electron never navigates to dropped files.
      event.preventDefault()
      if (event.isTrusted && checkAllowed(event.dataTransfer?.types)) {
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        setExternalDropActive(true)
      } else if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'none'
      }
    }

    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget === null) {
        clearExternalDrop()
        return
      }
      if (!isExternalFileDropTransfer(event.dataTransfer?.types)) return
      externalDropDepthRef.current = Math.max(0, externalDropDepthRef.current - 1)
      if (externalDropDepthRef.current === 0) {
        clearExternalDrop()
      }
    }

    const onDrop = (event: DragEvent) => {
      if (!isExternalFileDropTransfer(event.dataTransfer?.types)) return
      event.preventDefault()
      const handled = externalDropHandledRef.current
      externalDropHandledRef.current = false
      clearExternalDrop()
      if (handled || !event.isTrusted || !checkAllowed(event.dataTransfer?.types)) return
      void importDropped({ targetFolderId: null })
    }

    const onCancel = () => clearExternalDrop()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clearExternalDrop()
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('blur', onCancel)
    window.addEventListener('dragend', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('dragend', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [clearExternalDrop, importDropped])

  const handleStartFolderDrag = useCallback(
    (event: React.DragEvent, anchorAssetId?: string) => {
      if (!event.dataTransfer) { event.preventDefault(); return }
      const payload = beginCardDrag(anchorAssetId)
      if (!payload) {
        event.preventDefault()
        return
      }
      event.dataTransfer.effectAllowed = 'copy'
      event.dataTransfer.setData(CARD_DRAG_MIME, payload.token)
    },
    [beginCardDrag],
  )

  const handleEndFolderDrag = useCallback(() => {
    cancelCardDrag()
  }, [cancelCardDrag])

  const handleDropCardsOnFolder = useCallback(
    async (folderId: string, token: string) => {
      await dropCardsOnFolder(folderId, token)
    },
    [dropCardsOnFolder],
  )

  const handleStartFolderTreeDrag = useCallback(
    (event: React.DragEvent, folderId: string) => {
      const payload = beginFolderDrag(folderId)
      if (!payload) {
        event.preventDefault()
        return
      }
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(FOLDER_DRAG_MIME, payload.token)
    },
    [beginFolderDrag],
  )

  const handleEndFolderTreeDrag = useCallback(() => {
    cancelFolderDrag()
  }, [cancelFolderDrag])

  const handleDropFolderOnTarget = useCallback(
    (newParentId: string | null, token: string) => dropFolderOnTarget(newParentId, token),
    [dropFolderOnTarget],
  )

  useEffect(() => {
    if (!cardDrag) return
    const onCancel = () => cancelCardDrag()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancelCardDrag()
      }
    }
    window.addEventListener('dragend', onCancel)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('dragend', onCancel)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [cardDrag, cancelCardDrag])

  useEffect(() => {
    if (!folderDrag) return
    const onCancel = () => cancelFolderDrag()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancelFolderDrag()
      }
    }
    window.addEventListener('dragend', onCancel)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('dragend', onCancel)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [folderDrag, cancelFolderDrag])

  return {
    externalDropAllowed, externalDropActive, externalDropFolderId, drag, handleExternalHoverFolder,
    handleExternalDropOnFolder, handleStartFolderDrag, handleEndFolderDrag, handleDropCardsOnFolder,
    handleStartFolderTreeDrag, handleEndFolderTreeDrag, handleDropFolderOnTarget,
  }
}
