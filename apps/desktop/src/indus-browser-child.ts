/** Main-process supervisor for one private Node worker and its pinned model broker. */
import { spawn, type Serializable } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { z } from 'zod'
import type { OwnedIndusModelBroker } from './indus-owned-model.ts'
import { desktopNodeEnvironment } from './node-environment.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const identity = {
  protocol: z.literal('indus-orbit.owned-runtime.v1'), applicationOrigin: z.literal('https://indusorbit.com'),
  sessionId: z.string(), userId: z.string(), workspaceId: z.string(),
}
const binding = z.strictObject({ ...identity, engine: z.literal('io-h'), engineVersion: z.string(), instanceId: z.string(),
  canonicalRoot: z.string(), mode: z.enum(['observe', 'plan', 'build', 'run']), policyDigest: digest, expiresInMs: z.int().positive() })
const handoff = z.strictObject({
  runtimeOrigin: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u),
  binding,
  capability: z.strictObject({ ...identity, authorization: z.string().regex(/^Bearer [a-zA-Z0-9_-]{43}$/u) }),
})
const manifest = z.strictObject({
  files: z.array(z.strictObject({ path: z.string(), bytes: z.int().min(0).max(16 * 1024 * 1024), sha256: digest })).min(1).max(2048),
  totalBytes: z.int().min(0).max(128 * 1024 * 1024), manifestSha256: digest,
})
const replies = z.discriminatedUnion('type', [
  manifest.extend({ type: z.literal('manifest') }),
  z.strictObject({ type: z.literal('ready'), handoff }),
  z.strictObject({ type: z.literal('approval'), id: z.uuid(), digest, tool: z.enum(['write_file', 'run_command']), arguments: z.unknown() }),
  z.strictObject({ type: z.literal('result'), tool: z.enum(['read_file', 'plan_task', 'write_file', 'run_command', 'assistant']),
    arguments: z.record(z.string(), z.string()), output: z.string().max(65536) }),
  z.strictObject({ type: z.literal('closeBroker') }),
  z.strictObject({ type: z.literal('stopped'), ok: z.boolean(), reason: z.string().regex(/^[a-z_]{1,64}$/u) }),
])
type Policy = Omit<z.infer<typeof binding>, 'policyDigest' | 'expiresInMs'> & { lifetimeMs: number }
type Manifest = Omit<z.infer<typeof manifest>, 'files'> & { files: readonly z.infer<typeof manifest>['files'][number][] }
type Terminal = { ok: boolean; reason: string }
type Input = {
  node: string
  entry: string
  helperExecutable: string
  policy: Policy
  paths: readonly string[]
  signal: AbortSignal
  approve(tool: string, args: unknown): Promise<boolean>
  result(tool: string, args: unknown, output: string): void
}
const unavailable = () => new Error('Private browser worker unavailable')

function matches(issued: z.infer<typeof handoff>, policy: Policy) {
  const { lifetimeMs, ...expected } = policy
  const { binding, capability, runtimeOrigin } = issued
  return new URL(runtimeOrigin).origin === runtimeOrigin && binding.expiresInMs <= lifetimeMs
    && Object.entries(expected).every(([key, value]) => binding[key as keyof typeof expected] === value)
    && capability.sessionId === policy.sessionId && capability.userId === policy.userId && capability.workspaceId === policy.workspaceId
}

function verifySelection(message: Manifest, paths: string[]) {
  const { files, totalBytes, manifestSha256 } = message
  const encoded = JSON.stringify({ protocol: 'indus-orbit.workspace-snapshot.v1', files, totalBytes })
  if (paths.length !== files.length || files.some((file, index) => file.path !== paths[index])
    || files.reduce((total, file) => total + file.bytes, 0) !== totalBytes
    || createHash('sha256').update(encoded).digest('hex') !== manifestSha256) throw unavailable()
  return Object.freeze({ files: Object.freeze(files.map(file => Object.freeze(file))), totalBytes, manifestSha256 })
}

/** Start read-only staging. Only launch after confirming the returned manifest and verifying the browser.
 * @param input - Trusted executable paths, approved native selection, owner lifetime and private UI.
 * @returns Staging, one-use launch, owner shutdown and completion after process exit and broker cleanup.
 */
