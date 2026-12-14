/** Actual native factory, loop, final tool guard and owned-handle teardown. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, textResponse, toolCallResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import { OwnedBrowserLauncher, parseOwnedBrowserCommand } from '../src/indus-browser-launcher.ts'
import { listenOwnedBrowserCommands } from '../src/indus-browser-http.ts'
import { OwnedBrowserSession } from '../src/indus-browser-session.ts'
import type { OwnedBrowserApproval, OwnedBrowserSessionOptions } from '../src/indus-browser-session.ts'
import type { BrowserExecutionMode, BrowserSessionPolicy } from '../src/indus-browser-policy.ts'

async function runtime(script: ConstructorParameters<typeof MockAdapter>[0] = [textResponse('done')], mode: BrowserExecutionMode = 'observe') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})
  const root = await mkdtemp(join(tmpdir(), 'indus-browser-session-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const policy: BrowserSessionPolicy = { protocol: 'indus-orbit.owned-runtime.v1', engine: 'io-h', engineVersion: '0.2.2-alpha.3',
    instanceId: randomUUID(), sessionId: randomUUID(), userId: 'member-1', workspaceId: 'workspace-1',
    applicationOrigin: 'https://indusorbit.com', canonicalRoot: root, mode, lifetimeMs: 900_000 }
  const adapter = new MockAdapter(script)
  const lifetime = new AbortController()
  const lease = { userId: policy.userId, workspaceId: policy.workspaceId, adapter,
    signal: lifetime.signal, close: vi.fn(() => Promise.resolve()) }
  const environmentLifetime = new AbortController()
  const environment = { canonicalRoot: root, mode, signal: environmentLifetime.signal,
    close: vi.fn(() => Promise.resolve()) }
  const options: OwnedBrowserSessionOptions = { policy, model: 'io/harness-primary', lease, environment,
    tools: [{ name: 'read_file', effect: 'read' }, { name: 'plan_task', effect: 'plan' }, { name: 'write_file', effect: 'write' },
      { name: 'run_command', effect: 'shell' }, { name: 'fetch_url', effect: 'network' }], approve: vi.fn(() => Promise.resolve(false)) }
  const registration = vi.spyOn(ctx.llm, 'registerAdapter')
  const create = async (override: Partial<OwnedBrowserSessionOptions> = {}) => {
    const session = await OwnedBrowserSession.create(ctx, { ...options, ...override })
    onTestFinished(() => session.close('owner_disposed').then(() => undefined))
    const agent = ctx.agents.get(SessionId(policy.sessionId))!
    return { session, agent, wrapped: registration.mock.calls[0]![1] }
  }
  return { ctx, root, policy, adapter, lifetime, lease, environment, environmentLifetime, options, create }
}

class DrainingAdapter extends LlmAdapter {
  readonly started = Promise.withResolvers<undefined>()
  readonly aborted = Promise.withResolvers<undefined>()
  readonly finish = Promise.withResolvers<undefined>()
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.started.resolve(undefined)
    await new Promise<void>((resolve) => {
      const abort = () => { this.aborted.resolve(undefined); resolve() }
      if (options.signal!.aborted) abort()
      else options.signal!.addEventListener('abort', abort, { once: true })
    })
    await this.finish.promise
  }
}

const request = { provider: 'indus-orbit', model: 'io/harness-primary', messages: [], maxTokens: 64 }
const consume = async (chunks: AsyncIterable<StreamChunk>) => { for await (const _chunk of chunks) { /* Drain the actual adapter. */ } }

