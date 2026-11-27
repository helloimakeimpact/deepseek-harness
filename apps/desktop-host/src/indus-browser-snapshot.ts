/** Stage only locally selected workspace files for a private guest transfer. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OwnedBrowserFiles } from './indus-browser-files.ts'

const MAX_PATHS = 2_048
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024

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
  /** Remove the staging directory after transfer or cancellation. */
  close(): Promise<void>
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
  const close = (): Promise<void> => removal ??= rm(directory, { recursive: true, force: true })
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
    return Object.freeze({ directory, files: Object.freeze(files), totalBytes, close })
  } catch (error) {
    try { await close() }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workspace snapshot staging and cleanup failed') }
    throw error
  }
}
