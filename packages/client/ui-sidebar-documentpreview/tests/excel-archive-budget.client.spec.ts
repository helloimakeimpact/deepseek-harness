/** XLSX preview accepts verified ZIP32/ZIP64 parts and rejects misleading size records. */
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { EXCEL_DEFAULTS } from '../src/defaults.ts'
import { convertExcel } from '../src/client/excel/convert.ts'
import { XlsxPreviewArchive } from '../src/client/excel/xlsx-archive.ts'

const limits = { ...EXCEL_DEFAULTS, maxArchiveEntries: 2, maxUncompressedBytes: 64 }
const part = 'xl/workbook.xml'
const bytes = strToU8('x'.repeat(32))

/** Change the declared size of a single-entry archive without allocating large output. */
function declaredSize(archive: Uint8Array<ArrayBuffer>, size: number): Uint8Array<ArrayBuffer> {
  const output = archive.slice()
  const view = new DataView(output.buffer)
  const centralDirectory = view.getUint32(output.byteLength - 6, true)
  view.setUint32(22, size, true)
  view.setUint32(centralDirectory + 24, size, true)
  return output
}

it('accepts an archive at both bounds and rejects either exceeded budget', async () => {
  const source = zipSync({ [part]: bytes, 'xl/second.xml': bytes })
  const archive = await XlsxPreviewArchive.open(source, limits)
  expect(unzipSync(archive.withoutDrawings())).toEqual({ [part]: bytes, 'xl/second.xml': bytes })
  await expect(convertExcel(source, 'xlsx', { ...limits, maxArchiveEntries: 1 })).rejects.toMatchObject({ code: 'tooLarge' })
  await expect(convertExcel(source, 'xlsx', { ...limits, maxUncompressedBytes: 63 })).rejects.toMatchObject({ code: 'tooLarge' })
})

it('rejects declared oversize before reading a part that also has a different decoded size', async () => {
  const source = declaredSize(zipSync({ [part]: bytes }), 65)
  await expect(convertExcel(source, 'xlsx', limits)).rejects.toMatchObject({ code: 'tooLarge' })
})

it.each([0, 6])('rejects under-declared output for compression level %s', async (level) => {
  const source = declaredSize(zipSync({ [part]: bytes }, { level: level === 0 ? 0 : 6 }), 16)
  await expect(XlsxPreviewArchive.open(source, limits)).rejects.toThrow()
  await expect(convertExcel(source, 'xlsx', limits)).rejects.toMatchObject({ code: 'invalid' })
})

it('rejects an entry with a ZIP64 sentinel but no corresponding size field', async () => {
  const source = declaredSize(zipSync({ [part]: bytes }), 0xffff_ffff)
  await expect(XlsxPreviewArchive.open(source, limits)).rejects.toThrow()
})

it('uses resolved ZIP64 sizes and preserves valid bounded ZIP64 parts', async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, zip64: true })
  await writer.add(part, new Uint8ArrayReader(bytes))
  const source = new Uint8Array(await writer.close())
  const archive = await XlsxPreviewArchive.open(source, limits)
  expect(unzipSync(archive.withoutDrawings())).toEqual({ [part]: bytes })
  await expect(convertExcel(source, 'xlsx', { ...limits, maxUncompressedBytes: 31 })).rejects.toMatchObject({ code: 'tooLarge' })
})
