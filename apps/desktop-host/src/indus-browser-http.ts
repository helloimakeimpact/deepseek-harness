/** Loopback-only carrier for one verified, locally approved native session. */
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { BrowserPolicyFailure } from './indus-browser-policy.ts'
import type { OwnedBrowserLauncher } from './indus-browser-launcher.ts'
import type { BrowserSessionEndReason } from './indus-browser-session.ts'

const COMMAND_PATH = '/owned-runtime/v1/command'
// One code unit may occupy six bytes after JSON escaping.
const MAX_BODY_BYTES = 400 * 1024
const TERMINAL_STATUS_GRACE_MS = 30_000
const SENSITIVE_HEADERS = ['host', 'origin', 'authorization', 'content-type', 'access-control-request-method',
  'access-control-request-headers']

class CommandHttpFailure extends Error {
  constructor(readonly status: number, readonly code: string) { super('Owned runtime HTTP request refused') }
}

function send(response: ServerResponse, status: number, body?: object): void {
  response.writeHead(status, {
    'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff', Connection: 'close',
  })
  response.end(body === undefined ? undefined : JSON.stringify(body))
}

function parseBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type'] !== 'application/json' || request.headers['content-encoding'] !== undefined)
    throw new CommandHttpFailure(415, 'json_required')
  if (Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES)
    throw new CommandHttpFailure(413, 'body_too_large')
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    const cleanup = (): void => {
      clearTimeout(timer)
      request.off('data', data).off('end', end).off('aborted', incomplete).off('error', incomplete)
    }
    const fail = (status: number, code: string): void => {
      cleanup()
      request.pause()
      reject(new CommandHttpFailure(status, code))
    }
    const data = (chunk: Buffer): void => {
      bytes += chunk.byteLength
      if (bytes > MAX_BODY_BYTES) fail(413, 'body_too_large')
      else chunks.push(chunk)
    }
    const end = (): void => {
      cleanup()
      try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))) }
      catch (_invalidBody) { reject(new CommandHttpFailure(400, 'invalid_body')) }
    }
    const incomplete = (): void => { fail(400, 'incomplete_body') }
    const timer = setTimeout(() => fail(408, 'body_timeout'), 3_000).unref()
    request.on('data', data).once('end', end).once('aborted', incomplete).once('error', incomplete)
  })
}

function allowPreflight(request: IncomingMessage, response: ServerResponse): void {
  const names = request.headers['access-control-request-headers']
  const headers = typeof names === 'string' ? names.toLowerCase().split(',').map(name => name.trim()) : []
  if (request.headers['access-control-request-method'] !== 'POST'
    || headers.length !== 2 || !headers.includes('authorization') || !headers.includes('content-type'))
    throw new CommandHttpFailure(403, 'preflight_refused')
  response.setHeader('Access-Control-Allow-Methods', 'POST')
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  response.setHeader('Access-Control-Max-Age', '60')
  send(response, 204)
}

/** One HTTP carrier and its owned native session. */
export interface OwnedBrowserCommandServer {
  readonly origin: string
  /** Resolves on owner shutdown or expiry of the terminal status window. Join close for the outcome. */
  readonly retiring: Promise<void>
  /** Close admission, sockets and the associated session. */
  close(reason: BrowserSessionEndReason): Promise<void>
}

/** Bind a dedicated command path only after the owner verifies identity and obtains local approval.
 * @param launcher - private, already approved launcher; the caller owns capability delivery.
 * @returns loopback origin and idempotent owner teardown.
 */
export async function listenOwnedBrowserCommands(launcher: OwnedBrowserLauncher): Promise<OwnedBrowserCommandServer> {
  const { applicationOrigin } = launcher.capability()
  const retirement = Promise.withResolvers<void>()
  let host = ''
  let closing: Promise<void> | undefined
  let retiring: ReturnType<typeof setTimeout> | undefined
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 5_000,
    connectionsCheckingInterval: 1_000, keepAliveTimeout: 1_000 }, (request, response) => {
    request.on('error', () => undefined)
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed || response.headersSent) { response.destroy(); return }
      if (error instanceof CommandHttpFailure) { send(response, error.status, { error: error.code }); return }
      if (error instanceof BrowserPolicyFailure) {
        const status = error.code === 'approval_denied' ? 401 : error.code === 'session_ended' ? 409 : 400
        send(response, status, { error: error.code })
        return
      }
      send(response, 500, { error: 'request_failed' })
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const distinct = request.headersDistinct
    if (closing !== undefined || request.socket.remoteAddress !== '127.0.0.1' || request.headers.host !== host
      || request.headers.origin !== applicationOrigin || request.headers.cookie !== undefined
      || SENSITIVE_HEADERS.some(name => (distinct[name]?.length ?? 0) > 1))
      throw new CommandHttpFailure(403, 'peer_refused')
    response.setHeader('Access-Control-Allow-Origin', applicationOrigin)
    response.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
    if (request.url !== COMMAND_PATH) throw new CommandHttpFailure(404, 'not_found')
    if (request.method === 'OPTIONS') { allowPreflight(request, response); return }
    if (request.method !== 'POST') throw new CommandHttpFailure(405, 'method_refused')
    const authorization = request.headers.authorization
    if (authorization === undefined || !/^Bearer [A-Za-z0-9_-]{43}$/u.test(authorization))
      throw new CommandHttpFailure(401, 'unauthorized')
    const body = await parseBody(request)
    if (closing !== undefined || request.aborted || response.destroyed) throw new CommandHttpFailure(409, 'request_cancelled')
    send(response, 200, await launcher.dispatch(applicationOrigin, authorization, body))
  }

  function close(reason: BrowserSessionEndReason): Promise<void> {
    retirement.resolve()
    return closing ??= (async () => {
      launcher.signal.removeEventListener('abort', retireAfterRevocation)
      clearTimeout(retiring)
      const session = launcher.close(reason)
      const listener = new Promise<void>((resolve, reject) => {
        server.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve())
        server.closeAllConnections()
      })
      const [owned, network] = await Promise.allSettled([session, listener])
      if (network.status === 'rejected' || owned.status === 'rejected' || owned.value.teardown !== 'stopped')
        throw new Error('Owned runtime cleanup could not be confirmed')
    })()
  }

  function retireAfterRevocation(): void {
    // Preserve a brief authenticated window to read the terminal teardown result.
    void launcher.close('owner_disposed').finally(() => {
      if (closing === undefined)
        retiring = setTimeout(() => { void close('owner_disposed').catch(error => console.error(error)) },
          TERMINAL_STATUS_GRACE_MS).unref()
    }).catch(error => console.error(error))
  }

  server.maxConnections = 16
  server.maxHeadersCount = 24
  server.setTimeout(6_000, socket => socket.destroy())
  server.on('clientError', (_error, socket) => socket.destroy())
  server.on('checkContinue', (_request, response) => send(response, 417, { error: 'expect_refused' }))
  try {
    const ready = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await ready
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Owned runtime address is unavailable')
    host = `127.0.0.1:${address.port}`
    launcher.signal.throwIfAborted()
    launcher.signal.addEventListener('abort', retireAfterRevocation, { once: true })
  } catch (error) {
    try { await close('startup_failed') }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Owned runtime listener startup and cleanup failed') }
    throw error
  }
  server.on('error', () => {
    void close('owner_disposed').catch(error => console.error(error))
  })
  return Object.freeze({ origin: `http://${host}`, retiring: retirement.promise, close })
}
