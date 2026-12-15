/** Stage and transfer locally selected workspace files over a private guest stream. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { OwnedBrowserFiles } from './indus-browser-files.ts'

const MAX_PATHS = 2_048
const MAX_PATH_BYTES = 4_096
const MAX_PATH_DEPTH = 32
const MAX_DIRECTORIES = 8_192
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024
const MAX_MANIFEST_BYTES = MAX_PATHS * (2 * MAX_PATH_BYTES + 128) + 128
const SNAPSHOT_PROTOCOL = 'indus-orbit.workspace-snapshot.v1'

/** A transfer that cannot be sent or accepted. */
export class OwnedBrowserSnapshotFailure extends Error {
  /**
   * @param code - handling category for the failed transfer.
   * @param message - diagnostic without workspace paths or data.
   * @param options - underlying host error, when available.
   */
  constructor(readonly code: 'staging_changed' | 'transfer_consumed' | 'invalid_snapshot', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OwnedBrowserSnapshotFailure'
  }
}

/** Digest and byte count of the captured regular file. */
export interface OwnedBrowserSnapshotFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

/** A private snapshot directory and the identity of its exact manifest. */
export interface OwnedBrowserSnapshotContents {
  readonly directory: string
  readonly files: readonly OwnedBrowserSnapshotFile[]
  readonly totalBytes: number
  /** Lowercase hexadecimal SHA-256 of the exact encoded manifest. */
  readonly manifestSha256: string
}

/** Private host staging directory and the exact bytes authorized for transfer. */
export interface OwnedBrowserSnapshot extends OwnedBrowserSnapshotContents {
  /** Native source binding for launch. Unbound snapshots are for transport-only consumers. */
  readonly source?: OwnedBrowserFiles['policy']
  /**
   * Send the snapshot once over a private native-to-guest stream and remove the host copy.
   * The frame contains a four-byte big-endian manifest length, UTF-8 JSON manifest,
   * ordered file bytes and the 32-byte SHA-256 digest of the manifest. The importer
   * verifies all lengths, file hashes, the final digest and EOF before publishing files.
   * The launcher must discard the guest on failure because it may hold partial input.
   * @param destination - dedicated guest input stream whose lifecycle this transfer owns.
   * @param signal - native cancellation for the transfer.
   * @returns Host-side completion after the stream finishes and staging is removed.
   */
  transfer(destination: Writable, signal: AbortSignal): Promise<void>
  /** Cancel and join an active transfer, then remove the staging directory. */
  close(): Promise<void>
}

/** Guest-local files verified through EOF and owned by the caller until cleanup. */
export interface OwnedBrowserImportedSnapshot extends OwnedBrowserSnapshotContents {
  /** Remove the imported files after the owner stops every consumer.
   * @returns Shared completion or the cleanup error.
   */
  close(): Promise<void>
}

function encodeManifest(files: readonly OwnedBrowserSnapshotFile[], totalBytes: number): Buffer {
  return Buffer.from(JSON.stringify({ protocol: SNAPSHOT_PROTOCOL, files, totalBytes }))
}

async function verifiedContent(directory: string, file: OwnedBrowserSnapshotFile, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const handle = await open(join(directory, file.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((cause: unknown) => { throw new OwnedBrowserSnapshotFailure('staging_changed', 'Cannot open the staged workspace file', { cause }) })
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size !== file.bytes)
      throw new OwnedBrowserSnapshotFailure('staging_changed', 'Staged workspace file metadata changed')
    const buffer = Buffer.alloc(file.bytes + 1)
    let offset = 0
    while (offset < buffer.byteLength) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    signal.throwIfAborted()
    const content = buffer.subarray(0, offset)
    if (offset !== file.bytes || createHash('sha256').update(content).digest('hex') !== file.sha256)
      throw new OwnedBrowserSnapshotFailure('staging_changed', 'Staged workspace file content changed')
    return content
  } finally {
    await handle.close()
  }
}

