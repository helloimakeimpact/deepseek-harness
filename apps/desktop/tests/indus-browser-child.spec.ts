import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startBrowserChild } from '../src/indus-browser-child.ts'

async function fixture(script: string) {
  const dir = await mkdtemp(join(tmpdir(), 'io-child-test-'))
  const entry = join(dir, 'test.cjs')
  await writeFile(entry, script)
  const stop = new AbortController()
  const approve = vi.fn(async () => false)
  const child = startBrowserChild({
    node: process.execPath, entry, helperExecutable: '/unused', paths: ['input'], signal: stop.signal,
    policy: { protocol: 'indus-orbit.owned-runtime.v1', engine: 'io-h', engineVersion: '1', instanceId: 'instance',
      applicationOrigin: 'https://indusorbit.com', userId: 'member', workspaceId: 'workspace', canonicalRoot: dir,
      mode: 'observe', sessionId: 'session', lifetimeMs: 60_000 },
    approve, result: vi.fn(),
  })
  onTestFinished(async () => {
    stop.abort()
    await child.done
    await rm(dir, { recursive: true, force: true })
  })
  return { child, stop, approve }
}

it('rejects a forged file digest and never admits a worker before staging', async () => {
  const { child, approve } = await fixture(`
    process.on('message', msg => {
      if (msg.type === 'start') process.send({ type:'manifest', totalBytes:1, manifestSha256:'a'.repeat(64),
        files:[{path:'input', bytes:1,sha256:'b'.repeat(64)}] })
      else if (msg.type === 'stop') {
        process.send({type:'stopped',ok:true,reason:'owner_disposed'})
        process.disconnect()
      }
    })`)
  await expect(child.manifest).rejects.toThrow()
  await expect(child.done).resolves.toEqual({ ok: false, reason: 'invalid_reply' })
  await expect(child.close()).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
})

it('cancels before manifest review and joins the child on repeated close', async () => {
  const { child, stop } = await fixture(`
    process.on('message', msg => {
      if (msg.type === 'stop') {
        process.send({type:'stopped',ok:true,reason:'owner_disposed'})
        process.disconnect()
      }
    })`)
  stop.abort()
  await expect(child.manifest).rejects.toThrow()
  await Promise.all([child.close(), child.close()])
  expect(await child.done).toEqual({ ok: true, reason: 'owner_disposed' })
})

it('does not report successful cleanup after child loss', async () => {
  const { child } = await fixture("process.once('message', () => process.disconnect())")
  await expect(child.manifest).rejects.toThrow()
  expect((await child.done).ok).toBe(false)
  await expect(child.close()).rejects.toThrow()
})
