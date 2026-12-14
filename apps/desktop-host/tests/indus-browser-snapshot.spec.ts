/** Verifies snapshot transfer using real staging files and private byte streams. */
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { importOwnedBrowserSnapshot, stageOwnedBrowserSnapshot } from '../src/indus-browser-snapshot.ts'

vi.mock('node:fs/promises', { spy: true })

const neverAborted = new AbortController().signal

async function fixture(signal = neverAborted) {
  const selected = new Map([
    ['a/empty', Buffer.alloc(0)],
    ['a/input', Buffer.from([0, 42, 255])],
    ['b', Buffer.from('approved')],
  ])
  const snapshot = await stageOwnedBrowserSnapshot({
    async read(path) {
      const bytes = selected.get(path)
      if (bytes === undefined) throw new Error('Unexpected file selection')
      return bytes
    },
  }, [...selected.keys()].reverse(), 128, signal)
  onTestFinished(() => snapshot.close())
  return snapshot
}

function collect() {
  const chunks: Buffer[] = []
  const stream = new Writable({ write(data: Buffer, _encoding, done) { chunks.push(Buffer.from(data)); done() } })
  return { stream, data: () => Buffer.concat(chunks) }
}

async function guestParent() {
  const directory = await mkdtemp(join(tmpdir(), 'io-h-guest-snapshot-test-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function frameWithManifest(value: unknown) {
  const manifest = Buffer.from(JSON.stringify(value))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(manifest.length)
  const digest = createHash('sha256').update(manifest).digest()
  return { frame: Buffer.concat([length, manifest, digest]), manifestSha256: digest.toString('hex') }
}

function workspaceFile(path: string) {
  return { path, bytes: 0, sha256: createHash('sha256').digest('hex') }
}

const protocol = 'indus-orbit.workspace-snapshot.v1'

it('sends only the ordered manifest and approved bytes, then removes the staging directory', async () => {
  const snapshot = await fixture()
  await writeFile(join(snapshot.directory, 'unapproved'), 'nonselected data')
  const received = collect()
  await snapshot.transfer(received.stream, neverAborted)
  const frame = received.data()
  const end = 4 + frame.readUInt32BE()
  expect(JSON.parse(frame.subarray(4, end).toString('utf8'))).toEqual({
    protocol: 'indus-orbit.workspace-snapshot.v1', files: snapshot.files, totalBytes: snapshot.totalBytes,
  })
  expect(frame.subarray(end, -32)).toEqual(Buffer.concat([Buffer.from([0, 42, 255]), Buffer.from('approved')]))
  expect(frame.subarray(-32)).toEqual(createHash('sha256').update(frame.subarray(4, end)).digest())
  expect(received.stream.writableFinished).toBe(true)
  await expect(readFile(join(snapshot.directory, 'unapproved'))).rejects.toMatchObject({ code: 'ENOENT' })
  const retry = collect()
  await expect(snapshot.transfer(retry.stream, neverAborted)).rejects.toMatchObject({ code: 'transfer_consumed' })
  expect(retry.data()).toHaveLength(0)
})

it.each(['replacement', 'larger file', 'symlink'])('rejects a staged %s without emitting its bytes', async (change) => {
  const snapshot = await fixture()
  const file = join(snapshot.directory, 'a/input')
  if (change === 'symlink') {
    await unlink(file)
    await symlink(join(snapshot.directory, 'b'), file, 'file')
  } else {
    await writeFile(file, change === 'replacement' ? 'new' : 'larger file')
  }
  const received = collect()
  await expect(snapshot.transfer(received.stream, neverAborted)).rejects.toMatchObject({ code: 'staging_changed' })
  const frame = received.data()
  expect(frame.byteLength).toBe(4 + frame.readUInt32BE())
  expect(received.stream.destroyed).toBe(true)
  await expect(readFile(join(snapshot.directory, 'b'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('omits the completion digest if a final empty file fails validation', async () => {
  const snapshot = await stageOwnedBrowserSnapshot({
    async read(path) { return Buffer.from(path === 'first' ? 'approved' : '') },
  }, ['first', 'last'], 128, neverAborted)
  onTestFinished(() => snapshot.close())
  await writeFile(join(snapshot.directory, 'last'), 'unexpected bytes')
  const received = collect()
  await expect(snapshot.transfer(received.stream, neverAborted)).rejects.toMatchObject({ code: 'staging_changed' })
  const frame = received.data()
  expect(frame.subarray(4 + frame.readUInt32BE()).toString()).toBe('approved')
})

it('joins cancellation during backpressure before close completes and refuses a concurrent transfer', async () => {
  const snapshot = await fixture()
  const writing = Promise.withResolvers<undefined>()
  let stopped = false
  const stalled = new Writable({
    highWaterMark: 1,
    write() { writing.resolve(undefined) },
    destroy(error, done) { stopped = true; done(error) },
  })
  const sending = expect(snapshot.transfer(stalled, neverAborted)).rejects.toMatchObject({ name: 'AbortError' })
  await writing.promise
  const concurrent = collect()
  await expect(snapshot.transfer(concurrent.stream, neverAborted)).rejects.toMatchObject({ code: 'transfer_consumed' })
  expect(concurrent.data()).toHaveLength(0)
  const closing = snapshot.close()
  expect(snapshot.close()).toBe(closing)
  await closing
  await sending
  expect(stopped).toBe(true)
  await expect(readFile(join(snapshot.directory, 'b'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('cleans up when the destination fails or staging lifetime was cancelled before transfer', async () => {
  const disconnected = await fixture()
  const failure = new Error('Guest input disconnected')
  const stream = new Writable({ write(_data, _encoding, done) { done(failure) } })
  await expect(disconnected.transfer(stream, neverAborted)).rejects.toBe(failure)
  await expect(readFile(join(disconnected.directory, 'b'))).rejects.toMatchObject({ code: 'ENOENT' })

  const lifetime = new AbortController()
  const cancelled = await fixture(lifetime.signal)
  lifetime.abort()
  const received = collect()
  await expect(cancelled.transfer(received.stream, neverAborted)).rejects.toMatchObject({ name: 'AbortError' })
  expect(received.data()).toHaveLength(0)
  await expect(readFile(join(cancelled.directory, 'b'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('imports the exact approved files and manifest identity from the private stream', async () => {
  const snapshot = await fixture()
  const parent = await guestParent()
  const channel = new PassThrough({ highWaterMark: 1 })
  await writeFile(join(snapshot.directory, 'unapproved'), 'nonselected data')
  const [imported] = await Promise.all([
    importOwnedBrowserSnapshot(channel, parent, snapshot.manifestSha256, neverAborted),
    snapshot.transfer(channel, neverAborted),
  ])
  expect(imported.manifestSha256).toBe(snapshot.manifestSha256)
  expect(imported.files).toEqual(snapshot.files)
  expect(imported.totalBytes).toBe(snapshot.totalBytes)
  expect(await readdir(imported.directory)).toEqual(['a', 'b'])
  expect(await readdir(join(imported.directory, 'a'))).toEqual(['empty', 'input'])
  expect(await readFile(join(imported.directory, 'a/input'))).toEqual(Buffer.from([0, 42, 255]))
  expect(await readFile(join(imported.directory, 'a/empty'))).toHaveLength(0)
  expect((await stat(imported.directory)).mode & 0o777).toBe(0o700)
  expect((await stat(join(imported.directory, 'b'))).mode & 0o777).toBe(0o600)
  const closing = imported.close()
  expect(imported.close()).toBe(closing)
  await closing
  expect(await readdir(parent)).toEqual([])
})

it.each([
  '../outside', '/absolute', 'folder\\outside', 'folder//double', 'folder/./entry', 'folder/\ud800',
  'folder/.DS_Store', '__MACOSX/source', 'folder/._source', `${'a/'.repeat(32)}input`,
])('rejects %j before accessing a selected path or preparing a guest file', async (path) => {
  const read = vi.fn(async () => Buffer.alloc(0))
  await expect(stageOwnedBrowserSnapshot({ read }, [path], 128, neverAborted)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()

  const parent = await guestParent()
  const { frame, manifestSha256 } = frameWithManifest({ protocol, files: [workspaceFile(path)], totalBytes: 0 })
  const source = Readable.from([frame])
  await expect(importOwnedBrowserSnapshot(source, parent, manifestSha256, neverAborted)).rejects.toMatchObject({ code: 'invalid_snapshot' })
  expect(await readdir(parent)).toEqual([])
})

it.each([
  ['duplicate path', [workspaceFile('input'), workspaceFile('input')]],
  ['overlapping path', [workspaceFile('a'), workspaceFile('a/input')]],
  ['case-folded directory', [workspaceFile('D/a'), workspaceFile('d/b')]],
  ['normalization collision', [workspaceFile('e\u0301/a'), workspaceFile('\u00e9/b')]],
  ['out-of-order entries', [workspaceFile('b'), workspaceFile('a')]],
  ['unexpected file metadata', [{ ...workspaceFile('a'), executable: true }]],
  ['oversized file', [{ ...workspaceFile('a'), bytes: 128 * 1024 * 1024 + 1 }]],
  ['invalid file digest', [{ ...workspaceFile('a'), sha256: 'wrong' }]],
  ['too many directories', Array.from({ length: 1_024 }, (_, index) => workspaceFile(`${index}/${'a/'.repeat(8)}input`))
    .toSorted((left, right) => left.path < right.path ? -1 : 1)],
])('rejects a validly hashed manifest with %s', async (_case, files) => {
  const parent = await guestParent()
  const { frame, manifestSha256 } = frameWithManifest({ protocol, files, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) })
  const source = Readable.from([frame])
  await expect(importOwnedBrowserSnapshot(source, parent, manifestSha256, neverAborted)).rejects.toMatchObject({ code: 'invalid_snapshot' })
  expect(await readdir(parent)).toEqual([])
})

it.each([
  ['wrong protocol', { protocol: 'unknown' }], ['incorrect total', { totalBytes: 1 }], ['unknown key', { extra: true }],
])('rejects %s without importing files', async (_problem, changes) => {
  const parent = await guestParent()
  const { frame, manifestSha256 } = frameWithManifest({ protocol, files: [workspaceFile('a')], totalBytes: 0, ...changes })
  await expect(importOwnedBrowserSnapshot(Readable.from([frame]), parent, manifestSha256, neverAborted))
    .rejects.toMatchObject({ code: 'invalid_snapshot' })
  expect(await readdir(parent)).toEqual([])
})

it('denies an oversized manifest header before reading its payload', async () => {
  const parent = await guestParent()
  const source = new PassThrough()
  const { manifestSha256 } = frameWithManifest({ protocol, files: [], totalBytes: 0 })
  source.write(Buffer.from([255, 255, 255, 255]))
  await expect(importOwnedBrowserSnapshot(source, parent, manifestSha256, neverAborted)).rejects.toMatchObject({ code: 'invalid_snapshot' })
  expect(source.destroyed).toBe(true)
  expect(await readdir(parent)).toEqual([])
})

it('rejects a complete valid frame for a different snapshot than the launcher authorized', async () => {
  const parent = await guestParent()
  const { manifestSha256 } = frameWithManifest({ protocol, files: [workspaceFile('approved')], totalBytes: 0 })
  const { frame } = frameWithManifest({ protocol, files: [workspaceFile('different')], totalBytes: 0 })
  await expect(importOwnedBrowserSnapshot(Readable.from([frame]), parent, manifestSha256, neverAborted))
    .rejects.toMatchObject({ code: 'invalid_snapshot' })
  expect(await readdir(parent)).toEqual([])
})

it.each([
  'truncated content', 'wrong file digest', 'missing final digest', 'wrong final digest', 'trailing data',
])('rejects %s across fragmented reads and removes partial files', async (problem) => {
  const parent = await guestParent()
  const snapshot = await fixture()
  const sent = collect()
  await snapshot.transfer(sent.stream, neverAborted)
  let frame = sent.data()
  const contentStart = 4 + frame.readUInt32BE()
  switch (problem) {
    case 'truncated content': frame = frame.subarray(0, contentStart + 1); break
    case 'wrong file digest': frame[contentStart] = 255; break
    case 'missing final digest': frame = frame.subarray(0, -32); break
    case 'wrong final digest': frame[frame.length - 1] = frame.readUInt8(frame.length - 1) ^ 255; break
    case 'trailing data': frame = Buffer.concat([frame, Buffer.from([0])]); break
  }
  const source = Readable.from(Array.from(frame, byte => Buffer.from([byte])))
  await expect(importOwnedBrowserSnapshot(source, parent, snapshot.manifestSha256, neverAborted))
    .rejects.toMatchObject({ code: 'invalid_snapshot' })
  expect(await readdir(parent)).toEqual([])
})

it('closes stalled input and removes the guest directory when a file cannot be opened', async () => {
  const parent = await guestParent()
  const directory = await mkdtemp(join(parent, 'io-h-import-'))
  await writeFile(join(directory, 'b'), 'existing file')
  vi.mocked(mkdtemp).mockResolvedValueOnce(directory)

  const files = [workspaceFile('a'), { path: 'b', bytes: 1, sha256: createHash('sha256').update('x').digest('hex') }]
  const { frame, manifestSha256 } = frameWithManifest({ protocol, files, totalBytes: 1 })
  const source = new PassThrough()
  const settled = vi.fn()
  const importing = importOwnedBrowserSnapshot(source, parent, manifestSha256, neverAborted).then(
    () => settled('published'),
    (error: unknown) => settled(error),
  )
  source.write(frame.subarray(0, -32))
  try {
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: 'EEXIST' })))
    expect(source.destroyed).toBe(true)
    expect(await readdir(parent)).toEqual([])
  } finally {
    source.destroy()
    await importing
  }
})

it('withholds the completed files until EOF and removes them if the owner cancels first', async () => {
  const parent = await guestParent()
  const snapshot = await fixture()
  const sent = collect()
  await snapshot.transfer(sent.stream, neverAborted)
  const source = new PassThrough()
  const cancellation = new AbortController()
  const completed = vi.fn()
  const importing = importOwnedBrowserSnapshot(source, parent, snapshot.manifestSha256, cancellation.signal).then(completed)
  const failed = expect(importing).rejects.toMatchObject({ name: 'AbortError' })
  source.write(sent.data())
  await vi.waitFor(async () => {
    const [directory] = await readdir(parent)
    expect(directory).toBeDefined()
    expect(await readFile(join(parent, directory!, 'b'), 'utf8')).toBe('approved')
  })
  expect(completed).not.toHaveBeenCalled()
  cancellation.abort()
  await failed
  expect(source.destroyed).toBe(true)
  expect(await readdir(parent)).toEqual([])
})
