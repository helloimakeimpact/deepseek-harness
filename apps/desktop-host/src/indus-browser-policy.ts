/**
 * Native-owned browser session authority. Mount its final guard only in a
 * dedicated I/O H runtime, before creating agents. This is not an OS sandbox,
 * a model transport, a browser identity verifier, or a process supervisor.
 */
import { createHash, randomUUID } from 'node:crypto'

export type BrowserExecutionMode = 'observe' | 'plan' | 'build' | 'run'
export type BrowserToolEffect = 'read' | 'plan' | 'write' | 'shell' | 'network'

/** Native policy failure categories; consumers do not parse diagnostic text. */
export type BrowserPolicyFailureCode = 'invalid_policy' | 'invalid_arguments' | 'invalid_inventory' | 'invalid_agent' | 'approval_denied' | 'session_ended'

/** Expected denial; no tool has been dispatched by this policy operation. */
export class BrowserPolicyFailure extends Error {
  /** Stable failure category and internal diagnostic, without tool argument values.
   * @param code - handling category.
   * @param message - internal diagnostic; UI consumers own localization.
   */
  constructor(readonly code: BrowserPolicyFailureCode, message: string) {
    super(message)
    this.name = 'BrowserPolicyFailure'
  }
}

/** Approved by the native launcher after verified identity and folder choice. */
export interface BrowserSessionPolicy {
  readonly protocol: 'indus-orbit.owned-runtime.v1'
  readonly engine: 'io-h'
  readonly engineVersion: string
  readonly instanceId: string
  readonly sessionId: string
  readonly userId: string
  readonly workspaceId: string
  readonly applicationOrigin: string
  readonly canonicalRoot: string
  readonly mode: BrowserExecutionMode
  readonly lifetimeMs: number
}

/** A trusted, pinned tool inventory. Never populate this from browser input. */
export interface BrowserToolRule {
  readonly name: string
  readonly effect: BrowserToolEffect
}

/** Structural projection of the identity-protected native tool invocation. */
export interface BrowserToolInvocation {
  readonly agent?: object
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
}

const MAX_LEASE_MS = 15 * 60_000
const APPROVAL_MS = 60_000
const HEARTBEAT_MS = 5_000
const EFFECTS: Readonly<Record<BrowserExecutionMode, readonly BrowserToolEffect[]>> = Object.freeze({
  observe: Object.freeze(['read'] as const),
  plan: Object.freeze(['read', 'plan'] as const),
  build: Object.freeze(['read', 'plan', 'write'] as const),
  run: Object.freeze(['read', 'plan', 'write', 'shell'] as const),
})
const TOOL_EFFECTS: readonly BrowserToolEffect[] = [...EFFECTS.run, 'network']

/** Restrict tool declarations to the same effects that the final dispatch guard permits.
 * @param mode - locally approved mode.
 * @param effect - trusted native classification.
 * @returns true for permitted effects only. Individual action approval still applies.
 */
export function permitsBrowserEffect(mode: BrowserExecutionMode, effect: BrowserToolEffect): boolean {
  return EFFECTS[mode].includes(effect)
}

function canonical(value: unknown, depth = 0): string {
  if (depth > 20) throw new BrowserPolicyFailure('invalid_arguments', 'Invalid tool arguments')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (value.length > 65536) throw new BrowserPolicyFailure('invalid_arguments', 'Invalid tool arguments')
    // Sparse arrays and extra/accessor properties do not have a lossless JSON
    // identity; they must never collide with an approved dense array.
    const entries = Object.getOwnPropertyDescriptors(value)
    if (Object.keys(entries).length !== value.length + 1
      || Array.from({ length: value.length }, (_, index) => entries[String(index)])
        .some(entry => entry === undefined || !('value' in entry) || !entry.enumerable)) throw new BrowserPolicyFailure('invalid_arguments', 'Invalid tool arguments')
    return `[${value.map(item => canonical(item, depth + 1)).join(',')}]`
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new BrowserPolicyFailure('invalid_arguments', 'Invalid tool arguments')
  }
  if (Reflect.ownKeys(value).some((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return typeof key !== 'string' || descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
  })) throw new BrowserPolicyFailure('invalid_arguments', 'Invalid tool arguments')
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], depth + 1)}`).join(',')}}`
}

