const bits = new Uint8Array(256)
for (let i = 1; i < bits.length; i++) bits[i] = bits[i >>> 1] + (i & 1)

function checkHash(hash: Uint8Array) {
  if (!(hash instanceof Uint8Array) || hash.length !== 8) throw new RangeError('INVALID_PHASH')
}

function distance64(a: Uint8Array, b: Uint8Array) {
  let distance = 0
  for (let i = 0; i < 8; i++) distance += bits[a[i] ^ b[i]]
  return distance
}

export function hamming(a: Uint8Array, b: Uint8Array): number {
  checkHash(a)
  checkHash(b)
  return distance64(a, b)
}

// Big-endian, 13 + 13 + 13 + 13 + 12. Never pack the full hash into a Number.
function split(hash: Uint8Array) {
  checkHash(hash)
  return [
    (hash[0] << 5) | (hash[1] >>> 3),
    ((hash[1] & 7) << 10) | (hash[2] << 2) | (hash[3] >>> 6),
    ((hash[3] & 63) << 7) | (hash[4] >>> 1),
    ((hash[4] & 1) << 12) | (hash[5] << 4) | (hash[6] >>> 4),
    ((hash[6] & 15) << 8) | hash[7],
  ]
}

type Pair = { left: number; right: number; distance: number }
const widths = [13, 13, 13, 13, 12]
const stepsPerPage = 16_384

// The caller owns an immutable snapshot for the lifetime of this cursor.
// Bucket chains use 1-based indices with zero as the end marker.
export class MihSearch {
  private readonly hashes: readonly Uint8Array[]
  private readonly threshold: number
  private readonly heads = widths.map(width => new Uint32Array(1 << width))
  private readonly links: Uint32Array
  private readonly seen: Uint32Array
  private right = 0
  private keys: number[] = []
  private block = 0
  private variant = 0
  private cursor = 0

  constructor(hashes: readonly Uint8Array[], threshold = 8) {
    // Missing all five probes of radius one requires at least ten differing bits.
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 9) throw new RangeError('INVALID_THRESHOLD')
    this.hashes = hashes
    this.threshold = threshold
    this.links = new Uint32Array(hashes.length * widths.length)
    this.seen = new Uint32Array(hashes.length)
  }

  // scanned counts completed rows. A page can end mid-bucket, even with no hits.
  next(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('INVALID_LIMIT')
    const pairs: Pair[] = []
    let budget = stepsPerPage
    while (budget-- > 0 && this.right < this.hashes.length && pairs.length < limit) {
      const right = this.right
      if (this.cursor) {
        const left = this.cursor - 1
        this.cursor = this.links[left * widths.length + this.block]
        // Each right starts a new generation. Row 0 has no earlier candidates.
        if (this.seen[left] === right) continue
        this.seen[left] = right
        const distance = distance64(this.hashes[left], this.hashes[right])
        if (distance <= this.threshold) pairs.push({ left, right, distance })
      } else if (this.block === widths.length) {
        // Publish only after querying all 69 buckets, so left < right by construction.
        for (let b = 0; b < widths.length; b++) {
          const key = this.keys[b]
          this.links[right * widths.length + b] = this.heads[b][key]
          this.heads[b][key] = right + 1
        }
        this.right++
        this.block = 0
        this.variant = 0
      } else if (this.variant > widths[this.block]) {
        this.block++
        this.variant = 0
      } else {
        if (this.block === 0 && this.variant === 0) this.keys = split(this.hashes[right])
        const mask = this.variant === 0 ? 0 : 1 << (this.variant - 1)
        this.cursor = this.heads[this.block][this.keys[this.block] ^ mask]
        this.variant++
      }
    }
    return { pairs, scanned: this.right, done: this.right === this.hashes.length }
  }
}