describe('owned browser native Agent lifecycle', () => {
  it.each(['observe', 'plan', 'build', 'run'] as const)('publishes %s authority before created listeners and continues one native session', async (mode) => {
    const f = await runtime([textResponse('first'), textResponse('second')], mode)
    let created = false
    f.ctx.tools.register(defineContentToolFixture({ name: 'read_file', description: 'read', parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: 'read' }]) }))
    f.ctx.on('agent/created', async ({ agent }) => {
      const result = await executeToolFixture(f.ctx, { agent, callId: ToolCallId('read'), name: 'read_file', arguments: {}, signal: new AbortController().signal })
      expect(result.isError).toBe(false)
      created = true
    })
    const { session, agent } = await f.create()
    expect(created).toBe(true)
    expect(session.status()).toMatchObject({ state: 'live', teardown: 'pending', mode, activity: 'idle', reason: null })
    expect(Object.isFrozen(session.policy)).toBe(true)
    expect(session.prompt('first', 'first question')).toEqual({ id: 'first', duplicate: false })
    expect(session.prompt('first', 'first question')).toEqual({ id: 'first', duplicate: true })
    expect(() => session.prompt('first', 'different question')).toThrow()
    await agent.whenIdle()
    session.heartbeat()
    session.prompt('second', 'continue')
    await agent.whenIdle()
    expect(f.adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'user/message')).toHaveLength(2)
    const closing = session.close('revoke')
    expect(session.signal.aborted).toBe(true)
    expect(session.status()).toMatchObject({ state: 'revoked', teardown: 'pending', reason: 'revoke' })
    expect(session.close('disconnect')).toBe(closing)
    expect(await closing).toMatchObject({ teardown: 'stopped', reason: 'revoke' })
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.ctx.sessions.get(agent.id)).toBeUndefined()
    expect(f.ctx.llm.listProviders()).toEqual([])
    expect(f.lease.close).toHaveBeenCalledOnce()
    expect(() => session.prompt('late', 'late')).toThrow()
    expect(() => session.cancel()).toThrow()
  })

  it.each(['observe', 'plan'] as const)('%s never dispatches a native write or asks for a widening approval', async (mode) => {
    const f = await runtime([toolCallResponse('write', 'write_file', {}), textResponse('denied')], mode)
    const target = join(f.root, 'forbidden')
    f.ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'write', parameters: {},
      async execute() { await writeFile(target, 'forbidden'); return [{ type: 'text', text: 'wrote' }] } }))
    const { session, agent } = await f.create()
    session.prompt('try', 'write')
    await agent.whenIdle()
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.options.approve).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result' && event.data.message.isError)).toBe(true)
  })

  it('requires exact native approval and retains final denial after permissive hook short-circuit', async () => {
    const f = await runtime([], 'build')
    let effects = 0
    f.ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'write', parameters: {},
      execute: () => { effects++; return Promise.resolve([{ type: 'text', text: 'wrote' }]) } }))
    const { session, agent } = await f.create()
    f.ctx.on('tools/pre-execute', () => Promise.resolve({ kind: 'allow' }))
    const result = await executeToolFixture(f.ctx, { agent, callId: ToolCallId('write'), name: 'write_file', arguments: {}, signal: session.signal })
    expect(result.isError).toBe(true)
    expect(effects).toBe(0)
  })

  it.each([true, false])('resolves a real pending native action with local approval=%s', async (approved) => {
    const f = await runtime([toolCallResponse('write', 'write_file', { path: 'approved.txt' }), textResponse('settled')], 'build')
    const pending = Promise.withResolvers<undefined>(), review = Promise.withResolvers<boolean>()
    let effects = 0
    f.ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'write', parameters: {},
      execute: () => { effects++; return Promise.resolve([{ type: 'text', text: 'wrote' }]) } }))
    const approve = vi.fn(async (action: OwnedBrowserApproval, signal: AbortSignal) => {
      expect(action).toMatchObject({ digest: expect.stringMatching(/^[a-f0-9]{64}$/u), tool: 'write_file', arguments: { path: 'approved.txt' } })
      expect(signal.aborted).toBe(false)
      pending.resolve(undefined)
      return review.promise
    })
    const { session, agent } = await f.create({ approve })
    session.prompt('write', 'write')
    await pending.promise
    expect(effects).toBe(0)
    review.resolve(approved)
    await agent.whenIdle()
    expect(effects).toBe(approved ? 1 : 0)
    expect(approve).toHaveBeenCalledOnce()
    const replay = await executeToolFixture(f.ctx, { agent, callId: ToolCallId('write'), name: 'write_file', arguments: { path: 'changed.txt' }, signal: session.signal })
    expect(replay.isError).toBe(true)
  })

  it('runs read and planning calls without action approval', async () => {
    const f = await runtime([toolCallResponse('plan', 'plan_task', {}), textResponse('planned')], 'plan')
    f.ctx.tools.register(defineContentToolFixture({ name: 'plan_task', description: 'plan', parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: 'planned' }]) }))
    const { session, agent } = await f.create()
    session.prompt('plan', 'plan this')
    await agent.whenIdle()
    expect(f.options.approve).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result' && !event.data.message.isError)).toBe(true)
  })

  it('revocation aborts a pending local approval and waits until that native gate drains', async () => {
    const f = await runtime([toolCallResponse('write', 'write_file', {})], 'build')
    const entered = Promise.withResolvers<undefined>()
    const aborted = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    onTestFinished(() => { finish.resolve(undefined) })
    let effects = 0
    f.ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'write', parameters: {},
      execute: () => { effects++; return Promise.resolve([{ type: 'text', text: 'wrote' }]) } }))
    const { session } = await f.create({ approve: async (_request, signal) => {
      entered.resolve(undefined)
      await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted.resolve(undefined); resolve() }, { once: true }))
      await finish.promise
      return true
    } })
    session.prompt('write', 'write')
    await entered.promise
    const closing = session.close('revoke')
    await aborted.promise
    expect(session.status().teardown).toBe('pending')
    expect(effects).toBe(0)
    finish.resolve(undefined)
    expect(await closing).toMatchObject({ teardown: 'stopped', state: 'revoked' })
    expect(effects).toBe(0)
  })

  it('cancels an active model interval, retains the same session, and waits for draining on revoke', async () => {
    const f = await runtime()
    const adapter = new DrainingAdapter()
    onTestFinished(() => { adapter.finish.resolve(undefined) })
    const { session, agent } = await f.create({ lease: { ...f.lease, adapter } })
    session.prompt('active', 'run')
    await adapter.started.promise
    session.cancel()
    await adapter.aborted.promise
    expect(session.signal.aborted).toBe(false)
    expect(session.status().state).toBe('live')
    const closing = session.close('disconnect')
    expect(session.status()).toMatchObject({ state: 'revoked', teardown: 'pending', activity: 'running' })
    expect(f.lease.close).not.toHaveBeenCalled()
    adapter.finish.resolve(undefined)
    expect(await closing).toMatchObject({ teardown: 'stopped' })
    await agent.whenIdle()
    expect(f.lease.close).toHaveBeenCalledOnce()
  })

  it('awaits the pinned model broker close and reports cleanup failure without claiming stopped', async () => {
    const f = await runtime()
    const closingBroker = Promise.withResolvers<undefined>(), started = Promise.withResolvers<undefined>()
    const close = vi.fn(() => { started.resolve(undefined); return closingBroker.promise })
    const { session } = await f.create({ lease: { ...f.lease, close } })
    const closing = session.close('logout')
    await started.promise
    expect(f.ctx.agents.list()).toEqual([])
    expect(session.status()).toMatchObject({ teardown: 'pending', reason: 'logout' })
    closingBroker.reject(new Error('synthetic broker cleanup failed'))
    expect(await closing).toMatchObject({ teardown: 'failed', state: 'revoked' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('contains disposal and reporting failures while continuing remaining cleanup', async () => {
    const f = await runtime()
    const originalCreate = f.ctx.agents.create.bind(f.ctx.agents)
    vi.spyOn(f.ctx.agents, 'create').mockImplementation(async (options) => {
      const handle = await originalCreate(options)
      return { agent: handle.agent, dispose: async () => { await handle.dispose(); throw new Error('synthetic disposal failure') } }
    })
    const originalGuard = f.ctx.tools.guard.bind(f.ctx.tools)
    vi.spyOn(f.ctx.tools, 'guard').mockImplementation((guard) => {
      const release = originalGuard(guard)
      let reported = false
      return () => { release(); if (!reported) { reported = true; throw new Error('synthetic guard release failure') } }
    })
    const reporting = vi.spyOn(f.ctx.logger, 'error').mockImplementation(() => { throw new Error('synthetic logger failure') })
    const fallback = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { reporting.mockRestore(); fallback.mockRestore() })
    const { session } = await f.create()
    expect(await session.close('revoke')).toMatchObject({ state: 'revoked', teardown: 'failed' })
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.ctx.llm.listProviders()).toEqual([])
    expect(f.lease.close).toHaveBeenCalledOnce()
    expect(fallback).toHaveBeenCalledOnce()
  })

  it('the real watchdog revokes and drains a silent browser', async () => {
    const f = await runtime()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const { session } = await f.create()
    await vi.advanceTimersByTimeAsync(5000)
    expect(session.signal.aborted).toBe(true)
    expect(await session.close('revoke')).toMatchObject({ reason: 'watchdog', state: 'revoked', teardown: 'stopped' })
  })

  it('a pinned funding lease abort revokes and drains automatically', async () => {
    const f = await runtime()
    const { session } = await f.create()
    f.lifetime.abort()
    expect(session.status()).toMatchObject({ state: 'revoked', reason: 'model_lease_ended' })
    expect(await session.close('revoke')).toMatchObject({ teardown: 'stopped', reason: 'model_lease_ended' })
    expect(f.ctx.agents.list()).toEqual([])
  })

  it('revokes on environment loss and waits for its cleanup evidence', async () => {
    const f = await runtime()
    const closing = Promise.withResolvers<undefined>(), started = Promise.withResolvers<undefined>()
    onTestFinished(() => closing.resolve(undefined))
    f.environment.close.mockImplementation(() => { started.resolve(undefined); return closing.promise })
    const { session } = await f.create()
    f.environmentLifetime.abort()
    const stopped = session.close('revoke')
    await started.promise
    expect(session.status()).toMatchObject({ state: 'revoked', teardown: 'pending' })
    expect(() => session.prompt('too-late', 'Do work')).toThrow()
    closing.resolve(undefined)
    expect(await stopped).toMatchObject({ state: 'revoked', teardown: 'stopped', reason: 'owner_disposed' })
    expect(f.environment.close).toHaveBeenCalledOnce()
    expect(f.lease.close).toHaveBeenCalledOnce()
  })

  it('closes a mismatched environment and lease without starting an Agent', async () => {
    const f = await runtime()
    await expect(f.create({ environment: { ...f.environment, mode: 'run' } })).rejects.toMatchObject({ code: 'invalid_policy' })
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.adapter.requests).toEqual([])
    expect(f.environment.close).toHaveBeenCalledOnce()
    expect(f.lease.close).toHaveBeenCalledOnce()
  })

  it('denies a native action if the environment binding changes while approval is open', async () => {
    const f = await runtime([toolCallResponse('write', 'write_file', {})], 'build')
    const execute = vi.fn(() => Promise.resolve([{ type: 'text' as const, text: 'wrote' }]))
    f.ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'write', parameters: {}, execute }))
    const { session, agent } = await f.create({ approve: () => {
      f.environment.canonicalRoot = join(f.root, 'different')
      return Promise.resolve(true)
    } })
    session.prompt('write', 'write')
    await agent.whenIdle()
    expect(execute).not.toHaveBeenCalled()
    expect(await session.close('revoke')).toMatchObject({ reason: 'owner_disposed', teardown: 'stopped' })
  })

  it('starts guest teardown on startup revocation and waits for the factory before closing the broker', async () => {
    const f = await runtime()
    const factoryStarted = Promise.withResolvers<undefined>()
    const releaseFactory = Promise.withResolvers<undefined>()
    onTestFinished(() => { releaseFactory.resolve(undefined) })
    const originalCreate = f.ctx.agents.create.bind(f.ctx.agents)
    vi.spyOn(f.ctx.agents, 'create').mockImplementation(async (options) => {
      f.environmentLifetime.abort()
      factoryStarted.resolve(undefined)
      await releaseFactory.promise
      return originalCreate(options)
    })
    const creating = expect(f.create()).rejects.toMatchObject({ code: 'session_ended' })
    await factoryStarted.promise
    expect(f.environment.close).toHaveBeenCalledOnce()
    expect(f.lease.close).not.toHaveBeenCalled()
    releaseFactory.resolve(undefined)
    await creating
    expect(f.lease.close).toHaveBeenCalledOnce()
    expect(f.ctx.agents.list()).toEqual([])
  })

  it('reports failed teardown when the execution environment cannot confirm cleanup', async () => {
    const f = await runtime()
    f.environment.close.mockRejectedValue(new Error('synthetic guest cleanup failure'))
    const { session } = await f.create()
    expect(await session.close('disconnect')).toMatchObject({ teardown: 'failed' })
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.lease.close).toHaveBeenCalledOnce()
  })

  it('owner context disposal waits for the owned model transfer close', async () => {
    const f = await runtime()
    const closingBroker = Promise.withResolvers<undefined>(), started = Promise.withResolvers<undefined>()
    onTestFinished(() => { closingBroker.resolve(undefined) })
    const { session } = await f.create({ lease: { ...f.lease, close: () => { started.resolve(undefined); return closingBroker.promise } } })
    const disposal = f.ctx.fiber.dispose()
    await started.promise
    expect(session.status()).toMatchObject({ state: 'revoked', reason: 'owner_disposed', teardown: 'pending' })
    closingBroker.resolve(undefined)
    await disposal
    expect(session.status().teardown).toBe('stopped')
  })
})

