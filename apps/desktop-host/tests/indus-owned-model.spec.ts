/** Dedicated broker and owned adapter use real local HTTP with a synthetic gateway. */
import { randomBytes } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { IndusAuth } from '../../desktop/src/indus-auth.ts'
import { IndusModelBroker } from '../../desktop/src/indus-model-broker.ts'
import { startOwnedIndusModelBroker } from '../../desktop/src/indus-owned-model.ts'
import { ownedIndusModelLease, parseIndusHostConnection } from '../src/indus-model.ts'

const userId = '22222222-2222-4222-8222-222222222222'
const workspaceId = '33333333-3333-4333-8333-333333333333'
const owner = { userId, workspaceId }
const policy = { requestBytes: 4096, responseBytes: 4096, concurrentRequests: 2, requestTimeoutMs: 5000 }
const catalog = { object: 'list', data: [{ id: 'io/harness-primary', name: 'I/O primary', context_window: 32768, max_output_tokens: 4096, input_modalities: ['text'] }] }
const urlOf = (input: Parameters<typeof fetch>[0] | undefined): string =>
  input === undefined ? '' : typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
const response = () => Response.json(catalog, { headers: { 'x-io-harness-user': userId, 'x-io-harness-workspace': workspaceId } })

async function identity() {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'main-only-token', refresh_token: 'refresh', token_type: 'bearer', expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.invalid', email_verified: true }))
  const auth = new IndusAuth({ config: { clientId: userId, callbackPort: 43189 },
    store: { read: () => Promise.resolve('refresh'), write: () => Promise.resolve(), clear: () => Promise.resolve() },
    open: () => Promise.resolve(), notify: () => {}, stop: () => Promise.resolve(), lost: () => Promise.resolve(), fetch: fetcher })
  onTestFinished(() => { auth.dispose() })
  await auth.restore()
  fetcher.mockClear()
  return { auth, fetcher }
}

describe('owned native model resource', () => {
  it('validates the pinned service before exposing the listener and composes its actual adapter', async () => {
    const f = await identity()
    f.fetcher.mockImplementation(() => Promise.resolve(response()))
    const resource = await startOwnedIndusModelBroker(f.auth, owner, policy, new AbortController().signal)
    onTestFinished(() => resource.close())
    const connection = parseIndusHostConnection(resource.connection)
    const lease = ownedIndusModelLease(connection, resource.signal, () => resource.close())
    expect(lease.userId).toBe(userId)
    expect(lease.workspaceId).toBe(workspaceId)
    expect(await lease.adapter.listModels('indus-orbit')).toHaveLength(1)
    expect(f.fetcher.mock.calls.every(call => urlOf(call[0]).includes('/v2/models'))).toBe(true)
    expect(JSON.stringify(connection)).not.toContain('main-only-token')
    await lease.close()
    expect(lease.signal.aborted).toBe(true)
    await expect(fetch(`${connection.baseURL}/models`, { headers: { authorization: `Bearer ${connection.capability}` } })).rejects.toThrow()
  })

  it('refuses a legacy global connection and malformed owner IPC', () => {
    const base = { baseURL: 'http://127.0.0.1:43199/v1', capability: randomBytes(32).toString('base64url') }
    expect(() => ownedIndusModelLease(base, new AbortController().signal, () => Promise.resolve())).toThrow('pinned')
    for (const value of [null, {}, { ...owner, workspaceId: '*' }, { ...owner, extra: true }]) {
      expect(() => parseIndusHostConnection({ ...base, owner: value })).toThrow()
    }
  })

  it('does not expose a usable resource when the backend only supports the older endpoint', async () => {
    const f = await identity()
    f.fetcher.mockResolvedValue(Response.json({}, { status: 404 }))
    await expect(startOwnedIndusModelBroker(f.auth, owner, policy, new AbortController().signal)).rejects.toThrow('pinned I/O model service')
    expect(f.fetcher).toHaveBeenCalledOnce()
    expect(urlOf(f.fetcher.mock.calls[0]?.[0])).toContain('/v2/models')
  })

  it('closes its private socket when the launcher lifetime is revoked', async () => {
    const f = await identity()
    f.fetcher.mockImplementation(() => Promise.resolve(response()))
    const ownerLifetime = new AbortController()
    const resource = await startOwnedIndusModelBroker(f.auth, owner, policy, ownerLifetime.signal)
    onTestFinished(() => resource.close())
    ownerLifetime.abort()
    await resource.close()
    expect(resource.signal.aborted).toBe(true)
    await expect(fetch(`${resource.connection.baseURL}/models`, {
      headers: { authorization: `Bearer ${resource.connection.capability}` },
    })).rejects.toThrow()
  })

  it('reports background cleanup failure and preserves the rejected close for its owner', async () => {
    const f = await identity()
    f.fetcher.mockImplementation(() => Promise.resolve(response()))
    const ownerLifetime = new AbortController()
    const resource = await startOwnedIndusModelBroker(f.auth, owner, policy, ownerLifetime.signal)
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { report.mockRestore() })
    const closing = vi.spyOn(IndusModelBroker.prototype, 'close')
    closing.mockImplementationOnce(async function(this: IndusModelBroker) {
      closing.mockRestore()
      await this.close()
      throw new Error('synthetic cleanup failure')
    })
    onTestFinished(() => { closing.mockRestore() })
    ownerLifetime.abort()
    await expect(resource.close()).rejects.toThrow('synthetic cleanup failure')
    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0]?.[0]).toContain('cleanup failed')
    expect(resource.signal.aborted).toBe(true)
  })

  it('revokes admission immediately and awaits actual response-reader cancellation', async () => {
    const f = await identity()
    const entered = Promise.withResolvers<undefined>()
    const cancelled = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    f.fetcher.mockImplementation((url) => {
      if (urlOf(url).endsWith('/models')) return Promise.resolve(response())
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n')); entered.resolve(undefined) },
        cancel() { cancelled.resolve(undefined); return released.promise },
      })
      return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream',
        'x-io-harness-user': userId, 'x-io-harness-workspace': workspaceId } }))
    })
    const resource = await startOwnedIndusModelBroker(f.auth, owner, policy, new AbortController().signal)
    onTestFinished(async () => { released.resolve(undefined); await resource.close() })
    const request = fetch(`${resource.connection.baseURL}/chat/completions`, { method: 'POST',
      headers: { authorization: `Bearer ${resource.connection.capability}`, 'content-type': 'application/json' }, body: '{}' })
    await entered.promise
    const result = await request
    const body = result.text().catch(() => '')
    let stopped = false
    const closing = resource.close().then(() => { stopped = true })
    await cancelled.promise
    expect(resource.signal.aborted).toBe(true)
    expect(stopped).toBe(false)
    released.resolve(undefined)
    await closing
    await body
    expect(stopped).toBe(true)
  })
})
