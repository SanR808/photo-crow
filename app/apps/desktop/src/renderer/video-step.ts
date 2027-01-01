// The element's currentTime is the seek position, not necessarily the PTS of
// the decoded image. Read the latter even while playback is paused.
function stamp(video: HTMLVideoElement) {
  const frame = new VideoFrame(video)
  try {
    return { pts: frame.timestamp / 1e6, duration: (frame.duration ?? 0) / 1e6 }
  } finally {
    frame.close()
  }
}

function seek(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const done = () => {
      video.removeEventListener('seeked', done)
      signal.removeEventListener('abort', done)
      if (signal.aborted || !video.paused || Math.abs(video.currentTime - time) > 0.002) reject()
      else resolve()
    }
    video.addEventListener('seeked', done)
    signal.addEventListener('abort', done)
    video.currentTime = time
  })
}

export async function adjacentFrame(start: number, duration: number, end: number, direction: number,
  probe: (time: number) => Promise<number>) {
  const tick = 0.0001
  if (direction < 0) {
    if (start <= 0) return 'first'
    const previous = await probe(Math.max(0, start - tick))
    if (previous < 0 || previous >= start) return 'uncertain'
    // Anchor markers and resumed playback at the beginning of the frame.
    return await probe(previous + tick) === previous ? 'ok' : 'uncertain'
  }
  // An estimate only seeds the search. Confirm that the image immediately
  // before the candidate still has the starting PTS, even for a VFR stream.
  let distance = duration || 0.04
  let candidate = start
  for (let i = 0; i < 16 && candidate === start; i++) {
    const time = Math.min(end - tick, start + distance)
    if (time <= start) return 'last'
    candidate = await probe(time)
    if (candidate === start && time === end - tick) {
      await probe(Math.min(end - tick, start + tick))
      return 'last'
    }
    distance *= 2
  }
  for (let i = 0; i < 12 && candidate > start; i++) {
    const previous = await probe(Math.max(0, candidate - tick))
    if (previous === start) {
      const actual = await probe(Math.min(end - tick, candidate + tick))
      if (actual === candidate) return 'ok'
      break
    }
    if (previous >= candidate) break
    candidate = previous
  }
  return 'uncertain'
}

export async function stepVideo(video: HTMLVideoElement, direction: number, signal: AbortSignal) {
  video.pause()
  if (video.seeking || !Number.isFinite(video.duration)) return 'uncertain'
  const { pts, duration } = stamp(video)
  return adjacentFrame(pts, duration, video.duration, direction, async time => {
    await seek(video, time, signal)
    return stamp(video).pts
  })
}
