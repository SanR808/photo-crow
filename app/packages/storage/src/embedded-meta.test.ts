import { crc32, deflateSync } from 'node:zlib'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractEmbeddedMetadata,
  parseExifBuffer,
  parseIptcBuffer,
  parsePngTextChunks,
  parseXmpBuffer,
} from './embedded-meta'
import { openVault } from './index'

const cleanupDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
  }
})

function buildTiffExif(entries: Array<{ tag: number; type: number; value: Buffer }>, littleEndian = true): Buffer {
  const headerSize = 8
  const ifdSize = 2 + entries.length * 12 + 4
  const dataChunks: Buffer[] = []
  let nextOffset = headerSize + ifdSize

  const ifd = Buffer.alloc(ifdSize)
  if (littleEndian) ifd.writeUInt16LE(entries.length, 0)
  else ifd.writeUInt16BE(entries.length, 0)

  entries.forEach((entry, idx) => {
    const off = 2 + idx * 12
    const unit = entry.type === 3 ? 2 : entry.type === 4 ? 4 : 1
    const count = Math.floor(entry.value.length / unit)
    if (littleEndian) {
      ifd.writeUInt16LE(entry.tag, off)
      ifd.writeUInt16LE(entry.type, off + 2)
      ifd.writeUInt32LE(count, off + 4)
    } else {
      ifd.writeUInt16BE(entry.tag, off)
      ifd.writeUInt16BE(entry.type, off + 2)
      ifd.writeUInt32BE(count, off + 4)
    }
    if (entry.value.length <= 4) {
      entry.value.copy(ifd, off + 8)
    } else {
      if (littleEndian) ifd.writeUInt32LE(nextOffset, off + 8)
      else ifd.writeUInt32BE(nextOffset, off + 8)
      dataChunks.push(entry.value)
      nextOffset += entry.value.length
    }
  })

  const header = Buffer.alloc(8)
  header.write(littleEndian ? 'II' : 'MM', 0, 'latin1')
  if (littleEndian) {
    header.writeUInt16LE(0x002a, 2)
    header.writeUInt32LE(8, 4)
  } else {
    header.writeUInt16BE(0x002a, 2)
    header.writeUInt32BE(8, 4)
  }

  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), header, ifd, ...dataChunks])
}

function buildIptcRecord(record: number, dataset: number, data: Buffer): Buffer {
  const head = Buffer.alloc(5)
  head[0] = 0x1c
  head[1] = record
  head[2] = dataset
  head.writeUInt16BE(data.length, 3)
  return Buffer.concat([head, data])
}

function injectPngChunk(png: Buffer, type: string, data: Buffer): Buffer {
  const iendPos = png.lastIndexOf(Buffer.from('IEND', 'latin1')) - 4
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'latin1')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
  return Buffer.concat([png.subarray(0, iendPos), lenBuf, typeBuf, data, crcBuf, png.subarray(iendPos)])
}

