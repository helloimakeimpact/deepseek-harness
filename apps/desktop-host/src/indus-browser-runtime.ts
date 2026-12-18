/** Compose one approved native Agent, isolated guest and private browser carrier. */
import type { Context } from '@deepseek-ai/cordis'
import { ownedGuestTools, type OwnedBrowserGuest } from './indus-browser-guest.ts'
import { listenOwnedBrowserCommands, type OwnedBrowserCommandServer } from './indus-browser-http.ts'
import { OwnedBrowserLauncher } from './indus-browser-launcher.ts'
import { BrowserPolicyFailure, parseBrowserSessionPolicy, type BrowserSessionPolicy } from './indus-browser-policy.ts'
import { OwnedBrowserSession, type OwnedBrowserSessionOptions } from './indus-browser-session.ts'
import type { OwnedBrowserSnapshot } from './indus-browser-snapshot.ts'
import { ownedIndusModelLease, parseIndusHostConnection, type IndusHostConnection } from './indus-model.ts'

/** Private native inputs. The launcher retains ownership of the dedicated Context. */
export interface OwnedBrowserRuntimeOptions {
  readonly ctx: Context
  readonly policy: BrowserSessionPolicy
  readonly model: string
  readonly broker: {
    readonly connection: IndusHostConnection
    readonly signal: AbortSignal
    /** End the dedicated pinned broker, never the ordinary desktop connection. */
    close(): Promise<void>
  }
  readonly guest: OwnedBrowserGuest
  readonly snapshot: OwnedBrowserSnapshot
  /** Digest from the approved workspace selection, independent of the transfer. */
  readonly manifestSha256: string
  /** Image digest from the trusted launcher configuration, independent of the guest. */
  readonly imageSha256: string
  readonly signal: AbortSignal
  readonly approve: OwnedBrowserSessionOptions['approve']
}

const usedContexts = new WeakSet<Context>()
const digest = /^[0-9a-f]{64}$/u

function deny(): never {
  throw new BrowserPolicyFailure('invalid_policy', 'The approved browser launch does not match the native resources')
}

function once(action: () => Promise<void>) {
  let closing: Promise<void> | undefined
  return () => closing ??= Promise.resolve().then(action)
}

async function joinCleanup(actions: readonly (() => void | Promise<void>)[]): Promise<void> {
  const results = await Promise.allSettled(actions.map(action => Promise.resolve().then(action)))
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (failures.length > 0) throw new AggregateError(failures, 'Native browser cleanup could not be confirmed')
}

/** Join both ends even when either side detects an invalid or interrupted transfer. */
async function transfer(guest: OwnedBrowserGuest, snapshot: OwnedBrowserSnapshot, policy: BrowserSessionPolicy, signal: AbortSignal) {
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal, stop.signal])
  const acknowledged = Promise.resolve().then(() => guest.imported(lifetime)).then((receipt) => {
    if (receipt.sessionId !== policy.sessionId || receipt.manifestSha256 !== snapshot.manifestSha256
      || receipt.totalBytes !== snapshot.totalBytes || receipt.fileCount !== snapshot.files.length) deny()
  })
  const sent = Promise.resolve().then(() => snapshot.transfer(guest.input, lifetime))
  try {
    await Promise.all([acknowledged, sent])
    signal.throwIfAborted()
  } catch (error) {
    stop.abort()
    await Promise.allSettled([acknowledged, sent])
    throw error
  }
}

/**
 * Claim all launch resources, including on rejection. The caller must provide a
 * trusted supervisor, verified local approval and a fresh minimal Agent Context,
 * and dispose that Context after shutdown. Never attach to the desktop profile.
 * @param options - owner-only inputs. Browser data cannot select the guest or model.
 * @returns the authenticated command carrier and a single-use handoff for native delivery.
 */
