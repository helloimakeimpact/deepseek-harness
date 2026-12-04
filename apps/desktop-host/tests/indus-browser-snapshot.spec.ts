/** Verifies the native sender using real staging files and Node writable streams. */
import { createHash } from 'node:crypto'
import { readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { expect, it, onTestFinished } from 'vitest'
import { stageOwnedBrowserSnapshot } from '../src/indus-browser-snapshot.ts'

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
  const writing = Promise.withResolvers<void>()
  let stopped = false
  const stalled = new Writable({
    highWaterMark: 1,
    write() { writing.resolve() },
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
