import type { ClipImport, ClipRequest, ClipStatus, MediaProgress, TaxonomySnapshot, VaultSnapshot } from '@photo-crow/shared-types'
import { clipFingerprint, validateClip, withDownload } from './download'
import type { MediaDownload } from './media-download'

const manual = 'desktop-media'

type Target = {
  status(): Promise<VaultSnapshot>
  getTaxonomy(): Promise<TaxonomySnapshot>
  clipStatus(opId: string, pairingId: string, fingerprint?: string): Promise<ClipStatus>
  importClip(input: ClipImport): Promise<ClipStatus>
  acquireMediaSlot?(opId: string): Promise<void>
  releaseMediaSlot?(opId: string): Promise<void>
}

export function createClipping(
  temp: string, current: (sessionId?: string) => Target, changed: (status: ClipStatus) => void,
  download = withDownload, media?: MediaDownload,
) {
  const pending = new Map<string, {
    controller: AbortController
    pairing: string
    sessionId: string
    fingerprint: string
    progress: MediaProgress
    dispatched(): boolean
    job: Promise<ClipStatus>
  }>()
  const key = (vault: string, id: string) => vault + '/' + id

  async function target(vaultId: string, sessionId: string) {
    const active = current(sessionId)
    const snapshot = await active.status()
    if (snapshot.readOnly || snapshot.vaultId !== vaultId || snapshot.sessionId !== sessionId ||
        active !== current(sessionId)) throw new Error('VAULT_CHANGED')
    return active
  }

  async function status(vaultId: string, sessionId: string, opId: string, pairing: string): Promise<ClipStatus> {
    const active = await target(vaultId, sessionId)
    const task = pending.get(key(vaultId, opId))
    if (task?.pairing === pairing) return { opId, outcome: 'pending' }
    const result = await active.clipStatus(opId, pairing)
    if (active !== current(sessionId)) throw new Error('VAULT_CHANGED')
    return result
  }

  async function clip(raw: ClipRequest, pairing: string, manualMedia = false): Promise<ClipStatus> {
    if (manualMedia !== (pairing === manual)) throw new Error('INVALID_REQUEST')
    const input = validateClip(raw)
    const { vaultId, sessionId, opId } = input
    const fingerprint = clipFingerprint(input)
    const id = key(vaultId, opId)
    const previous = pending.get(id)
    if (previous) {
      await target(vaultId, sessionId)
      if (previous.pairing !== pairing || previous.fingerprint !== fingerprint ||
          previous.sessionId !== sessionId) throw new Error('OP_CONFLICT')
      return previous.job
    }
    if (pending.size >= 2) {
      await target(vaultId, sessionId)
      throw new Error('DOWNLOAD_BUSY')
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])
    let dispatched = false
    const progress: MediaProgress = { phase: 'waiting', bytes: 0 }
    // Register a new job in this turn so cancellation also covers the Vault lookup.
    const job = (async () => {
      const active = await target(vaultId, sessionId)
      const old = await active.clipStatus(opId, pairing, fingerprint)
      if (active !== current(sessionId)) throw new Error('VAULT_CHANGED')
      if (old.outcome !== 'unknown') return old
      signal.throwIfAborted()
      const consume = async (path: string, source?: { url: string; pageUrl?: string }) => {
        signal.throwIfAborted()
        if (active !== current(sessionId)) throw new Error('VAULT_CHANGED')
        progress.phase = 'importing'
        dispatched = true
        return active.importClip({ ...input, ...source, path, pairingId: pairing, fingerprint })
      }
      const runMedia = async () => {
        if (!media || !active.acquireMediaSlot || !active.releaseMediaSlot) throw new Error('TOOL_MISSING')
        // Cancel a waiting reservation immediately. Running work retains its
        // shared F1 slot through process exit, import and temporary cleanup.
        const release = () => active.releaseMediaSlot!(opId).catch(() => {})
        const withdraw = () => { void release() }
        signal.addEventListener('abort', withdraw, { once: true })
        try {
          await active.acquireMediaSlot(opId)
          signal.removeEventListener('abort', withdraw)
          signal.throwIfAborted()
          if (active !== current(sessionId)) throw new Error('VAULT_CHANGED')
          progress.phase = 'downloading'
          return await media(input.url, temp, signal, progress, consume)
        } finally {
          signal.removeEventListener('abort', withdraw)
          await release()
        }
      }
      const result = await (manualMedia ? runMedia() : download(input.url, temp, signal, consume))
      if (active !== current(sessionId)) throw new Error('VAULT_CHANGED')
      changed(result)
      return result
    })().catch(error => {
      const code = error instanceof Error ? error.message : ''
      // All waiters must see the same uncertain outcome once SQLite may have committed.
      if (dispatched) throw new Error(code === 'OP_CONFLICT' ? code : 'UNAVAILABLE')
      if (controller.signal.aborted) throw new Error('DOWNLOAD_CANCELLED')
      if (signal.aborted) throw new Error('DOWNLOAD_TIMEOUT')
      if (manualMedia && ['TOOL_MISSING','TOOL_HASH','TOOL_FAILED','TOOL_BUSY','TOOL_MANIFEST','MEDIA_UNAVAILABLE'].includes(code)) {
        throw new Error(code)
      }
      if (['OP_CONFLICT','VAULT_CHANGED','ADDRESS_DENIED','DOWNLOAD_LIMIT','DOWNLOAD_TIMEOUT','REDIRECT_LIMIT'].includes(code)) {
        throw new Error(code)
      }
      throw new Error('DOWNLOAD_FAILED')
    })
    pending.set(id, { controller, pairing, sessionId, fingerprint, progress, dispatched: () => dispatched, job })
    try {
      return await job
    } finally {
      pending.delete(id)
    }
  }

  return {
    clip: (input: ClipRequest, pairing: string) => clip(input, pairing), status,
    downloadMedia: (input: ClipRequest) => clip(input, manual, true),
    mediaProgress(vaultId: string, sessionId: string, opId: string): MediaProgress {
      const task = pending.get(key(vaultId, opId))
      if (task?.pairing !== manual || task.sessionId !== sessionId) return { phase: 'waiting', bytes: 0 }
      return { ...task.progress }
    },
    async cancelMedia(vaultId: string, sessionId: string, opId: string) {
      return (await this.cancelClip(vaultId, sessionId, opId, manual)).cancelled
    },
    async cancelClip(vaultId: string, sessionId: string, opId: string, pairing: string) {
      await target(vaultId, sessionId)
      const task = pending.get(key(vaultId, opId))
      // A cancellation only signals the download. Once the writer owns it,
      // the original operation must report its actual result.
      if (!task || pairing === 'clipboard' || task.pairing !== pairing || task.sessionId !== sessionId ||
          task.dispatched() || task.controller.signal.aborted) return { cancelled: false }
      task.controller.abort()
      return { cancelled: true }
    },
    async context(folderIds: string[] = []) {
      const active = current()
      const { vaultId, sessionId, vaultName: name, readOnly } = await active.status()
      if (readOnly || current(sessionId) !== active) throw new Error('VAULT_CHANGED')
      const taxonomy = await active.getTaxonomy()
      if (current(sessionId) !== active) throw new Error('VAULT_CHANGED')
      const summary = ({ id, name }: { id: string; name: string }) => ({ id, name })
      // Seed a new browser profile without exposing an unbounded taxonomy.
      const recent = taxonomy.folders.toSorted((a, b) => b.createdAt - a.createdAt || b.sortOrder - a.sortOrder).slice(0, 6)
      const folders = new Map(taxonomy.folders.slice(0, 500).map(folder => [folder.id, folder]))
      for (const folder of recent) folders.set(folder.id, folder)
      if (folderIds.length) {
        const requested = new Set(folderIds)
        for (const folder of taxonomy.folders) if (requested.has(folder.id)) folders.set(folder.id, folder)
      }
      return {
        vaultId, sessionId, name,
        folders: Array.from(folders.values(), ({ id, name, parentId }) => ({ id, name, parentId })),
        recentFolderIds: recent.map(folder => folder.id),
        moreFolders: folders.size < taxonomy.folders.length,
        tags: taxonomy.tags.slice(0, 100).map(summary),
      }
    },
    cancel(which: 'all' | 'clipboard' | 'extension') {
      for (const { pairing, controller } of pending.values()) {
        if (which === 'all' || (pairing !== manual && (which === 'clipboard') === (pairing === 'clipboard'))) controller.abort()
      }
    },
    settle: () => Promise.allSettled([...pending.values()].map(t => t.job)),
  }
}
