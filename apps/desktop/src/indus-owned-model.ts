/** Dedicated main-process broker for one approved owned account/workspace. */
import type { IndusAuth, IndusModelOwner } from './indus-auth.ts'
import { IndusModelBroker } from './indus-model-broker.ts'
import type { IndusModelBrokerPolicy, IndusModelConnection } from './indus-model-broker.ts'

async function offersPrimary(response: Response, limit: number): Promise<boolean> {
  const reader = response.body?.getReader()
  if (reader === undefined) return false
  try {
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/json') return false
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const piece = await reader.read()
      if (piece.done) break
      bytes += piece.value.byteLength
      if (bytes > Math.min(limit, 1024 * 1024)) return false
      chunks.push(piece.value)
    }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (!value || typeof value !== 'object' || !('object' in value) || value.object !== 'list'
      || !('data' in value) || !Array.isArray(value.data)) return false
    return value.data.filter((entry: unknown) => entry !== null && typeof entry === 'object'
      && 'id' in entry && entry.id === 'io/harness-primary').length === 1
  } catch (_invalidCatalog: unknown) {
    return false
  } finally {
    await reader.cancel().catch((_closedStream: unknown) => undefined)
    reader.releaseLock()
  }
}

/** Private IPC metadata; OAuth credentials remain in the main process. */
export interface OwnedIndusModelConnection extends IndusModelConnection {
  readonly owner: IndusModelOwner
}

/** One dedicated listener, revoked signal and awaited transfer cleanup. */
export interface OwnedIndusModelBroker {
  readonly connection: OwnedIndusModelConnection
  readonly signal: AbortSignal
  /** Revoke admission and await all dedicated HTTP transfers/listener closure. */
  close(): Promise<void>
}

/**
 * Verify pinned service support before exposing a dedicated private socket.
 * @param auth - main-process account owner, never a renderer credential.
 * @param owner - locally approved account and credit workspace.
 * @param policy - bounded broker resources and request deadline.
 * @param signal - owned launcher lifetime; account or funding-authorization loss also revokes it.
 * @returns dedicated resource; caller must await close during session teardown.
 */
export async function startOwnedIndusModelBroker(auth: IndusAuth, owner: IndusModelOwner,
  policy: IndusModelBrokerPolicy, signal: AbortSignal): Promise<OwnedIndusModelBroker> {
  const stopped = new AbortController()
  const transport = auth.createPinnedModelTransport(owner, AbortSignal.any([signal, stopped.signal]))
  const broker = new IndusModelBroker(transport.forward, policy)
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing
    const completion = Promise.withResolvers<void>()
    closing = completion.promise
    transport.signal.removeEventListener('abort', ended)
    stopped.abort()
    void broker.close().then(completion.resolve, completion.reject)
    return closing
  }
  const ended = (): void => {
    void close().catch((_error: unknown) => {
      console.error('Owned I/O model cleanup failed; restart the native runtime before creating another session.')
    })
  }
  transport.signal.addEventListener('abort', ended, { once: true })
  try {
    transport.signal.throwIfAborted()
    const response = await transport.forward('/v1/models', undefined,
      AbortSignal.any([transport.signal, AbortSignal.timeout(policy.requestTimeoutMs)]))
    const accepted = await offersPrimary(response, policy.responseBytes)
    if (!accepted) throw new Error('The pinned I/O model service is unavailable; update the service and reconnect the owned session')
    transport.signal.throwIfAborted()
    const connection = await broker.start()
    transport.signal.throwIfAborted()
    return Object.freeze({ connection: Object.freeze({ ...connection,
      owner: Object.freeze({ userId: transport.userId, workspaceId: transport.workspaceId }) }),
    signal: transport.signal, close })
  } catch (error) {
    await close()
    throw error
  }
}