function sessionIdentity(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(value)) {
    throw new BrowserPolicyFailure('invalid_policy', 'Invalid session identity')
  }
  return value
}

/** Validate and detach native approval before any workspace transfer or tool registration.
 * @param input - local identity and folder approval, never browser command data.
 * @returns immutable session policy.
 */
export function parseBrowserSessionPolicy(input: unknown): Readonly<BrowserSessionPolicy> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new BrowserPolicyFailure('invalid_policy', 'Invalid browser session policy')
  const raw = input as Record<string, unknown>
  if (raw.protocol !== 'indus-orbit.owned-runtime.v1' || raw.engine !== 'io-h'
    || (raw.mode !== 'observe' && raw.mode !== 'plan' && raw.mode !== 'build' && raw.mode !== 'run')
    || typeof raw.lifetimeMs !== 'number' || !Number.isSafeInteger(raw.lifetimeMs)
    || raw.lifetimeMs <= 0 || raw.lifetimeMs > MAX_LEASE_MS) throw new BrowserPolicyFailure('invalid_policy', 'Invalid browser session policy')
  if (typeof raw.applicationOrigin !== 'string') throw new BrowserPolicyFailure('invalid_policy', 'Invalid application origin')
  let origin: URL
  try { origin = new URL(raw.applicationOrigin) }
  catch (_error) { throw new BrowserPolicyFailure('invalid_policy', 'Invalid application origin') }
  if (origin.origin !== raw.applicationOrigin || origin.protocol !== 'https:') throw new BrowserPolicyFailure('invalid_policy', 'Invalid application origin')
  // The launcher obtains the selected root through realpath and holds its
  // identity. Parsing alone does not establish path-race confinement.
  if (typeof raw.canonicalRoot !== 'string' || !raw.canonicalRoot.startsWith('/')
    || raw.canonicalRoot.length > 4096 || raw.canonicalRoot.includes('\0')
    || raw.canonicalRoot.split('/').some(part => part === '.' || part === '..')) throw new BrowserPolicyFailure('invalid_policy', 'Invalid selected root')
  return Object.freeze({ protocol: raw.protocol, engine: raw.engine,
    engineVersion: sessionIdentity(raw.engineVersion), instanceId: sessionIdentity(raw.instanceId),
    sessionId: sessionIdentity(raw.sessionId), userId: sessionIdentity(raw.userId), workspaceId: sessionIdentity(raw.workspaceId),
    applicationOrigin: raw.applicationOrigin, canonicalRoot: raw.canonicalRoot, mode: raw.mode, lifetimeMs: raw.lifetimeMs })
}

/**
 * Synchronous final dispatch authority, unaffected by permissive plugin hooks.
 * One instance belongs to one dedicated runtime/session and one local approval.
 * Callers must keep this object out of model tools, generic Host RPC and web UI.
 */
export class OwnedBrowserPolicy {
  readonly #policy: Readonly<BrowserSessionPolicy>
  readonly #policyDigest: string
  readonly #controller = new AbortController()
  readonly #agents = new WeakMap<object, { id: string; mode: BrowserExecutionMode }>()
  readonly #rules = new Map<string, BrowserToolEffect>()
  readonly #approvals = new Map<string, number>()
  readonly #monotonic: () => number
  readonly #wall: () => number
  #lastMono: number
  #lastWall: number
  #elapsed = 0
  #heartbeat = 0
  #rootBound = false
  #timer: ReturnType<typeof setTimeout> | undefined

