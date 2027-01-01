import { MAX_PASTE_BYTES, type ImportBatchResult } from '@photo-crow/shared-types'

const header = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]

// Accept only an encoded PNG from a paste event. No clipboard read, path or URL permission.
export function createPasteImporter() {
  let pending = false
  return async function importPastedPng(
    args: unknown[],
    submit: (png: Uint8Array) => Promise<ImportBatchResult>,
  ): Promise<ImportBatchResult> {
    const [bytes] = args
    if (args.length !== 1 || !(bytes instanceof Uint8Array) ||
        !(bytes.buffer instanceof ArrayBuffer) || bytes.byteLength < 33 ||
        bytes.buffer.byteLength > MAX_PASTE_BYTES || !header.every((v, i) => bytes[i] === v)) {
      throw new Error('IPC_DENIED')
    }
    const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
    const width = fields.getUint32(16)
    const height = fields.getUint32(20)
    if (!width || !height || width * height > 134_217_728) throw new Error('IPC_DENIED')
    if (pending) throw new Error('IMPORT_BUSY')
    pending = true
    try {
      return await submit(bytes)
    } finally {
      pending = false
    }
  }
}

export const importPastedPng = createPasteImporter()
