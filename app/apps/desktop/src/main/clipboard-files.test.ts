import { describe, expect, it } from 'vitest'
import { parseCfHdropBuffer, parseFileNameWBuffer, parseUriListBuffer, readClipboardFilePaths } from './clipboard-files'
import { parsePasteClipboardFilesArgs } from './ipc'

function makeDropfilesUtf16(paths: string[]): Buffer {
  const header = Buffer.alloc(20, 0)
  header.writeUInt32LE(20, 0) // pFiles
  header.writeUInt32LE(1, 16) // fWide = TRUE
  const encoded = paths.map(p => Buffer.from(p + '\0', 'utf16le'))
  return Buffer.concat([header, ...encoded, Buffer.from('\0', 'utf16le')])
}

describe('clipboard-files parser', () => {
  it('parses CF_HDROP UTF-16LE buffer with multiple paths including Cyrillic and deduplicates', () => {
    const first = 'C:\\Art\\Первый файл.png'
    const second = 'C:\\Art\\second.webp'
    const buf = makeDropfilesUtf16([
      first,
      second,
      first,
      'relative\\ignored.jpg',
    ])
    const expected = process.platform === 'win32' ? [first, second] : []
    expect(parseCfHdropBuffer(buf)).toEqual(expected)
  })

  it('rejects truncated or corrupted CF_HDROP buffers safely', () => {
    expect(parseCfHdropBuffer(Buffer.alloc(0))).toEqual([])
    expect(parseCfHdropBuffer(Buffer.alloc(10))).toEqual([])
    const badOffset = Buffer.alloc(40, 0)
    badOffset.writeUInt32LE(10, 0)
    expect(parseCfHdropBuffer(badOffset)).toEqual([])
    const pastEnd = Buffer.alloc(40, 0)
    pastEnd.writeUInt32LE(999, 0)
    expect(parseCfHdropBuffer(pastEnd)).toEqual([])
  })

  it('parses FileNameW UTF-16LE buffer', () => {
    const sample = 'C:\\Refs\\sketch.png'
    const buf = Buffer.from(sample + '\0extra', 'utf16le')
    expect(parseFileNameWBuffer(buf)).toEqual(process.platform === 'win32' ? [sample] : [])
    expect(parseFileNameWBuffer(Buffer.alloc(0))).toEqual([])
  })

  it('parses text/uri-list file URIs and ignores comments, remote hosts, and non-file URLs', () => {
    const uri = process.platform === 'win32'
      ? 'file:///C:/Refs/test%20image.png'
      : 'file:///tmp/test%20image.png'
    const buf = Buffer.from(`# comment\r\nhttps://example.com/a.png\r\n${uri}\r\nfile://remote-host/share/x.png\r\nfile://%ZZ/bad\r\n`, 'utf8')
    const parsed = parseUriListBuffer(buf)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toMatch(/test image\.png$/)
  })

  it('falls back from CF_HDROP to FileNameW to text/uri-list using async ClipboardItem API', async () => {
    const fromHdrop = 'C:\\Art\\from-hdrop.png'
    const fromFnw = 'C:\\Art\\from-fnw.png'
    const hdrop = makeDropfilesUtf16([fromHdrop])
    const hdropReader = {
      read: async () => [{
        types: ['electron application/osclipboard;format="CF_HDROP"', 'electron application/osclipboard;format="FileNameW"'],
        getType: async (type: string) =>
          type === 'electron application/osclipboard;format="CF_HDROP"'
            ? new Blob([new Uint8Array(hdrop)])
            : new Blob([new Uint8Array(Buffer.from(fromFnw + '\0', 'utf16le'))]),
      }],
    }
    if (process.platform === 'win32') {
      expect(await readClipboardFilePaths(hdropReader)).toEqual([fromHdrop])
    }
    const uri = process.platform === 'win32'
      ? 'file:///C:/Refs/fallback.png'
      : 'file:///tmp/fallback.png'
    const uriReader = {
      read: async () => [{
        types: ['text/uri-list'],
        getType: async () => new Blob([uri], { type: 'text/uri-list' }),
      }],
    }
    const fromUri = await readClipboardFilePaths(uriReader)
    expect(fromUri).toHaveLength(1)
    expect(fromUri[0]).toMatch(/fallback\.png$/)

    const emptyReader = {
      read: async () => {
        throw new Error('unsupported')
      },
    }
    expect(await readClipboardFilePaths(emptyReader)).toEqual([])
  })
})

describe('parsePasteClipboardFilesArgs', () => {
  const s = '0194b12c-0001-7000-8000-000000000001'
  const f = '0194b12c-0002-7000-8000-000000000002'

  it('accepts valid sessionId with optional folderId and rejects malformed input', () => {
    expect(parsePasteClipboardFilesArgs([s])).toEqual({ sessionId: s, targetFolderId: null })
    expect(parsePasteClipboardFilesArgs([s, null])).toEqual({ sessionId: s, targetFolderId: null })
    expect(parsePasteClipboardFilesArgs([s, f])).toEqual({ sessionId: s, targetFolderId: f })
    expect(() => parsePasteClipboardFilesArgs([])).toThrow('IPC_INVALID_ARGS')
    expect(() => parsePasteClipboardFilesArgs(['not-a-uuid'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parsePasteClipboardFilesArgs([s, 'C:\\secret.png'])).toThrow('IPC_INVALID_ARGS')
    expect(() => parsePasteClipboardFilesArgs([s, f, 'extra'])).toThrow('IPC_INVALID_ARGS')
  })
})
