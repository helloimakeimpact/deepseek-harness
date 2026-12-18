import { createHash } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { IndusAuth, indusAuthConfig, indusAuthorizationCode, indusPkce } from '../src/indus-auth.ts'

const clientId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const token = {
  access_token: 'private-access',
  refresh_token: 'rotated-refresh',
  token_type: 'bearer',
  expires_in: 3600,
}
function fixture(fetcher = vi.fn<typeof fetch>(), callbackPort = 43189) {
  const store = {
    read: vi.fn(async (): Promise<string | undefined> => undefined),
    write: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  }
  const changed = vi.fn()
  const lost = vi.fn(async () => undefined)
  const stop = vi.fn(async () => undefined)
  const open = vi.fn(async (_url: string) => undefined)
  const auth = new IndusAuth({
    config: { clientId, callbackPort },
    store,
    fetch: fetcher,
    notify: changed,
    lost,
    stop,
    open,
  })
  onTestFinished(() => {
    auth.dispose()
  })
  return { auth, store, changed, lost, stop, open, fetcher }
}
describe('Indus Orbit native identity', () => {
  it('refuses model access after the token lease expires before a delayed refresh runs', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    onTestFinished(() => { clock.mockRestore() })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...token, expires_in: 60 }))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
    const f = fixture(fetcher)
    f.store.read.mockResolvedValue('old-refresh')
    await f.auth.restore()
    clock.mockReturnValue(61_001)
    await expect(f.auth.fetchModel('/v1/models', undefined, new AbortController().signal)).rejects.toThrow('sign-in')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it('keeps model bearer credentials in main and pins method, endpoint and attempt identity', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
      .mockResolvedValueOnce(Response.json({ object: 'list', data: [] }))
      .mockResolvedValueOnce(Response.json({ choices: [] }))
    const f = fixture(fetcher)
    f.store.read.mockResolvedValue('old-refresh')
    const signal = new AbortController().signal
    await expect(f.auth.fetchModel('/v1/models', undefined, signal)).rejects.toThrow('sign-in')
    await f.auth.restore()
    await f.auth.fetchModel('/v1/models', undefined, signal)
    const body = '{ "model": "io/harness-primary", "messages": [] }'
    await f.auth.fetchModel('/v1/chat/completions', body, signal, 'unique_attempt_00001')
    expect(fetcher.mock.calls[2]?.[0]).toBe('https://jpwvgpnbkrktipwhvqss.supabase.co/functions/v1/io-harness/v1/models')
    expect(fetcher.mock.calls[3]?.[1]).toMatchObject({ method: 'POST', body, redirect: 'error', credentials: 'omit', headers: { authorization: 'Bearer private-access', 'Idempotency-Key': 'unique_attempt_00001' } })
    expect(JSON.stringify(f.auth.identity)).not.toContain('private-access')
    await expect(f.auth.fetchModel('/v1/chat/completions', body, signal)).rejects.toThrow('attempt id')
    const modelSignal = fetcher.mock.calls[3]?.[1]?.signal
    await f.auth.signOut()
    expect(modelSignal?.aborted).toBe(true)
    await expect(f.auth.fetchModel('/v1/models', undefined, signal)).rejects.toThrow('sign-in')
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
  it('never substitutes a provider account when native configuration is missing', async () => {
    const f = fixture()
    const auth = new IndusAuth({
      config: undefined,
      store: f.store,
      fetch: f.fetcher,
      notify: f.changed,
      lost: f.lost,
      stop: f.stop,
      open: f.open,
    })
    expect(auth.state).toBe('unconfigured')
    await auth.start()
    await auth.restore()
    expect(f.fetcher).not.toHaveBeenCalled()
    expect(f.open).not.toHaveBeenCalled()
    auth.dispose()
  })
  it('requires a public registered client and a non-privileged callback port', () => {
    expect(() => indusAuthConfig({ DSH_CLIENT_INDUS_OAUTH_CLIENT_ID: 'secret' })).toThrow()
    expect(() =>
      indusAuthConfig({ DSH_CLIENT_INDUS_OAUTH_CLIENT_ID: clientId, DSH_CLIENT_INDUS_OAUTH_CALLBACK_PORT: '443' }),
    ).toThrow()
    expect(indusAuthConfig({ DSH_CLIENT_INDUS_OAUTH_CLIENT_ID: clientId })?.callbackPort).toBe(43189)
  })
  it('creates independent state and an S256 challenge from a 256-bit verifier', () => {
    const p = indusPkce()
    expect(p.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(p.challenge).toBe(createHash('sha256').update(p.verifier).digest('base64url'))
    expect(p.state).not.toBe(indusPkce().state)
  })
  it('rejects duplicate, foreign, malformed, denied and mismatched callback input', () => {
    const state = indusPkce().state
    const good = `/indus-auth/callback?state=${state}&code=once`
    expect(indusAuthorizationCode(good, state)).toBe('once')
    for (const input of [
      good + '&code=twice',
      good + '&x=1',
      good.replace('/indus-auth/callback', '/other'),
      'http://evil.test' + good,
      good.replace(state, 'x'.repeat(43)),
      good.replace(state, 'é'.repeat(43)),
      good.replace('code=once', 'error=access_denied'),
      good + '#fragment',
    ])
      expect(indusAuthorizationCode(input, state)).toBeUndefined()
  })
  it('restores only after the issuer verifies identity and stores the rotated refresh credential', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
    const f = fixture(fetcher)
    f.store.read.mockResolvedValue('old-refresh')
    await f.auth.restore()
    expect(f.auth.identity).toEqual({ id: userId, email: 'member@example.test' })
    expect(f.auth.state).toBe('signed-in')
    expect(f.store.write).toHaveBeenCalledWith('rotated-refresh')
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://jpwvgpnbkrktipwhvqss.supabase.co/auth/v1/oauth/token')
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', credentials: 'omit', cache: 'no-store' })
    await f.auth.signOut()
    expect(f.lost).toHaveBeenCalledOnce()
    expect(f.auth.identity).toBeUndefined()
    f.auth.dispose()
  })
  it('accepts a case-insensitive OAuth bearer token type', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...token, token_type: 'Bearer' }))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
    const f = fixture(fetcher)
    f.store.read.mockResolvedValue('old-refresh')
    await f.auth.restore()
    expect(f.auth.state).toBe('signed-in')
    expect(f.store.write).toHaveBeenCalledWith('rotated-refresh')
  })
  it('refuses unverified users and malformed tokens', async () => {
    for (const response of [
      { ...token, expires_in: NaN },
      { ...token, access_token: '' },
      { ...token, token_type: 'other' },
    ]) {
      const f = fixture(vi.fn<typeof fetch>().mockResolvedValue(Response.json(response)))
      f.store.read.mockResolvedValue('old')
      await f.auth.restore()
      expect(f.auth.state).toBe('signed-out')
      expect(f.store.write).not.toHaveBeenCalled()
      f.auth.dispose()
    }
    const f = fixture(
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(token))
        .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: false })),
    )
    f.store.read.mockResolvedValue('old')
    await f.auth.restore()
    expect(f.auth.identity).toBeUndefined()
    f.auth.dispose()
  })
  it('cannot resurrect a session when a token response arrives after sign-out', async () => {
    let resolve!: (value: Response) => void
    const delayed = new Promise<Response>((r) => {
      resolve = r
    })
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
    const f = fixture(fetcher)
    f.store.read.mockResolvedValue('old')
    const restoring = f.auth.restore()
    await Promise.resolve()
    await f.auth.signOut()
    resolve(Response.json(token))
    await restoring
    expect(f.auth.identity).toBeUndefined()
    expect(f.store.write).not.toHaveBeenCalled()
    f.auth.dispose()
  })
})