async function sendSnapshot(directory: string, files: readonly OwnedBrowserSnapshotFile[], manifest: Buffer, digest: Buffer,
  destination: Writable, signal: AbortSignal): Promise<void> {
  const size = Buffer.alloc(4)
  size.writeUInt32BE(manifest.byteLength)
  await pipeline(async function* ({ signal: transferSignal }: { signal: AbortSignal } = { signal }) {
    transferSignal.throwIfAborted()
    yield size
    yield manifest
    for (const file of files) yield await verifiedContent(directory, file, transferSignal)
    transferSignal.throwIfAborted()
    yield digest
  }, destination, { signal })
}

function selectedPaths(paths: readonly string[]): string[] {
  if (paths.length > MAX_PATHS) throw new Error('Too many paths in the approved workspace snapshot')
  const spelling = new Map<string, string>()
  const files = new Set<string>()
  const directories = new Set<string>()
  for (const path of paths) {
    if (path.length > MAX_PATH_BYTES || !path.isWellFormed() || Buffer.byteLength(path) > MAX_PATH_BYTES || /[\\\x00-\x1f\x7f]/u.test(path))
      throw new Error('Invalid relative workspace snapshot path')
    const parts = path.split('/')
    if (parts.length > MAX_PATH_DEPTH || parts.some(part => part === '' || part === '.' || part === '..' || Buffer.byteLength(part) > 255))
      throw new Error('Invalid relative workspace snapshot path')
    let prefix = ''
    for (const [index, part] of parts.entries()) {
      const lower = part.toLowerCase()
      if (lower === '.ds_store' || lower === '__macosx' || lower.startsWith('._'))
        throw new Error('Host metadata cannot be included in a workspace snapshot')
      prefix = index === 0 ? part : `${prefix}/${part}`
      const key = prefix.normalize('NFC').toLowerCase().normalize('NFC')
      const known = spelling.get(key)
      if (known !== undefined && known !== prefix) throw new Error('Workspace snapshot paths have conflicting spellings')
      spelling.set(key, prefix)
      if (files.has(key)) throw new Error('Workspace snapshot paths overlap')
      if (index === parts.length - 1) {
        if (directories.has(key)) throw new Error('Workspace snapshot paths overlap')
        files.add(key)
      } else {
        directories.add(key)
        if (directories.size > MAX_DIRECTORIES) throw new Error('Too many directories in the approved workspace snapshot')
      }
    }
  }
  return [...paths].sort()
}

/** Check a guest tool path against the same relative-path rules as incoming files.
 * @param path - untrusted guest-relative path.
 */
export function validateOwnedBrowserPath(path: string): void {
  selectedPaths([path])
}

function invalidSnapshot(options?: ErrorOptions): OwnedBrowserSnapshotFailure {
  return new OwnedBrowserSnapshotFailure('invalid_snapshot', 'The workspace snapshot failed guest validation', options)
}

function decodeManifest(manifest: Buffer): Pick<OwnedBrowserSnapshotContents, 'files' | 'totalBytes'> {
  let value: unknown
  try { value = JSON.parse(manifest.toString('utf8')) }
  catch (cause) { throw invalidSnapshot({ cause }) }
  if (typeof value !== 'object' || value === null || !('files' in value) || !Array.isArray(value.files)
    || value.files.length > MAX_PATHS) throw invalidSnapshot()

  const files: OwnedBrowserSnapshotFile[] = []
  let totalBytes = 0
  const entries: readonly unknown[] = value.files
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || !('path' in entry) || typeof entry.path !== 'string'
      || !('bytes' in entry) || typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
      || !('sha256' in entry) || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.sha256))
      throw invalidSnapshot()
    totalBytes += entry.bytes
    if (totalBytes > MAX_SNAPSHOT_BYTES) throw invalidSnapshot()
    files.push(Object.freeze({ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 }))
  }

  let paths: string[]
  try { paths = selectedPaths(files.map(file => file.path)) }
  catch (cause) { throw invalidSnapshot({ cause }) }
  if (files.some((file, index) => file.path !== paths[index]) || !encodeManifest(files, totalBytes).equals(manifest))
    throw invalidSnapshot()
  return { files: Object.freeze(files), totalBytes }
}