describe('embedded metadata parser', () => {
  it('parses XMP dc:title, dc:creator, dc:description, dc:subject, xmp:Rating and XML entities', () => {
    const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
      <x:xmpmeta xmlns:x="adobe:ns:meta/">
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
          <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4">
            <dc:title><rdf:Alt><rdf:li xml:lang="en">Fallback</rdf:li><rdf:li xml:lang="x-default">Sun &amp; Crow &#x2014; Study</rdf:li></rdf:Alt></dc:title>
            <dc:creator><rdf:Seq><rdf:li>Alice</rdf:li><rdf:li>Bob</rdf:li></rdf:Seq></dc:creator>
            <dc:description><rdf:Alt><rdf:li xml:lang="x-default">Warm light&#10;Sketch notes</rdf:li></rdf:Alt></dc:description>
            <dc:subject><rdf:Bag><rdf:li>Portrait</rdf:li><rdf:li>lighting</rdf:li><rdf:li>PORTRAIT</rdf:li></rdf:Bag></dc:subject>
          </rdf:Description>
        </rdf:RDF>
      </x:xmpmeta>`
    const parsed = parseXmpBuffer(xmp)
    expect(parsed.title).toBe('Sun & Crow — Study')
    expect(parsed.author).toBe('Alice, Bob')
    expect(parsed.notes).toBe('Warm light\nSketch notes')
    expect(parsed.rating).toBe(4)
    expect(parsed.tags).toEqual(['Portrait', 'lighting', 'PORTRAIT'])

    const merged = extractEmbeddedMetadata('jpg', Buffer.alloc(0), { xmp: Buffer.from(xmp, 'utf8') })
    expect(merged).toEqual({
      title: 'Sun & Crow — Study',
      author: 'Alice, Bob',
      notes: 'Warm light\nSketch notes',
      rating: 4,
      tags: ['Portrait', 'lighting'],
    })
  })

  it('parses EXIF Artist, Description, RatingPercent, XPTitle/XPAuthor/XPComment/XPKeywords', () => {
    const u16 = (v: number) => {
      const b = Buffer.alloc(2)
      b.writeUInt16LE(v, 0)
      return b
    }
    const utf16 = (s: string) => Buffer.from(`${s}\0`, 'utf16le')
    const exif = buildTiffExif([
      { tag: 0x013b, type: 2, value: Buffer.from('Artist Name\0', 'utf8') },
      { tag: 0x4749, type: 3, value: u16(75) }, // RatingPercent 75 => 4 stars
      { tag: 0x9c9b, type: 1, value: utf16('Ворона на рассвете') },
      { tag: 0x9c9c, type: 1, value: utf16('Комментарий XP') },
      { tag: 0x9c9e, type: 1, value: utf16('concept; birds; Concept') },
    ])
    const parsed = parseExifBuffer(exif)
    expect(parsed.title).toBe('Ворона на рассвете')
    expect(parsed.author).toBe('Artist Name')
    expect(parsed.notes).toBe('Комментарий XP')
    expect(parsed.rating).toBe(4)
    expect(parsed.tags).toEqual(['concept', 'birds', 'Concept'])
  })

  it('parses IPTC IIM wrapped in Photoshop 8BIM IRB', () => {
    const iptcPayload = Buffer.concat([
      buildIptcRecord(1, 90, Buffer.from([0x1b, 0x25, 0x47])),
      buildIptcRecord(2, 5, Buffer.from('City Dusk', 'utf8')),
      buildIptcRecord(2, 80, Buffer.from('Jane Doe', 'utf8')),
      buildIptcRecord(2, 120, Buffer.from('Architecture ref', 'utf8')),
      buildIptcRecord(2, 25, Buffer.from('urban', 'utf8')),
      buildIptcRecord(2, 25, Buffer.from('dusk', 'utf8')),
    ])
    const irbHead = Buffer.alloc(12)
    irbHead.write('8BIM', 0, 'latin1')
    irbHead.writeUInt16BE(0x0404, 4)
    irbHead.writeUInt16BE(0, 6)
    irbHead.writeUInt32BE(iptcPayload.length, 8)
    const irb = Buffer.concat([irbHead, iptcPayload])

    const parsed = parseIptcBuffer(irb)
    expect(parsed.title).toBe('City Dusk')
    expect(parsed.author).toBe('Jane Doe')
    expect(parsed.notes).toBe('Architecture ref')
    expect(parsed.tags).toEqual(['urban', 'dusk'])
  })

  it('parses PNG tEXt, zTXt and iTXt chunks without throwing on corrupt blocks', async () => {
    const rawPng = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 80, g: 120, b: 160 } },
    })
      .png()
      .toBuffer()

    let enriched = injectPngChunk(rawPng, 'tEXt', Buffer.from('Title\0PNG Study', 'latin1'))
    enriched = injectPngChunk(
      enriched,
      'zTXt',
      Buffer.concat([Buffer.from('Description\0', 'latin1'), Buffer.from([0]), deflateSync(Buffer.from('Compressed note', 'utf8'))]),
    )
    enriched = injectPngChunk(
      enriched,
      'iTXt',
      Buffer.from('Keywords\0\0\0\0\0референс, киберпанк', 'utf8'),
    )
    enriched = injectPngChunk(enriched, 'tEXt', Buffer.from('Rating\x005', 'latin1'))

    const { text } = parsePngTextChunks(enriched)
    expect(text.title).toBe('PNG Study')
    expect(text.notes).toBe('Compressed note')
    expect(text.rating).toBe(5)
    expect(text.tags).toEqual(['референс', 'киберпанк'])

    // Corrupt/garbage inputs never throw.
    expect(parseExifBuffer(Buffer.from([0xff, 0x00, 0x01, 0x02, 0x03]))).toEqual({ tags: [] })
    expect(parseXmpBuffer(Buffer.from('<dc:title><broken', 'utf8'))).toEqual({ tags: [] })
    expect(parseIptcBuffer(Buffer.from([0x1c, 0x02, 0x05, 0xff, 0xff]))).toEqual({ tags: [] })
    expect(parsePngTextChunks(Buffer.from('\x89PNG\r\n\x1a\n\x00\x00\x00\x99zTXtbad', 'latin1'))).toEqual({
      text: { tags: [] },
      xmp: { tags: [] },
    })
  })

  it('ERR-109 · caps raw tag accumulation across many PNG zTXt Keywords chunks and EXIF XPKeywords', async () => {
    const rawPng = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer()

    // Craft a PNG with 300 zTXt Keywords chunks, each inflating to ~100 KB of comma-separated tags.
    const bigKeywords = Array.from({ length: 12_000 }, (_, i) => `tag${i}`).join(',')
    const compressed = deflateSync(Buffer.from(bigKeywords, 'utf8'))
    const ztxtPayload = Buffer.concat([Buffer.from('Keywords\0', 'latin1'), Buffer.from([0]), compressed])

    const iendPos = rawPng.lastIndexOf(Buffer.from('IEND', 'latin1')) - 4
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32BE(ztxtPayload.length, 0)
    const typeBuf = Buffer.from('zTXt', 'latin1')
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, ztxtPayload])) >>> 0, 0)
    const oneChunk = Buffer.concat([lenBuf, typeBuf, ztxtPayload, crcBuf])
    const chunks: Buffer[] = [rawPng.subarray(0, iendPos)]
    for (let i = 0; i < 300; i++) chunks.push(oneChunk)
    chunks.push(rawPng.subarray(iendPos))
    const craftedPng = Buffer.concat(chunks)

    const start = Date.now()
    const { text } = parsePngTextChunks(craftedPng)
    const merged = extractEmbeddedMetadata('png', craftedPng, {})
    const elapsedMs = Date.now() - start

    expect(text.tags.length).toBeLessThanOrEqual(256)
    expect(merged?.tags?.length).toBe(100)
    expect(elapsedMs).toBeLessThan(3_000)

    // EXIF XPKeywords (0x9c9e) is also capped at 256 raw tokens.
    const manyExifKeywords = Array.from({ length: 600 }, (_, i) => `exif${i}`).join(';')
    const exif = buildTiffExif([
      { tag: 0x9c9e, type: 1, value: Buffer.from(`${manyExifKeywords}\0`, 'utf16le') },
    ])
    const parsedExif = parseExifBuffer(exif)
    expect(parsedExif.tags.length).toBe(256)
  })

  it('imports JPEG with XMP metadata into SQLite and FTS, without breaking plain images', async () => {
    const work = makeTempDir('crow-embedded-meta-')
    const vaultDir = join(work, 'vault')
    const srcDir = join(work, 'src')
    const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="5">
          <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Midnight Crow</rdf:li></rdf:Alt></dc:title>
          <dc:creator><rdf:Seq><rdf:li>M. Artist</rdf:li></rdf:Seq></dc:creator>
          <dc:description><rdf:Alt><rdf:li xml:lang="x-default">Rim light reference</rdf:li></rdf:Alt></dc:description>
          <dc:subject><rdf:Bag><rdf:li>lighting</rdf:li><rdf:li>crow-ref</rdf:li></rdf:Bag></dc:subject>
        </rdf:Description>
      </rdf:RDF>
    </x:xmpmeta>`

    const xmpJpg = join(srcDir, 'with-xmp.jpg')
    const plainPng = join(srcDir, 'plain.png')
    const xmpBuf = await sharp({
      create: { width: 32, height: 24, channels: 3, background: { r: 20, g: 30, b: 60 } },
    })
      .jpeg({ quality: 90 })
      .withXmp(xmp)
      .toBuffer()
    const plainBuf = await sharp({
      create: { width: 20, height: 20, channels: 3, background: { r: 200, g: 100, b: 50 } },
    })
      .png()
      .toBuffer()

    await import('node:fs').then(fs => {
      fs.mkdirSync(srcDir, { recursive: true })
      writeFileSync(xmpJpg, xmpBuf)
      writeFileSync(plainPng, plainBuf)
    })

    const vault = openVault(vaultDir, { allowCreate: true })
    try {
      const res = await vault.importFiles([xmpJpg, plainPng])
      expect(res.imported).toBe(2)

      const xmpId = res.items.find(i => i.fileName === 'with-xmp.jpg')!.assetId!
      const plainId = res.items.find(i => i.fileName === 'plain.png')!.assetId!

      const detail = vault.getAssetDetail(xmpId)!
      expect(detail.title).toBe('Midnight Crow')
      expect(detail.author).toBe('M. Artist')
      expect(detail.notes).toBe('Rim light reference')
      expect(detail.rating).toBe(5)
      expect(detail.tags.map(t => t.name).sort()).toEqual(['crow-ref', 'lighting'])

      // Searchable immediately through FTS.
      const searchRes = vault.queryAssets({ scope: 'all', search: 'Midnight Crow' })
      expect(searchRes.items.map(i => i.id)).toContain(xmpId)

      // Plain image without embedded metadata preserves exact legacy defaults.
      const plainDetail = vault.getAssetDetail(plainId)!
      expect(plainDetail.title).toBe('')
      expect(plainDetail.author).toBe('')
      expect(plainDetail.notes).toBe('')
      expect(plainDetail.rating).toBe(0)
      expect(plainDetail.tags).toEqual([])
    } finally {
      vault.close()
    }
  })
})
