import { createHash } from 'node:crypto'
import type { TagAssignment } from '@photo-crow/shared-types'
import type { VaultHandle } from '../../../../packages/storage/src/index'
import { safeDomainError } from '../../../../packages/storage/src/fts'

type Writer = Pick<VaultHandle, 'vaultId' | 'sessionId' | 'readOnly' | 'setAssetsTag'>

// One handler per data process. The synchronous transaction cannot interleave
// with another packet. Never evict a completed key while this writer is alive.
export function createTagAssignmentHandler() {
  const requests = new Map<string, { digest: string; failure?: string }>()
  return (vault: Writer, request: TagAssignment): void => {
    const { vaultId, sessionId, requestId, tagId, assetIds, undoGroupId } = request
    if (vault.readOnly) throw safeDomainError('READ_ONLY')
    if (vaultId !== vault.vaultId || sessionId !== vault.sessionId) throw safeDomainError('CONFLICT_STALE')

    const digest = createHash('sha256')
      .update(JSON.stringify([vaultId, sessionId, tagId, assetIds, undoGroupId]))
      .digest('hex')
    const previous = requests.get(requestId)
    if (previous) {
      if (digest !== previous.digest) throw safeDomainError('OP_CONFLICT')
      if (previous.failure) throw safeDomainError(previous.failure)
      return
    }

    // Keep only the fingerprint and outcome, never the selection or native error.
    try {
      vault.setAssetsTag(assetIds, tagId, true, undoGroupId)
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined
      requests.set(requestId, { digest, failure: typeof code === 'string' && code ? code : 'STORAGE_UNAVAILABLE' })
      throw err
    }
    requests.set(requestId, { digest })
  }
}
