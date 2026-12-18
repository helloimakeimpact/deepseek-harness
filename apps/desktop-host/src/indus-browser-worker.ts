/// <reference lib="esnext.disposable" />
/** One private Node child per desktop-approved browser session. */
import { isAbsolute } from 'node:path'
import { createOwnedBrowserContext } from './indus-browser-context.ts'
import { OwnedBrowserFiles } from './indus-browser-files.ts'
import { createLocalBrowserGuest, localGuestImage } from './indus-browser-local-guest.ts'
import { parseBrowserSessionPolicy } from './indus-browser-policy.ts'
import { startOwnedBrowserRuntime } from './indus-browser-runtime.ts'
import type { OwnedBrowserApproval } from './indus-browser-session.ts'
import { stageOwnedBrowserSnapshot, type OwnedBrowserSnapshotFile } from './indus-browser-snapshot.ts'
import { parseIndusHostConnection } from './indus-model.ts'

type Runtime = Awaited<ReturnType<typeof startOwnedBrowserRuntime>>
type Reply =
  | { type: 'manifest'; files: readonly OwnedBrowserSnapshotFile[]; totalBytes: number; manifestSha256: string }
  | { type: 'ready'; handoff: ReturnType<Runtime['handoff']> }
  | ({ type: 'approval' } & OwnedBrowserApproval)
  | { type: 'result'; tool: string; arguments: object; output: string }
  | { type: 'closeBroker' }
  | { type: 'stopped'; ok: boolean; reason: string }

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function selection(value: unknown) {
  if (!exact(value, 'type', 'policy', 'paths', 'helperExecutable') || value.type !== 'start'
    || typeof value.helperExecutable !== 'string' || !isAbsolute(value.helperExecutable)
    || !Array.isArray(value.paths) || value.paths.length < 1 || value.paths.length > 2048
    || !value.paths.every((path: unknown): path is string => typeof path === 'string')) throw new Error('Invalid native selection')
  const policy = parseBrowserSessionPolicy(value.policy)
  if (!exact(value.policy, ...Object.keys(policy)) || policy.applicationOrigin !== 'https://indusorbit.com'
    || policy.canonicalRoot === '/' || !policy.canonicalRoot.isWellFormed()) throw new Error('Invalid native policy')
  return { policy, paths: [...value.paths], helperExecutable: value.helperExecutable }
}

/**
 * Claim one owner channel. A stop during setup cancels staging and guest startup.
 * Broker shutdown still requires confirmation after the session signal aborts.
 * @param send - Private IPC sender. Report asynchronous channel loss with disconnect.
 * @returns Inbound handlers and completion after all local resources have closed.
 */