class SnapshotFrameReader {
  readonly #source: AsyncIterator<unknown>
  #remaining: Buffer = Buffer.alloc(0)

  constructor(source: AsyncIterable<unknown>, private readonly signal: AbortSignal) {
    this.#source = source[Symbol.asyncIterator]()
  }

  async #available(): Promise<boolean> {
    while (this.#remaining.length === 0) {
      this.signal.throwIfAborted()
      const next = await this.#source.next()
      if (next.done === true) return false
      if (!Buffer.isBuffer(next.value)) throw invalidSnapshot()
      this.#remaining = next.value
    }
    this.signal.throwIfAborted()
    return true
  }

  async * chunks(length: number): AsyncGenerator<Buffer> {
    while (length > 0) {
      if (!await this.#available()) throw invalidSnapshot()
      const size = Math.min(length, this.#remaining.length)
      const chunk = this.#remaining.subarray(0, size)
      this.#remaining = this.#remaining.subarray(size)
      length -= size
      yield chunk
    }
  }

  async read(length: number): Promise<Buffer> {
    const result = Buffer.alloc(length)
    let offset = 0
    for await (const chunk of this.chunks(length)) offset += chunk.copy(result, offset)
    return result
  }

  async expectEnd(): Promise<void> {
    if (await this.#available()) throw invalidSnapshot()
    this.signal.throwIfAborted()
  }
}

async function importFile(reader: SnapshotFrameReader, directory: string, file: OwnedBrowserSnapshotFile,
  signal: AbortSignal): Promise<void> {
  const target = join(directory, file.path)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const digest = createHash('sha256')
  async function* content(): AsyncGenerator<Buffer> {
    for await (const chunk of reader.chunks(file.bytes)) {
      digest.update(chunk)
      yield chunk
    }
  }
  // Open the file and finish each write before asking the frame reader for more input.
  await writeFile(target, content(), { flag: 'wx', mode: 0o600, signal })
  if (digest.digest('hex') !== file.sha256) throw invalidSnapshot()
}

/** Receive a complete snapshot in the guest before granting access to any consumer.
 * @param source - dedicated byte stream from the native sender, closed on failure or cancellation.
 * @param guestDirectory - trusted guest-local parent, inaccessible to consumers during import.
 * @param manifestSha256 - exact approved manifest digest supplied by the launcher outside the input stream.
 * @param signal - guest lifetime or import cancellation.
 * @returns a verified private directory and manifest digest for the owner's acknowledgment. Failure removes all partial files.
 */
export async function importOwnedBrowserSnapshot(source: Readable, guestDirectory: string, manifestSha256: string,
  signal: AbortSignal): Promise<OwnedBrowserImportedSnapshot> {
  let directory: string | undefined
  let importing: Promise<OwnedBrowserImportedSnapshot> | undefined
  try {
    const imported = await pipeline(source, (stream: AsyncIterable<unknown>, { signal: importSignal } = { signal }) => {
      importing = (async () => {
        const reader = new SnapshotFrameReader(stream, importSignal)
        const manifestLength = (await reader.read(4)).readUInt32BE()
        if (manifestLength === 0 || manifestLength > MAX_MANIFEST_BYTES) throw invalidSnapshot()
        const manifest = await reader.read(manifestLength)
        const digest = createHash('sha256').update(manifest).digest()
        if (digest.toString('hex') !== manifestSha256) throw invalidSnapshot()
        const { files, totalBytes } = decodeManifest(manifest)
        importSignal.throwIfAborted()
        const target = await mkdtemp(join(guestDirectory, 'io-h-import-'))
        directory = target
        for (const file of files) await importFile(reader, target, file, importSignal)
        if (!(await reader.read(digest.length)).equals(digest)) throw invalidSnapshot()
        await reader.expectEnd()
        let removal: Promise<void> | undefined
        return Object.freeze({ directory: target, files, totalBytes, manifestSha256,
          close: () => removal ??= rm(target, { recursive: true, force: true }) })
      })()
      return importing
    }, { signal })
    signal.throwIfAborted()
    return imported
  } catch (error) {
    try { await importing }
    catch (_importFailure) { /* Join file writes before removing their directory. */ }
    if (directory !== undefined) {
      try { await rm(directory, { recursive: true, force: true }) }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workspace snapshot import and cleanup failed') }
    }
    throw error
  }
}

/** Copy bounded regular-file input using the launcher-held, confined workspace reader.
 * @param workspace - the native capability rooted in the approved workspace.
 * @param paths - relative regular files explicitly selected by the native user.
 * @param maxBytes - total allowance for this transfer, capped at 128 MiB.
 * @param signal - native owner cancellation, honored before transfer is published.
 * @returns private staging directory and immutable digests; the owner closes it after transfer.
 */
export async function stageOwnedBrowserSnapshot(workspace: Pick<OwnedBrowserFiles, 'read'> & Partial<Pick<OwnedBrowserFiles, 'policy'>>,
  paths: readonly string[], maxBytes: number, signal: AbortSignal): Promise<OwnedBrowserSnapshot> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SNAPSHOT_BYTES)
    throw new Error('Invalid workspace snapshot size allowance')
  const source = workspace.policy === undefined ? undefined : Object.freeze({
    canonicalRoot: workspace.policy.canonicalRoot, mode: workspace.policy.mode,
  })
  const selected = selectedPaths(paths)
  const directory = await mkdtemp(join(tmpdir(), 'io-h-owned-workspace-'))
  let removal: Promise<void> | undefined
  const remove = (): Promise<void> => removal ??= rm(directory, { recursive: true, force: true })
  const files: OwnedBrowserSnapshotFile[] = []
  let totalBytes = 0
  try {
    for (const path of selected) {
      signal.throwIfAborted()
      const content = await workspace.read(path, signal)
      signal.throwIfAborted()
      totalBytes += content.byteLength
      if (totalBytes > maxBytes) throw new Error('Approved workspace snapshot exceeds its size allowance')
      const target = join(directory, path)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, content, { mode: 0o600, flag: 'wx', signal })
      files.push(Object.freeze({ path, bytes: content.byteLength, sha256: createHash('sha256').update(content).digest('hex') }))
    }
    signal.throwIfAborted()
  } catch (error) {
    try { await remove() }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workspace snapshot staging and cleanup failed') }
    throw error
  }

  Object.freeze(files)
  const manifest = encodeManifest(files, totalBytes)
  const digest = createHash('sha256').update(manifest).digest()
  const lifetime = new AbortController()
  let active: Promise<void> | undefined
  let closing: Promise<void> | undefined
  return Object.freeze({
    directory, files, totalBytes, manifestSha256: digest.toString('hex'),
    ...source === undefined ? {} : { source },
    async transfer(destination: Writable, transferSignal: AbortSignal): Promise<void> {
      if (active !== undefined || closing !== undefined)
        throw new OwnedBrowserSnapshotFailure('transfer_consumed', 'Workspace snapshot transfer is already consumed')
      active = (async () => {
        try {
          await sendSnapshot(directory, files, manifest, digest, destination, AbortSignal.any([signal, transferSignal, lifetime.signal]))
        } catch (error) {
          try { await remove() }
          catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workspace snapshot transfer and cleanup failed') }
          throw error
        }
        await remove()
      })()
      return active
    },
    close(): Promise<void> {
      lifetime.abort()
      return closing ??= active === undefined ? remove() : active.then(remove, remove)
    },
  })
}
