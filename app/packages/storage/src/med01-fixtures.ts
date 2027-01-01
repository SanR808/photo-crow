import sharp from 'sharp'

// Four grey quadrants: one distinct level per corner. Order is TL TR BL BR.
// Expected permutations are independent of sharp's autoOrient implementation.
export const exifCorners = ['0123', '1032', '3210', '2301', '0213', '2031', '3120', '1302']

export async function exifFixture(orientation: number) {
  const pixels = Buffer.alloc(960 * 480)
  for (let y = 0; y < 480; y++) {
    const left = y < 240 ? 0 : 160
    pixels.fill(left, y * 960, y * 960 + 480)
    pixels.fill(left + 80, y * 960 + 480, (y + 1) * 960)
  }
  return sharp(pixels, { raw: { width: 960, height: 480, channels: 1 } })
    .withMetadata({ orientation }).jpeg({ quality: 95 }).toBuffer()
}

export async function invalidProfileFixture() {
  const jpeg = await exifFixture(1)
  const marker = jpeg.indexOf('ICC_PROFILE\0')
  const signature = marker + 14 + 36
  if (marker < 0 || jpeg.toString('ascii', signature, signature + 4) !== 'acsp') {
    throw Error('Missing ICC header in JPEG fixture')
  }
  jpeg.write('xxxx', signature, 'ascii')
  return jpeg
}
