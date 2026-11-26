/** Owns a selected directory descriptor and bounded, private Seatbelt file helpers. */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import type { BrowserSessionPolicy } from './indus-browser-policy.ts'

const MAX_FILE_BYTES = 16 * 1024 * 1024
const SEATBELT = '/usr/bin/sandbox-exec'

type FilePolicy = Pick<BrowserSessionPolicy, 'canonicalRoot' | 'mode'>
type FileRequest = { operation: 'qualify' } | { operation: 'read'; path: string } | { operation: 'create'; path: string; bytes: Uint8Array }

/** Stable failures for the native file owner. */
export type BrowserFileFailureCode = 'invalid_root' | 'invalid_request' | 'access_denied' | 'too_large'
  | 'io_failed' | 'unavailable' | 'already_exists' | 'cancelled' | 'timed_out' | 'busy'

/** A failed read returns no bytes. An interrupted create can leave a partial file. */
export class BrowserFileFailure extends Error {
  /**
   * @param code - stable handling category.
   * @param effect - whether this operation could have created a file before failing.
   * @param cause - internal diagnostic if available.
   */
  constructor(readonly code: BrowserFileFailureCode, readonly effect: 'none' | 'unknown', cause?: unknown) {
    super(`Owned browser file operation failed (${code})`, { cause })
    this.name = 'BrowserFileFailure'
  }
}

/** Explicit resource limits and a trusted native app resource. */
export interface OwnedBrowserFileOptions {
  /** Absolute path to the app-owned helper compiled from native/indus-browser-files.c. */
  readonly helperExecutable: string
  readonly maxFileBytes: number
  readonly maxConcurrentOperations: number
  readonly operationTimeoutMs: number
}

