import { nativeImage, type NativeImage } from 'electron'
import sharp from 'sharp'
import { DEFAULT_ACCENT_HEX, sanitizeAccentHex } from '@photo-crow/shared-types'
import fullTemplate from '../../../../../design/icons/crow-template.svg?raw'
import smallTemplate from '../../../../../design/icons/crow-small-template.svg?raw'
import monoTemplate from '../../../../../design/icons/crow-monochrome-template.svg?raw'

export type IconVariant = 'full' | 'small' | 'monochrome'

const MAX_CACHE_ENTRIES = 8

export function selectIconVariant(size: number): 'small' | 'full' {
  return size <= 32 ? 'small' : 'full'
}

export function renderCrowSvg(variant: IconVariant, accentHex: string): string {
  const safeHex = sanitizeAccentHex(accentHex, DEFAULT_ACCENT_HEX)
  const template = variant === 'small'
    ? smallTemplate
    : variant === 'monochrome'
      ? monoTemplate
      : fullTemplate
  const svg = variant === 'monochrome' ? template
    : template.replace('viewBox="0 0 1024 1024"', 'viewBox="84 84 856 856"')
  return svg.replaceAll('{{ACCENT_HEX}}', safeHex)
}

export async function renderCrowPng(size: number, accentHex: string, variant?: IconVariant): Promise<Buffer> {
  const clamped = Math.max(16, Math.min(1024, Math.round(size)))
  const resolvedVariant = variant ?? selectIconVariant(clamped)
  const baseSize = resolvedVariant === 'full' ? 1024 : 32
  const density = Math.max(72, Math.min(288, Math.ceil((72 * clamped) / baseSize)))
  const svg = renderCrowSvg(resolvedVariant, accentHex)
  return sharp(Buffer.from(svg, 'utf8'), { density })
    .resize(clamped, clamped, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

export type DynamicIconService = {
  getWindowIcon(accentHex: string): Promise<NativeImage>
  getDragIcon(accentHex: string): Promise<NativeImage>
  getMacTemplateIcon(): Promise<NativeImage>
}

export function createDynamicIconService(): DynamicIconService {
  const windowCache = new Map<string, NativeImage>()
  const dragCache = new Map<string, NativeImage>()
  let macTemplate: NativeImage | null = null

  function putCache(cache: Map<string, NativeImage>, key: string, value: NativeImage) {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }

  return {
    async getWindowIcon(accentHex: string): Promise<NativeImage> {
      const key = sanitizeAccentHex(accentHex)
      const hit = windowCache.get(key)
      if (hit) return hit
      const [png32, png64, png256] = await Promise.all([
        renderCrowPng(32, key, 'small'),
        renderCrowPng(64, key, 'full'),
        renderCrowPng(256, key, 'full'),
      ])
      const img = nativeImage.createEmpty()
      img.addRepresentation({ scaleFactor: 1, width: 32, height: 32, buffer: png32 })
      img.addRepresentation({ scaleFactor: 2, width: 64, height: 64, buffer: png64 })
      img.addRepresentation({ scaleFactor: 4, width: 256, height: 256, buffer: png256 })
      if (!img.isEmpty()) putCache(windowCache, key, img)
      return img
    },

    async getDragIcon(accentHex: string): Promise<NativeImage> {
      const key = sanitizeAccentHex(accentHex)
      const hit = dragCache.get(key)
      if (hit) return hit
      const png32 = await renderCrowPng(32, key, 'small')
      const img = nativeImage.createFromBuffer(png32, { width: 32, height: 32, scaleFactor: 1 })
      if (!img.isEmpty()) putCache(dragCache, key, img)
      return img
    },

    async getMacTemplateIcon(): Promise<NativeImage> {
      if (macTemplate) return macTemplate
      const [png1x, png2x] = await Promise.all([
        renderCrowPng(32, DEFAULT_ACCENT_HEX, 'monochrome'),
        renderCrowPng(64, DEFAULT_ACCENT_HEX, 'monochrome'),
      ])
      const img = nativeImage.createEmpty()
      img.addRepresentation({ scaleFactor: 1, width: 32, height: 32, buffer: png1x })
      img.addRepresentation({ scaleFactor: 2, width: 64, height: 64, buffer: png2x })
      img.setTemplateImage(true)
      macTemplate = img
      return img
    },
  }
}
