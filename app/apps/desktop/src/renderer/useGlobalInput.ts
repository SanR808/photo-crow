import { useEffect } from 'react'
import { isEditableTarget, mapGridShortcut, shouldCopyAssetOnCtrlC } from './keyboard'
import { usePreferencesStore } from './preferences-store'
import { useAppStore } from './store'
import type { OpenAsset, ShellState } from './useShellState'

export function useGlobalInput(shell: ShellState, safeOpenViewer: OpenAsset) {
  const {
    mouseSideNavFolders, mouseForwardReopensViewer, searchInputRef, scrollElRef,
    viewer, viewing, openViewer,
  } = shell

  // Prefer image bytes when the clipboard also contains a source URL.
  useEffect(() => {
    if (viewing) return
    const paste = (event: ClipboardEvent) => {
      const state = useAppStore.getState()
      if (
        event.defaultPrevented ||
        isEditableTarget(event.target) ||
        state.activeDialog ||
        state.session !== 'ready' ||
        state.snapshot?.readOnly
      ) {
        return
      }
      event.preventDefault()
      const fileFromFiles = Array.from(event.clipboardData?.files ?? []).find(file => file.type === 'image/png')
      const fileFromItems = fileFromFiles
        ? undefined
        : Array.from(event.clipboardData?.items ?? [])
            .find(item => item.kind === 'file' && item.type === 'image/png')
            ?.getAsFile() ?? undefined
      const file = fileFromFiles ?? fileFromItems
      const url = event.clipboardData?.getData('text/plain').trim() ?? ''
      void state.pasteClipboardFiles().then(handled => {
        if (handled) return
        if (!file && /^https?:\/\//i.test(url)) state.setDialog({ type: 'capture', tab: 'url', url })
        else void state.pasteImage(file)
      })
    }
    window.addEventListener('paste', paste)
    return () => window.removeEventListener('paste', paste)
  }, [viewing])

  useEffect(() => {
    if (viewing) return
    const onKeyDown = (event: KeyboardEvent) => {
      const state = useAppStore.getState()
      if (state.session !== 'ready' || event.defaultPrevented || event.isComposing) return
      if (state.activeDialog !== null) return

      if (shouldCopyAssetOnCtrlC(event)) {
        if (state.query.scope !== 'trash' && state.selectedIds.length === 1) {
          const asset = state.assets.find(a => a.id === state.selectedIds[0])
          if (asset && (asset.mediaKind === 'image' || asset.mediaKind === 'animation') && asset.status !== 'missing' && !asset.isTrashed) {
            event.preventDefault()
            if (!event.repeat) void state.copyAssetImage(asset.id)
            return
          }
        }
        return
      }

      const shortcut = mapGridShortcut(event, usePreferencesStore.getState().preferences.customShortcuts)
      if (!shortcut) return

      if (shortcut.type === 'focus-search') {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }

      if (shortcut.type === 'undo') {
        if (state.snapshot?.readOnly || isEditableTarget(event.target, event.code)) return
        event.preventDefault()
        void state.undo()
        return
      }

      if (shortcut.type === 'redo') {
        if (state.snapshot?.readOnly || isEditableTarget(event.target, event.code)) return
        event.preventDefault()
        void state.redo()
        return
      }

      if (isEditableTarget(event.target, event.code)) return

      if (shortcut.type === 'open-command-palette') {
        event.preventDefault()
        if (!event.repeat) state.setDialog({ type: 'command-palette' })
        return
      }

      if (shortcut.type === 'open-folder-jump') {
        event.preventDefault()
        if (!event.repeat) state.setDialog({ type: 'folder-jump' })
        return
      }

      if (shortcut.type === 'create-folder') {
        if (state.snapshot?.readOnly) return
        event.preventDefault()
        if (!event.repeat) state.setDialog({ type: 'create-folder', parentId: null })
        return
      }

      if (shortcut.type === 'open-settings') {
        event.preventDefault()
        if (!event.repeat) state.setDialog({ type: 'settings', tab: 'general' })
        return
      }

      if (shortcut.type === 'nav-back') {
        event.preventDefault()
        if (!event.repeat) void state.goBack()
        return
      }

      if (shortcut.type === 'nav-forward') {
        event.preventDefault()
        if (!event.repeat) void state.goForward()
        return
      }

      const ro = Boolean(state.snapshot?.readOnly)
      const inTrash = state.query.scope === 'trash'

      if (shortcut.type === 'window-fullscreen') {
        event.preventDefault()
        if (!event.repeat) void (document.fullscreenElement ? document.exitFullscreen() :
          document.documentElement.requestFullscreen()).catch(() => {})
        return
      }
      if (shortcut.type === 'compare' && !inTrash && state.selectedIds.length >= 2) {
        event.preventDefault()
        if (!event.repeat) openViewer(state.selectedIds[0], false, true)
        return
      }
      if (shortcut.type === 'view') {
        if (inTrash) return
        if (!shortcut.fullscreen && event.target instanceof HTMLButtonElement) return
        event.preventDefault()
        const id = state.activeId ?? state.assets[0]?.id
        if (id && !event.repeat) safeOpenViewer(id, shortcut.fullscreen)
      } else if (shortcut.type === 'open-folder-picker') {
        if (ro || inTrash || (state.selectedIds.length === 0 && !state.activeId)) return
        event.preventDefault()
        state.setDialog({ type: 'folder-picker' })
      } else if (shortcut.type === 'open-tag-picker') {
        if (ro || inTrash || (state.selectedIds.length === 0 && !state.activeId)) return
        event.preventDefault()
        state.setDialog({ type: 'tag-picker' })
      } else if (shortcut.type === 'rename-item') {
        if (ro || inTrash || event.repeat) return
        if (event.target instanceof Element) {
          const folderEl = event.target.closest('[data-folder-id]')
          const folderId = folderEl?.getAttribute('data-folder-id')
          if (folderId) {
            const folder = state.taxonomy.folders.find(f => f.id === folderId)
            if (folder) {
              event.preventDefault()
              state.setDialog({ type: 'rename-folder', folder })
              return
            }
          }
          const tagEl = event.target.closest('[data-tag-id]')
          const tagId = tagEl?.getAttribute('data-tag-id')
          if (tagId) {
            const tag = state.taxonomy.tags.find(t => t.id === tagId)
            if (tag) {
              event.preventDefault()
              state.setDialog({ type: 'rename-tag', tag })
              return
            }
          }
        }
        if (state.selectedIds.length <= 1 && state.activeId) {
          const titleInput = document.querySelector<HTMLInputElement>('[data-testid="inspector-title-input"]')
          if (titleInput) {
            event.preventDefault()
            titleInput.focus()
            titleInput.select()
            return
          }
        }
        if (state.query.scope === 'folder' && state.query.folderId) {
          const folder = state.taxonomy.folders.find(f => f.id === state.query.folderId)
          if (folder) {
            event.preventDefault()
            state.setDialog({ type: 'rename-folder', folder })
          }
        }
      } else if (shortcut.type === 'mark-reviewed') {
        if (ro || inTrash || (state.selectedIds.length === 0 && !state.activeId)) return
        event.preventDefault()
        void state.markReviewedAndAdvance().then(() => {
          if (useAppStore.getState().activeDialog === null) {
            scrollElRef.current?.focus()
          }
        })
      } else if (shortcut.type === 'trash') {
        if (ro || inTrash || (state.selectedIds.length === 0 && !state.activeId)) return
        event.preventDefault()
        void state.trashSelectedOrIds()
      } else if (shortcut.type === 'set-rating') {
        if (ro || inTrash || (state.selectedIds.length === 0 && !state.activeId)) return
        event.preventDefault()
        void state.setRating(shortcut.rating)
      } else if (shortcut.type === 'select-all') {
        event.preventDefault()
        if (!event.repeat) void state.selectAll()
      } else if (shortcut.type === 'step') {
        event.preventDefault()
        const delta = shortcut.direction === 'left' || shortcut.direction === 'up' ? -1 : 1
        state.stepSelection(delta, event.shiftKey)
      } else if (shortcut.type === 'clear-selection') {
        const isEscape = event.code === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey
        if (!isEscape || state.selectedIds.length > 0 || state.selectingAll) {
          event.preventDefault()
          if (state.selectedIds.length > 0 || state.selectingAll) state.clearSelection()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewing, safeOpenViewer])

  useEffect(() => {
    if (viewing) return
    const onMouseDown = (event: MouseEvent) => {
      const state = useAppStore.getState()
      if (state.session !== 'ready' || state.activeDialog !== null) return
      if (!mouseSideNavFolders && !mouseForwardReopensViewer) return
      if (event.button === 3 || event.button === 4) {
        event.preventDefault()
      }
    }
    const onMouseUp = (event: MouseEvent) => {
      const state = useAppStore.getState()
      if (state.session !== 'ready' || state.activeDialog !== null) return
      if (event.button === 3 && mouseSideNavFolders) {
        event.preventDefault()
        void state.goBack()
      } else if (event.button === 4) {
        if (mouseSideNavFolders && state.navForwardStack.length) {
          event.preventDefault()
          void state.goForward()
        } else if (mouseForwardReopensViewer) {
          event.preventDefault()
          viewer.reopen()
        }
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [viewing, viewer.reopen, mouseSideNavFolders, mouseForwardReopensViewer])
}
