import { lstatSync } from 'node:fs'
import type { DragGrant, DragItem } from '@photo-crow/shared-types'
import { safePath } from '../../../../packages/storage/src/path'

function matches(grants: DragGrant[], session: string, items: DragItem[]) {
  return grants.length === items.length && grants.every((grant, i) =>
    grant.kind === 'drag' && grant.session === session &&
    grant.id === items[i].id && grant.contentRev === items[i].contentRev,
  )
}

export class DragGrants {
  private generation = 0
  private ready?: DragGrant[]
  private readonly getRoot: () => string

  constructor(rootProvider: string | (() => string)) {
    this.getRoot = typeof rootProvider === 'function' ? rootProvider : () => rootProvider
  }

  reset() {
    this.generation++
    this.ready = undefined
  }

  async prepare(session: string, items: DragItem[], authorize: () => Promise<DragGrant[]>) {
    this.reset()
    if (items.length === 0) return false
    const generation = this.generation
    const grants = await authorize()
    if (generation !== this.generation || !matches(grants, session, items)) return false
    this.ready = grants
    return true
  }

  // No database call, async work or partial list at the native gesture boundary.
  files(session: string, items: DragItem[]): string[] | null {
    const grants = this.ready
    if (!grants) return null
    if (!matches(grants, session, items)) {
      this.reset()
      return null
    }
    const root = this.getRoot()
    try {
      return grants.map(grant => {
        if (/^\.photocrow(?:\/|$)/i.test(grant.rel)) throw new Error('Protected path')
        const path = safePath(root, grant.rel)
        if (path !== grant.file) throw new Error('Path changed')
        const stat = lstatSync(path, { bigint: true })
        if (!stat.isFile() || stat.nlink < 1n || String(stat.dev) !== grant.dev ||
          String(stat.ino) !== grant.ino || stat.size !== BigInt(grant.size) ||
          String(stat.mtimeNs) !== grant.mtimeNs || String(stat.ctimeNs) !== grant.ctimeNs) {
          throw new Error('Original changed')
        }
        return path
      })
    } catch {
      this.reset()
      return null
    }
  }
}