  /** Parse queued launcher metadata and own the watchdog until revoke().
   * @param policy - untrusted queued metadata; parsing does not attest the launcher.
   * @param rules - trusted, pinned native tool inventory.
   * @param clocks - optional deterministic clocks; defaults use native monotonic and wall time.
   */
  constructor(policy: unknown, rules: readonly BrowserToolRule[], clocks: {
    monotonicNow?: () => number
    wallNow?: () => number
  } = {}) {
    this.#policy = parseBrowserSessionPolicy(policy)
    this.#policyDigest = createHash('sha256').update(canonical(this.#policy)).digest('hex')
    if (rules.length > 128) throw new BrowserPolicyFailure('invalid_inventory', 'Too many browser tools')
    for (const rule of rules) {
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/u.test(rule.name) || this.#rules.has(rule.name)
        || !TOOL_EFFECTS.includes(rule.effect)) throw new BrowserPolicyFailure('invalid_inventory', 'Invalid browser tool inventory')
      this.#rules.set(rule.name, rule.effect)
    }
    this.#monotonic = clocks.monotonicNow ?? (() => performance.now())
    this.#wall = clocks.wallNow ?? Date.now
    this.#lastMono = this.#monotonic()
    this.#lastWall = this.#wall()
    this.#tick()
    this.#schedule()
  }

  /** Immutable parsed metadata; it grants no filesystem or model access. */
  get policy(): Readonly<BrowserSessionPolicy> { return this.#policy }
  /** SHA-256 binding all parsed policy fields to exact approvals. */
  get policyDigest(): string { return this.#policyDigest }
  /** Aborts synchronously when this policy stops authorizing dispatch. */
  get signal(): AbortSignal { return this.#controller.signal }

  /** Bind once, before its first prompt. A session ID alone is not an Agent identity.
   * @param agent - native Agent object created by this session owner.
   */
  bindRoot(agent: object): void {
    this.#requireLive()
    if (this.#rootBound) throw new BrowserPolicyFailure('invalid_agent', 'The owned root is already bound')
    this.#rootBound = true
    this.#agents.set(agent, { id: randomUUID(), mode: this.#policy.mode })
  }

  /** Trusted child creation only; unbound children and equal-ID impostors deny.
   * @param agent - newly created native child.
   * @param parent - already bound native parent.
   * @param mode - equal or narrower authority; this cannot widen the parent.
   */
  bindChild(agent: object, parent: object, mode: BrowserExecutionMode): void {
    this.#requireLive()
    const owner = this.#agents.get(parent)
    if (!owner || this.#agents.has(agent) || !Object.hasOwn(EFFECTS, mode)
      || EFFECTS[mode].some(effect => !EFFECTS[owner.mode].includes(effect))) throw new BrowserPolicyFailure('invalid_agent', 'Child authority cannot widen')
    this.#agents.set(agent, { id: randomUUID(), mode })
  }

  /** Revalidate one exact native Agent before model work or publication.
   * @param agent - actual native Agent, never an ID supplied by a browser.
   * @returns The validated Agent.
   */
  requireAgent<T extends object>(agent: T | undefined): T {
    this.#requireLive()
    if (agent === undefined || !this.#agents.has(agent)) throw new BrowserPolicyFailure('invalid_agent', 'No owned Agent authorizes this operation')
    return agent
  }

  /** Inspect an actual pending call without consuming its final dispatch approval.
   * @param input - native pending invocation.
   * @returns the exact action digest, or undefined for read and planning tools.
   */
  approvalDigest(input: BrowserToolInvocation): string | undefined {
    this.#requireLive()
    if (this.#basicDenial(input) !== undefined) throw new BrowserPolicyFailure('approval_denied', 'Tool cannot be approved')
    const effect = this.#rules.get(input.name)
    return effect === 'read' || effect === 'plan' ? undefined : this.#fingerprint(input)
  }

  /** Report the whole-millisecond lease remainder after checking both native clocks.
   * @returns a positive duration for the already approved browser handoff.
   */
  remainingLifetimeMs(): number {
    this.#requireLive()
    const remaining = Math.floor(this.#policy.lifetimeMs - this.#elapsed)
    if (remaining <= 0) {
      this.revoke()
      throw new BrowserPolicyFailure('session_ended', 'The owned browser session ended')
    }
    return remaining
  }

  /** Called only after authenticated heartbeat receipt; never renews the lease. */
  heartbeat(): void {
    this.#requireLive()
    this.#heartbeat = this.#elapsed
  }

  /** Local launcher approval of this exact pending call, not a persistent grant.
   * @param input - actual pending invocation shown to the local approver.
   */
  approveOnce(input: BrowserToolInvocation): void {
    this.#requireLive()
    if (this.#approvals.size >= 128 || this.#basicDenial(input) !== undefined) throw new BrowserPolicyFailure('approval_denied', 'Tool cannot be approved')
    const effect = this.#rules.get(input.name)
    if (effect === 'read' || effect === 'plan') throw new BrowserPolicyFailure('approval_denied', 'This tool needs no action approval')
    this.#approvals.set(this.#fingerprint(input), Math.min(this.#elapsed + APPROVAL_MS, this.#policy.lifetimeMs))
  }

  /** Final native tool dispatch check; no denial dispatches a tool.
   * @param input - invocation from ctx.tools.guard(), never browser-supplied Agent identity.
   * @returns undefined when permitted, otherwise a diagnostic denial.
   */
  readonly guard = (input: BrowserToolInvocation): string | undefined => {
    try {
      this.#requireLive()
      const denial = this.#basicDenial(input)
      if (denial !== undefined) return denial
      const effect = this.#rules.get(input.name)
      if (effect === 'read' || effect === 'plan') return undefined
      const key = this.#fingerprint(input)
      const expiry = this.#approvals.get(key)
      this.#approvals.delete(key)
      return expiry !== undefined && expiry > this.#elapsed ? undefined : 'A current exact one-use native approval is required.'
    } catch {
      return 'The owned browser session is unavailable.'
    }
  }

  /** Invalidates dispatch synchronously, before any asynchronous process teardown. */
  revoke(): void {
    clearTimeout(this.#timer)
    this.#approvals.clear()
    this.#controller.abort(new BrowserPolicyFailure('session_ended', 'The owned browser session ended.'))
  }

  #basicDenial(input: BrowserToolInvocation): string | undefined {
    const agent = input.agent === undefined ? undefined : this.#agents.get(input.agent)
    if (!agent || input.signal.aborted) return 'No live owned Agent authorizes this call.'
    const effect = this.#rules.get(input.name)
    if (effect === undefined || !permitsBrowserEffect(agent.mode, effect)) return 'This mode does not permit this tool.'
    if (typeof input.callId !== 'string' || input.callId.length === 0 || input.callId.length > 160) return 'Invalid tool identity.'
    return undefined
  }

  #fingerprint(input: BrowserToolInvocation): string {
    const args = canonical(input.arguments)
    if (Buffer.byteLength(args) > 64 * 1024) throw new BrowserPolicyFailure('invalid_arguments', 'Tool arguments exceed the approval bound')
    return createHash('sha256').update(canonical({ policy: this.#policyDigest, agent: this.#agents.get(input.agent as object),
      call: input.callId, tool: input.name, arguments: args })).digest('hex')
  }

  #tick(): void {
    const mono = this.#monotonic(), wall = this.#wall()
    if (!Number.isFinite(mono) || mono < 0 || mono < this.#lastMono || !Number.isFinite(this.#lastMono)
      || !Number.isSafeInteger(wall) || wall < 0 || wall < this.#lastWall || !Number.isSafeInteger(this.#lastWall)) {
      this.revoke()
      return
    }
    this.#elapsed += Math.max(mono - this.#lastMono, wall - this.#lastWall)
    this.#lastMono = mono
    this.#lastWall = wall
    for (const [key, expiry] of this.#approvals) if (expiry <= this.#elapsed) this.#approvals.delete(key)
    if (this.#elapsed >= this.#policy.lifetimeMs || this.#elapsed - this.#heartbeat >= HEARTBEAT_MS) this.revoke()
  }

  #requireLive(): void {
    this.#tick()
    if (this.#controller.signal.aborted) throw new BrowserPolicyFailure('session_ended', 'The owned browser session ended')
  }

  #schedule(): void {
    if (this.#controller.signal.aborted) return
    this.#timer = setTimeout(() => { this.#tick(); this.#schedule() }, 250)
    this.#timer.unref()
  }
}