export async function startOwnedBrowserRuntime(options: OwnedBrowserRuntimeOptions) {
  const { ctx, guest, broker, snapshot, signal, model, approve, imageSha256, manifestSha256 } = options
  const release: (() => void)[] = []
  const closeBroker = once(() => broker.close())
  const closeEnvironment = once(() => joinCleanup([() => guest.close(), () => snapshot.close(), ...release.reverse()]))
  const startup = new AbortController()
  let server: OwnedBrowserCommandServer | undefined
  let session: OwnedBrowserSession | undefined
  let timer: NodeJS.Timeout | undefined
  try {
    const policy = parseBrowserSessionPolicy(options.policy)
    const connection = parseIndusHostConnection(broker.connection)
    const approvedGuest = parseBrowserSessionPolicy(guest.policy)
    if (policy.applicationOrigin !== 'https://indusorbit.com' || usedContexts.has(ctx) || ctx.tools.getAll().length !== 0 || ctx.agents.list().length !== 0
      || ctx.llm.listProviders().length !== 0 || typeof approve !== 'function'
      || model !== 'io/harness-primary'
      || policy.canonicalRoot === '/' || policy.canonicalRoot.endsWith('/') || policy.canonicalRoot.includes('//')
      || JSON.stringify(policy) !== JSON.stringify(approvedGuest)
      || !digest.test(imageSha256) || guest.imageSha256 !== imageSha256
      || !digest.test(manifestSha256) || snapshot.manifestSha256 !== manifestSha256
      || snapshot.source?.canonicalRoot !== policy.canonicalRoot || snapshot.source.mode !== policy.mode
      || connection.owner?.userId !== policy.userId || connection.owner.workspaceId !== policy.workspaceId) deny()
    usedContexts.add(ctx)
    const owner = new AbortController()
    release.push(ctx.effect(() => () => { owner.abort() }))
    timer = setTimeout(() => startup.abort(), Math.min(policy.lifetimeMs, 30_000)).unref()
    const environment = AbortSignal.any([guest.signal, signal, owner.signal, startup.signal])
    const lifetime = AbortSignal.any([environment, broker.signal])
    lifetime.throwIfAborted()
    await transfer(guest, snapshot, policy, lifetime)
    lifetime.throwIfAborted()
    const admitted = new WeakSet<object>()
    const tools = ownedGuestTools(policy.mode, admitted, async (action, toolSignal) => {
      if (session === undefined) deny()
      const invocation = AbortSignal.any([lifetime, toolSignal, session.signal])
      invocation.throwIfAborted()
      const result = await guest.execute(action, invocation)
      invocation.throwIfAborted()
      return result
    })
    for (const { definition } of tools) release.push(ctx.tools.register(definition))
    const active = await OwnedBrowserSession.create(ctx, {
      policy, model, approve, tools: tools.map(tool => tool.rule),
      lease: ownedIndusModelLease(connection, broker.signal, closeBroker),
      environment: { canonicalRoot: policy.canonicalRoot, mode: policy.mode, signal: environment, close: closeEnvironment },
    })
    session = active
    lifetime.throwIfAborted()
    active.signal.throwIfAborted()
    // Installed after the session guard. Direct calls to a tool body cannot
    // substitute a new execution identity or reuse a previous action approval.
    release.push(ctx.tools.guard((input) => { admitted.add(input); return undefined }))
    const launcher = new OwnedBrowserLauncher(active)
    const listening = await listenOwnedBrowserCommands(launcher)
    server = listening
    lifetime.throwIfAborted()
    active.signal.throwIfAborted()
    let delivered = false
    return Object.freeze({
      origin: listening.origin,
      signal: active.signal,
      status: () => active.status(),
      close: listening.close,
      retiring: listening.retiring,
      handoff() {
        if (delivered) throw new BrowserPolicyFailure('approval_denied', 'The browser launch was already delivered')
        const handoff = launcher.handoff()
        delivered = true
        return Object.freeze({ runtimeOrigin: listening.origin, ...handoff })
      },
    })
  } catch (error) {
    startup.abort()
    try {
      if (server !== undefined) await server.close('startup_failed')
      else if (session !== undefined) {
        const terminal = await session.close('startup_failed')
        if (terminal.teardown !== 'stopped') throw new Error('Owned session did not stop cleanly')
      } else await joinCleanup([closeEnvironment, closeBroker])
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Native browser startup and cleanup failed')
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}
