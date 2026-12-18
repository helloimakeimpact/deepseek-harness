/** End-to-end native composition using private byte streams and a synthetic gateway. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createOwnedBrowserWorker } from '../src/indus-browser-worker.ts'
import * as localGuest from '../src/indus-browser-local-guest.ts'
import { createOwnedBrowserContext } from '../src/indus-browser-context.ts'
import { IndusModelBroker } from '../../desktop/src/indus-model-broker.ts'
import { receiveOwnedGuestSnapshot, type OwnedGuestAction } from '../src/indus-browser-guest.ts'
import { startOwnedBrowserRuntime, type OwnedBrowserRuntimeOptions } from '../src/indus-browser-runtime.ts'
import type { BrowserExecutionMode, BrowserSessionPolicy } from '../src/indus-browser-policy.ts'
import { stageOwnedBrowserSnapshot } from '../src/indus-browser-snapshot.ts'

const fileAccess = vi.hoisted(() => ({
  open: vi.fn(),
  read: vi.fn(async () => Buffer.from('selected')),
  close: vi.fn(async () => {}),
}))
vi.mock('../src/indus-browser-files.ts', () => ({ OwnedBrowserFiles: { open: fileAccess.open } }))

const actions = {
  observe: { name: 'read_file', path: 'input' },
  plan: { name: 'plan_task', plan: 'Review input' },
  build: { name: 'write_file', path: 'output', content: 'example' },
  run: { name: 'run_command', command: 'example' },
} as const

function frames(action?: OwnedGuestAction) {
  let delta: object = { content: 'complete' }
  if (action !== undefined) {
    const { name, ...args } = action
    delta = { tool_calls: [{ index: 0, id: 'call_001', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
  }
  return [
    { choices: [{ delta: { role: 'assistant', content: '' }, index: 0, finish_reason: null }] },
    { choices: [{ delta, index: 0, finish_reason: null }] },
    { choices: [{ delta: {}, index: 0, finish_reason: action === undefined ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 4 } },
  ].map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('') + 'data: [DONE]\n\n'
}

async function fixture(mode: BrowserExecutionMode = 'observe', action: OwnedGuestAction = actions[mode]) {
  const ctx = await createOwnedBrowserContext()
  onTestFinished(() => ctx.fiber.dispose())
  const source = await mkdtemp(join(tmpdir(), 'owned-source-'))
  const target = await mkdtemp(join(tmpdir(), 'owned-guest-'))
  for (const directory of [source, target]) onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const owner = { userId: randomUUID(), workspaceId: randomUUID() }
  const policy: BrowserSessionPolicy = { protocol: 'indus-orbit.owned-runtime.v1', engine: 'io-h', engineVersion: '0.3.0-rc.2',
    instanceId: randomUUID(), sessionId: randomUUID(), ...owner, applicationOrigin: 'https://indusorbit.com',
    canonicalRoot: source, mode, lifetimeMs: 120_000 }
  const lifetime = new AbortController()
  const guestLifetime = new AbortController()
  const brokerLifetime = new AbortController()
  const input = new PassThrough()
  const imageSha256 = '4'.repeat(64)
  const snapshot = await stageOwnedBrowserSnapshot({ policy, read: async () => Buffer.from('selected') },
    ['input'], 256, lifetime.signal)
  onTestFinished(() => snapshot.close())
  let imported: Awaited<ReturnType<typeof receiveOwnedGuestSnapshot>> | undefined
  const guest = {
    policy, imageSha256, input, signal: guestLifetime.signal,
    imported: vi.fn(async (signal: AbortSignal) => {
      imported = await receiveOwnedGuestSnapshot(input, target,
        { sessionId: policy.sessionId, manifestSha256: snapshot.manifestSha256 }, signal)
      return imported.receipt
    }),
    execute: vi.fn(async (_action: OwnedGuestAction, signal: AbortSignal) => {
      signal.throwIfAborted()
      if (imported === undefined) throw new Error('Guest not ready')
      return readFile(join(imported.snapshot.directory, 'input'), 'utf8')
    }),
    close: vi.fn(async () => { input.destroy(); guestLifetime.abort(); await imported?.snapshot.close() }),
  }
  const model = 'io/harness-primary'
  const calls: string[] = []
  const headers = { 'x-io-harness-user': owner.userId, 'x-io-harness-workspace': owner.workspaceId }
  const proxy = new IndusModelBroker(async (path, body) => {
    if (path === '/v1/models') return Response.json({ object: 'list',
      data: [{ id: model, name: 'I/O · Primary', context_window: 32_768, max_output_tokens: 4096, input_modalities: ['text'] }] }, { headers })
    calls.push(body ?? '')
    return new Response(frames(calls.length === 1 ? action : undefined), { headers: { ...headers, 'content-type': 'text/event-stream' } })
  }, { requestBytes: 1024 * 1024, responseBytes: 64 * 1024, concurrentRequests: 4, requestTimeoutMs: 10_000 })
  onTestFinished(() => proxy.close())
  const broker = { connection: { ...await proxy.start(), owner }, signal: brokerLifetime.signal, close: vi.fn(() => proxy.close()) }
  const approve = vi.fn(async () => true)
  const options: OwnedBrowserRuntimeOptions = { ctx, policy, model, signal: lifetime.signal, broker, guest,
    snapshot, manifestSha256: snapshot.manifestSha256, imageSha256, approve }
  async function start() {
    const runtime = await startOwnedBrowserRuntime(options)
    onTestFinished(() => runtime.close('owner_disposed'))
    const handoff = runtime.handoff()
    const command = async (body: object) => fetch(handoff.runtimeOrigin + '/owned-runtime/v1/command', {
      method: 'POST', headers: { origin: policy.applicationOrigin, authorization: handoff.capability.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: policy.protocol, ...body }),
    })
    const prompt = async () => {
      const response = await command({ type: 'prompt', id: 'turn1', text: 'Use the tool' })
      expect(await response.json()).toMatchObject({ receipt: { id: 'turn1', duplicate: false } })
      await ctx.agents.get(SessionId(policy.sessionId))!.whenIdle()
    }
    return { runtime, handoff, command, prompt }
  }
  return { ctx, target, source, policy, snapshot, broker, guest, lifetime, guestLifetime, brokerLifetime, approve, calls, start, options }
}

it.each(['observe', 'plan', 'build', 'run'] as const)('imports, admits and drains one real %s Agent', async (mode) => {
  const f = await fixture(mode)
  const { runtime, handoff, prompt, command } = await f.start()
  expect(handoff.binding).toMatchObject({ mode, userId: f.policy.userId, workspaceId: f.policy.workspaceId })
  expect(JSON.stringify(handoff)).not.toContain(f.broker.connection.capability)
  expect(() => runtime.handoff()).toThrow()
  await expect(readdir(f.snapshot.directory)).rejects.toMatchObject({ code: 'ENOENT' })
  await prompt()
  expect(f.calls).toHaveLength(2)
  expect(f.guest.execute).toHaveBeenCalledExactlyOnceWith(actions[mode], expect.any(AbortSignal))
  expect(f.approve).toHaveBeenCalledTimes(mode === 'run' || mode === 'build' ? 1 : 0)
  expect(f.calls[1]).toContain('selected')
  expect(await readdir(f.source)).toEqual([])
  const response = await command({ type: 'disconnect' })
  expect(await response.json()).toMatchObject({ status: { state: 'revoked', teardown: 'stopped' } })
  await Promise.all([runtime.close('revoke'), runtime.close('logout')])
  expect(f.ctx.agents.list()).toHaveLength(0)
  expect(f.ctx.tools.getAll()).toHaveLength(0)
  expect(f.ctx.llm.listProviders()).toHaveLength(0)
  expect(f.broker.close).toHaveBeenCalledTimes(1)
  expect(f.guest.close).toHaveBeenCalledTimes(1)
  expect(await readdir(f.target)).toEqual([])
})

it.each(['account', 'model', 'funding', 'image', 'manifest', 'mode', 'root', 'cancel'] as const)('rejects %s before releasing any file', async (wrong) => {
  const f = await fixture()
  const { policy, broker, guest, snapshot } = f
  const options = { ...f.options }
  switch (wrong) {
    case 'account': broker.connection.owner.userId = randomUUID(); break
    case 'model': options.model = 'unapproved'; break
    case 'funding': broker.connection.owner.workspaceId = randomUUID(); break
    case 'image': options.imageSha256 = '5'.repeat(64); break
    case 'manifest': options.manifestSha256 = '6'.repeat(64); break
    case 'mode': guest.policy = { ...policy, mode: 'run' }; break
    case 'root': guest.policy = options.policy = { ...policy, canonicalRoot: '/another-root' }; break
    case 'cancel': f.lifetime.abort(); break
  }
  await expect(startOwnedBrowserRuntime(options)).rejects.toThrow()
  expect(guest.imported).not.toHaveBeenCalled()
  expect(guest.close).toHaveBeenCalledTimes(1)
  expect(broker.close).toHaveBeenCalledTimes(1)
  await expect(readdir(snapshot.directory)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rolls back both resources if the guest acknowledges a different session', async () => {
  const f = await fixture()
  const imported = f.guest.imported.getMockImplementation()!
  f.guest.imported.mockImplementationOnce(async signal => ({ ...await imported(signal), sessionId: randomUUID() }))
  await expect(f.start()).rejects.toThrow()
  expect(f.ctx.tools.getAll()).toHaveLength(0)
  expect(f.ctx.agents.list()).toHaveLength(0)
  expect(f.broker.close).toHaveBeenCalledTimes(1)
  expect(await readdir(f.target)).toEqual([])
})

it.each(['guestLifetime', 'brokerLifetime', 'lifetime'] as const)('revokes admission on loss of %s', async (source) => {
  const f = await fixture()
  const { runtime } = await f.start()
  f[source].abort()
  expect(runtime.signal.aborted).toBe(true)
  await runtime.close('logout')
  expect(runtime.status()).toMatchObject({ teardown: 'stopped', reason: source === 'brokerLifetime' ? 'model_lease_ended' : 'owner_disposed' })
  expect(f.guest.close).toHaveBeenCalledTimes(1)
  expect(f.broker.close).toHaveBeenCalledTimes(1)
})

it.each([
  ['observe', actions.run], ['plan', actions.build], ['build', actions.run],
  ['run', { name: 'read_file', path: '../private' }], ['run', actions.run],
] as const)('denies unavailable, unsafe or declined guest actions in %s', async (mode, action) => {
  const f = await fixture(mode, action)
  f.approve.mockResolvedValue(false)
  const { prompt } = await f.start()
  await prompt()
  expect(f.calls.length).toBeGreaterThan(0)
  expect(f.guest.execute).not.toHaveBeenCalled()
})

it.runIf(process.env.IO_TEST_LOCAL_GUEST === '1').each(['observe', 'plan', 'build', 'run'] as const)(
  'rehearses %s with a real disposable ARM guest', async (mode) => {
    const { createLocalBrowserGuest, localGuestImage } = await import('../src/indus-browser-local-guest.ts')
    const action = mode === 'run' ? { name: 'run_command', command: 'cat input; test "$(id -u)" = 65534; test ! -e /var/run/docker.sock' } as const : actions[mode]
    const f = await fixture(mode, action)
    const guest = await createLocalBrowserGuest(f.policy, f.snapshot.manifestSha256, f.lifetime.signal)
    onTestFinished(() => guest.close())
    const runtime = await startOwnedBrowserRuntime({ ...f.options, guest, imageSha256: localGuestImage })
    onTestFinished(() => runtime.close('owner_disposed'))
    const handoff = runtime.handoff()
    const result = await fetch(runtime.origin + '/owned-runtime/v1/command', {
      method: 'POST', headers: { origin: f.policy.applicationOrigin, authorization: handoff.capability.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: f.policy.protocol, type: 'prompt', id: 'isolated', text: 'Use the tool' }),
    })
    expect(result.status).toBe(200)
    await result.body?.cancel()
    await f.ctx.agents.get(SessionId(f.policy.sessionId))!.whenIdle()
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1]).toContain(mode === 'plan' ? 'Review input' : mode === 'build' ? 'Staged in guest' : 'selected')
    if (mode === 'build') expect(await guest.execute({ name: 'read_file', path: 'output' }, f.lifetime.signal)).toBe('example')
    expect(await readdir(f.source)).toEqual([])
    await runtime.close('owner_disposed')
    expect(runtime.status().teardown).toBe('stopped')
    expect(guest.signal.aborted).toBe(true)
  }, 30_000)

// Optional integration with the matching trusted member-app checkout. No credentials or live requests.
it.runIf(process.env.IO_TEST_LOCAL_GUEST === '1' && !!process.env.IO_TEST_MEMBER_ROOT)(
  'joins the member bridge, browser proof, native account, pinned broker and isolated Agent', async () => {
    const { createHash, randomBytes } = await import('node:crypto')
    const { IndusAuth } = await import('../../desktop/src/indus-auth.ts')
    const { offerBrowserLaunch } = await import('../../desktop/src/indus-runtime-handoff.ts')
    const { createLocalBrowserGuest, localGuestImage } = await import('../src/indus-browser-local-guest.ts')
    const root = process.env.IO_TEST_MEMBER_ROOT!
    const { runtimeProof } = await import(/* @vite-ignore */ join(root, 'supabase/functions/_shared/io/runtime-proof.ts'))
    const { OwnedRuntimeClient } = await import(/* @vite-ignore */ join(root, 'packages/io-runtime-bridge/src/execution-client.ts'))
    const f = await fixture('observe')
    const { userId, workspaceId, mode, applicationOrigin } = f.policy
    const deps = { secret: randomBytes(32).toString('hex'), now: Date.now, application: async () => userId,
      native: async () => ({ actorUserId: userId, workspaceId }) }
    const target = 'https://jpwvgpnbkrktipwhvqss.supabase.co/functions/v1/'
    const calls: string[] = []
    const headers = { 'x-io-harness-user': userId, 'x-io-harness-workspace': workspaceId }
    const auth = new IndusAuth({ config: { clientId: userId, callbackPort: 43189 },
      store: { read: async () => 'fixture', write: async () => {}, clear: async () => {} },
      open: async () => {}, notify: () => {}, stop: async () => {}, lost: async () => {},
      fetch: async (url, init) => {
        const request = new Request(url, init)
        if (request.url.includes('/auth/v1/oauth/token')) return Response.json({
          token_type: 'bearer', access_token: 'only-native', refresh_token: 'fixture', expires_in: 3600,
        })
        if (request.url.includes('/auth/v1/oauth/userinfo')) return Response.json({ sub: userId, email: 'fixture@example.invalid', email_verified: true })
        expect(request.headers.get('authorization')).toBe('Bearer only-native')
        if (request.url === target + 'io-runtime-proof') return runtimeProof(request, deps)
        if (request.url === target + 'io-harness/v2/models') return Response.json({ object: 'list', data: [{
          id: 'io/harness-primary', name: 'Primary', context_window: 32768, max_output_tokens: 4096, input_modalities: ['text'],
        }] }, { headers })
        expect(request.url).toBe(target + 'io-harness/v2/chat/completions')
        calls.push(await request.text())
        return new Response(frames(calls.length === 1 ? actions.observe : undefined), { headers: { ...headers, 'content-type': 'text/event-stream' } })
      },
    })
    onTestFinished(() => { auth.dispose() })
    await auth.restore()
    const launch = vi.fn(async (broker: OwnedBrowserRuntimeOptions['broker'], signal: AbortSignal) => {
      const guest = await createLocalBrowserGuest(f.policy, f.snapshot.manifestSha256, signal)
      return startOwnedBrowserRuntime({ ...f.options, signal, broker, guest, imageSha256: localGuestImage })
    })
    const offer = await offerBrowserLaunch({ auth, approved: f.policy, signal: f.lifetime.signal, launch,
      policy: { requestBytes: 1024 * 1024, responseBytes: 64 * 1024, concurrentRequests: 4, requestTimeoutMs: 10_000 } })
    onTestFinished(() => offer.close())
    const client = await OwnedRuntimeClient.connectWithCode({
      launcherOrigin: offer.launcherOrigin, userId, workspaceId, mode, applicationOrigin, lifetime: f.lifetime.signal,
      fetch: async (url: string, init: RequestInit) => {
        expect(new URL(url).hostname).toBe('127.0.0.1')
        expect(JSON.stringify(init)).not.toContain('only-native')
        return fetch(url, { ...init, headers: { ...init.headers, origin: applicationOrigin } })
      },
    }, offer.code, async ({ code }: { code: string }) => {
      const res = await runtimeProof(new Request(target + 'io-runtime-proof', { method: 'POST',
        headers: { 'content-type': 'application/json', origin: applicationOrigin, authorization: 'Bearer only-browser' },
        body: JSON.stringify({ mode, workspaceId, challenge: createHash('sha256').update(code).digest('hex') }),
      }), deps)
      return (await res.json()).proof
    })
    await client.heartbeat()
    const reply = await client.prompt('joined-turn', 'Inspect input')
    expect(reply.receipt.duplicate).toBe(false)
    await f.ctx.agents.get(SessionId(f.policy.sessionId))!.whenIdle()
    expect(calls).toHaveLength(2)
    const { parseOpenAiChatRequest } = await import(/* @vite-ignore */ join(root, 'supabase/functions/_shared/io/openai-api.ts'))
    for (const body of calls) expect(parseOpenAiChatRequest(JSON.parse(body))).toBeDefined()
    expect(calls[1]).toContain('selected')
    expect(launch).toHaveBeenCalledOnce()
    expect((await client.disconnect()).status.teardown).toBe('stopped')
    await offer.close()
  }, 30_000)

