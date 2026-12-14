import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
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
import { OwnedBrowserPolicy, type BrowserExecutionMode, type BrowserSessionPolicy, type BrowserToolInvocation } from '../src/indus-browser-policy.ts'

function binding(mode: BrowserExecutionMode): BrowserSessionPolicy {
  return { protocol: 'indus-orbit.owned-runtime.v1', engine: 'io-h', engineVersion: '0.2.2-alpha.3', instanceId: 'instance-1',
    sessionId: 'session-1', userId: 'member-1', workspaceId: 'workspace-1', applicationOrigin: 'https://indusorbit.com',
    canonicalRoot: '/synthetic/selected-root', mode, lifetimeMs: 15 * 60_000 }
}

function authority(mode: BrowserExecutionMode, clocks = { monotonicNow: () => 0, wallNow: () => 1000 }) {
  const policy = new OwnedBrowserPolicy(binding(mode), [
    { name: 'read_file', effect: 'read' }, { name: 'plan_task', effect: 'plan' }, { name: 'write_file', effect: 'write' },
    { name: 'run_command', effect: 'shell' }, { name: 'fetch_url', effect: 'network' },
  ], clocks)
  onTestFinished(() =>{  policy.revoke() })
  return policy
}

function invocation(agent: object, name: string, args: unknown = {}): BrowserToolInvocation {
  return { agent, callId: 'call-1', name, arguments: args, signal: new AbortController().signal }
}

