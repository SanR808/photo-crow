import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_ACCENT_HEX } from '@photo-crow/shared-types'

vi.mock('electron', () => ({
  nativeImage: {
    createEmpty: () => {
      const reps: Array<{ width: number; height: number; buffer: Buffer }> = []
      let template = false
      return {
        addRepresentation: (rep: { width: number; height: number; buffer: Buffer }) => reps.push(rep),
        setTemplateImage: (flag: boolean) => { template = flag },
        isTemplateImage: () => template,
        isEmpty: () => reps.length === 0,
        _reps: reps,
      }
    },
    createFromBuffer: (buffer: Buffer) => ({
      isEmpty: () => buffer.length === 0,
      toPNG: () => buffer,
    }),
  },
}))

import { createDynamicIconService, renderCrowPng, renderCrowSvg, selectIconVariant } from './dynamic-icon'

describe('DynamicIconService (T2.3)', () => {
  it('selects simplified optical silhouette for <= 32px and full detail for > 32px', () => {
    expect(selectIconVariant(16)).toBe('small')
    expect(selectIconVariant(24)).toBe('small')
    expect(selectIconVariant(32)).toBe('small')
    expect(selectIconVariant(48)).toBe('full')
    expect(selectIconVariant(64)).toBe('full')
    expect(selectIconVariant(256)).toBe('full')
    expect(selectIconVariant(1024)).toBe('full')
  })

  it('substitutes validated accent hex and safely falls back on invalid/injected values', () => {
    const svg = renderCrowSvg('small', '#e87a64')
    expect(svg).toContain('#E87A64')
    expect(svg).not.toContain('{{ACCENT_HEX}}')

    const injected = renderCrowSvg('full', '#fff"><script>alert(1)</script>')
    expect(injected).toContain(DEFAULT_ACCENT_HEX)
    expect(injected).not.toContain('<script>')
    expect(injected).not.toContain('{{ACCENT_HEX}}')
  })

  it('matches the cropped Windows and extension assets and keeps the macOS template', async () => {
    expect(renderCrowSvg('monochrome', DEFAULT_ACCENT_HEX)).toContain('viewBox="0 0 1024 1024"')
    for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
      expect(renderCrowSvg(selectIconVariant(size), DEFAULT_ACCENT_HEX)).toContain('viewBox="84 84 856 856"')
      const png = await renderCrowPng(size, DEFAULT_ACCENT_HEX)
      const name = 'icon-' + size + '.png'
      expect(png.equals(readFileSync(resolve(import.meta.dirname, '../../../../../design/icons', name)))).toBe(true)
      if ([16, 32, 48, 128].includes(size)) {
        expect(png.equals(readFileSync(resolve(import.meta.dirname, '../../../../extension/icons', name)))).toBe(true)
      }
    }
  })

  it('renders valid PNG buffers with exact dimensions and distinct pixels per accent', async () => {
    const blue = await renderCrowPng(32, '#8AB4F8')
    const coral = await renderCrowPng(32, '#E87A64')
    expect(blue.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(blue.equals(coral)).toBe(false)

    const meta32 = await sharp(blue).metadata()
    expect(meta32.width).toBe(32)
    expect(meta32.height).toBe(32)

    const full64 = await renderCrowPng(64, '#7BC89C')
    const meta64 = await sharp(full64).metadata()
    expect(meta64.width).toBe(64)
    expect(meta64.height).toBe(64)
  })

  it('builds cached multi-representation window, drag, and macOS template icons', async () => {
    const service = createDynamicIconService()
    const first = await service.getWindowIcon('#8AB4F8')
    const cached = await service.getWindowIcon('#8ab4f8')
    expect(first.isEmpty()).toBe(false)
    expect(cached).toBe(first)
    expect((await service.getDragIcon('#E8B059')).isEmpty()).toBe(false)
    const mac = await service.getMacTemplateIcon()
    expect(mac.isEmpty()).toBe(false)
  })

  it('has a valid generated multi-layer photo-crow.ico and extension PNG icons', () => {
    const icoPath = resolve(import.meta.dirname, '../../../../../design/icons/photo-crow.ico')
    expect(existsSync(icoPath)).toBe(true)
    const ico = readFileSync(icoPath)
    expect(ico.readUInt16LE(0)).toBe(0)
    expect(ico.readUInt16LE(2)).toBe(1)
    expect(ico.readUInt16LE(4)).toBe(7)
    for (const size of [16, 32, 48, 128]) {
      const extPng = resolve(import.meta.dirname, `../../../../extension/icons/icon-${size}.png`)
      expect(existsSync(extPng)).toBe(true)
    }
  })
})
