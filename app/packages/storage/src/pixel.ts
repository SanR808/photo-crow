import { convertDisplayP3, isDisplayP3 } from './display-p3'
import sharp from 'sharp'
import { formatByMime, rgbHex, type PixelSample } from '@photo-crow/shared-types'
import type { BackgroundScheduler } from './background'
import { checkedImageMetadata, MAX_INPUT_PIXELS, withDecodeBudget } from './media-probe'
import { isUsableImageAsset, readVerifiedOriginal, verifyBeforeCommit, type ThumbAssetRecord } from './thumbs'

type Target = { assetId: string; contentRev: number; x: number; y: number; variant: string }
type Proof = {
  asset: ThumbAssetRecord
  source: ReturnType<typeof readVerifiedOriginal>['source']
  pixel: PixelSample
}

function valid(n: number) {
  return Number.isFinite(n) && n >= 0 && n < 1
}

export async function sampleOriginal(input: Buffer, x: number, y: number): Promise<PixelSample> {
  if (!valid(x) || !valid(y)) throw new Error('Invalid pixel')
  const { meta, animated, invalidIcc, decodedBytes, ext } = await checkedImageMetadata(input)
  if (animated || invalidIcc || ext === 'svg' || ext === 'tiff') throw new Error('No exact sample')
  const swapped = (meta.orientation ?? 1) >= 5
  const left = Math.floor(x * (swapped ? meta.height : meta.width))
  const top = Math.floor(y * (swapped ? meta.width : meta.height))
  return withDecodeBudget(decodedBytes, async () => {
    // The coordinates refer to the upright original. Crop before returning raw
    // bytes so no scaled surface, premultiplied canvas or matte is involved.
    const p3 = meta.depth === 'uchar' && isDisplayP3(meta.icc)
    let badProfile = false
    const decoder = sharp(input, { failOn: 'warning', limitInputPixels: MAX_INPUT_PIXELS, ignoreIcc: p3 })
    decoder.on('warning', message => { if (/icc|profile/i.test(message)) badProfile = true })
    if (!p3) decoder.withIccProfile('srgb')
    const rgba = await decoder.autoOrient().extract({ left, top, width: 1, height: 1 })
      .ensureAlpha().raw({ depth: 'uchar' }).toBuffer()
    if (badProfile || rgba.length !== 4) throw new Error('No exact sample')
    if (p3) convertDisplayP3(rgba)
    const [r, g, b, alpha] = rgba
    return { hex: rgbHex(r, g, b), r, g, b, alpha }
  })
}

export function createPixelSampler(core: {
  root: string
  getAssetForThumb(id: string, rev: number): ThumbAssetRecord | null
}, scheduler: BackgroundScheduler) {
  function eligible({ assetId, contentRev }: Target) {
    const a = core.getAssetForThumb(assetId, contentRev)
    return isUsableImageAsset(a, assetId, contentRev) && formatByMime(a.mimeType)?.original ? a : null
  }

  const worker = scheduler.worker<Target, Proof, PixelSample>({
    algorithmVersion: () => 'srgb-1',
    current: job => !!eligible(job),
    async compute(job) {
      const asset = eligible(job)!
      const { input, source } = readVerifiedOriginal(core.root, asset)
      const pixel = await sampleOriginal(input, job.x, job.y)
      return { pixel, asset, source }
    },
    publish(job, { pixel, asset, source }) {
      const current = eligible(job)
      if (!current || current.relPath !== asset.relPath || current.sha256 !== asset.sha256) {
        throw new Error('Original changed')
      }
      verifyBeforeCommit(core.root, current, source)
      return pixel
    },
  })
  return {
    cancel: worker.cancel,
    async sample(assetId: string, contentRev: number, x: number, y: number) {
      if (!valid(x) || !valid(y)) return null
      // Only the most recent click is relevant, even on the same card.
      worker.cancel()
      return worker.enqueue({ assetId, contentRev, x, y, variant: 'pixel' }, true).catch(() => null)
    },
  }
}