async function engine(mode: BrowserExecutionMode, tools: { name: string; args: object }[]) {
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
  const adapter = new MockAdapter([...tools.flatMap((tool, index) => [toolCallResponse(`call-${index}`, tool.name, tool.args)]), textResponse('done')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const policy = authority(mode)
  ctx.tools.guard(policy.guard)
  const agent = await ctx.agentLoop.create(SessionId('owned-browser'), { provider: 'mock', model: 'mock' })
  policy.bindRoot(agent)
  return { ctx, agent, policy }
}

describe('owned I/O H final tool authority', () => {
  it.each(['observe', 'plan'] as const)('%s denies an actual native-loop write despite a permissive pre-hook', async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'io-owned-policy-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const target = join(root, 'must-not-exist')
    const { ctx, agent } = await engine(mode, [{ name: 'write_file', args: { path: target } }])
    ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'test write', parameters: {},
      async execute() { await writeFile(target, 'forbidden'); return [{ type: 'text', text: 'wrote' }] } }))
    ctx.on('tools/pre-execute', () => Promise.resolve({ kind: 'allow' }))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'try write' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result' && event.data.message.isError)).toBe(true)
  })

  it.each(['build', 'run'] as const)('%s consumes an exact approval once at the real native dispatch seam', async (mode) => {
    const { ctx, agent, policy } = await engine(mode, [])
    let effects = 0
    ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'test write', parameters: {},
      async execute() { effects++; return [{ type: 'text', text: 'wrote' }] } }))
    const call = invocation(agent, 'write_file', { path: 'inside.txt', content: 'approved' })
    policy.approveOnce(call)
    const run = (args: unknown = call.arguments) => executeToolFixture(ctx, {
      ...call, callId: ToolCallId(call.callId), agent, arguments: args,
    })
    expect((await run({ content: 'changed', path: 'inside.txt' })).isError).toBe(true)
    expect((await run()).isError).toBe(false)
    expect((await run()).isError).toBe(true)
    expect(effects).toBe(1)
  })

  it('pins identity and immutable mode, rejects unknown tools, and cannot approve a wider child', () => {
    const input = binding('build')
    const policy = new OwnedBrowserPolicy(input, [{ name: 'read_file', effect: 'read' }, { name: 'run_command', effect: 'shell' }])
    onTestFinished(() =>{  policy.revoke() })
    const root = { id: 'same-id' }, impostor = { id: 'same-id' }, child = {}
    policy.bindRoot(root)
    expect(Object.isFrozen(policy.policy)).toBe(true)
    expect(policy.policyDigest).toMatch(/^[a-f0-9]{64}$/u)
    expect(() =>{  policy.bindRoot(impostor) }).toThrow()
    expect(policy.guard(invocation(impostor, 'read_file'))).toBeDefined()
    expect(policy.guard(invocation(root, 'read.execute'))).toBeDefined()
    expect(() =>{  policy.approveOnce(invocation(root, 'run_command')) }).toThrow()
    expect(() =>{  policy.bindChild(child, root, 'run') }).toThrow()
    policy.bindChild(child, root, 'observe')
    expect(policy.guard(invocation(child, 'read_file'))).toBeUndefined()
    expect(policy.guard(invocation(child, 'run_command'))).toBeDefined()
  })

  it('binds approval to native Agent identity, call ID, tool and exact lossless JSON arguments', () => {
    const policy = authority('run')
    const root = {}, child = {}
    policy.bindRoot(root)
    policy.bindChild(child, root, 'run')
    const original = invocation(root, 'run_command', { command: 'echo reviewed', env: { SAFE: '1' } })
    policy.approveOnce(original)
    expect(policy.guard({ ...original, callId: 'different' })).toBeDefined()
    expect(policy.guard({ ...original, agent: child })).toBeDefined()
    expect(policy.guard({ ...original, name: 'fetch_url' })).toBeDefined()
    expect(policy.guard({ ...original, arguments: { command: 'echo changed', env: { SAFE: '1' } } })).toBeDefined()
    expect(policy.guard({ ...original, arguments: { env: { SAFE: '1' }, command: 'echo reviewed' } })).toBeUndefined()
    expect(policy.guard(original)).toBeDefined()
    expect(() =>{  policy.approveOnce({ ...original, arguments: { value: undefined } }) }).toThrow()
  })

  it('rejects network approval and dispatch even for a pinned Run tool and a permissive hook', async () => {
    const { ctx, agent, policy } = await engine('run', [])
    const execute = vi.fn(() => Promise.resolve([{ type: 'text' as const, text: 'synthetic network result' }]))
    ctx.tools.register(defineContentToolFixture({ name: 'fetch_url', description: 'synthetic network tool', parameters: {}, execute }))
    ctx.on('tools/pre-execute', () => Promise.resolve({ kind: 'allow' }))
    const call = invocation(agent, 'fetch_url')
    expect(() => policy.approveOnce(call)).toThrow()
    expect((await executeToolFixture(ctx, { ...call, agent, callId: ToolCallId(call.callId) })).isError).toBe(true)
    expect(execute).not.toHaveBeenCalled()
  })

  it('heartbeats never extend the lease; sleep, clock rollback and disconnect close authority', () => {
    let mono = 0, wall = 1000
    const clock = { monotonicNow: () => mono, wallNow: () => wall }
    const policy = authority('run', clock), root = {}
    policy.bindRoot(root)
    policy.approveOnce(invocation(root, 'write_file'))
    wall += 5000
    expect(policy.guard(invocation(root, 'read_file'))).toBeDefined()
    expect(policy.signal.aborted).toBe(true)
    const rollback = authority('observe', clock)
    wall--
    expect(() =>{  rollback.heartbeat() }).toThrow()
    const lease = authority('observe', clock)
    lease.bindRoot(root)
    for (let i = 0; i < 224; i++) { mono += 4000; wall += 4000; lease.heartbeat() }
    mono += 4000; wall += 4000
    expect(() =>{  lease.heartbeat() }).toThrow()
    expect(lease.signal.aborted).toBe(true)
  })

  it('revocation wins while a real native pre-execute gate is waiting', async () => {
    const { ctx, agent, policy } = await engine('run', [])
    let effects = 0
    ctx.tools.register(defineContentToolFixture({ name: 'write_file', description: 'test write', parameters: {},
      async execute() { effects++; return [{ type: 'text', text: 'wrote' }] } }))
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    ctx.on('tools/pre-execute', async () => { await waiting; return { kind: 'allow' } })
    const call = invocation(agent, 'write_file')
    policy.approveOnce(call)
    const result = executeToolFixture(ctx, { ...call, agent, callId: ToolCallId(call.callId) })
    policy.revoke()
    release()
    expect((await result).isError).toBe(true)
    expect(effects).toBe(0)
  })
})


