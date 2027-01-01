import { expect, it } from 'vitest'
import { adjacentFrame } from './video-step'
import { formatTimecode } from './VideoTools'

it('I2 checks the preceding PTS even when the initial estimate skips VFR frames', async () => {
  const pts = [0, 0.01, 0.018, 0.2]
  let actual = 0
  const probe = async (t: number) => actual = pts.findLast(p => p <= t)!
  expect(await adjacentFrame(0, 0.25, 1, 1, probe)).toBe('ok')
  expect(actual).toBe(0.01)
  expect(await adjacentFrame(0.2, 0, 1, -1, probe)).toBe('ok')
  expect(actual).toBe(0.018)
  expect(await adjacentFrame(0.2, 0, 1, 1, probe)).toBe('last')
  expect(await adjacentFrame(0, 0, 1, -1, probe)).toBe('first')
})

it('I2 reports an unconfirmed seek instead of claiming accuracy', async () => {
  expect(await adjacentFrame(0, 0, 1, 1, async () => 0.5)).toBe('uncertain')
  expect(await adjacentFrame(0.5, 0, 1, -1, async () => 0.5)).toBe('uncertain')
})

it('formats video timecodes safely', () => {
  expect(formatTimecode(0)).toBe('00:00')
  expect(formatTimecode(12500)).toBe('00:12')
  expect(formatTimecode(3661000)).toBe('1:01:01')
  expect(formatTimecode(-1)).toBe('00:00')
  expect(formatTimecode(Number.NaN)).toBe('00:00')
})
