/**
 * Dependency-free ZIP reading.
 *
 * Skills arrive as archives (GitHub source zips, hand-made bundles) and OOXML
 * documents are ZIP containers, so both the skill library and the text
 * extractor need to walk a central directory and inflate entries. Doing it with
 * `node:zlib` keeps the plugin free of native dependencies.
 *
 * Only the *reading* path is implemented, and every read is bounded: an entry
 * is skipped when its header lies outside the buffer or when its declared size
 * exceeds the caller's cap, so a hostile archive cannot make the host allocate
 * unbounded memory.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'

/** One entry of a ZIP central directory. */
export interface ZipEntry {
  /** Entry path as stored (forward slashes, may end with `/` for folders). */
  name: string
  /** 0 = stored, 8 = deflate. Everything else is treated as unsupported. */
  method: number
  /** Declared uncompressed size (0 when the archive uses a data descriptor). */
  uncompressedSize: number
  compressedSize: number
  localHeaderOffset: number
  /** Unix mode bits from the external attributes, when the archive carries them. */
  mode: number
}

/** Maximum number of entries inspected in one archive. */
export const MAX_ZIP_ENTRIES = 2_000

/** Read a ZIP central directory. Returns an empty list for a non-ZIP buffer. */
export function readZipDirectory(data: Buffer): ZipEntry[] {
  const maxScan = Math.min(data.length, 66_000)
  let eocd = -1
  for (let offset = data.length - 22; offset >= data.length - maxScan && offset >= 0; offset -= 1) {
    if (data.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break }
  }
  if (eocd < 0) return []
  const count = Math.min(data.readUInt16LE(eocd + 10), MAX_ZIP_ENTRIES)
  let cursor = data.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []
  for (let index = 0; index < count && cursor + 46 <= data.length; index += 1) {
    if (data.readUInt32LE(cursor) !== 0x02014b50) break
    const method = data.readUInt16LE(cursor + 10)
    const compressedSize = data.readUInt32LE(cursor + 20)
    const uncompressedSize = data.readUInt32LE(cursor + 24)
    const nameLength = data.readUInt16LE(cursor + 28)
    const extraLength = data.readUInt16LE(cursor + 30)
    const commentLength = data.readUInt16LE(cursor + 32)
    const mode = data.readUInt32LE(cursor + 38) >>> 16
    const localHeaderOffset = data.readUInt32LE(cursor + 42)
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    entries.push({ name, method, uncompressedSize, compressedSize, localHeaderOffset, mode })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/**
 * Inflate one entry.
 * @param data - the whole archive.
 * @param entry - an entry from {@link readZipDirectory}.
 * @param maxBytes - refuse entries larger than this (uncompressed).
 * @returns the entry bytes, or undefined when it cannot be read safely.
 */
export function readZipEntry(data: Buffer, entry: ZipEntry, maxBytes = 8 * 1024 * 1024): Buffer | undefined {
  if (entry.uncompressedSize > maxBytes) return undefined
  const header = entry.localHeaderOffset
  if (header + 30 > data.length || data.readUInt32LE(header) !== 0x04034b50) return undefined
  const nameLength = data.readUInt16LE(header + 26)
  const extraLength = data.readUInt16LE(header + 28)
  const start = header + 30 + nameLength + extraLength
  const end = entry.compressedSize === 0 ? data.length : Math.min(data.length, start + entry.compressedSize)
  if (start > data.length || end < start) return undefined
  const raw = data.subarray(start, end)
  try {
    if (entry.method === 0) {
      if (raw.length > maxBytes) return undefined
      return Buffer.from(raw)
    }
    if (entry.method === 8) {
      const inflated = inflateRawSync(raw, { maxOutputLength: maxBytes })
      return inflated
    }
  } catch { return undefined }
  return undefined
}

/** Whether a directory entry name looks like a folder marker. */
export function isZipDirectory(entry: ZipEntry): boolean {
  // MS-DOS directory bit, or the conventional trailing slash.
  return entry.name.endsWith('/') || (entry.mode & 0o170000) === 0o040000
}

/** One file to write into a ZIP archive. */
export interface ZipWriteInput {
  name: string
  data: Buffer
}

/** CRC-32 table, computed once for the dependency-free writer. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Write a small ZIP archive (deflate entries, no zip64).
 *
 * The reader above exists for untrusted archives; this writer is for host-owned
 * exports such as drama stems. It keeps offsets and CRCs explicit rather than
 * pulling in a native dependency.
 */
export function writeZipBuffer(entries: readonly ZipWriteInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\\/g, '/').replace(/^\/+/, ''), 'utf8')
    const compressed = deflateRawSync(entry.data)
    const crc = crc32(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.length + name.length + compressed.length
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, ...centralParts, end])
}
