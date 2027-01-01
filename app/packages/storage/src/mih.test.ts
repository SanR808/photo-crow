import { describe, expect, it } from 'vitest'
import { hamming, MihSearch } from './mih'

function hash(...positions: number[]) {
  const out = new Uint8Array(8)
  for (const bit of positions) out[bit >>> 3] |= 128 >>> (bit & 7)
  return out
}

describe('H1.2 · Multi-Index Hashing', () => {
  it('counts all 64 bits, including both ends of a sliced SQLite blob', () => {
    const view = Buffer.from('ff8000000000000001ff', 'hex').subarray(1, 9)
    expect(hamming(view, hash(0, 63))).toBe(0)
    expect(hamming(view, hash(0))).toBe(1)
    expect(hamming(hash(), view)).toBe(2)
    expect(hamming(hash(), Buffer.alloc(8, 255))).toBe(64)
  })

  it('requires each of the 69 probes in turn as the only matching block', () => {
    const blocks = [0, 13, 26, 39, 52]
    for (const start of blocks) {
      const otherBits = blocks.filter(b => b !== start).flatMap(b => [b, b + 1])
      const exact = new MihSearch([hash(), hash(...otherBits)])
      expect(exact.next(2).pairs).toEqual([{ left: 0, right: 1, distance: 8 }])
      for (let bit = start; bit < Math.min(start + 13, 64); bit++) {
        const hashes = [hash(), hash(...otherBits, bit)]
        expect(new MihSearch(hashes).next(2).pairs).toEqual([])
        expect(new MihSearch(hashes, 9).next(2).pairs).toEqual([{ left: 0, right: 1, distance: 9 }])
      }
    }
  })

  it('resumes a bucket with one result per page, without self-pairs or repeats', () => {
    const hashes = [hash(), hash(63), hash(), hash(), hash(63), hash(), hash(0)]
    const search = new MihSearch(hashes, 0)
    const result: string[] = []
    for (let i = 0; i < 10; i++) {
      const page = search.next(1)
      expect(page.pairs.length).toBeLessThanOrEqual(1)
      for (const pair of page.pairs) result.push([pair.left, pair.right, pair.distance].join('/'))
      if (page.done) break
    }
    expect(result.sort()).toEqual(['0/2/0', '0/3/0', '0/5/0', '1/4/0', '2/3/0', '2/5/0', '3/5/0'])
    expect(search.next(1)).toEqual({ pairs: [], scanned: hashes.length, done: true })
  })

  it('yields on a long chain of rejected candidates and keeps progress until the last row', () => {
    const hashes = Array.from({ length: 600 }, (_, i) => {
      const value = hash()
      value[6] = i >>> 8
      value[7] = i & 255
      return value
    })
    const search = new MihSearch(hashes, 0)
    let page = search.next(100_000)
    expect(page.done).toBe(false)
    expect(page.scanned).toBeGreaterThan(0)
    expect(page.scanned).toBeLessThan(hashes.length)
    for (let i = 0; i < 200 && !page.done; i++) {
      expect(page.pairs).toEqual([])
      const scanned = page.scanned
      page = search.next(100_000)
      expect(page.scanned).toBeGreaterThanOrEqual(scanned)
    }
    expect(page).toEqual({ pairs: [], scanned: hashes.length, done: true })
  })

  it('handles short inputs and rejects unsupported radii, malformed hashes and invalid limits', () => {
    expect(new MihSearch([]).next(1)).toEqual({ pairs: [], scanned: 0, done: true })
    expect(new MihSearch([hash()]).next(1)).toEqual({ pairs: [], scanned: 1, done: true })
    for (const width of [0, 7, 9]) {
      expect(() => new MihSearch([new Uint8Array(width)]).next(1)).toThrow('INVALID_PHASH')
      expect(() => hamming(hash(), new Uint8Array(width))).toThrow('INVALID_PHASH')
    }
    for (const threshold of [-1, 10, 1.5, NaN, Infinity]) {
      expect(() => new MihSearch([], threshold)).toThrow('INVALID_THRESHOLD')
    }
    for (const limit of [-1, 0, 1.5, NaN, Infinity]) {
      expect(() => new MihSearch([]).next(limit)).toThrow('INVALID_LIMIT')
    }
  })
})
