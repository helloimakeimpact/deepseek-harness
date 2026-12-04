/** Stage only locally selected workspace files for a private guest transfer. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { OwnedBrowserFiles } from './indus-browser-files.ts'

const MAX_PATHS = 2_048
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024

/** A transfer that cannot be delivered to the guest. */
export class OwnedBrowserSnapshotFailure extends Error {
  /**
   * @param code - native handling category for the failed transfer.
   * @param message - diagnostic without workspace paths or data.
   * @param options - underlying host error, when available.
   */
  constructor(readonly code: 'staging_changed' | 'transfer_consumed', message: string, options?: ErrorOptions) {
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

/** Private host staging directory and the exact bytes authorized for transfer. */
export interface OwnedBrowserSnapshot {
  readonly directory: string
  readonly files: readonly OwnedBrowserSnapshotFile[]
  readonly totalBytes: number
  /**
   * Send the snapshot once over a private native-to-guest stream and remove the host copy.
   * The frame contains a four-byte big-endian manifest length, UTF-8 JSON manifest,
   * ordered file bytes and the 32-byte SHA-256 digest of the manifest. The importer
   * must verify all lengths, file hashes, the final digest and EOF before publishing files.
   * The launcher must discard the guest on failure because it may hold partial input.
   * @param destination - dedicated guest input stream whose lifecycle this transfer owns.
   * @param signal - native cancellation for the transfer.
   * @returns Host-side completion after the stream finishes and staging is removed.
   */
  transfer(destination: Writable, signal: AbortSignal): Promise<void>
  /** Cancel and join an active transfer, then remove the staging directory. */
  close(): Promise<void>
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

async function sendSnapshot(directory: string, files: readonly OwnedBrowserSnapshotFile[], totalBytes: number,
  destination: Writable, signal: AbortSignal): Promise<void> {
  const manifest = Buffer.from(JSON.stringify({ protocol: 'indus-orbit.workspace-snapshot.v1', files, totalBytes }))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(manifest.byteLength)
  await pipeline(async function* ({ signal: transferSignal }: { signal: AbortSignal } = { signal }) {
    transferSignal.throwIfAborted()
    yield size
    yield manifest
    for (const file of files) yield await verifiedContent(directory, file, transferSignal)
    transferSignal.throwIfAborted()
    yield createHash('sha256').update(manifest).digest()
  }, destination, { signal })
}

function selectedPaths(paths: readonly string[]): string[] {
  if (paths.length > MAX_PATHS) throw new Error('Too many paths in the approved workspace snapshot')
  const spelling = new Map<string, string>()
  const files = new Set<string>()
  const directories = new Set<string>()
  for (const path of paths) {
    const parts = path.split('/')
    if (Buffer.byteLength(path) > 4_096 || /[\\\x00-\x1f\x7f]/u.test(path)
      || parts.some(part => part === '' || part === '.' || part === '..' || Buffer.byteLength(part) > 255))
      throw new Error('Invalid relative workspace snapshot path')
    let prefix = ''
    for (const [index, part] of parts.entries()) {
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
      }
    }
  }
  return [...paths].sort()
}

/** Copy bounded regular-file input using the launcher-held, confined workspace reader.
 * @param workspace - the native capability rooted in the approved workspace.
 * @param paths - relative regular files explicitly selected by the native user.
 * @param maxBytes - total allowance for this transfer, capped at 128 MiB.
 * @param signal - native owner cancellation, honored before transfer is published.
 * @returns private staging directory and immutable digests; the owner closes it after transfer.
 */
export async function stageOwnedBrowserSnapshot(workspace: Pick<OwnedBrowserFiles, 'read'>,
  paths: readonly string[], maxBytes: number, signal: AbortSignal): Promise<OwnedBrowserSnapshot> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SNAPSHOT_BYTES)
    throw new Error('Invalid workspace snapshot size allowance')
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
  const lifetime = new AbortController()
  let active: Promise<void> | undefined
  let closing: Promise<void> | undefined
  return Object.freeze({
    directory, files, totalBytes,
    async transfer(destination: Writable, transferSignal: AbortSignal): Promise<void> {
      if (active !== undefined || closing !== undefined)
        throw new OwnedBrowserSnapshotFailure('transfer_consumed', 'Workspace snapshot transfer is already consumed')
      active = (async () => {
        try {
          await sendSnapshot(directory, files, totalBytes, destination, AbortSignal.any([signal, transferSignal, lifetime.signal]))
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