function sbplString(path: string): string {
  if (/[\x00-\x1f\x7f]/u.test(path)) throw new BrowserFileFailure('invalid_root', 'none')
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Build the kernel profile for one trusted private helper.
 * @param policy - approved canonical folder and immutable execution mode.
 * @param executable - canonical path to the trusted helper binary.
 * @returns SBPL allowing file data only for the selected root and bootstrap files.
 */
export function ownedBrowserFileSandboxProfile(policy: FilePolicy, executable: string): string {
  const root = sbplString(policy.canonicalRoot)
  const helper = sbplString(executable)
  const forms = [
    '(version 1)',
    '(deny default)',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") (subpath "/System/Library") (subpath "/usr/lib") (literal ${helper}) (subpath ${root}))`,
    `(allow process-exec (literal ${helper}))`,
    '(allow sysctl-read)',
  ]
  if (policy.mode === 'build' || policy.mode === 'run') forms.push(`(allow file-write* (subpath ${root}))`)
  return forms.join(' ')
}

function fileFailure(status: number | null, effect: BrowserFileFailure['effect']): BrowserFileFailure {
  switch (status) {
    case 2: return new BrowserFileFailure('invalid_request', 'none')
    case 3: return new BrowserFileFailure('access_denied', 'none')
    case 4: return new BrowserFileFailure('too_large', 'none')
    case 5: return new BrowserFileFailure('io_failed', 'none')
    case 6: return new BrowserFileFailure('io_failed', 'unknown')
    case 7: return new BrowserFileFailure('unavailable', 'none')
    case 8: return new BrowserFileFailure('already_exists', 'none')
    default: return new BrowserFileFailure('unavailable', effect)
  }
}

/**
 * macOS file reads and exclusive file creation beneath a held native directory.
 * The worker qualifies fork, loopback and environment denial before admission.
 * A create failure with an unknown effect requires checking the selected path
 * before retrying. The launcher owns this access and awaits close on shutdown.
 */
export class OwnedBrowserFiles {
  readonly #shutdown = new AbortController()
  readonly #pending = new Set<Promise<Buffer>>()
  #closing: Promise<void> | undefined

  private constructor(
    readonly policy: Readonly<FilePolicy>,
    private readonly options: Readonly<OwnedBrowserFileOptions>,
    private readonly root: FileHandle,
    private readonly profile: string,
    private readonly lifetime: AbortSignal,
  ) {}

  /**
   * Hold the physical root and qualify the installed helper under the actual kernel.
   * @param policy - native approved canonical root and immutable mode.
   * @param options - helper resource path and limits from the launcher.
   * @param lifetime - owner cancellation, combined with every operation's signal.
   * @returns ready file access. A failed start closes the acquired descriptor.
   */
  static async open(policy: FilePolicy, options: OwnedBrowserFileOptions, lifetime: AbortSignal): Promise<OwnedBrowserFiles> {
    if (process.platform !== 'darwin') throw new BrowserFileFailure('unavailable', 'none')
    if (lifetime.aborted) throw new BrowserFileFailure('cancelled', 'none')
    const config = Object.freeze({ ...options })
    if (!Number.isSafeInteger(config.maxFileBytes) || config.maxFileBytes <= 0 || config.maxFileBytes > MAX_FILE_BYTES
      || !Number.isSafeInteger(config.maxConcurrentOperations) || config.maxConcurrentOperations <= 0
      || !Number.isSafeInteger(config.operationTimeoutMs) || config.operationTimeoutMs <= 0 || config.operationTimeoutMs > 2_147_483_647)
      throw new BrowserFileFailure('invalid_request', 'none')

    const binding = Object.freeze({ canonicalRoot: policy.canonicalRoot, mode: policy.mode })
    const canonical = await realpath(binding.canonicalRoot).catch((error: unknown) => { throw new BrowserFileFailure('invalid_root', 'none', error) })
    if (canonical !== binding.canonicalRoot || canonical === '/') throw new BrowserFileFailure('invalid_root', 'none')
    if (!isAbsolute(config.helperExecutable)) throw new BrowserFileFailure('unavailable', 'none')
    const executable = await realpath(config.helperExecutable).catch((error: unknown) => { throw new BrowserFileFailure('unavailable', 'none', error) })
    const placement = relative(canonical, executable)
    if (placement === '' || (placement !== '..' && !placement.startsWith(`..${sep}`)))
      throw new BrowserFileFailure('unavailable', 'none')
    const profile = ownedBrowserFileSandboxProfile(binding, executable)
    const root = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch((error: unknown) => { throw new BrowserFileFailure('invalid_root', 'none', error) })
    const access = new OwnedBrowserFiles(binding, Object.freeze({ ...config, helperExecutable: executable }), root, profile, lifetime)
    try {
      await access.#run({ operation: 'qualify' })
      return access
    } catch (error) {
      try { await access.close() }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Owned file helper startup and cleanup failed') }
      throw error
    }
  }

  /**
   * Read a bounded regular file without following links.
   * @param path - relative file path under the selected directory.
   * @param signal - optional operation cancellation in addition to owner cancellation.
   * @returns complete file bytes, or rejects without returning partial data.
   */
  read(path: string, signal?: AbortSignal): Promise<Buffer> { return this.#run({ operation: 'read', path }, signal) }

  /**
   * Create one new file. Existing paths cannot be overwritten.
   * @param path - relative new file path whose parent already exists.
   * @param bytes - complete file contents within the configured bound.
   * @param signal - optional operation cancellation in addition to owner cancellation.
   * @returns completion after the helper closes the new file and exits.
   */
  async create(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (bytes.byteLength > this.options.maxFileBytes) throw new BrowserFileFailure('too_large', 'none')
    await this.#run({ operation: 'create', path, bytes: Buffer.from(bytes) }, signal)
  }

  /**
   * Stop admission, abort and join every direct helper, then close the root descriptor.
   * @returns shared completion, or rejects if descriptor cleanup failed.
   */
  close(): Promise<void> {
    return this.#closing ??= (async () => {
      this.#shutdown.abort()
      await Promise.allSettled(this.#pending)
      await this.root.close()
    })()
  }

  async #run(request: FileRequest, caller?: AbortSignal): Promise<Buffer> {
    const signal = AbortSignal.any([this.#shutdown.signal, this.lifetime, ...(caller === undefined ? [] : [caller])])
    if (signal.aborted) throw new BrowserFileFailure('cancelled', 'none')
    if (this.#pending.size >= this.options.maxConcurrentOperations) throw new BrowserFileFailure('busy', 'none')
    if (request.operation !== 'qualify' && (request.path.includes('\0') || Buffer.byteLength(request.path) > 4096))
      throw new BrowserFileFailure('invalid_request', 'none')
    const pending = this.#spawn(request, signal)
    this.#pending.add(pending)
    try { return await pending }
    finally { this.#pending.delete(pending) }
  }

  #spawn(request: FileRequest, signal: AbortSignal): Promise<Buffer> {
    const root = this.policy.canonicalRoot
    const args = [request.operation, root]
    if (request.operation !== 'qualify') args.push(request.path, String(this.options.maxFileBytes))
    return new Promise((resolve, reject) => {
      const child = spawn(SEATBELT, ['-p', this.profile, '--', this.options.helperExecutable, ...args], {
        cwd: root,
        env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, LANG: 'C', LC_ALL: 'C' },
        stdio: ['pipe', 'pipe', 'pipe', this.root.fd],
      })
      if (child.stdin === null || child.stdout === null || child.stderr === null) {
        child.kill('SIGKILL')
        reject(new BrowserFileFailure('unavailable', 'none'))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      let started = false
      let childError: Error | undefined
      let pipeError: Error | undefined
      let interrupted: BrowserFileFailureCode | undefined
      const stop = (code: BrowserFileFailureCode): void => {
        if (interrupted !== undefined) return
        interrupted = code
        child.kill('SIGKILL')
      }
      const abort = (): void => { stop('cancelled') }
      signal.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => { stop('timed_out') }, this.options.operationTimeoutMs).unref()
      child.once('spawn', () => { started = true })
      child.on('error', (error) => { childError = error })
      child.stderr.resume()
      child.stdout.on('data', (chunk: Buffer) => {
        if (interrupted !== undefined) return
        bytes += chunk.length
        if (bytes > this.options.maxFileBytes) stop('too_large')
        else chunks.push(chunk)
      })
      child.stdin.on('error', (error) => { pipeError = error })
      child.once('close', (status) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        const effect = started && request.operation === 'create' ? 'unknown' : 'none'
        if (interrupted !== undefined) reject(new BrowserFileFailure(interrupted, effect))
        else if (childError !== undefined) reject(new BrowserFileFailure('unavailable', effect, childError))
        else if (status !== 0) reject(fileFailure(status, effect))
        else if (pipeError !== undefined) reject(new BrowserFileFailure('io_failed', effect, pipeError))
        else if (request.operation !== 'read' && bytes !== 0) reject(new BrowserFileFailure('unavailable', effect))
        else resolve(Buffer.concat(chunks, bytes))
      })
      child.stdin.end(request.operation === 'create' ? request.bytes : undefined)
    })
  }
}
