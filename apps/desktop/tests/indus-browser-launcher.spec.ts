import { EventEmitter } from 'node:events'
import { runInContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { beforeEach, expect, it, vi } from 'vitest'
import type { IndusAuth } from '../src/indus-auth.ts'
import { browserLauncher } from '../src/indus-browser-launcher.ts'
import { startBrowserChild } from '../src/indus-browser-child.ts'
import { offerBrowserLaunch } from '../src/indus-runtime-handoff.ts'

const mocks = vi.hoisted(() => ({ mode: vi.fn(), files: vi.fn(), child: vi.fn(), ticket: vi.fn() }))
vi.mock('../src/indus-browser-child.ts', () => ({ startBrowserChild: mocks.child }))
vi.mock('../src/indus-runtime-handoff.ts', () => ({ offerBrowserLaunch: mocks.ticket }))
let page: JSDOM | undefined
let initial = ''
vi.mock('electron', () => ({
  dialog: { showMessageBox: mocks.mode, showOpenDialog: mocks.files },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: async (code: string) => runInContext(code, page!.getInternalVMContext()),
    })
    show() {}
    isDestroyed() { return !page }
    destroy() { page?.window.close(); page = undefined; this.emit('closed') }
    async loadURL(url: string) {
      initial = url
      page = new JSDOM(decodeURIComponent(url.slice(url.indexOf(',') + 1)), { runScripts: 'outside-only' })
    }
  },
}))

const owner = { userId: 'user', workspaceId: 'workspace' }
const auth = { browserWorkspace: async () => owner, identity: { email: 'member@example.invalid' },
  createPinnedModelTransport: (_owner: unknown, signal: AbortSignal) => ({ signal }) } as unknown as IndusAuth
const resources = { version: '1', helperExecutable: '/helper', dsh: '/runtime', node: '/node' }
const text = () => page?.window.document.querySelector('#detail')?.textContent
async function click(id: string, expected: string) {
  await vi.waitFor(() => { expect(text()).toContain(expected) })
  page!.window.document.querySelector<HTMLButtonElement>('#' + id)!.click()
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.mode.mockResolvedValue({ response: 3 })
  mocks.files.mockResolvedValueOnce({ filePaths: [process.cwd()] })
    .mockResolvedValueOnce({ filePaths: [process.cwd() + '/package.json'] })
  mocks.child.mockImplementation(() => ({
    manifest: Promise.resolve({ files: [{ path: 'package.json', bytes: 42, sha256: 'file-digest' }] }),
    done: new Promise(() => undefined), close: vi.fn(async () => undefined), launch: vi.fn(async () => ({})),
  }))
  mocks.ticket.mockImplementation(({ signal }: { signal: AbortSignal }) => ({
    signal, launcherOrigin: 'http://127.0.0.1:8000', code: 'private-code', close: vi.fn(async () => undefined),
  }))
})

it('requires both local reviews, keeps secrets out of URLs and treats tool data as text', async () => {
  const launcher = browserLauncher(auth, resources, false)
  launcher.start()
  launcher.start()
  await click('allow', 'package.json')
  await click('allow', 'file-digest')
  await vi.waitFor(() => { expect(text()).toContain('private-code') })
  expect(initial).not.toContain('private-code')
  expect(mocks.child).toHaveBeenCalledTimes(1)
  const config = mocks.child.mock.calls[0]![0] as Parameters<typeof startBrowserChild>[0]
  expect(config.policy).toMatchObject({ ...owner, canonicalRoot: process.cwd(), mode: 'build' })
  const ticket = mocks.ticket.mock.calls[0]![0] as Parameters<typeof offerBrowserLaunch>[0]
  await ticket.launch({} as never, ticket.signal)
  expect(text()).not.toContain('private-code')
  expect(await config.approve('run_command', { command: 'echo' })).toBe(false)
  const write = config.approve('write_file', { path: 'x', content: '<img src="x">' })
  await click('allow', '<img')
  expect(await write).toBe(true)
  expect(page?.window.document.querySelector('img')).toBeNull()
  const pending = config.approve('write_file', { path: 'y', content: 'second' })
  await vi.waitFor(() => { expect(text()).toContain('second') })
  await launcher.close()
  expect(await pending).toBe(false)
  expect(config.signal.aborted).toBe(true)
  expect(mocks.ticket.mock.results[0]!.value.close).toHaveBeenCalledOnce()
  expect(mocks.child.mock.results[0]!.value.close).toHaveBeenCalledOnce()
})

it('declining the file list prevents any staging or launch', async () => {
  const launcher = browserLauncher(auth, resources, true)
  launcher.start()
  await click('deny', 'package.json')
  await launcher.close()
  expect(mocks.child).not.toHaveBeenCalled()
  expect(mocks.ticket).not.toHaveBeenCalled()
})

it('stopping during file selection does not wait for a modal picker or reopen on late input', async () => {
  const late = Promise.withResolvers<{ filePaths: string[] }>()
  mocks.files.mockReset().mockReturnValueOnce(late.promise)
  const launcher = browserLauncher(auth, resources, false)
  launcher.start()
  await vi.waitFor(() => { expect(mocks.files).toHaveBeenCalledOnce() })
  await launcher.close()
  late.resolve({ filePaths: [process.cwd()] })
  await Promise.resolve()
  expect(mocks.files).toHaveBeenCalledOnce()
  expect(mocks.child).not.toHaveBeenCalled()
})