it('keeps a cancelled restore from clearing a newer identity', async () => {
  let reject!: (error: Error) => void
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(
    () =>
      new Promise<Response>((_resolve, rejectRequest) => {
        reject = rejectRequest
      }),
  )
  const f = fixture(fetcher)
  f.store.read.mockResolvedValue('old-refresh')
  const restoring = f.auth.restore()
  await Promise.resolve()
  await f.auth.cancel()
  reject(new Error('late response'))
  await restoring
  expect(f.store.clear).not.toHaveBeenCalled()
  expect(f.auth.state).toBe('signed-out')
  f.auth.dispose()
})

it('exchanges a single state-bound loopback callback with the original PKCE verifier', async () => {
  const f = fixture(
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true })),
    0,
  )
  await f.auth.start()
  expect(f.auth.state).toBe('waiting')
  const authorization = new URL(f.open.mock.calls[0]![0])
  expect(authorization.origin).toBe('https://jpwvgpnbkrktipwhvqss.supabase.co')
  expect(authorization.searchParams.get('client_id')).toBe(clientId)
  expect(authorization.searchParams.get('scope')).toBe('openid email profile')
  expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
  const callback = new URL(authorization.searchParams.get('redirect_uri')!)
  callback.searchParams.set('state', 'x'.repeat(43))
  callback.searchParams.set('code', 'single-code')
  expect((await fetch(callback)).status).toBe(400)
  expect(f.fetcher).not.toHaveBeenCalled()
  callback.searchParams.set('state', authorization.searchParams.get('state')!)
  const accepted = await fetch(callback)
  expect(accepted.status).toBe(200)
  expect(accepted.headers.get('cache-control')).toBe('no-store')
  await expect.poll(() => f.auth.state).toBe('signed-in')
  const body = f.fetcher.mock.calls[0]![1]!.body
  if (!(body instanceof URLSearchParams)) throw new Error('Authorization form missing')
  const parameters = body
  expect(parameters.get('code')).toBe('single-code')
  expect(parameters.has('client_secret')).toBe(false)
  expect(createHash('sha256').update(parameters.get('code_verifier')!).digest('base64url')).toBe(
    authorization.searchParams.get('code_challenge'),
  )
  await fetch(callback).catch(() => undefined)
  expect(f.fetcher).toHaveBeenCalledTimes(2)
})