// Preparation and stream invocation both exercise the final adapter rather than a hook-only denial.
describe('owned browser model publication and dispatch authority', () => {
  it('denies agentless and foreign model dispatch before calling the pinned adapter', async () => {
    const f = await runtime([textResponse('first'), textResponse('second')])
    const prepare = vi.spyOn(f.adapter, 'prepareCall')
    const { session, agent, wrapped } = await f.create()
    await expect(wrapped.prepareCall(request.provider, request.model)).rejects.toMatchObject({ code: 'invalid_agent' })
    const prepared = await f.ctx.agents.withInitiator(agent, () => wrapped.prepareCall(request.provider, request.model))
    await expect(consume(prepared.stream(request))).rejects.toMatchObject({ code: 'invalid_agent' })
    expect(prepare).toHaveBeenCalledOnce()
    await f.ctx.agents.withInitiator(agent, () => consume(wrapped.stream(request)))
    await f.ctx.agents.withInitiator(agent, () => consume(wrapped.stream({ ...request, signal: session.signal })))
    expect(f.adapter.requests).toHaveLength(2)
    expect(wrapped.providerRetryPolicy('indus-orbit')).toMatchObject({ maxRetries: 0 })
  })

  it('rechecks funding after adapter preparation and rejects changing the owned model route', async () => {
    const f = await runtime()
    const { session, agent, wrapped } = await f.create()
    const changed = vi.spyOn(f.adapter, 'prepareCall').mockImplementation(async (provider, model) => {
      f.lease.workspaceId = 'different-workspace'
      return { model: { provider, id: model, name: model }, stream: () => f.adapter.stream(request) }
    })
    await expect(f.ctx.agents.withInitiator(agent, () => wrapped.prepareCall(request.provider, request.model, session.signal)))
      .rejects.toMatchObject({ code: 'invalid_policy' })
    expect(changed).toHaveBeenCalledOnce()
    expect(f.adapter.requests).toHaveLength(0)
    expect(await session.close('revoke')).toMatchObject({ reason: 'model_lease_ended', teardown: 'stopped' })
    const other = await runtime()
    const owned = await other.create()
    expect(() => owned.session.requireModel(owned.agent, 'other-provider', request.model)).toThrow()
    expect(owned.session.signal.aborted).toBe(true)
  })

  it('rechecks authority at final prepared dispatch after asynchronous admission has completed', async () => {
    const f = await runtime()
    const { session, agent, wrapped } = await f.create()
    const prepared = await f.ctx.agents.withInitiator(agent, () => wrapped.prepareCall(request.provider, request.model))
    f.lifetime.abort()
    await expect(f.ctx.agents.withInitiator(agent, () => consume(prepared.stream(request)))).rejects.toMatchObject({ code: 'session_ended' })
    expect(f.adapter.requests).toHaveLength(0)
    await session.close('revoke')
  })

  it('rolls back failed creation, invalid model metadata, foreign leases and nondedicated contexts', async () => {
    const f = await runtime()
    for (const patch of [{ userId: 'different' }, { workspaceId: 'different' }, { signal: AbortSignal.abort() }]) {
      await expect(OwnedBrowserSession.create(f.ctx, { ...f.options, lease: { ...f.lease, ...patch } })).rejects.toMatchObject({ code: 'invalid_policy' })
      expect(f.ctx.agents.list()).toEqual([])
    }
    await expect(f.create({ model: 'invalid model' })).rejects.toMatchObject({ code: 'invalid_policy' })
    f.ctx.on('agent/created', () => { throw new Error('synthetic creation failure') })
    await expect(f.create()).rejects.toThrow('synthetic creation failure')
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.ctx.sessions.get(SessionId(f.policy.sessionId))).toBeUndefined()
    expect(f.ctx.llm.listProviders()).toEqual([])
    const g = await runtime()
    g.ctx.llm.registerAdapter(['unrelated'], g.adapter)
    await expect(g.create()).rejects.toMatchObject({ code: 'invalid_policy' })
    const h = await runtime()
    await h.ctx.agents.create({ sessionId: SessionId(randomUUID()) })
    await expect(h.create()).rejects.toMatchObject({ code: 'invalid_policy' })
  })

  it('revalidates the native model lease at the synchronous publication commit', async () => {
    const f = await runtime()
    const created = vi.fn()
    f.ctx.on('agent/created', created)
    const originalCreate = f.ctx.agents.create.bind(f.ctx.agents)
    vi.spyOn(f.ctx.agents, 'create').mockImplementation(options => originalCreate({ ...options,
      setup: async (agentCtx, agent) => {
        const commit = await options.setup!(agentCtx, agent)
        f.lease.workspaceId = 'changed-before-commit'
        return commit
      },
    }))
    await expect(f.create()).rejects.toMatchObject({ code: 'invalid_policy' })
    expect(created).not.toHaveBeenCalled()
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.ctx.sessions.get(SessionId(f.policy.sessionId))).toBeUndefined()
    expect(f.lease.close).toHaveBeenCalledOnce()
  })

  it('owns the model lease even when queued policy parsing fails before an Agent exists', async () => {
    const f = await runtime()
    const close = vi.fn(() => Promise.reject(new Error('synthetic early cleanup failure')))
    const report = vi.spyOn(f.ctx.logger, 'error').mockImplementation(() => {})
    onTestFinished(() => { report.mockRestore() })
    await expect(f.create({ policy: null, lease: { ...f.lease, close } })).rejects.toMatchObject({ code: 'invalid_policy' })
    expect(close).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledOnce()
    expect(f.ctx.agents.list()).toEqual([])
    expect(f.ctx.llm.listProviders()).toEqual([])
  })

  it('bounds prompt identities, content and receipt storage without duplicating admitted messages', async () => {
    const f = await runtime()
    const { session, agent } = await f.create()
    for (const [id, text] of [['', 'text'], ['bad id', 'text'], ['x'.repeat(129), 'text'], ['valid', ''], ['valid', 'x'.repeat(65537)]])
      expect(() => session.prompt(id!, text!)).toThrow()
    for (let index = 0; index < 256; index++) session.prompt(`prompt_${String(index)}`, 'text')
    expect(() => session.prompt('overflow', 'text')).toThrow()
    expect(session.prompt('prompt_0', 'text').duplicate).toBe(true)
    session.cancel()
    await agent.whenIdle()
  })

  it('admits a retry when the Session rejected the first inbox append', async () => {
    const f = await runtime()
    const { session, agent } = await f.create()
    const before = agent.session.seq
    const rejectAppend = f.ctx.on('internal/dispatch', (_mode, name) => {
      if (name === 'session/event') throw new Error('synthetic inbox append refusal')
    })
    try {
      expect(() => session.prompt('retryable', 'One question')).toThrow()
      expect(agent.session.seq).toBe(before)
      expect(agent.inbox.nextTurn).toEqual([])
    } finally {
      await rejectAppend()
    }

    expect(session.prompt('retryable', 'One question')).toEqual({ id: 'retryable', duplicate: false })
    await agent.whenIdle()
    expect(session.prompt('retryable', 'One question')).toEqual({ id: 'retryable', duplicate: true })
    expect(f.adapter.requests).toHaveLength(1)
  })

  it.each([true, false])('blocks a retry after a committed inbox append while admission evidence is unavailable (read succeeds: %s)', async (readSucceeds) => {
    const f = await runtime()
    const { session, agent } = await f.create()
    const originalRead = agent.session.readEvents.bind(agent.session)
    const releaseRead = Promise.withResolvers<void>()
    const read = vi.spyOn(agent.session, 'readEvents').mockImplementationOnce(async (...range) => {
      await releaseRead.promise
      if (!readSucceeds) throw new Error('synthetic admission evidence failure')
      return originalRead(...range)
    })
    const rejectNotification = f.ctx.on('internal/dispatch', (_mode, name) => {
      if (name === 'agent/inbox/inserted') throw new Error('synthetic postcommit dispatch failure')
    })
    try {
      expect(() => session.prompt('uncertain', 'One question')).toThrow()
      expect(agent.inbox.nextTurn).toHaveLength(1)
      expect(() => session.prompt('uncertain', 'One question')).toThrow(/admission.*confirmed/u)
      expect(read).toHaveBeenCalledOnce()
    } finally {
      releaseRead.resolve()
      await rejectNotification()
    }

    if (readSucceeds) {
      await read.mock.results[0]?.value
      expect(session.prompt('uncertain', 'One question')).toEqual({ id: 'uncertain', duplicate: true })
    } else {
      await expect(read.mock.results[0]?.value).rejects.toThrow('synthetic admission evidence failure')
      expect(() => session.prompt('uncertain', 'One question')).toThrow(/admission.*confirmed/u)
    }
    expect(() => session.prompt('uncertain', 'Different question')).toThrow(/different content/u)
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(f.adapter.requests).toEqual([])
  })
})

