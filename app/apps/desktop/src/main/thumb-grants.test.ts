import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { serveMedia } from './media'
import { ThumbGrants } from './thumb-grants'

describe('FS-07/08 · ERR-086 thumbnail revocation during delivery', () => {
  const session = randomUUID()
  const req = { kind: 'thumb', id: randomUUID(), rev: 1, size: 'sm', recipe: 'v1', gen: 1, session } as const
  const grant = {
    kind: 'thumb', gen: 1, recipe: 'v1', rel: '.photocrow/thumbs/sm/ab/test.webp',
    dev: '1', ino: '2', size: 5, mime: 'image/webp',
  } as const
  const obtain = async () => grant

  function openGrants() {
    const grants = new ThumbGrants()
    grants.open({ vaultId: randomUUID(), sessionId: session, thumbGen: 1 })
    return grants
  }

  it('ERR-089 · repeats a pending permission check and checks warm grants across successive scans', async () => {
    const grants = openGrants()
    let calls = 0
    const read = async () => { calls++; return grant }
    const pending = grants.authorize(req, read)
    grants.reconciled()
    const cold = await pending
    const warm = await grants.authorize(req, read)
    expect(calls).toBe(2)
    expect(cold.current() && warm.current()).toBe(true)
    grants.reconciled()
    expect(warm.current()).toBe(false)
    const verifying = warm.revalidate()
    grants.reconciled()
    await verifying
    expect(calls).toBe(4)
    expect(warm.current()).toBe(true)
    expect(cold.current()).toBe(false)
    await expect(grants.authorize(req, async () => { throw Error('conflict') })).rejects.toThrow('conflict')
    warm.release()
    cold.release()
  })

  it.each(['replacement', 'revision', 'trash', 'session', 'generation'])(
    'ERR-089 · a %s cannot regain a grant during revalidation', async reason => {
      const grants = openGrants()
      ;(await grants.authorize(req, obtain)).release()
      const warm = await grants.authorize(req, async () => {
        if (reason === 'revision') throw Error('MEDIA_DENIED')
        if (reason === 'replacement') return { ...grant, ino: 'other' }
        if (reason === 'trash') grants.invalidate([req.id])
        if (reason === 'session') grants.reset()
        if (reason === 'generation') grants.advance(2)
        return grant
      })
      grants.reconciled()
      await expect(warm.revalidate()).rejects.toThrow('MEDIA_DENIED')
      expect(warm.current()).toBe(false)
      warm.release()
    })

  it.each(['cold', 'warm'])('revokes both overlapping grants for one %s key, leaving other IDs valid', async mode => {
    const grants = openGrants()
    if (mode === 'warm') (await grants.authorize(req, obtain)).release()
    const [first, second] = await Promise.all([grants.authorize(req, obtain), grants.authorize(req, obtain)])
    const other = await grants.authorize({ ...req, id: randomUUID() }, obtain)
    expect([first.current(), second.current()]).toEqual([true, true])
    grants.invalidate([req.id])
    expect([first.current(), second.current(), other.current()]).toEqual([false, false, true])
    await expect(grants.authorize(req, async () => { throw Error('trashed') })).rejects.toThrow('trashed')
    other.release()
  })

  it('keeps evicted deliveries valid until their own ID is revoked', async () => {
    const grants = openGrants()
    const first = await grants.authorize(req, obtain)
    const other = await grants.authorize({ ...req, id: randomUUID() }, obtain)
    for (let rev = 2; rev <= 2001; rev++) {
      const next = await grants.authorize({ ...req, rev }, obtain)
      next.release()
    }
    await expect(grants.authorize(req, async () => { throw Error('evicted') })).rejects.toThrow('evicted')
    expect(first.current()).toBe(true)
    grants.invalidate([req.id])
    expect([first.current(), other.current()]).toEqual([false, true])
    other.release()
  })

  it('rejects a pending reply after invalidation even when the key is authorized again', async () => {
    const grants = openGrants()
    const pending = grants.authorize(req, obtain)
    grants.invalidate([req.id])
    const fresh = await grants.authorize(req, obtain)
    await expect(pending).rejects.toThrow('MEDIA_DENIED')
    expect(fresh.current()).toBe(true)
    fresh.release()
  })

  it('releases only the finished request on an early route denial', async () => {
    const grants = openGrants()
    const first = await grants.authorize(req, async () => ({ ...grant, rel: 'outside.webp' }))
    const second = await grants.authorize(req, obtain)
    const url = `crow-media://thumb/sm/${req.id}?rev=1&recipe=v1&session=${session}&g=1`
    const response = await serveMedia(new Request(url), '', async () => first)
    expect(response.status).toBe(403)
    expect([first.current(), second.current()]).toEqual([false, true])
    second.release()
    expect(second.current()).toBe(false)
  })
})
