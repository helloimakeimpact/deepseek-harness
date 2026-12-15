/** Local engineering rehearsal only. No daemon access from browser, renderer or guest. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { receiveOwnedGuestSnapshot, type OwnedBrowserGuest } from './indus-browser-guest.ts'
import { parseBrowserSessionPolicy, permitsBrowserEffect, type BrowserSessionPolicy } from './indus-browser-policy.ts'
import { validateOwnedBrowserPath } from './indus-browser-snapshot.ts'

/** Local ARM64 image identity, never looked up by a mutable tag or pulled automatically. */
export const localGuestImage = 'f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7'
const executable = '/Applications/Docker.app/Contents/Resources/bin/docker'
const refused = () => new Error('Local isolated guest unavailable')

/** Use only the local Desktop socket, empty configuration (including proxy settings)
 * and fixed Docker executable. Never interpolate workspace content into host commands. */
function docker(config: string, args: string[], signal: AbortSignal, input?: Uint8Array): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--config', config, '--host', 'unix://' + join(homedir(), '.docker/run/docker.sock'), ...args], {
      env: { PATH: '/usr/bin:/bin', HOME: config }, stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL',
    })
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    child.on('error', () => { failed = true })
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) { failed = true; child.kill('SIGKILL') }
      else chunks.push(chunk)
    })
    child.stdin.on('error', () => { failed = true })
    child.stdin.end(input)
    child.once('close', (code) => {
      if (code !== 0 || failed || signal.aborted) reject(refused())
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

/** Start a dedicated local guest. The caller must join close, including on startup failure.
 * @param approved - local, authenticated permission. Never use raw browser input.
 * @param manifestSha256 - previously approved snapshot digest.
 * @param lifetime - local supervisor shutdown.
 * @returns A private guest with no shared host filesystem or external network.
 */
export async function createLocalBrowserGuest(approved: BrowserSessionPolicy, manifestSha256: string,
  lifetime: AbortSignal): Promise<OwnedBrowserGuest> {
  const policy = parseBrowserSessionPolicy(approved)
  lifetime.throwIfAborted()
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || policy.applicationOrigin !== 'https://indusorbit.com'
    || !/^[0-9a-f]{64}$/u.test(manifestSha256)) throw refused()
  const config = await mkdtemp(join(tmpdir(), 'io-guest-'))
  const label = 'io.h.rehearsal=' + randomUUID()
  const input = new PassThrough()
  const stop = new AbortController()
  const signal = AbortSignal.any([lifetime, stop.signal])
  const pending = new Set<Promise<string>>()
  let closing: Promise<void> | undefined
  let imported = false
  let ready = false
  let busy = false
  let ran = false
  let id = ''
  function run(args: string[], caller: AbortSignal, bytes?: Uint8Array) {
    const job = docker(config, args, AbortSignal.any([signal, caller, AbortSignal.timeout(15_000)]), bytes)
    pending.add(job)
    return job.finally(() => pending.delete(job))
  }
  function exec(args: string[], caller: AbortSignal, bytes?: Uint8Array) {
    return run(['exec', '-i', '-w', '/workspace', id, ...args], caller, bytes)
  }
  function close() {
    return closing ??= Promise.resolve().then(async () => {
      signal.removeEventListener('abort', retire)
      stop.abort()
      input.destroy()
      await Promise.allSettled([...pending])
      const inspect = () => docker(config, ['ps', '-aq', '--no-trunc', '--filter', 'label=' + label], AbortSignal.timeout(5000))
      try {
        const owned = (await inspect()).trim()
        if (owned) {
          if (!/^[a-f0-9]{64}$/u.test(owned) || (id && id !== owned)) throw refused()
          await docker(config, ['rm', '--force', owned], AbortSignal.timeout(10_000))
        }
        if ((await inspect()).trim()) throw refused()
      } finally {
        await rm(config, { recursive: true, force: true })
      }
    })
  }
  function retire() { void close().catch(() => { console.error('Local guest teardown unconfirmed') }) }
  try {
    // Create before start. A failed or ambiguous create cannot run any workload.
    const image = 'sha256:' + localGuestImage
    id = (await run(['create', '--pull=never', '--label', label, '--network=none', '--read-only',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534', '--pids-limit=32',
      '--memory=256m', '--memory-swap=256m', '--cpus=0.5', '--log-driver=none', '--no-healthcheck',
      '--tmpfs=/workspace:rw,nosuid,nodev,noexec,size=160m,mode=0700,uid=65534,gid=65534',
      '--entrypoint=/bin/sleep', image, String(Math.ceil(policy.lifetimeMs / 1000))], signal)).trim()
    if (!/^[a-f0-9]{64}$/u.test(id)) throw refused()
    const verified = await run(['inspect', '--format', '{{.Image}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{len .Mounts}}', id], signal)
    if (verified.trim() !== image + ' none true 0') throw refused()
    await run(['start', id], signal)
    signal.throwIfAborted()
    signal.addEventListener('abort', retire, { once: true })
  } catch (error) {
    await close()
    throw error
  }
  return {
    signal, policy, input, imageSha256: localGuestImage, close,
    async imported(caller) {
      if (imported) throw refused()
      imported = true
      const active = AbortSignal.any([signal, caller])
      const { receipt, snapshot } = await receiveOwnedGuestSnapshot(input, tmpdir(),
        { sessionId: policy.sessionId, manifestSha256 }, active)
      try {
        for (const file of snapshot.files) {
          const data = await readFile(join(snapshot.directory, file.path), { signal: active })
          const result = await exec(['/bin/sh', '-ec', 'mkdir -p -- "$(dirname -- "$1")"; cat > "$1"; sha256sum < "$1"',
            'import', './' + file.path], active, data)
          if (result.split(' ')[0] !== file.sha256) throw refused()
        }
        ready = true
        return receipt
      } finally { await snapshot.close() }
    },
    async execute(action, caller) {
      signal.throwIfAborted()
      caller.throwIfAborted()
      if (busy || !ready || ran) throw refused()
      busy = true
      try {
        // One exact shell approval per guest. Never walk a workspace mutated by arbitrary guest code.
        if (action.name === 'run_command' && permitsBrowserEffect(policy.mode, 'shell')) {
          ran = true
          const output = await exec(['/usr/bin/timeout', '-k', '1', '10', '/bin/sh', '-c', action.command], caller)
          await run(['kill', id], caller)
          return output
        }
        if (action.name === 'plan_task' && permitsBrowserEffect(policy.mode, 'plan')) return action.plan
        if (action.name === 'read_file') {
          validateOwnedBrowserPath(action.path)
          return await exec(['/bin/cat', '--', './' + action.path], caller)
        }
        if (action.name === 'write_file' && permitsBrowserEffect(policy.mode, 'write')) {
          validateOwnedBrowserPath(action.path)
          await exec(['/bin/sh', '-ec', 'mkdir -p -- "$(dirname -- "$1")"; cat > "$1"', 'write', './' + action.path],
            caller, Buffer.from(action.content))
          return 'Staged in guest for review'
        }
        throw refused()
      } catch (error) {
        // Interrupting docker exec alone could leave a descendant. Revoke the entire guest.
        await close()
        throw error
      } finally { busy = false }
    },
  }
}
