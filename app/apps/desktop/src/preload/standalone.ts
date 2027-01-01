import { contextBridge, ipcRenderer } from 'electron'
import type { StandaloneAPI, StandaloneFrame, StandaloneState, ViewerSaveResult } from '../standalone-types'

// A new file always gets a fresh document. A refresh only changes the locale or Vault.
let listening = false
const standalone: StandaloneAPI = {
  close: () => ipcRenderer.send('standalone:close'),
  listen(show) {
    if (listening || typeof show !== 'function') return
    listening = true
    const button = document.querySelector<HTMLButtonElement>('#save')!
    const image = document.querySelector<HTMLImageElement>('#image')!
    let id: string | undefined
    let generation = 0
    let state: StandaloneState = { locale: 'ru', src: '', canSave: false, save: 'idle' }
    async function refresh() {
      const ticket = ++generation
      try {
        const frame: StandaloneFrame = await ipcRenderer.invoke('standalone:get')
        if (ticket !== generation) return
        const src = state.src || URL.createObjectURL(new Blob([new Uint8Array(frame.bytes)], { type: frame.mime }))
        state = { src, locale: frame.locale, canSave: frame.canSave, save: frame.id === id ? state.save : 'idle' }
        id = frame.id
      } catch {
        if (ticket !== generation) return
        id = undefined
        state = { ...state, canSave: false, save: 'idle' }
      }
      show(state)
    }
    // No renderer-callable save API. Keep the grant inside this isolated world.
    button.addEventListener('click', async event => {
      if (!event.isTrusted || !id || button.hidden || button.disabled || !state.canSave ||
          (state.save !== 'idle' && state.save !== 'failed') || !image.naturalWidth || image.src !== state.src) return
      const grant = id
      state = { ...state, save: 'saving' }
      show(state)
      const result: ViewerSaveResult = await ipcRenderer.invoke('standalone:save', grant).catch(() => false)
      if (id !== grant) return
      state = { ...state, save: result === 'duplicate' ? 'duplicate' : result === true ? 'saved' : 'failed' }
      show(state)
    })
    ipcRenderer.on('standalone:refresh', refresh)
    void refresh()
  },
}

if (window.top === window && location.href === 'app://ui/standalone.html') {
  contextBridge.exposeInMainWorld('standalone', standalone)
}
