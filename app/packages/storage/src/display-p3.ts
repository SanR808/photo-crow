// Display P3 matrix/TRC profiles use the sRGB transfer curve. Identify the
// primaries in the D50 ICC connection space, never via a translated name.
const primaries = [
  [0.5151, 0.2412, -0.00105],
  [0.292, 0.69225, 0.04188],
  [0.1571, 0.06657, 0.78407],
]
const decode = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
const linear = Array.from({ length: 256 }, (_, i) => decode(i / 255))
const encode = (v: number) => Math.round(255 * Math.min(1, Math.max(0,
  v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)))

function srgbCurve(tag: Buffer) {
  const kind = tag.toString('latin1', 0, 4)
  if (kind === 'para' && tag.length >= 32) {
    const type = tag.readUInt16BE(8)
    const params = [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]
    if (type === 4) params.push(0, 0)
    return (type === 3 || type === 4) && tag.length >= 12 + params.length * 4 &&
      params.every((p, i) => Math.abs(tag.readInt32BE(12 + 4 * i) / 65536 - p) < 0.0002)
  }
  if (kind !== 'curv' || tag.length < 12) return false
  const n = tag.readUInt32BE(8)
  if (n < 256 || 12 + n * 2 > tag.length) return false
  for (let i = 0; i < 256; i++) {
    const index = Math.round(i * (n - 1) / 255)
    if (Math.abs(tag.readUInt16BE(12 + index * 2) / 65535 - decode(index / (n - 1))) > 0.0002) return false
  }
  return true
}

export function isDisplayP3(profile?: Buffer) {
  if (!profile || profile.length < 132 || profile.toString('latin1', 16, 24) !== 'RGB XYZ ') return false
  const n = profile.readUInt32BE(128)
  if (n > 1024 || 132 + 12 * n > profile.length) return false
  const tags = new Map<string, Buffer>()
  for (let i = 132; i < 132 + 12 * n; i += 12) {
    const key = profile.toString('latin1', i, i + 4)
    const start = profile.readUInt32BE(i + 4), length = profile.readUInt32BE(i + 8)
    if (start + length > profile.length || tags.has(key) || /^(A2B|D2B)/.test(key)) return false
    tags.set(key, profile.subarray(start, start + length))
  }
  return ['r', 'g', 'b'].every((channel, i) => {
    const xyz = tags.get(channel + 'XYZ'), curve = tags.get(channel + 'TRC')
    return xyz && xyz.length >= 20 && xyz.toString('latin1', 0, 4) === 'XYZ ' &&
      primaries[i].every((v, j) => Math.abs(xyz.readInt32BE(8 + j * 4) / 65536 - v) < 0.002) &&
      curve && srgbCurve(curve)
  })
}

// Direct D65 conversion avoids the 16-bit ICC matrix rounding error amplified
// by the transfer curve near black. Clip only after applying the full matrix.
export function convertDisplayP3(rgba: Buffer) {
  for (let i = 0; i < rgba.length; i += 4) {
    const r = linear[rgba[i]], g = linear[rgba[i + 1]], b = linear[rgba[i + 2]]
    rgba[i] = encode(1.2249401763 * r - 0.2249401763 * g)
    rgba[i + 1] = encode(-0.0420569547 * r + 1.0420569547 * g)
    rgba[i + 2] = encode(-0.0196375546 * r - 0.0786360456 * g + 1.0982736002 * b)
  }
}