it('ends a denied authorization without an exchange or a lingering callback listener', async () => {
  const f = fixture(vi.fn<typeof fetch>(), 0)
  await f.auth.start()
  const authorization = new URL(f.open.mock.calls[0]![0])
  const callback = new URL(authorization.searchParams.get('redirect_uri')!)
  callback.searchParams.set('state', authorization.searchParams.get('state')!)
  callback.searchParams.set('error', 'access_denied')
  expect((await fetch(callback)).status).toBe(200)
  expect(f.auth.state).toBe('signed-out')
  expect(f.fetcher).not.toHaveBeenCalled()
  await expect(fetch(callback)).rejects.toThrow()
})

it('ignores a code exchange that finishes after the user cancels', async () => {
  let resolve!: (response: Response) => void
  const f = fixture(
    vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((r) => {
          resolve = r
        }),
    ),
    0,
  )
  await f.auth.start()
  const authorization = new URL(f.open.mock.calls[0]![0])
  const callback = new URL(authorization.searchParams.get('redirect_uri')!)
  callback.searchParams.set('state', authorization.searchParams.get('state')!)
  callback.searchParams.set('code', 'cancelled-code')
  await fetch(callback)
  const cancelled = f.auth.cancel()
  resolve(Response.json(token))
  await cancelled
  expect(f.auth.state).toBe('signed-out')
  expect(f.fetcher).toHaveBeenCalledOnce()
  expect(f.store.write).not.toHaveBeenCalled()
})

