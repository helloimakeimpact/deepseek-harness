/** Executes the compiled private helper under the host's real macOS kernel. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { OwnedBrowserFiles, ownedBrowserFileSandboxProfile } from '../src/indus-browser-files.ts'
import type { OwnedBrowserFileOptions } from '../src/indus-browser-files.ts'
import { stageOwnedBrowserSnapshot } from '../src/indus-browser-snapshot.ts'
import type { BrowserExecutionMode } from '../src/indus-browser-policy.ts'

const nativeSource = fileURLToPath(new URL('../native/indus-browser-files.c', import.meta.url))
const probeSource = fileURLToPath(new URL('./fixtures/indus-browser-seatbelt-probe.c', import.meta.url))
const noAbort = new AbortController().signal

describe.runIf(process.platform === 'darwin')('owned macOS file helpers', () => {
  let binaries: string
  let helper: string
  let probe: string
  beforeAll(async () => {
    binaries = await realpath(await mkdtemp(join(tmpdir(), 'indus-owned-file-binaries-')))
    helper = join(binaries, 'file-helper')
    probe = join(binaries, 'file-probe')
    for (const [source, target] of [[nativeSource, helper], [probeSource, probe]] as const)
      execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', target], { timeout: 30_000 })
  }, 65_000)
  afterAll(async () => { await rm(binaries, { recursive: true, force: true }) })

  async function fixture(mode: BrowserExecutionMode = 'build', options: Partial<OwnedBrowserFileOptions> = {}) {
    const world = await realpath(await mkdtemp(join(tmpdir(), 'indus-owned-file-world-')))
    onTestFinished(() => rm(world, { recursive: true, force: true }))
    const root = join(world, 'approved "folder"'), outside = join(world, 'outside')
    await mkdir(join(root, 'nested'), { recursive: true })
    await mkdir(outside)
    await writeFile(join(root, 'nested', 'inside'), 'selected data')
    await writeFile(join(outside, 'secret'), 'synthetic outside data')
    const config: OwnedBrowserFileOptions = { helperExecutable: helper, maxFileBytes: 1024,
      maxConcurrentOperations: 2, operationTimeoutMs: 4000, ...options }
    const policy = { canonicalRoot: root, mode }
    const open = async (signal = noAbort, overrides: Partial<OwnedBrowserFileOptions> = {}) => {
      const access = await OwnedBrowserFiles.open(policy, { ...config, ...overrides }, signal)
      onTestFinished(() => access.close())
      return access
    }
    return { root, outside, world, config, policy, open }
  }

  it.each(['observe', 'plan', 'build', 'run'] as const)('enforces the %s file effects in the real helper', async (mode) => {
    const f = await fixture(mode)
    vi.stubEnv('IO_OWNED_SYNTHETIC_PARENT_SECRET', 'do-not-inherit')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const access = await f.open()
    expect((await access.read('nested/inside')).toString()).toBe('selected data')
    const file = join(f.root, 'nested', 'created')
    const creation = access.create('nested/created', Buffer.from('selected write'))
    if (mode === 'observe' || mode === 'plan') {
      await expect(creation).rejects.toMatchObject({ code: 'access_denied', effect: 'none' })
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    } else {
      await creation
      expect(await readFile(file, 'utf8')).toBe('selected write')
      await expect(access.create('nested/created', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'already_exists', effect: 'none' })
      expect(await readFile(file, 'utf8')).toBe('selected write')
    }
  })

  it('the exact generated profile denies raw outside reads and writes at the kernel', async () => {
    const f = await fixture()
    const original = join(f.outside, 'secret'), target = join(f.outside, 'must-not-exist')
    const profile = ownedBrowserFileSandboxProfile(f.policy, probe)
    const options = { cwd: f.root, env: { PATH: '/usr/bin:/bin', LANG: 'C' }, encoding: 'utf8', timeout: 4000 } as const
    const read = ['raw-read', f.root, original]
    expect(spawnSync(probe, read, options).stdout).toBe('synthetic outside data')
    const denied = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '--', probe, ...read], options)
    expect(denied).toMatchObject({ status: 3, stdout: '' })
    const create = ['raw-create', f.root, target]
    expect(spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '--', probe, ...create], options)).toMatchObject({ status: 3, stdout: '' })
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(spawnSync(probe, create, options).status).toBe(0)
    expect(await readFile(target, 'utf8')).toBe('probe')
  })

  it('rejects path traversal, final and ancestor symlinks, hardlinks and special files', async () => {
    const f = await fixture()
    await symlink(join(f.outside, 'secret'), join(f.root, 'final-link'))
    await symlink(f.outside, join(f.root, 'ancestor-link'))
    await link(join(f.outside, 'secret'), join(f.root, 'hardlink'))
    execFileSync('/usr/bin/mkfifo', [join(f.root, 'fifo')])
    const access = await f.open()
    for (const path of ['final-link', 'ancestor-link/secret', 'hardlink', 'fifo', 'nested'])
      await expect(access.read(path)).rejects.toMatchObject({ code: 'access_denied', effect: 'none' })
    for (const path of ['', '../outside/secret', '/absolute', 'nested//inside', 'nested/./inside', 'null\0byte', 'x'.repeat(4097)])
      await expect(access.read(path)).rejects.toMatchObject({ code: 'invalid_request', effect: 'none' })
    await expect(access.create('ancestor-link/should-not-exist', Buffer.from('denied'))).rejects.toMatchObject({ code: 'access_denied', effect: 'none' })
    await expect(readFile(join(f.outside, 'should-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(f.outside, 'secret'), 'utf8')).toBe('synthetic outside data')
  })

  it('a replaced root cannot redirect a subsequent read or write', async () => {
    const f = await fixture()
    const access = await f.open()
    await rename(f.root, join(f.world, 'displaced'))
    await mkdir(f.root)
    await writeFile(join(f.root, 'replacement'), 'not the selected inode')
    await expect(access.read('replacement')).rejects.toMatchObject({ code: 'unavailable', effect: 'none' })
    await expect(access.create('must-not-exist', Buffer.from('denied'))).rejects.toMatchObject({ code: 'unavailable', effect: 'none' })
    await expect(readFile(join(f.root, 'must-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(f.root, 'replacement'), 'utf8')).toBe('not the selected inode')
  })

  it('rejects missing or redirected roots, untrusted helper locations and invalid limits', async () => {
    const f = await fixture()
    const redirected = join(f.world, 'redirected')
    await symlink(f.root, redirected)
    for (const canonicalRoot of ['/', redirected, join(f.world, 'missing'), join(f.root, 'nested', 'inside')])
      await expect(OwnedBrowserFiles.open({ ...f.policy, canonicalRoot }, f.config, noAbort)).rejects.toMatchObject({ code: 'invalid_root' })
    for (const helperExecutable of ['relative', join(f.world, 'missing'), join(f.root, 'nested', 'inside')])
      await expect(f.open(noAbort, { helperExecutable })).rejects.toMatchObject({ code: 'unavailable' })
    for (const limits of [
      { maxFileBytes: 0 }, { maxFileBytes: 17 * 1024 * 1024 }, { maxConcurrentOperations: 0 }, { operationTimeoutMs: 0 },
    ])
      await expect(f.open(noAbort, limits)).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(f.open(AbortSignal.abort())).rejects.toMatchObject({ code: 'cancelled', effect: 'none' })
  })

  it('bounds file bytes, never returns a partial oversized read and never starts oversized writes', async () => {
    const f = await fixture('build', { maxFileBytes: 32 })
    await writeFile(join(f.root, 'large'), Buffer.alloc(33, 'x'))
    const access = await f.open()
    await expect(access.read('large')).rejects.toMatchObject({ code: 'too_large', effect: 'none' })
    await expect(access.read('missing')).rejects.toMatchObject({ code: 'io_failed', effect: 'none' })
    await expect(access.create('oversized', Buffer.alloc(33))).rejects.toMatchObject({ code: 'too_large', effect: 'none' })
    await expect(readFile(join(f.root, 'oversized'))).rejects.toMatchObject({ code: 'ENOENT' })
    await access.create('exact', Buffer.alloc(32, 'z'))
    expect(await access.read('exact')).toEqual(Buffer.alloc(32, 'z'))
  })

  it('stages only native-selected files and removes the private copy without changing the workspace', async () => {
    const f = await fixture('observe')
    await writeFile(join(f.root, 'unselected'), 'outside this transfer')
    const access = await f.open()
    const snapshot = await stageOwnedBrowserSnapshot(access, ['nested/inside'], 32, noAbort)
    onTestFinished(() => snapshot.close())
    expect((await stat(snapshot.directory)).mode & 0o777).toBe(0o700)
    expect(await readdir(snapshot.directory)).toEqual(['nested'])
    expect(await readFile(join(snapshot.directory, 'nested', 'inside'), 'utf8')).toBe('selected data')
    expect(snapshot.totalBytes).toBe(13)
    expect(snapshot.files).toEqual([{ path: 'nested/inside', bytes: 13,
      sha256: createHash('sha256').update('selected data').digest('hex') }])
    expect(Object.isFrozen(snapshot.files)).toBe(true)
    const close = snapshot.close()
    expect(snapshot.close()).toBe(close)
    await close
    await expect(readFile(join(snapshot.directory, 'nested', 'inside'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(f.root, 'nested', 'inside'), 'utf8')).toBe('selected data')
  })

  it('rejects ambiguous selected paths before reading any workspace files', async () => {
    const read = vi.fn(() => Promise.resolve(Buffer.from('selected')))
    for (const paths of [['/etc/hosts'], ['../elsewhere'], ['nested//name'], ['nested\\name'], ['duplicate', 'duplicate'],
      ['nested', 'nested/name'], ['nested/name', 'nested'], ['Folder/a', 'folder/b'], ['caf\u00e9', 'cafe\u0301']])
      await expect(stageOwnedBrowserSnapshot({ read }, paths, 32, noAbort)).rejects.toThrow(/workspace snapshot path/i)
    expect(read).not.toHaveBeenCalled()
  })

  it('removes partial staging when the total byte allowance is exhausted or the owner aborts', async () => {
    const destination = await mkdtemp(join(tmpdir(), 'indus-owned-snapshot-destination-'))
    vi.stubEnv('TMPDIR', destination)
    onTestFinished(async () => { vi.unstubAllEnvs(); await rm(destination, { recursive: true, force: true }) })
    const read = vi.fn(() => Promise.resolve(Buffer.from('selected')))
    await expect(stageOwnedBrowserSnapshot({ read }, ['first', 'second'], 12, noAbort)).rejects.toThrow(/size allowance/)
    expect(read).toHaveBeenCalledTimes(2)
    expect(await readdir(destination)).toEqual([])
    const lifetime = new AbortController()
    const cancelled = { async read() { lifetime.abort(); return Buffer.from('selected') } }
    await expect(stageOwnedBrowserSnapshot(cancelled, ['first'], 32, lifetime.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(await readdir(destination)).toEqual([])
  })


  async function childPid(path: string): Promise<number> {
    let pid = 0
    await vi.waitFor(async () => {
      pid = Number(await readFile(path, 'utf8'))
      expect(pid).toBeGreaterThan(1)
    }, { timeout: 3000 })
    return pid
  }

  it('close refuses new work, aborts the actual helper and returns after it has exited', async () => {
    const f = await fixture('build', { maxConcurrentOperations: 1, helperExecutable: probe })
    const access = await f.open()
    const result = expect(access.read('hold-read')).rejects.toMatchObject({ code: 'cancelled', effect: 'none' })
    const pid = await childPid(join(f.root, 'read-pid'))
    expect(() => process.kill(pid, 0)).not.toThrow()
    await expect(access.read('nested/inside')).rejects.toMatchObject({ code: 'busy', effect: 'none' })
    const stopping = access.close()
    expect(access.close()).toBe(stopping)
    await expect(access.read('nested/inside')).rejects.toMatchObject({ code: 'cancelled', effect: 'none' })
    await stopping
    await result
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u)
  })

  it('reports an interrupted create as uncertain and waits for the actual child to exit', async () => {
    const f = await fixture('build', { helperExecutable: probe })
    const owner = new AbortController()
    const access = await f.open(owner.signal)
    const result = expect(access.create('hold-create', Buffer.from('requested contents')))
      .rejects.toMatchObject({ code: 'cancelled', effect: 'unknown' })
    const pid = await childPid(join(f.root, 'hold-create'))
    owner.abort()
    await result
    await access.close()
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u)
    expect(await readFile(join(f.root, 'hold-create'), 'utf8')).toBe(`${String(pid)}\n`)
  })

  it('operation timeout joins the real helper before rejecting', async () => {
    const f = await fixture('build', { helperExecutable: probe, operationTimeoutMs: 700 })
    const access = await f.open()
    const result = expect(access.read('hold-read')).rejects.toMatchObject({ code: 'timed_out', effect: 'none' })
    const pid = await childPid(join(f.root, 'read-pid'))
    await result
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u)
  })
})

it.runIf(process.platform !== 'darwin')('refuses to create an unconfined file owner on other platforms', async () => {
  await expect(OwnedBrowserFiles.open({ canonicalRoot: '/', mode: 'observe' }, {
    helperExecutable: '/unavailable', maxFileBytes: 1024, maxConcurrentOperations: 1, operationTimeoutMs: 1000,
  }, noAbort)).rejects.toMatchObject({ code: 'unavailable', effect: 'none' })
})