it.runIf(process.env.IO_TEST_LOCAL_GUEST === '1')('joins cancellation of a live guest shell and its child', async () => {
  const { createLocalBrowserGuest } = await import('../src/indus-browser-local-guest.ts')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { homedir } = await import('node:os')
  const docker = async (...args: string[]) => (await promisify(execFile)(
    '/Applications/Docker.app/Contents/Resources/bin/docker',
    ['--host', 'unix://' + join(homedir(), '.docker/run/docker.sock'), ...args],
    { timeout: 3000, env: { PATH: '/usr/bin:/bin' } },
  )).stdout.trim()
  const list = async () => (await docker('ps', '-aq', '--filter', 'label=io.h.rehearsal', '--no-trunc')).split('\n').filter(Boolean)
  const f = await fixture('run')
  const previous = new Set(await list())
  const guest = await createLocalBrowserGuest(f.policy, f.snapshot.manifestSha256, f.lifetime.signal)
  onTestFinished(() => guest.close())
  const [id] = (await list()).filter(value => !previous.has(value))
  expect(id).toMatch(/^[a-f0-9]{64}$/u)
  await Promise.all([guest.imported(f.lifetime.signal), f.snapshot.transfer(guest.input, f.lifetime.signal)])
  const cancel = new AbortController()
  const command = guest.execute({ name: 'run_command', command: 'sleep 8 & wait' }, cancel.signal)
  const ended = command.then(() => 'completed', () => 'interrupted')
  try {
    await vi.waitFor(async () => {
      const processes = await docker('top', id!, '-eo', 'pid,comm')
      // The guest entrypoint and the command child are separate sleep processes.
      expect(processes.split('\n').filter(row => /^\s*\d+\s+sleep\s*$/u.test(row)).length).toBeGreaterThanOrEqual(2)
    }, { timeout: 5000, interval: 100 })
  } finally {
    cancel.abort()
    await guest.close()
  }
  expect(await ended).toBe('interrupted')
  expect(await list()).not.toContain(id)
}, 30_000)

