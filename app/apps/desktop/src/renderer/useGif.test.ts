import { describe, expect, it } from 'vitest'
import { gifDelay, gifStep } from './useGif'

describe('I3 GIF', () => {
  it('wraps at both inclusive endpoints and returns from outside the selection', () => {
    const range = { a: 2, b: 4 }
    expect([1, 2, 3, 4, 5].map(i => gifStep(i, 1, range))).toEqual([2, 3, 4, 2, 2])
    expect([1, 2, 3, 4, 5].map(i => gifStep(i, -1, range))).toEqual([4, 4, 2, 3, 4])
    expect(gifStep(3, 1, { a: 3, b: 3 })).toBe(3)
  })

  it('scales each frame duration independently, with a fallback for missing timing', () => {
    expect([240000, 720000, 0, null].map(d => gifDelay(d, 2))).toEqual([120, 360, 50, 50])
    expect(gifDelay(80000, 8)).toBe(10)
    expect(gifDelay(80000, 0.25)).toBe(320)
  })
})
