/** XLSX preview copies without DrawingML parts; worksheet XML and source bytes remain untouched. */
import { ZipReader, Uint8ArrayReader, type Entry } from '@zip.js/zip.js/lib/zip-core-native.js'
import { strToU8, zipSync } from 'fflate'
import { XMLParser } from 'fast-xml-parser'
import { ExcelPreviewError } from './error.ts'
import type { ExcelLimits, ExcelUnsupportedFeature } from './model.ts'

type ArchiveLimits = Pick<ExcelLimits, 'maxArchiveEntries' | 'maxUncompressedBytes'>

/** Read an entry into its validated size and reject decoded excess or truncation. */
async function readEntry(entry: Entry): Promise<Uint8Array<ArrayBuffer>> {
  const output = new Uint8Array(entry.uncompressedSize)
  if (entry.directory) return output
  let offset = 0
  await entry.getData(new WritableStream<Uint8Array>({
    write(chunk) {
      if (chunk.byteLength > output.byteLength - offset) throw new ExcelPreviewError('invalid')
      output.set(chunk, offset)
      offset += chunk.byteLength
    },
  }))
  if (offset !== output.byteLength) throw new ExcelPreviewError('invalid')
  return output
}

/** Owns the unpacked preview copy and its detected unsupported content. */
export class XlsxPreviewArchive {
  /** Detected workbook content that the preview does not display. */
  readonly unsupportedFeatures = new Set<ExcelUnsupportedFeature>()
  private readonly parts = new Map<string, Uint8Array>()

  private constructor(private readonly files: ReadonlyMap<string, Uint8Array>) {
    for (const [path, bytes] of files) {
      if (!path.endsWith('/')) this.parts.set(partKey(path), bytes)
    }
  }

  /**
   * Verify declared ZIP budgets before extracting any part and check actual decoded sizes.
   * @param bytes - Complete borrowed XLSX source bytes.
   * @param limits - Per-workbook entry and expansion limits.
   * @returns Verified parts for a separately generated preview archive.
   * @throws When an archive exceeds its limits, disagrees with its directory or has ambiguous parts.
   */
  static async open(bytes: Uint8Array<ArrayBuffer>, limits: ArchiveLimits): Promise<XlsxPreviewArchive> {
    const reader = new ZipReader(new Uint8ArrayReader(bytes), {
      useWebWorkers: false, strictness: 'strict', checkOverlappingEntry: true, checkCrc32: true,
    })
    try {
      const entries: Entry[] = []
      const names = new Set<string>()
      let remaining = limits.maxUncompressedBytes
      let archiveBytes = 22 // End of central directory record in the preview ZIP.
      for await (const entry of reader.getEntriesGenerator()) {
        const { filename, uncompressedSize, compressionMethod, encrypted } = entry
        const name = partKey(filename)
        const nameBytes = strToU8(filename).byteLength
        if (name === '__proto__' || nameBytes === 0 || nameBytes > 0xffff || names.has(name)
          || !Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || (entry.directory && uncompressedSize !== 0)
          || encrypted || (compressionMethod !== 0 && compressionMethod !== 8)) throw new ExcelPreviewError('invalid')
        // Stored preview entries have a 30-byte local and 46-byte central header.
        archiveBytes += uncompressedSize + 76 + 2 * nameBytes
        if (entries.length >= limits.maxArchiveEntries || uncompressedSize > remaining || archiveBytes >= 0xffff_ffff) {
          throw new ExcelPreviewError('tooLarge')
        }
        entries.push(entry)
        names.add(name)
        remaining -= uncompressedSize
      }
      const files = new Map<string, Uint8Array>()
      for (const entry of entries) files.set(entry.filename, await readEntry(entry))
      return new XlsxPreviewArchive(files)
    } finally { await reader.close() }
  }

  /**
   * Omit DrawingML parts before ExcelJS parses them; callers must also ignore worksheet drawing references.
   * @returns A stored ZIP made only from verified parts.
   */
  withoutDrawings(): Uint8Array<ArrayBuffer> {
    const entries = [...this.files]
    const omitted = new Set<string>()
    for (const [path, bytes] of entries) {
      // ExcelJS also discovers unreferenced drawings in its conventional directory.
      if (/^xl\/drawings\/(?:[^/]+\.xml|_rels\/[^/]+\.xml\.rels)$/i.test(path)) omitted.add(partKey(path))
      const match = /^(.*\/)?_rels\/([^/]+)\.rels$/i.exec(path)
      if (match === null) continue
      const owner = `${match[1] ?? ''}${match[2]}`
      new XMLParser({
        removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '', parseAttributeValue: false,
        updateTag: (tag: string, _path, attributes: Record<string, unknown>) => {
          const type = typeof attributes.Type === 'string'
            ? attributes.Type.replace(/^http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships\//, 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/') : undefined
          if (tag !== 'Relationship' || attributes.TargetMode === 'External') return tag
          const drawing = type === 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing'
          if (!drawing && type !== 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet') return tag
          if (typeof attributes.Target !== 'string') throw new Error('Missing XLSX relationship target')
          const target = resolvePart(owner, attributes.Target)
          const content = this.parts.get(partKey(target))
          if (content === undefined) throw new Error(`Missing XLSX part: ${target}`)
          this.inspectContent(content)
          if (drawing) {
            omitted.add(partKey(target))
            const split = target.lastIndexOf('/')
            omitted.add(partKey(`${target.slice(0, split + 1)}_rels/${target.slice(split + 1)}.rels`))
          }
          return tag
        },
      }).parse(decodeXml(bytes))
    }
    const retained = entries.filter(([path]) => !omitted.has(partKey(path)))
    return new Uint8Array(zipSync(Object.fromEntries(retained), { level: 0 }))
  }

  private inspectContent(bytes: Uint8Array): void {
    new XMLParser({
      removeNSPrefix: true,
      processEntities: false,
      parseTagValue: false,
      stopNodes: ['*.sheetData'],
      updateTag: (tag: string) => {
        if (tag === 'chart') this.unsupportedFeatures.add('charts')
        if (tag === 'pic' || tag === 'picture') this.unsupportedFeatures.add('images')
        if (tag === 'sp' || tag === 'grpSp' || tag === 'cxnSp') this.unsupportedFeatures.add('shapes')
        if (tag === 'conditionalFormatting') this.unsupportedFeatures.add('conditionalFormatting')
        if (tag === 'sheetData') return false
        return tag
      },
    }).parse(decodeXml(bytes))
  }
}

/** OPC compares part names using ASCII case equivalence, leaving ZIP names intact. */
function partKey(path: string): string {
  return path.replace(/[A-Z]/g, character => character.toLowerCase())
}

/** Decode the mandatory XML encodings without rewriting the archived bytes. */
function decodeXml(bytes: Uint8Array): string {
  const encoding = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0)
    ? 'utf-16le'
    : (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c)
      ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding, { fatal: true }).decode(bytes)
}

/** Resolve internal relationship targets without accepting traversal above the package root. */
function resolvePart(owner: string, target: string): string {
  const parts = target.startsWith('/') ? [] : owner.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) throw new Error('XLSX relationship escapes package')
      parts.pop()
    } else parts.push(segment)
  }
  return parts.join('/')
}