async function workerFixture() {
  const f = await fixture('build')
  fileAccess.open.mockResolvedValue(fileAccess)
  const launch = vi.spyOn(localGuest, 'createLocalBrowserGuest').mockResolvedValue({ ...f.guest, imageSha256: localGuest.localGuestImage })
  onTestFinished(() => launch.mockRestore())
  type Reply = Parameters<Parameters<typeof createOwnedBrowserWorker>[0]>[0]
  const messages: Reply[] = []
  const worker = createOwnedBrowserWorker(message => messages.push(message))
  onTestFinished(async () => {
    worker.disconnect()
    await worker.done
  })
  const start = { type: 'start', helperExecutable: '/private/helper', paths: ['input'], policy: f.policy }
  const admit = { type: 'launch', manifestSha256: f.snapshot.manifestSha256, connection: f.broker.connection }
  async function next<T extends Reply['type']>(type: T) {
    return vi.waitFor(() => {
      const message = messages.find((reply): reply is Extract<Reply, { type: T }> => reply.type === type)
      if (message === undefined) throw new Error('Waiting for ' + type)
      return message
    }, { interval: 5, timeout: 2500 })
  }
  async function stage() {
    worker.receive(start)
    const manifest = await next('manifest')
    expect(manifest).toEqual({ type: 'manifest', files: f.snapshot.files, totalBytes: 8, manifestSha256: admit.manifestSha256 })
    expect(fileAccess.open).toHaveBeenLastCalledWith({ canonicalRoot: f.policy.canonicalRoot, mode: 'observe' },
      expect.objectContaining({ helperExecutable: start.helperExecutable }), expect.any(AbortSignal))
    expect(launch).not.toHaveBeenCalled()
  }
  return { ...f, worker, start, admit, launch, stage, next, messages }
}