export function startBrowserChild(input: Input) {
  input.signal.throwIfAborted()
  const policy = Object.freeze({ ...input.policy })
  const paths = [...input.paths].sort()
  const child = spawn(input.node, [input.entry], {
    cwd: '/', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: desktopNodeEnvironment(input.node, undefined, { PATH: '/usr/bin:/bin', HOME: homedir(), TMPDIR: tmpdir() }),
  })
  const selected = Promise.withResolvers<Manifest>()
  const done = Promise.withResolvers<Terminal>()
  const lifetime = new AbortController()
  const { signal } = lifetime
  let ready: PromiseWithResolvers<z.infer<typeof handoff>> | undefined
  let manifestSha256: string | undefined
  let broker: OwnedIndusModelBroker | undefined
  let releasing: Promise<boolean> | undefined
  let caller: AbortSignal | undefined
  let issued = false
  let stopping = false
  let failure: string | undefined
  let report: Terminal | undefined
  let timer = setTimeout(() => { fail('worker_timeout') }, 250_000)
  let kill: NodeJS.Timeout | undefined

  function send(message: Serializable) {
    if (!child.connected) { fail('worker_disconnected'); return }
    try { child.send(message, (error) => { if (error) fail('worker_disconnected') }) }
    catch (_ipcError) { fail('worker_disconnected') }
  }

  function release() {
    const owned = broker
    if (!owned) return Promise.resolve(true)
    owned.signal.removeEventListener('abort', stop)
    return releasing ??= Promise.resolve().then(() => owned.close()).then(() => true, () => false)
  }

  function revoke() {
    clearTimeout(timer)
    lifetime.abort()
    selected.reject(unavailable())
    ready?.reject(unavailable())
    void release()
  }

  function stop() {
    if (stopping) return
    stopping = true
    revoke()
    kill = setTimeout(() => {
      failure = 'cleanup_failed'
      child.kill('SIGKILL')
    }, 40_000)
    if (!report && child.connected) send({ type: 'stop' })
  }

  function fail(reason: string) {
    failure ??= reason
    stop()
  }

  async function close() {
    stop()
    if (!(await done.promise).ok) throw unavailable()
  }

  async function launch(owned: OwnedIndusModelBroker, active: AbortSignal) {
    if (!manifestSha256 || broker || signal.aborted || active.aborted || owned.signal.aborted
      || owned.connection.owner.userId !== policy.userId || owned.connection.owner.workspaceId !== policy.workspaceId) throw unavailable()
    broker = owned
    caller = active
    caller.addEventListener('abort', stop, { once: true })
    broker.signal.addEventListener('abort', stop, { once: true })
    clearTimeout(timer)
    timer = setTimeout(() => { fail('startup_timeout') }, 35_000)
    ready = Promise.withResolvers<z.infer<typeof handoff>>()
    send({ type: 'launch', connection: broker.connection, manifestSha256 })
    const result = await ready.promise
    signal.throwIfAborted()
    return {
      signal, close,
      handoff() {
        if (issued || signal.aborted) throw unavailable()
        issued = true
        return result
      },
    }
  }

  function handle(value: unknown) {
    const message = replies.parse(value)
    if (report) throw unavailable()
    if (message.type === 'stopped') {
      report = { ok: message.ok, reason: message.reason }
      stop()
      return
    }
    if (message.type === 'closeBroker') {
      if (!broker) throw unavailable()
      void release().then((ok) => { send({ type: 'brokerClosed', ok }) })
      return
    }
    if (signal.aborted) return
    switch (message.type) {
      case 'manifest': {
        if (manifestSha256) throw unavailable()
        const verified = verifySelection(message, paths)
        manifestSha256 = verified.manifestSha256
        selected.resolve(verified)
        return
      }
      case 'ready':
        if (!ready || !matches(message.handoff, policy)) throw unavailable()
        clearTimeout(timer)
        timer = setTimeout(() => { fail('worker_timeout') }, policy.lifetimeMs + 75_000)
        ready.resolve(message.handoff)
        ready = undefined
        return
      case 'approval': {
        if (!issued || releasing) throw unavailable()
        const { id, digest, tool } = message
        void Promise.resolve().then(() => input.approve(tool, message.arguments)).catch(() => false).then((approved) => {
          if (!signal.aborted && !releasing) send({ type: 'decision', id, digest, approved: approved === true })
        })
        return
      }
      case 'result':
        if (!issued || releasing) throw unavailable()
        input.result(message.tool, message.arguments, message.output)
    }
  }

  child.on('message', (value) => {
    try { handle(value) } catch (_invalidReply) { fail('invalid_reply') }
  })
  child.on('error', () => { fail('worker_error') })
  child.once('disconnect', () => { if (!report) fail('worker_disconnected') })
  child.once('close', (code) => {
    stopping = true
    clearTimeout(kill)
    input.signal.removeEventListener('abort', stop)
    caller?.removeEventListener('abort', stop)
    revoke()
    void release().then((ok) => {
      if (!ok) done.resolve({ ok: false, reason: 'cleanup_failed' })
      else if (failure) done.resolve({ ok: false, reason: failure })
      else if (report && (!report.ok || code === 0)) done.resolve(report)
      else done.resolve({ ok: false, reason: 'worker_exit' })
    })
  })
  input.signal.addEventListener('abort', stop, { once: true })
  send({ type: 'start', policy, paths, helperExecutable: input.helperExecutable })
  return { manifest: selected.promise, launch, close, done: done.promise }
}