export function createOwnedBrowserWorker(send: (message: Reply) => void) {
  const stop = new AbortController()
  const { signal } = stop
  const stopped = Promise.withResolvers<void>()
  const decisions = new Map<string, { digest: string; finish(approved: boolean): void }>()
  let waiting: PromiseWithResolvers<unknown> | undefined
  let confirmation: PromiseWithResolvers<boolean> | undefined
  let closing: Promise<void> | undefined
  let disconnected = false
  let timeout: NodeJS.Timeout | undefined

  function cancel(reason: string) {
    clearTimeout(timeout)
    stop.abort(reason)
    waiting?.reject(signal.reason)
    stopped.resolve()
  }

  function disconnect() {
    disconnected = true
    confirmation?.resolve(false)
    cancel('disconnected')
  }

  function post(message: Reply) {
    if (disconnected) return
    try { send(message) }
    catch (_ipcFailure) { disconnect() }
  }

  function receive(message: unknown) {
    if (exact(message, 'type') && message.type === 'stop') return cancel('owner_disposed')
    if (confirmation && exact(message, 'type', 'ok') && message.type === 'brokerClosed') {
      confirmation.resolve(message.ok === true)
      return
    }
    if (signal.aborted) return
    if (waiting) {
      waiting.resolve(message)
      waiting = undefined
      return
    }
    if (exact(message, 'type', 'id', 'digest', 'approved') && message.type === 'decision'
      && typeof message.id === 'string' && typeof message.digest === 'string' && typeof message.approved === 'boolean') {
      const request = decisions.get(message.id)
      // A native dialog may complete after its tool was cancelled.
      if (request) request.finish(request.digest === message.digest && message.approved)
      return
    }
    cancel('invalid_message')
  }

  async function approve(request: OwnedBrowserApproval, caller: AbortSignal) {
    const active = AbortSignal.any([signal, caller, AbortSignal.timeout(60_000)])
    active.throwIfAborted()
    const decision = Promise.withResolvers<boolean>()
    const deny = () => decision.resolve(false)
    decisions.set(request.id, { digest: request.digest, finish: decision.resolve })
    active.addEventListener('abort', deny, { once: true })
    try {
      post({ type: 'approval', ...request })
      return await decision.promise && !active.aborted
    } finally {
      active.removeEventListener('abort', deny)
      decisions.delete(request.id)
    }
  }

  async function releaseBroker() {
    if (disconnected) throw new Error('Broker owner unavailable')
    confirmation = Promise.withResolvers<boolean>()
    const timer = setTimeout(() => confirmation?.resolve(false), 15_000)
    try {
      post({ type: 'closeBroker' })
      if (!await confirmation.promise) throw new Error('Broker shutdown unconfirmed')
    } finally {
      clearTimeout(timer)
      confirmation = undefined
    }
  }

  async function run(resources: AsyncDisposableStack) {
    timeout = setTimeout(() => cancel('approval_timeout'), 240_000)
    waiting = Promise.withResolvers<unknown>()
    const { policy, paths, helperExecutable } = selection(await waiting.promise)
    signal.throwIfAborted()
    // Launch mode applies to the guest only. Host selection is always read-only.
    const files = await OwnedBrowserFiles.open({ canonicalRoot: policy.canonicalRoot, mode: 'observe' },
      { helperExecutable, maxFileBytes: 16 * 1024 * 1024, maxConcurrentOperations: 1, operationTimeoutMs: 5_000 }, signal)
    resources.defer(() => files.close())
    const snapshot = await stageOwnedBrowserSnapshot({ policy, read: files.read.bind(files) }, paths, 128 * 1024 * 1024, signal)
    resources.defer(() => snapshot.close())
    await files.close()
    signal.throwIfAborted()
    const { manifestSha256, totalBytes } = snapshot
    const admission = Promise.withResolvers<unknown>()
    waiting = admission
    post({ type: 'manifest', files: snapshot.files, totalBytes, manifestSha256 })
    const launch = await admission.promise
    signal.throwIfAborted()
    if (!exact(launch, 'type', 'connection', 'manifestSha256') || launch.type !== 'launch'
      || launch.manifestSha256 !== manifestSha256) throw new Error('Manifest approval required')
    const connection = parseIndusHostConnection(launch.connection)
    if (connection.owner?.userId !== policy.userId || connection.owner.workspaceId !== policy.workspaceId)
      throw new Error('Model lease mismatch')
    clearTimeout(timeout)
    timeout = setTimeout(() => cancel('startup_timeout'), 30_000)
    const close = () => closing ??= releaseBroker()
    resources.defer(close)
    const ctx = await createOwnedBrowserContext()
    resources.defer(() => ctx.fiber.dispose())
    ctx.on('session/event', (session, event) => {
      if (signal.aborted || session.id !== policy.sessionId || event.type !== 'assistant/message' || event.data.interrupted) return
      const output = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (output.length === 0) return
      if (Buffer.byteLength(output) > 64 * 1024) return cancel('output_too_large')
      post({ type: 'result', tool: 'assistant', arguments: {}, output })
    })
    const guest = await createLocalBrowserGuest(policy, manifestSha256, signal)
    const runtime = await startOwnedBrowserRuntime({
      ctx, policy, snapshot, manifestSha256, signal, approve, model: 'io/harness-primary',
      broker: { connection, signal, close }, imageSha256: localGuestImage,
      guest: {
        ...guest,
        async execute(action, caller) {
          const output = await guest.execute(action, caller)
          caller.throwIfAborted()
          const { name, ...args } = action
          post({ type: 'result', tool: name, arguments: args, output })
          return output
        },
      },
    })
    resources.defer(() => runtime.close('owner_disposed'))
    clearTimeout(timeout)
    signal.throwIfAborted()
    post({ type: 'ready', handoff: runtime.handoff() })
    await Promise.race([runtime.retiring, stopped.promise])
    return runtime.status().reason ?? 'owner_disposed'
  }

  async function supervise() {
    const resources = new AsyncDisposableStack()
    let reason = 'startup_failed'
    let ok = false
    try {
      reason = await run(resources)
      ok = true
    } catch (error) {
      if (error instanceof AggregateError) reason = 'cleanup_failed'
    }
    if (signal.aborted && reason !== 'cleanup_failed') {
      reason = signal.reason
      ok = reason === 'owner_disposed'
    }
    clearTimeout(timeout)
    try { await resources.disposeAsync() }
    catch (_cleanupFailure) { ok = false; reason = 'cleanup_failed' }
    post({ type: 'stopped', ok, reason })
    return ok
  }
  return { receive, disconnect, done: supervise() }
}

function main() {
  if (!process.connected || !process.send || process.argv.length !== 2) {
    process.exitCode = 1
    if (process.connected) process.disconnect()
    return
  }
  const send = process.send.bind(process)
  const worker = createOwnedBrowserWorker(message => send(message, (error) => { if (error) worker.disconnect() }))
  process.on('message', worker.receive)
  process.once('disconnect', worker.disconnect)
  process.once('SIGTERM', worker.disconnect)
  process.once('SIGINT', worker.disconnect)
  void worker.done.then((ok) => {
    process.exitCode = ok ? 0 : 1
    process.off('message', worker.receive)
    if (process.connected) process.disconnect()
  })
}

if (import.meta.main) main()