const protocol = 'indus-orbit.owned-runtime.v1'
describe('owned browser narrow authenticated launcher', () => {
  it('authenticates all commands before touching the real session and preserves continuation receipts', async () => {
    const f = await runtime([textResponse('first'), textResponse('second')])
    const { session, agent } = await f.create()
    const launcher = new OwnedBrowserLauncher(session)
    const capability = launcher.capability()
    expect(Object.isFrozen(capability)).toBe(true)
    expect(capability).toMatchObject({ protocol, sessionId: f.policy.sessionId,
      userId: f.policy.userId, workspaceId: f.policy.workspaceId })
    const command = { protocol, type: 'prompt', id: 'first', text: 'first' }
    for (const [origin, authorization] of [[undefined, undefined], [capability.applicationOrigin, undefined],
      ['https://foreign.example', capability.authorization], [capability.applicationOrigin, 'Bearer invalid'],
      [capability.applicationOrigin, 'Bearer ' + 'x'.repeat(43)]]) {
      await expect(launcher.dispatch(origin, authorization, command)).rejects.toMatchObject({ code: 'approval_denied' })
    }
    expect(f.adapter.requests).toEqual([])
    const send = (body: unknown) => launcher.dispatch(capability.applicationOrigin, capability.authorization, body)
    expect((await send(command)).receipt).toEqual({ id: 'first', duplicate: false })
    expect((await send(command)).receipt).toEqual({ id: 'first', duplicate: true })
    await agent.whenIdle()
    expect((await send({ protocol, type: 'heartbeat' })).receipt).toBeNull()
    expect((await send({ protocol, type: 'status' })).status).toMatchObject({ state: 'live', activity: 'idle' })
    await send({ protocol, type: 'prompt', id: 'second', text: 'continue' })
    await agent.whenIdle()
    await send({ protocol, type: 'cancel' })
    expect(f.adapter.requests).toHaveLength(2)
    expect((await send({ protocol, type: 'disconnect' })).status).toMatchObject({ state: 'revoked', teardown: 'stopped', reason: 'disconnect' })
    expect((await send({ protocol, type: 'status' })).status.teardown).toBe('stopped')
    expect(() => launcher.capability()).toThrow()
    await expect(send({ protocol, type: 'prompt', id: 'late', text: 'late' })).rejects.toMatchObject({ code: 'session_ended' })
    expect(await launcher.close('logout')).toMatchObject({ reason: 'disconnect', teardown: 'stopped' })
  })

  it('does not expose generic RPC, approval, mode, model, identity or tool commands', async () => {
    const f = await runtime()
    const { session } = await f.create()
    const launcher = new OwnedBrowserLauncher(session), capability = launcher.capability()
    for (const body of [{ protocol, type: 'approve', callId: 'call' }, { protocol, type: 'mode', mode: 'run' },
      { protocol, type: 'tools/execute', name: 'run_command' }, { protocol, type: 'prompt', id: 'a', text: 'text', workspaceId: 'foreign' }])
      await expect(launcher.dispatch(capability.applicationOrigin, capability.authorization, body)).rejects.toMatchObject({ code: 'invalid_arguments' })
    expect(session.status().state).toBe('live')
    expect(f.adapter.requests).toEqual([])
    expect(await launcher.close('logout')).toMatchObject({ teardown: 'stopped', reason: 'logout' })
  })

  it('parses only bounded strict owned command JSON', () => {
    for (const type of ['heartbeat', 'status', 'cancel', 'disconnect'])
      expect(parseOwnedBrowserCommand({ protocol, type })).toEqual({ protocol, type })
    expect(Object.isFrozen(parseOwnedBrowserCommand({ protocol, type: 'prompt', id: 'id', text: 'text' }))).toBe(true)
    for (const value of [null, undefined, [], 1, 'text', {}, { protocol }, { protocol: 'inspection.v1', type: 'prompt' },
      { protocol, type: 'prompt' }, { protocol, type: 'prompt', id: 'id' },
      { protocol, type: 'prompt', id: 'id', unexpected: 'x' }, { protocol, type: 'prompt', text: 'text', unexpected: 'x' },
      { protocol, type: 'prompt', id: 1, text: 'text' }, { protocol, type: 'prompt', id: 'bad id', text: 'text' },
      { protocol, type: 'prompt', id: 'id', text: 1 }, { protocol, type: 'prompt', id: 'id', text: '' },
      { protocol, type: 'prompt', id: 'id', text: 'x'.repeat(65537) }, { protocol, type: 'status', method: 'tools/execute' },
      { protocol, type: 'unknown' }, { protocol, type: 'prompt', id: 'id', text: 'text', extra: true }])
      expect(() => parseOwnedBrowserCommand(value)).toThrow()
  })
})