describe('owned browser policy rejection and timer boundaries', () => {
  it('rejects malformed identity, mode, roots, origins and excessive lifetimes at construction', () => {
    for (const value of [null, undefined, [], 'invalid']) {
      expect(() => new OwnedBrowserPolicy(value, [])).toThrow()
    }
    for (const patch of [{ protocol: 'inspection' }, { engine: 'opencode' }, { mode: 'unknown' },
      { lifetimeMs: '1000' }, { lifetimeMs: 0 }, { lifetimeMs: 900001 }, { lifetimeMs: 1.5 }, { instanceId: '' },
      { userId: 'has spaces' }, { instanceId: null }, { applicationOrigin: null }, { canonicalRoot: null }, { applicationOrigin: 'http://indusorbit.com' },
      { applicationOrigin: 'https://indusorbit.com/path' }, { applicationOrigin: 'invalid' },
      { canonicalRoot: 'relative' }, { canonicalRoot: '/root/../other' },
      { canonicalRoot: '/root/./child' }, { canonicalRoot: '/root/\0file' },
      { canonicalRoot: '/' + 'x'.repeat(4097) }]) {
      expect(() => new OwnedBrowserPolicy({ ...binding('run'), ...patch }, [])).toThrow()
    }
    expect(() => new OwnedBrowserPolicy(binding('run'), Array.from({ length: 129 }, (_, i) => ({ name: `tool${i}`, effect: 'read' })))).toThrow()
    expect(() => new OwnedBrowserPolicy(binding('run'), [{ name: 'tool', effect: 'read' }, { name: 'tool', effect: 'write' }])).toThrow()
    expect(() => new OwnedBrowserPolicy(binding('run'), [{ name: 'bad/name', effect: 'read' }])).toThrow()
    expect(() => new OwnedBrowserPolicy(binding('run'), [{ name: 'tool', effect: 'unknown' } as never])).toThrow()
  })

  it('denies foreign/aborted calls, malformed IDs and approval of nonsensitive tools', () => {
    const policy = authority('run'), root = {}, child = {}
    policy.bindRoot(root)
    expect(policy.guard({ callId: 'call-1', name: 'read_file', arguments: {}, signal: new AbortController().signal })).toBeDefined()
    expect(policy.guard({ ...invocation(root, 'read_file'), signal: AbortSignal.abort() })).toBeDefined()
    expect(policy.guard({ ...invocation(root, 'read_file'), callId: '' })).toBeDefined()
    expect(policy.guard({ ...invocation(root, 'read_file'), callId: 'x'.repeat(161) })).toBeDefined()
    expect(() =>{  policy.approveOnce(invocation(root, 'read_file')) }).toThrow()
    expect(() =>{  policy.approveOnce(invocation(root, 'plan_task')) }).toThrow()
    expect(() =>{  policy.bindChild(child, {}, 'run') }).toThrow()
    policy.bindChild(child, root, 'observe')
    expect(() =>{  policy.bindChild(child, root, 'observe') }).toThrow()
    expect(() =>{  policy.bindChild({}, root, 'invalid' as never) }).toThrow()
  })

  it('canonicalizes only bounded lossless JSON and does not collide sparse or hidden values', () => {
    const policy = authority('run'), root = {}
    policy.bindRoot(root)
    const call = invocation(root, 'write_file')
    for (const args of [undefined, NaN, Infinity, -0, new Date(), [undefined], Array(1), Array(65537),
      Object.defineProperty({}, 'hidden', { value: 1 }),
      Object.defineProperty({}, 'value', { get: () => 1, enumerable: true }),
      { [Symbol('hidden')]: 1 }, new Proxy({}, { ownKeys: () => ['phantom'] }), { content: 'x'.repeat(65536) }]) {
      expect(() =>{  policy.approveOnce({ ...call, arguments: args }) }).toThrow()
    }
    let nested: unknown = 1
    for (let i = 0; i < 22; i++) nested = { nested }
    expect(() =>{  policy.approveOnce({ ...call, arguments: nested }) }).toThrow()
    policy.approveOnce({ ...call, arguments: [null, true, 3, ['x']] })
    expect(policy.guard({ ...call, arguments: [null, true, 3, ['x']] })).toBeUndefined()
    for (let i = 0; i < 128; i++) policy.approveOnce({ ...call, callId: `bounded-${i}` })
    expect(() =>{  policy.approveOnce({ ...call, callId: 'overflow' }) }).toThrow()
  })

  it('expires approvals independently of a maintained heartbeat', () => {
    let mono = 0, wall = 1000
    const policy = authority('run', { monotonicNow: () => mono, wallNow: () => wall }), root = {}
    policy.bindRoot(root)
    const call = invocation(root, 'write_file')
    policy.approveOnce(call)
    for (let i = 0; i < 16; i++) { mono += 4000; wall += 4000; policy.heartbeat() }
    expect(policy.guard(call)).toBeDefined()
    expect(policy.signal.aborted).toBe(false)
  })

  it('revokes on invalid clocks and from the asynchronous disconnect watchdog', async () => {
    for (const clocks of [
      { monotonicNow: () => NaN, wallNow: () => 1000 },
      { monotonicNow: () => -1, wallNow: () => 1000 },
      { monotonicNow: () => 0, wallNow: () => 1000.5 },
      { monotonicNow: () => 0, wallNow: () => -1 },
    ]) {
      const policy = authority('run', clocks)
      expect(policy.signal.aborted).toBe(true)
      expect(() =>{  policy.bindRoot({}) }).toThrow()
    }
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    let mono = 0, wall = 1000
    const policy = authority('run', { monotonicNow: () => mono, wallNow: () => wall })
    mono = 5000; wall = 6000
    await vi.advanceTimersByTimeAsync(250)
    expect(policy.signal.aborted).toBe(true)
    policy.revoke()
  })
})
