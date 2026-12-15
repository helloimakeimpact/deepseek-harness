/** Private guest contract. No host shell, network, filesystem or credential fallback. */
import type { Readable, Writable } from 'node:stream'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { BrowserPolicyFailure, permitsBrowserEffect } from './indus-browser-policy.ts'
import type { BrowserSessionPolicy, BrowserToolRule } from './indus-browser-policy.ts'
import { importOwnedBrowserSnapshot, validateOwnedBrowserPath } from './indus-browser-snapshot.ts'

/** The only guest operations a validated native tool invocation can request. */
export type OwnedGuestAction =
  | { readonly name: 'read_file'; readonly path: string }
  | { readonly name: 'plan_task'; readonly plan: string }
  | { readonly name: 'write_file'; readonly path: string; readonly content: string }
  | { readonly name: 'run_command'; readonly command: string }

/** Receipt returned over the private control channel after verified EOF. */
interface ImportReceipt {
  readonly sessionId: string
  readonly manifestSha256: string
  readonly totalBytes: number
  readonly fileCount: number
}

/**
 * A single-use transport supplied by a trusted native supervisor. The supervisor
 * must verify the image, isolate files and descendants, deny networking and
 * terminate on owner loss. Policy and image come from that supervisor, never
 * the guest. Do not send host paths or account credentials to the guest.
 */
export interface OwnedBrowserGuest {
  readonly policy: BrowserSessionPolicy
  readonly imageSha256: string
  readonly signal: AbortSignal
  readonly input: Writable
  /** Join the private import acknowledgment. Abort must interrupt any wait. */
  imported(signal: AbortSignal): Promise<ImportReceipt>
  /** Forward only the detached operation. Abort joins cancellation inside the guest. */
  execute(action: OwnedGuestAction, signal: AbortSignal): Promise<string>
  /** Stop all consumers, destroy the guest, close its streams and join pending operations. */
  close(): Promise<void>
}

/** Guest-side endpoint for a private snapshot channel. Only receipt crosses back.
 * @param source - single-use private byte stream.
 * @param guestDirectory - guest-private staging parent, never a host workspace mount.
 * @param approval - independent startup pins delivered by the trusted launcher.
 * @param signal - abort on guest or owner cancellation.
 * @returns verified guest-local snapshot and receipt after full import, including EOF.
 */
export async function receiveOwnedGuestSnapshot(source: Readable, guestDirectory: string,
  approval: { readonly sessionId: string; readonly manifestSha256: string }, signal: AbortSignal) {
  const { sessionId, manifestSha256 } = approval
  const snapshot = await importOwnedBrowserSnapshot(source, guestDirectory, manifestSha256, signal)
  const receipt: ImportReceipt = Object.freeze({ sessionId, manifestSha256: snapshot.manifestSha256,
    totalBytes: snapshot.totalBytes, fileCount: snapshot.files.length })
  return Object.freeze({ snapshot, receipt })
}

const inventory = [
  { name: 'read_file', effect: 'read', description: 'Read a relative file in the isolated workspace.', keys: ['path'] },
  { name: 'plan_task', effect: 'plan', description: 'Record a plan in this isolated session without changing files.', keys: ['plan'] },
  { name: 'write_file', effect: 'write', description: 'After local approval, write a relative file in the disposable workspace.', keys: ['path', 'content'] },
  { name: 'run_command', effect: 'shell', description: 'After local approval, run a command inside the isolated guest without networking.', keys: ['command'] },
] as const

function invalidAction(): never {
  throw new BrowserPolicyFailure('invalid_arguments', 'Invalid isolated guest action')
}

function actionFor(tool: typeof inventory[number], args: unknown): OwnedGuestAction {
  if (typeof args !== 'object' || args === null || Array.isArray(args) || Object.getPrototypeOf(args) !== Object.prototype
    || Reflect.ownKeys(args).length !== tool.keys.length) invalidAction()
  function field(key: string): string {
    const value: unknown = Object.getOwnPropertyDescriptor(args, key)?.value
    if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || Buffer.byteLength(value) > 64 * 1024
      || (key !== 'content' && value.trim().length === 0)) invalidAction()
    if (key === 'path') validateOwnedBrowserPath(value)
    return value
  }
  const { name } = tool
  switch (name) {
    case 'read_file': return Object.freeze({ name, path: field('path') })
    case 'plan_task': return Object.freeze({ name, plan: field('plan') })
    case 'write_file': return Object.freeze({ name, path: field('path'), content: field('content') })
    case 'run_command': return Object.freeze({ name, command: field('command') })
  }
}

/** Narrow the model's declarations as well as the session's final tool guard.
 * @param mode - approved, validated session mode.
 * @param admitted - one-use native dispatch identities populated only after the session guard approves.
 * @param dispatch - private guest channel, available only to the live native session.
 * @returns a fixed registry and matching effects. No caller-provided tool definitions.
 */
export function ownedGuestTools(mode: BrowserSessionPolicy['mode'], admitted: WeakSet<object>, dispatch: OwnedBrowserGuest['execute']) {
  const tools: { definition: ToolDefinition; rule: BrowserToolRule }[] = []
  for (const tool of inventory) {
    if (!permitsBrowserEffect(mode, tool.effect)) continue
    const { name, effect, description, keys } = tool
    tools.push({ rule: { name, effect }, definition: {
      name, description, parameters: { type: 'object', additionalProperties: false,
        properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])), required: [...keys] },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value as string }] },
      async execute(args, exec) {
        if (!admitted.delete(exec) || exec.name !== name || exec.arguments !== args) invalidAction()
        const action = actionFor(tool, args)
        exec.signal.throwIfAborted()
        try {
          const result = await dispatch(action, exec.signal)
          exec.signal.throwIfAborted()
          if (typeof result === 'string' && Buffer.byteLength(result) <= 64 * 1024 && result.isWellFormed()) return result
        } catch (_error) {
          // Never expose transport diagnostics, local paths or credentials in model messages.
          exec.signal.throwIfAborted()
        }
        throw new Error('The isolated guest action did not return a valid result.')
      },
    } })
  }
  return tools
}
