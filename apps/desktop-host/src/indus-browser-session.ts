/** One dedicated native Agent lifetime for an authenticated owned browser session. */
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { BrowserPolicyFailure, OwnedBrowserPolicy } from './indus-browser-policy.ts'
import type { BrowserSessionPolicy, BrowserToolRule } from './indus-browser-policy.ts'

/**
 * Native-owned transport with funding permanently bound to these verified IDs.
 * Its provider must enforce both pins on every outbound request and abort this
 * signal on account, funding, or connection replacement. A global model broker
 * without workspace pinning cannot implement this interface safely.
 */
export interface OwnedBrowserModelLease {
  readonly userId: string
  readonly workspaceId: string
  readonly signal: AbortSignal
  readonly adapter: LlmAdapter
  /** Idempotently revoke admission and await owned model transfers and sockets stopping. */
  close(): Promise<void>
}

/** Local-only review of an actual pending native invocation. */
export interface OwnedBrowserApproval {
  readonly id: string
  readonly digest: string
  readonly tool: string
  readonly arguments: unknown
}

/** Immutable lifecycle view; idle is whole-Agent quiescence, never a prompt result. */
export interface OwnedBrowserSessionStatus {
  readonly protocol: 'indus-orbit.owned-runtime.v1'
  readonly sessionId: string
  readonly policyDigest: string
  readonly mode: BrowserSessionPolicy['mode']
  readonly state: 'starting' | 'live' | 'revoked'
  readonly activity: 'idle' | 'running'
  readonly teardown: 'pending' | 'stopped' | 'failed'
  readonly reason: BrowserSessionEndReason | null
}

/** Terminal reasons do not imply that operating-system descendants were confined. */
export type BrowserSessionEndReason = 'revoke' | 'logout' | 'disconnect' | 'watchdog' | 'owner_disposed' | 'model_lease_ended' | 'startup_failed'

/**
 * A launcher-owned execution environment bound to the approved source root and mode.
 * Its signal aborts on loss of the environment. Close blocks until its work and resources have stopped.
 */
export interface OwnedBrowserExecutionEnvironment {
  readonly canonicalRoot: string
  readonly mode: BrowserSessionPolicy['mode']
  readonly signal: AbortSignal
  /** Revoke execution and await the guest's processes and staged resources closing. */
  close(): Promise<void>
}

function closeSessionResources(options: OwnedBrowserSessionOptions): Promise<unknown[]> {
  return Promise.allSettled([
    Promise.resolve().then(() => options.environment.close()),
    Promise.resolve().then(() => options.lease.close()),
  ]).then(results => results.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
}

/** Trusted native composition; neither a browser request nor a generic Host RPC. */
export interface OwnedBrowserSessionOptions {
  readonly policy: unknown
  readonly tools: readonly BrowserToolRule[]
  readonly model: string
  readonly lease: OwnedBrowserModelLease
  readonly environment: OwnedBrowserExecutionEnvironment
  /** Local launcher UI only; rejection denies the call. Must honor cancellation. */
  readonly approve: (request: OwnedBrowserApproval, signal: AbortSignal) => Promise<boolean>
}

/** Adapter checked at preparation and at the final model dispatch, including retries. */
class OwnedModelAdapter extends LlmAdapter {
  constructor(
    private readonly owner: OwnedBrowserSession,
    private readonly ctx: Context,
    private readonly lease: OwnedBrowserModelLease,
  ) { super() }

  override providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'indus-orbit') }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    this.owner.requireModel(this.ctx.agents.currentInitiator(), provider, model)
    const combined = AbortSignal.any([this.owner.signal, this.lease.signal, ...signal === undefined ? [] : [signal]])
    const prepared = await this.lease.adapter.prepareCall(provider, model, combined)
    this.owner.requireModel(this.ctx.agents.currentInitiator(), provider, model)
    return {
      model: prepared.model,
      stream: options => this.#dispatch(prepared, options),
    }
  }

  async * #dispatch(prepared: PreparedAdapterCall, options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.owner.requireModel(this.ctx.agents.currentInitiator(), options.provider, options.model)
    const signal = AbortSignal.any([this.owner.signal, this.lease.signal, ...options.signal === undefined ? [] : [options.signal]])
    signal.throwIfAborted()
    yield* prepared.stream({ ...options, signal })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prepared = await this.prepareCall(options.provider, options.model, options.signal)
    yield* this.#dispatch(prepared, options)
  }
}