it('starts stopping signed-in work before credential removal and awaits both before exit', async () => {
  const f = fixture(vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true })))
  f.store.read.mockResolvedValue('old')
  await f.auth.restore()
  const clearing = Promise.withResolvers<undefined>()
  const clearStarted = Promise.withResolvers<undefined>()
  const stopping = Promise.withResolvers<undefined>()
  f.store.clear.mockImplementation(() => { clearStarted.resolve(undefined); return clearing.promise })
  f.stop.mockImplementation(() => stopping.promise)
  const signOut = f.auth.signOut()
  onTestFinished(async () => {
    clearing.resolve(undefined)
    stopping.resolve(undefined)
    await signOut.catch(() => undefined)
  })
  expect(f.stop).toHaveBeenCalledOnce()
  expect(f.auth.identity).toBeUndefined()
  expect(f.auth.state).toBe('signed-out')
  await f.auth.start()
  await f.auth.restore()
  expect(f.store.read).toHaveBeenCalledOnce()
  expect(f.open).not.toHaveBeenCalled()
  await expect(f.auth.fetchModel('/v1/models', undefined, new AbortController().signal)).rejects.toThrow('sign-in')
  expect(f.auth.signOut()).toBe(signOut)
  await clearStarted.promise
  clearing.resolve(undefined)
  await clearing.promise
  expect(f.lost).not.toHaveBeenCalled()
  stopping.resolve(undefined)
  await signOut
  expect(f.store.clear).toHaveBeenCalledOnce()
  expect(f.lost).toHaveBeenCalledOnce()
  expect(f.auth.state).toBe('signed-out')
})

it('waits for credential cleanup and keeps recovery available when Host shutdown rejects', async () => {
  const f = fixture(vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true })))
  f.store.read.mockResolvedValue('old')
  await f.auth.restore()
  const clearing = Promise.withResolvers<undefined>()
  const clearStarted = Promise.withResolvers<undefined>()
  f.store.clear.mockImplementation(() => { clearStarted.resolve(undefined); return clearing.promise })
  f.stop.mockRejectedValue(new Error('Host could not stop cleanly'))
  const signOut = f.auth.signOut()
  const result = expect(signOut).rejects.toThrow('Host could not stop cleanly')
  onTestFinished(async () => { clearing.resolve(undefined); await result })
  await clearStarted.promise
  expect(f.lost).not.toHaveBeenCalled()
  clearing.resolve(undefined)
  await result
  expect(f.lost).not.toHaveBeenCalled()
  expect(f.auth.state).toBe('failed')
})

it('stops signed-in work even if removing the encrypted credential fails', async () => {
  const f = fixture(
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true })),
  )
  f.store.read.mockResolvedValue('old')
  await f.auth.restore()
  f.store.clear.mockRejectedValue(new Error('Disk unavailable'))
  await expect(f.auth.signOut()).rejects.toThrow('Disk unavailable')
  expect(f.lost).toHaveBeenCalledOnce()
  expect(f.stop).toHaveBeenCalledOnce()
  expect(f.auth.identity).toBeUndefined()
  expect(f.auth.state).toBe('failed')
})


