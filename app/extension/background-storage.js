export const api = globalThis.browser ?? globalThis.chrome
export const gecko = api.runtime.getURL('').startsWith('moz-extension://')

// Firefox content scripts can access storage.local without setAccessLevel.
// Keep the same persistent records in the extension page's private origin.
// Never fall back to an unrestricted storage area on an IndexedDB error.
function privateArea() {
  let connection
  function open() {
    return connection ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('photo-crow', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('state')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }

  async function transact(mode, run) {
    const db = await open()
    return new Promise((resolve, reject) => {
      const tx = db.transaction('state', mode)
      tx.onabort = () => reject(tx.error || new Error('FAILED'))
      const result = {}
      tx.oncomplete = () => resolve(result)
      try { run(tx.objectStore('state'), result) }
      catch (error) { tx.abort(); reject(error) }
    })
  }

  return {
    get: keys => transact('readonly', (store, result) => {
      for (const key of [keys].flat()) {
        const request = store.get(key)
        request.onsuccess = () => {
          if (request.result !== undefined) result[key] = request.result
        }
      }
    }),
    set: values => transact('readwrite', store => {
      for (const [key, value] of Object.entries(values)) store.put(value, key)
    }),
    remove: keys => transact('readwrite', store => {
      for (const key of [keys].flat()) store.delete(key)
    }),
    clear: () => transact('readwrite', store => store.clear())
  }
}

export const local = gecko ? privateArea() : api.storage.local
export const trusted = gecko ? Promise.resolve() : local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