/** Report cleanup uncertainty without losing the caller's terminal status. */
function reportCleanupFailure(ctx: Context, failures: unknown[]): void {
  const failure = new AggregateError(failures, 'Owned browser teardown failed; create a new session after restarting the native runtime')
  try { ctx.logger.error(failure) }
  catch (reportingError) { console.error(failure, reportingError) }
}

/**
 * Owns one handle in an otherwise dedicated runtime. Revocation closes authority
 * synchronously; teardown awaits the execution environment, model lease and actual Agent disposal before reporting stopped.
 * Cleanup failure remains visible as failed and is logged by the owning context.
 */
export class OwnedBrowserSession {
  readonly #authority: OwnedBrowserPolicy
  readonly #receipts = new Map<string, { readonly digest: string; admitted: boolean }>()
  readonly #release: Array<() => void | Promise<void>> = []
  #agent: Agent | undefined
  #handle: AgentHandle | undefined
  #creating: Promise<AgentHandle> | undefined
  #closing: Promise<OwnedBrowserSessionStatus> | undefined
  #state: OwnedBrowserSessionStatus['state'] = 'starting'
  #teardown: OwnedBrowserSessionStatus['teardown'] = 'pending'
  #reason: BrowserSessionEndReason | null = null

  private constructor(private readonly ctx: Context, private readonly options: OwnedBrowserSessionOptions) {
    this.#authority = new OwnedBrowserPolicy(options.policy, options.tools)
  }