describe('owned native model transport', () => {
  const workspaceId = '33333333-3333-4333-8333-333333333333'
  async function signedIn() {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
    const f = fixture(fetcher)
    f.store.read.mockResolvedValue('old-refresh')
    await f.auth.restore()
    fetcher.mockClear()
    return f
  }
  const response = (workspace = workspaceId, user = userId) => Response.json({ object: 'list', data: [] }, {
    headers: { 'x-io-harness-user': user, 'x-io-harness-workspace': workspace },
  })

  it('discovers the grant through the pinned native service and rejects invalid or stale owners', async () => {
    const f = await signedIn()
    const cancel = new AbortController()
    f.fetcher.mockResolvedValueOnce(Response.json({ userId, workspaceId }))
    await expect(f.auth.browserWorkspace(cancel.signal)).resolves.toEqual({ userId, workspaceId })
    expect(f.fetcher).toHaveBeenCalledWith('https://jpwvgpnbkrktipwhvqss.supabase.co/functions/v1/io-runtime-proof',
      expect.objectContaining({ body: JSON.stringify({ operation: 'workspace' }), credentials: 'omit', redirect: 'error' }))
    for (const data of [{ userId: workspaceId, workspaceId }, { userId, workspaceId: '*' }]) {
      f.fetcher.mockResolvedValueOnce(Response.json(data))
      await expect(f.auth.browserWorkspace(cancel.signal)).rejects.toThrow()
    }
    const pending = Promise.withResolvers<Response>()
    f.fetcher.mockReturnValueOnce(pending.promise)
    const discovery = f.auth.browserWorkspace(cancel.signal)
    cancel.abort()
    pending.resolve(Response.json({ userId, workspaceId }))
    await expect(discovery).rejects.toThrow()
  })

  it('cannot replace a live account by restoring storage while a pinned response is pending', async () => {
    const f = await signedIn()
    const release = Promise.withResolvers<Response>()
    f.fetcher.mockReturnValueOnce(release.promise)
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    const pending = transport.forward('/v1/models', undefined, new AbortController().signal)
    // A different account in storage must not be read into this signed-in owner.
    f.store.read.mockClear()
    f.store.read.mockResolvedValue('foreign-refresh')
    f.fetcher.mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: workspaceId, email: 'other@example.invalid', email_verified: true }))
    await f.auth.restore()
    expect(f.store.read).not.toHaveBeenCalled()
    expect(f.auth.identity?.id).toBe(userId)
    expect(f.fetcher).toHaveBeenCalledTimes(1)
    release.resolve(response())
    const result = await pending
    await result.body?.cancel()
    expect(transport.signal.aborted).toBe(false)
  })

  it('serializes concurrent stored restorations before publishing an identity', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.invalid', email_verified: true }))
    const f = fixture(fetcher)
    const stored = Promise.withResolvers<string | undefined>()
    f.store.read.mockReturnValue(stored.promise)
    const first = f.auth.restore(), second = f.auth.restore()
    expect(first).toBe(second)
    expect(f.store.read).toHaveBeenCalledOnce()
    stored.resolve('stored-refresh')
    await Promise.all([first, second])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(f.auth.identity?.id).toBe(userId)
  })

  it('pins the approved native account and workspace using a distinct versioned service', async () => {
    const f = await signedIn()
    const owner = { userId, workspaceId }
    const transport = f.auth.createPinnedModelTransport(owner, new AbortController().signal)
    owner.workspaceId = '44444444-4444-4444-8444-444444444444'
    f.fetcher.mockResolvedValueOnce(response())
    const catalog = await transport.forward('/v1/models', undefined, new AbortController().signal)
    await catalog.body?.cancel()
    expect(f.fetcher.mock.calls[0]?.[0]).toBe('https://jpwvgpnbkrktipwhvqss.supabase.co/functions/v1/io-harness/v2/models')
    expect(f.fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({
      'x-io-harness-user': userId, 'x-io-harness-workspace': workspaceId, authorization: 'Bearer private-access',
    })
    expect(JSON.stringify(transport)).not.toContain('private-access')
    f.fetcher.mockResolvedValueOnce(response())
    const result = await transport.forward('/v1/chat/completions', '{}', new AbortController().signal, 'unique_attempt_00002')
    await result.body?.cancel()
    expect(f.fetcher.mock.calls[1]?.[0]).toContain('/v2/chat/completions')
    expect(f.fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Idempotency-Key': 'unique_attempt_00002' })
  })

  it('keeps the owned transport usable after cancelling one request', async () => {
    const f = await signedIn()
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    const caller = new AbortController()
    f.fetcher.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
    }))
    const pending = transport.forward('/v1/models', undefined, caller.signal)
    caller.abort()
    await expect(pending).rejects.toBe(caller.signal.reason)
    expect(transport.signal.aborted).toBe(false)
    f.fetcher.mockResolvedValueOnce(response())
    const next = await transport.forward('/v1/models', undefined, new AbortController().signal)
    expect(next.ok).toBe(true)
    await next.body?.cancel()
    expect(f.fetcher).toHaveBeenCalledTimes(2)
  })

  it('revokes on an unrelated failure racing caller cancellation', async () => {
    const f = await signedIn()
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    const caller = new AbortController()
    const failure = new Error('network failure')
    f.fetcher.mockImplementationOnce(async () => { caller.abort(); throw failure })
    await expect(transport.forward('/v1/models', undefined, caller.signal)).rejects.toBe(failure)
    expect(transport.signal.aborted).toBe(true)
  })

  it('does not fall back to unpinned v1 when an older backend returns404', async () => {
    const f = await signedIn()
    f.fetcher.mockResolvedValueOnce(Response.json({ error: 'unsupported endpoint' }, { status: 404 }))
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    const result = await transport.forward('/v1/chat/completions', '{}', new AbortController().signal, 'unique_attempt_00003')
    expect(result.status).toBe(404)
    await result.body?.cancel()
    expect(f.fetcher).toHaveBeenCalledTimes(1)
    expect(f.fetcher.mock.calls[0]?.[0]).toContain('/v2/chat/completions')
  })

  it.each(['missing', 'foreign-workspace', 'foreign-user'] as const)('revokes and cancels a successful response with %s binding', async (kind) => {
    const f = await signedIn()
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    f.fetcher.mockResolvedValueOnce(kind === 'missing' ? Response.json({})
      : kind === 'foreign-user' ? response(workspaceId, workspaceId) : response(userId))
    await expect(transport.forward('/v1/models', undefined, new AbortController().signal)).rejects.toThrow('did not confirm')
    expect(transport.signal.aborted).toBe(true)
    await expect(transport.forward('/v1/models', undefined, new AbortController().signal)).rejects.toThrow()
    expect(f.fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps a denied transport revoked after funding is later restored', async () => {
    const f = await signedIn()
    f.fetcher.mockResolvedValueOnce(Response.json({ error: 'workspace changed' }, { status: 403 }))
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    const denied = await transport.forward('/v1/models', undefined, new AbortController().signal)
    await denied.body?.cancel()
    expect(transport.signal.aborted).toBe(true)
    f.fetcher.mockResolvedValue(response())
    await expect(transport.forward('/v1/models', undefined, new AbortController().signal)).rejects.toThrow()
    expect(f.fetcher).toHaveBeenCalledTimes(1)
  })

  it('cannot restore a prior transport after sign-out/sign-in of the same account', async () => {
    const f = await signedIn()
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, new AbortController().signal)
    await f.auth.signOut()
    expect(transport.signal.aborted).toBe(true)
    f.fetcher.mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ sub: userId, email: 'member@example.test', email_verified: true }))
    f.store.read.mockResolvedValue('new-refresh')
    await f.auth.restore()
    f.fetcher.mockClear()
    await expect(transport.forward('/v1/models', undefined, new AbortController().signal)).rejects.toThrow()
    expect(f.fetcher).not.toHaveBeenCalled()
  })

  it('refuses unapproved identities and bounds one session revocation independently of ordinary desktop access', async () => {
    const f = await signedIn()
    expect(() => f.auth.createPinnedModelTransport({ userId: workspaceId, workspaceId }, new AbortController().signal)).toThrow()
    expect(() => f.auth.createPinnedModelTransport({ userId, workspaceId: '*' }, new AbortController().signal)).toThrow()
    const owner = new AbortController()
    const transport = f.auth.createPinnedModelTransport({ userId, workspaceId }, owner.signal)
    owner.abort()
    await expect(transport.forward('/v1/models', undefined, new AbortController().signal)).rejects.toThrow()
    expect(f.fetcher).not.toHaveBeenCalled()
    f.fetcher.mockResolvedValueOnce(Response.json({}))
    const legacy = await f.auth.fetchModel('/v1/models', undefined, new AbortController().signal)
    await legacy.body?.cancel()
    expect(f.fetcher.mock.calls[0]?.[0]).toContain('/v1/models')
  })
})