describe('owned native command carrier', () => {
  it('retires the listener after native logout without a browser disconnect', async () => {
    const f = await runtime()
    const { session } = await f.create()
    const launcher = new OwnedBrowserLauncher(session)
    const carrier = await listenOwnedBrowserCommands(launcher)
    onTestFinished(() => carrier.close('owner_disposed'))
    const endpoint = new URL('/owned-runtime/v1/command', carrier.origin)
    const launcherCapability = launcher.capability()
    const send = () => fetch(endpoint, { method: 'POST', headers: {
      Origin: f.policy.applicationOrigin, Authorization: launcherCapability.authorization,
      'Content-Type': 'application/json',
    }, body: JSON.stringify({ protocol, type: 'status' }) })
    expect((await send()).status).toBe(200)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(await session.close('logout')).toMatchObject({ teardown: 'stopped', reason: 'logout' })
      await vi.advanceTimersByTimeAsync(30_000)
    } finally {
      vi.useRealTimers()
    }

    await expect(send()).rejects.toThrow()
    expect(f.lease.close).toHaveBeenCalledOnce()
  })

  it('serves the exact approved origin, admits a stable prompt once and reports native teardown', async () => {
    const f = await runtime()
    const { session, agent } = await f.create()
    const launcher = new OwnedBrowserLauncher(session)
    const carrier = await listenOwnedBrowserCommands(launcher)
    onTestFinished(() => carrier.close('owner_disposed'))
    const endpoint = new URL('/owned-runtime/v1/command', carrier.origin)
    const { binding, capability } = launcher.handoff()
    expect(binding).toMatchObject({ policyDigest: session.status().policyDigest, mode: 'observe',
      sessionId: f.policy.sessionId, canonicalRoot: f.root, expiresInMs: expect.any(Number) })
    expect(binding.expiresInMs).toBeGreaterThan(0)
    expect(binding.expiresInMs).toBeLessThanOrEqual(f.policy.lifetimeMs)
    expect(binding).not.toHaveProperty('lifetimeMs')
    const headers = { Origin: f.policy.applicationOrigin, Authorization: capability.authorization,
      'Content-Type': 'application/json' }
    const send = (body: object, extra: Record<string, string> = {}, url = endpoint) =>
      fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ protocol: session.policy.protocol, ...body }) })

    const preflightHeaders = { Origin: f.policy.applicationOrigin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type' }
    const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: preflightHeaders })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe(f.policy.applicationOrigin)
    expect(preflight.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type')
    const wrongOrigin = await fetch(endpoint, { method: 'OPTIONS', headers: { ...preflightHeaders, Origin: 'https://example.invalid' } })
    expect(wrongOrigin.status).toBe(403)
    expect(wrongOrigin.headers.has('access-control-allow-origin')).toBe(false)

    expect((await send({ type: 'status' }, { Authorization: `Bearer ${'a'.repeat(43)}` })).status).toBe(401)
    expect((await send({ type: 'status' }, { Cookie: 'session=synthetic' })).status).toBe(403)
    expect((await send({ type: 'status' }, {}, new URL('?debug=1', endpoint))).status).toBe(404)
    expect((await send({ type: 'status', workspaceId: 'other' })).status).toBe(400)
    expect((await send({ type: 'prompt', id: 'too-big', text: '\0'.repeat(70 * 1024) })).status).toBe(413)
    expect(f.adapter.requests).toHaveLength(0)

    const command = { type: 'prompt', id: 'browser-prompt', text: 'Question' }
    expect(await (await send(command)).json()).toMatchObject({ receipt: { id: command.id, duplicate: false } })
    expect(await (await send(command)).json()).toMatchObject({ receipt: { id: command.id, duplicate: true } })
    await agent.whenIdle()
    expect(f.adapter.requests).toHaveLength(1)
    expect(await (await send({ type: 'disconnect' })).json()).toMatchObject({ receipt: null,
      status: { state: 'revoked', teardown: 'stopped', reason: 'disconnect' } })
    expect((await send({ type: 'heartbeat' })).status).toBe(409)
    expect(await (await send({ type: 'status' })).json()).toMatchObject({ status: { teardown: 'stopped' } })
    const closed = carrier.close('owner_disposed')
    expect(carrier.close('logout')).toBe(closed)
    await closed
    await expect(send({ type: 'status' })).rejects.toThrow()
    expect(f.lease.close).toHaveBeenCalledOnce()
  })
})
