// From app/: node.exe --experimental-strip-types packages/storage/src/mih.art01.ts
import { spawnSync } from 'node:child_process'
import { cpus, release, totalmem } from 'node:os'
import { performance } from 'node:perf_hooks'

const { MihSearch }: typeof import('./mih') = await import(new URL('./mih.ts', import.meta.url).href)
const count = 10_000
const seed = 0x50c009
const threshold = 8
const limit = 4096
const distances = [0, 1, 8, 9]
const cases = ['mixed', 'zero', 'identical']
const ms = (value: number) => Number(value.toFixed(3))

function inputs(name: string) {
  if (name !== 'mixed') {
    return Array.from({ length: count }, () => new Uint8Array(8).fill(name === 'zero' ? 0 : 0xa5))
  }
  let state = seed
  function byte() {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 24
  }
  // Place each edited copy half a collection away from its source.
  const originals = Array.from({ length: count / 2 }, () => Uint8Array.from({ length: 8 }, byte))
  const copies = originals.map((value, i) => {
    const copy = value.slice()
    const shift = byte()
    for (let j = 0; j < distances[i % distances.length]; j++) {
      const bit = (shift + j * 13) % 64
      copy[bit >>> 3] ^= 128 >>> (bit & 7)
    }
    return copy
  })
  return originals.concat(copies)
}

// Independent oracle. Exhaust all unordered pairs using two 32-bit words and
// clear the lowest set bit on each iteration. No MIH tables or hamming() here.
function bruteForce(hashes: Uint8Array[]) {
  const start = performance.now()
  const words = new Uint32Array(count * 2)
  const bytes = new Uint8Array(words.buffer)
  hashes.forEach((hash, i) => bytes.set(hash, i * 8))
  const expected = new Map<number, number>()
  const histogram = new Array<number>(65).fill(0)
  for (let right = 1; right < count; right++) {
    for (let left = 0; left < right; left++) {
      let a = words[left * 2] ^ words[right * 2]
      let b = words[left * 2 + 1] ^ words[right * 2 + 1]
      let distance = 0
      while (a) { a &= a - 1; distance++ }
      while (b) { b &= b - 1; distance++ }
      if (right === left + count / 2 && distance !== distances[left % distances.length]) {
        throw new Error('Incorrect ART-01 boundary fixture')
      }
      histogram[distance]++
      if (distance <= threshold) expected.set(right * count + left, distance)
    }
  }
  return { expected, histogram, ms: ms(performance.now() - start) }
}

function measure(name: string) {
  const hashes = inputs(name)
  const oracle = name === 'mixed' ? bruteForce(hashes) : null
  const comparisons = count * (count - 1) / 2
  const expectedPairs = oracle?.expected.size ?? comparisons
  const seen = new Uint32Array(count)
  let lastRight = 0
  let scanned = 0
  let pairs = 0
  let pages = 0
  let largestPage = 0
  let maxNextMs = 0
  const before = process.memoryUsage()
  const peak = { ...before }
  const start = performance.now()
  const search = new MihSearch(hashes, threshold)
  let searchMs = performance.now() - start
  for (;;) {
    const t = performance.now()
    const page = search.next(limit)
    const elapsed = performance.now() - t
    searchMs += elapsed
    maxNextMs = Math.max(maxNextMs, elapsed)
    pages++
    largestPage = Math.max(largestPage, page.pairs.length)
    if (page.pairs.length > limit || page.scanned < scanned || page.scanned > count ||
        page.done !== (page.scanned === count)) throw new Error('Invalid ART-01 page')
    scanned = page.scanned
    for (const { left, right, distance } of page.pairs) {
      // With nondecreasing right, one stamp per left proves uniqueness across
      // page boundaries even for 49,995,000 matches. Never retain output pages.
      if (!(0 <= left && left < right && right < count && right >= lastRight) || seen[left] === right) {
        throw new Error('Invalid or repeated ART-01 pair')
      }
      seen[left] = lastRight = right
      const expected = oracle ? oracle.expected.get(right * count + left) : 0
      if (distance !== expected) throw new Error('Unexpected ART-01 pair or distance')
      pairs++
    }
    if (pages % 32 === 1 || page.done) {
      const sample = process.memoryUsage()
      for (const key of ['rss', 'heapUsed', 'heapTotal', 'arrayBuffers', 'external'] as const) {
        peak[key] = Math.max(peak[key], sample[key])
      }
    }
    if (page.done) break
  }
  if (pairs !== expectedPairs) throw new Error('Missing ART-01 pairs')
  return {
    name, comparisons, expectedPairs, pairs, scanned, pages, largestPage, duplicates: 0,
    bruteForce: oracle && { ms: oracle.ms, histogram: oracle.histogram },
    searchMs: ms(searchMs), maxNextMs: ms(maxNextMs), searchAndCheckMs: ms(performance.now() - start),
    memoryBytes: { before, sampledPeak: peak }, processMaxRssKiB: process.resourceUsage().maxRSS,
  }
}

// One fresh process per corpus keeps the RSS high-water marks independent.
const name = process.argv[2]
if (name === undefined) {
  const series = cases.map(dataset => {
    const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1], dataset], { encoding: 'utf8' })
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error(dataset + ' failed: ' + child.stderr)
    return JSON.parse(child.stdout)
  })
  console.log(JSON.stringify({
    id: 'BM-009', check: 'ART-01', count, seed, threshold, limit, distances,
    node: process.version, cpu: cpus()[0].model, ram: totalmem(), os: process.platform + '-' + release(), series,
  }))
} else {
  if (!cases.includes(name)) throw new Error('Unknown ART-01 corpus')
  console.log(JSON.stringify(measure(name)))
}