it.each(['owner', 'digest', 'extra', 'stop', 'disconnect'] as const)('withholds selected files on %s before guest launch', async (fault) => {
  const { worker, stage, admit, launch, messages } = await workerFixture()
  await stage()
  if (fault === 'owner') admit.connection.owner.userId = randomUUID()
  if (fault === 'digest') admit.manifestSha256 = 'f'.repeat(64)
  if (fault === 'extra') Object.assign(admit, { model: 'different' })
  if (fault === 'stop') worker.receive({ type: 'stop' })
  else if (fault === 'disconnect') worker.disconnect()
  else worker.receive(admit)
  expect(await worker.done).toBe(fault === 'stop')
  expect(launch).not.toHaveBeenCalled()
  if (fault !== 'disconnect') expect(messages.at(-1)).toMatchObject({ type: 'stopped', ok: fault === 'stop' })
})

it.each(['allow', 'wrong-digest', 'pending-stop', 'broker-failure'] as const)('binds native decisions and joins the private broker on %s', async (fault) => {
  const { policy, worker, stage, admit, next, guest, messages, broker } = await workerFixture()
  await stage()
  worker.receive(admit)
  const { handoff } = await next('ready')
  expect(JSON.stringify(handoff)).not.toContain(admit.connection.capability)
  const prompt = await fetch(handoff.runtimeOrigin + '/owned-runtime/v1/command', {
    method: 'POST', headers: { origin: policy.applicationOrigin, authorization: handoff.capability.authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: policy.protocol, type: 'prompt', id: 'turn', text: 'Use the tool' }),
  })
  expect(prompt.status).toBe(200)
  await prompt.body?.cancel()
  const approval = await next('approval')
  expect(approval).toMatchObject({ tool: 'write_file', arguments: { path: 'output', content: 'example' } })
  expect(guest.execute).not.toHaveBeenCalled()
  if (fault !== 'pending-stop') {
    worker.receive({ type: 'decision', id: approval.id, digest: fault === 'wrong-digest' ? '0'.repeat(64) : approval.digest, approved: true })
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'result', tool: 'assistant', arguments: {}, output: 'complete' }))
  }
  if (fault === 'allow' || fault === 'broker-failure') {
    expect(guest.execute).toHaveBeenCalledExactlyOnceWith(actions.build, expect.any(AbortSignal))
    expect(messages).toContainEqual({ type: 'result', tool: 'write_file', arguments: approval.arguments, output: 'selected' })
  } else expect(guest.execute).not.toHaveBeenCalled()
  worker.receive({ type: 'stop' })
  await next('closeBroker')
  expect(messages.some(message => message.type === 'stopped')).toBe(false)
  await broker.close()
  worker.receive({ type: 'brokerClosed', ok: fault !== 'broker-failure' })
  expect(await worker.done).toBe(fault !== 'broker-failure')
  expect(guest.close).toHaveBeenCalledOnce()
  expect(messages.at(-1)).toMatchObject({ type: 'stopped', ok: fault !== 'broker-failure' })
})