  /**
   * Compose and publish exactly one Agent through the native factory.
   * @param ctx - dedicated context with tools, agents and llm services, no other Agents or model adapters.
   * @param options - trusted launcher composition, execution environment and pinned native model lease.
   * @returns ready owner; this call owns both resources and awaits cleanup on every failed startup.
   */
  static async create(ctx: Context, options: OwnedBrowserSessionOptions): Promise<OwnedBrowserSession> {
    let createdOwner: OwnedBrowserSession | undefined
    try {
      if (ctx.agents.list().length !== 0 || ctx.llm.listProviders().length !== 0)
        throw new BrowserPolicyFailure('invalid_policy', 'Owned browser execution requires a dedicated runtime')
      const owner = new OwnedBrowserSession(ctx, options)
      createdOwner = owner
      owner.#install()
      owner.#creating = Promise.resolve().then(() => ctx.agents.create({
        sessionId: SessionId(owner.policy.sessionId), meta: { cwd: owner.policy.canonicalRoot },
        agentOptions: { provider: 'indus-orbit', model: options.model }, signal: owner.signal,
        setup(agentCtx, agent) {
          owner.#agent = agent
          owner.#authority.bindRoot(agent)
          agentCtx.on('agent/pre-step', async ({ agent: subject, modelSelection }, next) => {
            owner.requireModel(subject, modelSelection.provider, modelSelection.model)
            const decision = await next()
            owner.requireModel(subject, modelSelection.provider, modelSelection.model)
            return decision
          })
          agentCtx.on('tools/pre-execute', async (input, next) => {
            owner.#requireBindings()
            const digest = owner.#authority.approvalDigest(input)
            if (digest !== undefined) {
              const signal = AbortSignal.any([owner.signal, input.signal])
              const approved = await options.approve(Object.freeze({ id: randomUUID(), digest, tool: input.name,
                arguments: structuredClone(input.arguments) }), signal)
              signal.throwIfAborted()
              if (!approved || owner.#authority.approvalDigest(input) !== digest)
                return { kind: 'deny', reason: 'The exact native action was not approved.' }
              owner.#authority.approveOnce(input)
            }
            return next()
          })
          return { commit() { owner.requireModel(agent, 'indus-orbit', options.model) } }
        },
      }))
      owner.#handle = await owner.#creating
      owner.requireModel(owner.#handle.agent, 'indus-orbit', options.model)
      owner.#state = 'live'
      return owner
    } catch (error) {
      if (createdOwner !== undefined) await createdOwner.close('startup_failed')
      else {
        const failures = await closeSessionResources(options)
        if (failures.length > 0) reportCleanupFailure(ctx, failures)
      }
      throw error
    }
  }

  #install(): void {
    this.#requireBindings()
    if (!/^[A-Za-z0-9][A-Za-z0-9/_.:-]{0,199}$/u.test(this.options.model))
      throw new BrowserPolicyFailure('invalid_policy', 'Invalid owned model selection')
    this.ctx.effect(function* (this: OwnedBrowserSession) {
      const guard = this.ctx.tools.guard((input) => {
        try { this.#requireBindings() }
        catch (_unavailable) { return 'The owned browser session is unavailable.' }
        return this.#authority.guard(input)
      })
      this.#release.push(guard)
      yield guard
      this.#release.push(this.ctx.llm.registerAdapter(['indus-orbit'], new OwnedModelAdapter(this, this.ctx, this.options.lease)))
      yield () => this.close('owner_disposed').then(() => undefined)
    }.bind(this))
    const watchdog = (): void => { void this.close('watchdog') }
    const leaseEnded = (): void => { void this.close('model_lease_ended') }
    const environmentEnded = (): void => { void this.close('owner_disposed') }
    this.signal.addEventListener('abort', watchdog, { once: true })
    this.options.lease.signal.addEventListener('abort', leaseEnded, { once: true })
    this.options.environment.signal.addEventListener('abort', environmentEnded, { once: true })
    this.#release.push(() => {
      this.signal.removeEventListener('abort', watchdog)
      this.options.lease.signal.removeEventListener('abort', leaseEnded)
      this.options.environment.signal.removeEventListener('abort', environmentEnded)
    })
    this.#requireBindings()
  }

  /** Immutable native binding; mode changes require a new session. */
  get policy(): Readonly<BrowserSessionPolicy> { return this.#authority.policy }
  /** Session cancellation, revoked before asynchronous cleanup starts. */
  get signal(): AbortSignal { return this.#authority.signal }

  #requireBindings(): void {
    const environment = this.options.environment
    if (environment.signal.aborted || environment.canonicalRoot !== this.policy.canonicalRoot || environment.mode !== this.policy.mode) {
      void this.close('owner_disposed')
      throw new BrowserPolicyFailure('invalid_policy', 'The execution environment does not match the approved workspace and mode')
    }
    if (this.options.lease.signal.aborted || this.options.lease.userId !== this.policy.userId
      || this.options.lease.workspaceId !== this.policy.workspaceId) {
      void this.close('model_lease_ended')
      throw new BrowserPolicyFailure('invalid_policy', 'The native model lease does not match the owned account and workspace')
    }
  }

  /** Final native model authority; transport pinning remains the model lease provider's obligation.
   * @param agent - native initiator at the model seam.
   * @param provider - selected provider, which must remain the owned route.
   * @param model - selected model, fixed by the native launcher.
   */
  requireModel(agent: Agent | undefined, provider: string, model: string): void {
    this.#authority.requireAgent(agent)
    this.#requireBindings()
    if (provider !== 'indus-orbit' || model !== this.options.model) {
      void this.close('model_lease_ended')
      throw new BrowserPolicyFailure('invalid_policy', 'The owned model selection cannot change')
    }
  }

  /** State the approved policy and remaining time for the trusted local handoff.
   * @returns immutable identity, root, mode, policy digest and remaining lease.
   */
  handoffBinding() {
    this.#authority.requireAgent(this.#agent)
    this.#requireBindings()
    const expiresInMs = this.#authority.remainingLifetimeMs()
    const { lifetimeMs: _lifetime, ...binding } = this.policy
    return Object.freeze({ ...binding, policyDigest: this.#authority.policyDigest, expiresInMs })
  }

  /** Read lifecycle only; this is not per-prompt completion or a tool execution API.
   * @returns detached lifecycle fields, including teardown failure.
   */
  status(): OwnedBrowserSessionStatus {
    return Object.freeze({ protocol: this.policy.protocol, sessionId: this.policy.sessionId, policyDigest: this.#authority.policyDigest,
      mode: this.policy.mode, state: this.#state, activity: this.#agent?.status ?? 'idle', teardown: this.#teardown, reason: this.#reason })
  }

  /** Admit a bounded, idempotent prompt into the same native Agent for continuation.
   * @param id - opaque browser request identity, unique within this session.
   * @param text - user text; transport validates its JSON fields before calling.
   * @returns whether this exact prompt was already admitted; no per-message completion is implied.
   * @throws when admission fails or remains unconfirmed. An unconfirmed ID stays reserved until the Session log settles it.
   */
  prompt(id: string, text: string): { readonly id: string; readonly duplicate: boolean } {
    const agent = this.#authority.requireAgent(this.#agent)
    this.#requireBindings()
    if (this.#state !== 'live' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id) || text.length === 0 || Buffer.byteLength(text) > 64 * 1024)
      throw new BrowserPolicyFailure('invalid_arguments', 'Invalid owned prompt')
    const digest = createHash('sha256').update(text).digest('hex')
    const previous = this.#receipts.get(id)
    if (previous !== undefined) {
      if (previous.digest !== digest) throw new BrowserPolicyFailure('invalid_arguments', 'Prompt identity was already used for different content')
      if (!previous.admitted) throw new BrowserPolicyFailure('invalid_arguments', 'Owned prompt admission could not be confirmed')
      return Object.freeze({ id, duplicate: true })
    }
    if (this.#receipts.size >= 256) throw new BrowserPolicyFailure('invalid_arguments', 'Owned prompt receipt limit reached')
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const start = agent.session.seq
    const receipt = { digest, admitted: false }
    this.#receipts.set(id, receipt)
    try {
      agent.followup(message)
    } catch (error) {
      const end = agent.session.seq
      if (start === end) {
        this.#receipts.delete(id)
      } else {
        // Inbox notification or driver startup can fail after the Session commits the prompt.
        void agent.session.readEvents(start, end).then(events => {
          receipt.admitted = events.some(event => event.type === 'agent/inbox/spliced'
            && event.data.inserted.some(inserted => inserted.id === message.id))
          if (!receipt.admitted) this.#receipts.delete(id)
        }, (_readFailure: unknown) => { /* Keep the ID reserved without issuing a receipt. */ })
      }
      throw error
    }
    receipt.admitted = true
    return Object.freeze({ id, duplicate: false })
  }

  /** Authenticated transport heartbeat; it never renews the original lease. */
  heartbeat(): void {
    this.#requireBindings()
    this.#authority.heartbeat()
  }

  /** Cancel current activity and discard its inbox while retaining the session for continuation. */
  cancel(): void {
    this.#authority.requireAgent(this.#agent).cancel({ kind: 'user' })
  }

  /**
   * Revoke immediately and await the execution environment, model lease and owned Agent.
   * @param reason - authenticated transport or local native owner's terminal reason.
   * @returns terminal view; failed means cleanup did not establish quiescence.
   */
  close(reason: BrowserSessionEndReason): Promise<OwnedBrowserSessionStatus> {
    if (this.#closing !== undefined) return this.#closing
    this.#reason = reason
    this.#state = 'revoked'
    // Publish the promise before abort listeners reenter close().
    const completion = Promise.withResolvers<OwnedBrowserSessionStatus>()
    this.#closing = completion.promise
    this.#authority.revoke()
    void this.#finishClose().then(completion.resolve)
    return this.#closing
  }

  async #finishClose(): Promise<OwnedBrowserSessionStatus> {
    const failures: unknown[] = []
    const environment = Promise.resolve().then(() => this.options.environment.close()).then(
      () => [],
      (error: unknown) => [error],
    )
    try {
      if (this.#handle === undefined && this.#creating !== undefined) {
        try { this.#handle = await this.#creating }
        catch (_creationRolledBack: unknown) { /* The factory owns and awaits rollback. */ }
      }
      if (this.#handle !== undefined) await this.#handle.dispose()
    } catch (error) { failures.push(error) }
    try { await this.options.lease.close() } catch (error) { failures.push(error) }
    failures.push(...await environment)
    for (const release of this.#release.reverse()) {
      try { await release() } catch (error) { failures.push(error) }
    }
    this.#teardown = failures.length === 0 ? 'stopped' : 'failed'
    if (failures.length > 0) reportCleanupFailure(this.ctx, failures)
    return this.status()
  }
}
