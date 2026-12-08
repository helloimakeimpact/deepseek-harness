/** Narrow authenticated launcher commands, separate from generic Host RPC. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { BrowserPolicyFailure } from './indus-browser-policy.ts'
import type { BrowserSessionEndReason, OwnedBrowserSession, OwnedBrowserSessionStatus } from './indus-browser-session.ts'

/** Strict versioned browser input; approval and model/tool controls stay native. */
export type OwnedBrowserCommand =
  | { readonly protocol: 'indus-orbit.owned-runtime.v1'; readonly type: 'prompt'; readonly id: string; readonly text: string }
  | { readonly protocol: 'indus-orbit.owned-runtime.v1'; readonly type: 'heartbeat' | 'status' | 'cancel' | 'disconnect' }

/** Detached admission and lifecycle response, never a per-prompt result. */
export interface OwnedBrowserReply {
  readonly status: OwnedBrowserSessionStatus
  readonly receipt: { readonly id: string; readonly duplicate: boolean } | null
}

/** Memory-only bearer for one locally approved account, workspace, mode and root. */
export interface OwnedBrowserLauncherCapability {
  readonly protocol: 'indus-orbit.owned-runtime.v1'
  readonly authorization: string
  readonly applicationOrigin: string
  readonly sessionId: string
  readonly userId: string
  readonly workspaceId: string
}

/**
 * Parse only the owned command protocol, rejecting every extra key.
 * @param value - decoded untrusted JSON; the carrier bounds bytes before parsing.
 * @returns detached versioned command; invalid input has no session effect.
 */
export function parseOwnedBrowserCommand(value: unknown): OwnedBrowserCommand {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !('protocol' in value) || value.protocol !== 'indus-orbit.owned-runtime.v1'
    || !('type' in value)) throw new BrowserPolicyFailure('invalid_arguments', 'Invalid owned browser command')
  const keys = Object.keys(value)
  if (value.type === 'prompt' && keys.length === 4 && keys.every(key => ['protocol', 'type', 'id', 'text'].includes(key))
    && 'id' in value && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value.id)
    && 'text' in value && typeof value.text === 'string' && value.text.length > 0 && Buffer.byteLength(value.text) <= 64 * 1024)
    return Object.freeze({ protocol: value.protocol, type: value.type, id: value.id, text: value.text })
  if (keys.length === 2 && (value.type === 'heartbeat' || value.type === 'status' || value.type === 'cancel' || value.type === 'disconnect'))
    return Object.freeze({ protocol: value.protocol, type: value.type })
  throw new BrowserPolicyFailure('invalid_arguments', 'Unsupported owned browser command')
}

/**
 * Owns a bearer and one real native session. This does not mount a listener or
 * perform browser identity verification. The native carrier issues its bearer
 * only after verified browser identity, exact account/workspace matching and
 * local folder/mode approval. Origin and authorization come from transport
 * request metadata; command JSON never supplies or overrides them.
 */
export class OwnedBrowserLauncher {
  readonly #authorization = `Bearer ${randomBytes(32).toString('base64url')}`

  /**
   * @param session - published native session approved by the local launcher.
   */
  constructor(private readonly session: OwnedBrowserSession) {}

  /** Revoked immediately when the associated native session ends. */
  get signal(): AbortSignal { return this.session.signal }

  /** Issue only to the verified browser of this approved session; never persist.
   * @returns detached immutable transport capability.
   */
  capability(): OwnedBrowserLauncherCapability {
    if (this.session.signal.aborted) throw new BrowserPolicyFailure('session_ended', 'The owned browser session ended')
    return Object.freeze({ protocol: this.session.policy.protocol, authorization: this.#authorization,
      applicationOrigin: this.session.policy.applicationOrigin, sessionId: this.session.policy.sessionId,
      userId: this.session.policy.userId, workspaceId: this.session.policy.workspaceId })
  }

  /** Issue handoff metadata and authority to the verified browser in one operation.
   * @returns immutable metadata and a capability that the caller must deliver in memory.
   */
  handoff() {
    return Object.freeze({ binding: this.session.handoffBinding(), capability: this.capability() })
  }

  /**
   * Authenticate and dispatch one allowlisted command. Authenticated status stays
   * readable after revocation; terminal sessions cannot admit further work.
   * @param origin - actual transport Origin header; absence denies access.
   * @param authorization - actual transport Authorization header; absence denies access.
   * @param body - decoded, size-bounded JSON command.
   * @returns lifecycle and optional idempotent prompt admission receipt.
   */
  async dispatch(origin: string | undefined, authorization: string | undefined, body: unknown): Promise<OwnedBrowserReply> {
    const supplied = Buffer.from(authorization ?? '')
    const expected = Buffer.from(this.#authorization)
    if (origin !== this.session.policy.applicationOrigin || supplied.byteLength !== expected.byteLength
      || !timingSafeEqual(supplied, expected)) throw new BrowserPolicyFailure('approval_denied', 'The owned browser capability is invalid')
    const command = parseOwnedBrowserCommand(body)
    let receipt: OwnedBrowserReply['receipt'] = null
    switch (command.type) {
      case 'prompt': receipt = this.session.prompt(command.id, command.text); break
      case 'heartbeat': this.session.heartbeat(); break
      case 'cancel': this.session.cancel(); break
      case 'disconnect': return Object.freeze({ status: await this.session.close('disconnect'), receipt })
      case 'status': break
    }
    return Object.freeze({ status: this.session.status(), receipt })
  }

  /** Trusted native shutdown notification, independent of browser connectivity.
   * @param reason - logout, revocation, process disconnect or owner shutdown.
   * @returns terminal teardown status, including cleanup failure.
   */
  close(reason: BrowserSessionEndReason): Promise<OwnedBrowserSessionStatus> { return this.session.close(reason) }
}
