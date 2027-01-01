import { isDeepStrictEqual } from 'node:util'
import type { MediaGrant, ThumbProgress, VaultSnapshot } from '@photo-crow/shared-types'
import type { MediaRouteRequest } from './media'

type ThumbRequest = Extract<MediaRouteRequest, { kind: 'thumb' }>
type Scope = Pick<VaultSnapshot, 'vaultId' | 'sessionId' | 'thumbGen'>
const MAX_THUMB_CACHE = 2000

// A scope is replaced, never mutated. Even a delayed reply with the *new*
// generation cannot be used to answer a URL from the previous scope.
export class ThumbGrants {
  private scope?: Scope
  private suspended?: Scope
  private cache = new Map<string, { grant: MediaGrant; id: string }>()
  // A request stays revocable through open/stat even if another reply replaces
  // its cache entry or the entry is evicted. The route releases it in finally.
  private active = new Set<{ id: string }>()
  private scan = 0

  // A scan can invalidate individual revisions and introduce conflicts without
  // changing thumbGen. Keep tickets revocable while the owner checks them again.
  reconciled() {
    this.scan++
    this.cache.clear()
  }

  invalidate(ids: string[]) {
    const revoked = new Set(ids)
    for (const ticket of this.active) if (revoked.has(ticket.id)) this.active.delete(ticket)
    for (const [key, { id }] of this.cache) if (revoked.has(id)) this.cache.delete(key)
  }

  private replaceScope(scope?: Scope) {
    this.scope = scope
    this.active.clear()
    this.cache.clear()
  }

  reset() {
    this.replaceScope()
    this.suspended = undefined
  }

  open({ vaultId, sessionId, thumbGen }: Scope) {
    if (this.scope?.sessionId === sessionId && this.scope.vaultId === vaultId) {
      this.advance(thumbGen)
      return
    }
    this.replaceScope({ vaultId, sessionId, thumbGen })
  }

  advance(thumbGen: number) {
    if (!this.scope || thumbGen <= this.scope.thumbGen) return
    this.replaceScope({ ...this.scope, thumbGen })
  }

  async regenerate(run: () => Promise<ThumbProgress>) {
    // Retire existing permissions immediately, including cache hits while the
    // worker has not yet announced the new generation.
    if (!this.scope || this.suspended) throw new Error('STORAGE_UNAVAILABLE')
    const scope = { ...this.scope }
    this.suspended = scope
    this.replaceScope(scope)
    try {
      const progress = await run()
      if (this.suspended === scope) this.advance(progress.generation)
      return progress
    } finally {
      if (this.suspended === scope) {
        this.suspended = undefined
        this.cache.clear()
      }
    }
  }

  async authorize(req: ThumbRequest, obtain: () => Promise<MediaGrant>) {
    const scope = this.scope
    if (!scope || scope === this.suspended || req.session !== scope.sessionId || (req.gen ?? scope.thumbGen) !== scope.thumbGen) {
      throw new Error('MEDIA_DENIED')
    }
    const key = [req.id, req.rev, req.size, req.recipe].join(':')
    const cached = this.cache.get(key)
    const ticket = { id: req.id }
    this.active.add(ticket)
    let checked = this.scan
    const active = () => scope === this.scope && this.active.has(ticket)
    const current = () => active() && checked === this.scan
    const release = () => { this.active.delete(ticket) }

    const read = async (expected?: MediaGrant) => {
      while (active()) {
        const scan = this.scan
        const grant = await obtain()
        if (scan !== this.scan) continue
        if (!active() || grant.kind !== 'thumb' || grant.gen !== scope.thumbGen || grant.recipe !== req.recipe) break
        if (expected && !isDeepStrictEqual(grant, expected)) break
        checked = scan
        return grant
      }
      throw new Error('MEDIA_DENIED')
    }

    try {
      const grant = cached?.grant ?? await read()
      if (!active()) throw new Error('MEDIA_DENIED')
      if (!cached && current()) {
        if (this.cache.size >= MAX_THUMB_CACHE && !this.cache.has(key)) {
          const oldest = this.cache.keys().next().value
          if (oldest !== undefined) this.cache.delete(oldest)
        }
        this.cache.set(key, { grant, id: req.id })
      }
      // Never substitute a different WebP or source under an already open handle.
      const revalidate = () => {
        if (!active() || checked === this.scan) return
        return read(grant)
      }
      return { ...grant, current, release, revalidate }
    } catch (error) {
      release()
      throw error
    }
  }
}
