/** Main-process, single-use admission. No authority is shared with inspection pairing. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { IndusAuth, IndusModelOwner } from './indus-auth.ts'
import type { IndusModelBrokerPolicy } from './indus-model-broker.ts'
import { startOwnedIndusModelBroker, type OwnedIndusModelBroker } from './indus-owned-model.ts'

const origin = 'https://indusorbit.com'
const protocol = 'indus-orbit.owned-runtime.v1'
const token = /^[A-Za-z0-9_-]{43}$/u
const path = '/owned-runtime/v1/connect'
const deny = (): never => { throw new Error('Desktop approval unavailable') }

type Approval = IndusModelOwner & { readonly mode: 'observe' | 'plan' | 'build' | 'run'; readonly canonicalRoot: string }
type Resource = {
  readonly signal: AbortSignal
  handoff(): {
    readonly runtimeOrigin: string
    readonly binding: Approval & { applicationOrigin: string; sessionId: string; protocol: string }
    readonly capability: IndusModelOwner & { sessionId: string; applicationOrigin: string; protocol: string; authorization: string }
  }
  close(reason: 'owner_disposed'): Promise<void>
}

async function read(request: IncomingMessage) {
  if (request.headers['content-type'] !== 'application/json' || request.headers['content-encoding']
    || request.headers['transfer-encoding'] || !(Number(request.headers['content-length']) <= 1024)) return deny()
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'code,mode,proof,protocol,userId,workspaceId') return deny()
  return value as Record<string, unknown>
}

/**
 * @param options - Local approval and lifetime. launch must own a verified guest, honor
 * cancellation and provide no host fallback. The caller must join close on shutdown.
 * @returns A one-use code and listener address for native display only, plus owner cleanup.
 */
export async function offerBrowserLaunch(options: {
  readonly auth: IndusAuth
  readonly approved: Approval
  readonly policy: IndusModelBrokerPolicy
  readonly signal: AbortSignal
  launch(broker: OwnedIndusModelBroker, signal: AbortSignal): Promise<Resource>
}) {
  const { auth, signal, launch } = options
  const { userId, workspaceId, mode, canonicalRoot } = options.approved
  const owner = Object.freeze({ userId, workspaceId })
  const policy = Object.freeze({ ...options.policy })
  if (auth.identity?.id !== userId || !canonicalRoot.startsWith('/') || canonicalRoot === '/'
    || !['observe', 'plan', 'build', 'run'].includes(mode)) return deny()
  const stop = new AbortController()
  // Capture the *current* login so a sign-out followed by the same login never revives this code.
  const lifetime = auth.createPinnedModelTransport(owner, AbortSignal.any([signal, stop.signal])).signal
  const code = randomBytes(32).toString('base64url')
  const digest = createHash('sha256').update(code).digest()
  const issued = Date.now()
  const start = performance.now()
  let host = ''
  let taken = false
  let closing: Promise<void> | undefined
  let pending: Promise<void> | undefined
  let broker: OwnedIndusModelBroker | undefined
  let runtime: Resource | undefined
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 500 },
    (request, response) => {
      request.on('error', () => undefined)
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Connection', 'close')
      response.setHeader('Content-Type', 'application/json')
      void handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(403).end()
        else response.destroy()
      })
    })
  server.maxConnections = 8
  const ready = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await ready
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); return deny() }
  host = '127.0.0.1:' + String(address.port)
  server.on('error', retire)
  const timer = setTimeout(retire, 60_000).unref()
  function close() {
    return closing ??= Promise.resolve().then(async () => {
      clearTimeout(timer)
      lifetime.removeEventListener('abort', retire)
      stop.abort()
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      await Promise.allSettled([pending, closed])
      const results = await Promise.allSettled([runtime?.close('owner_disposed'), broker?.close()])
      if (results.some(r => r.status === 'rejected')) throw new Error('Browser runtime shutdown unconfirmed')
    })
  }
  function retire() {
    void close().catch(() => { console.error('Browser runtime shutdown unconfirmed') })
  }
  function fresh() {
    lifetime.throwIfAborted()
    if (Date.now() < issued || Date.now() - issued >= 60_000 || performance.now() - start >= 60_000) deny()
  }
  async function connect(proof: string, response: ServerResponse) {
    response.once('close', () => { if (!response.writableFinished) retire() })
    await auth.verifyBrowserProof(owner, { challenge: digest.toString('hex'), mode, proof }, lifetime)
    fresh()
    broker = await startOwnedIndusModelBroker(auth, owner, policy, lifetime)
    fresh()
    runtime = await launch(broker, lifetime)
    fresh()
    runtime.signal.throwIfAborted()
    broker.signal.throwIfAborted()
    const { binding, capability, runtimeOrigin } = runtime.handoff()
    const target = new URL(runtimeOrigin)
    if (target.origin !== runtimeOrigin || target.protocol !== 'http:' || target.hostname !== '127.0.0.1'
      || !target.port || target.host === host || binding.mode !== mode || binding.canonicalRoot !== canonicalRoot
      || binding.sessionId !== capability.sessionId || [binding, capability].some(part => part.protocol !== protocol
        || part.applicationOrigin !== origin || part.userId !== userId || part.workspaceId !== workspaceId)) deny()
    clearTimeout(timer)
    // The command carrier owns its terminal-status grace window after revocation.
    server.close()
    response.end(JSON.stringify({ runtimeOrigin, binding, capability }))
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    fresh()
    if (taken || request.socket.remoteAddress !== '127.0.0.1' || request.url !== path
      || request.headers.origin !== origin || request.headers.host !== host
      || request.headersDistinct.host?.length !== 1 || request.headersDistinct.origin?.length !== 1
      || request.headers.cookie !== undefined || request.headers.authorization !== undefined) deny()
    response.setHeader('Access-Control-Allow-Origin', origin)
    if (request.method === 'OPTIONS' && request.headers['access-control-request-method'] === 'POST'
      && request.headers['access-control-request-headers']?.toLowerCase() === 'content-type') {
      response.setHeader('Access-Control-Allow-Methods', 'POST')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      response.writeHead(204).end()
      return
    }
    if (request.method !== 'POST') deny()
    const body = await read(request)
    fresh()
    if (taken || body.protocol !== protocol || body.userId !== userId || body.workspaceId !== workspaceId
      || body.mode !== mode || typeof body.proof !== 'string' || !token.test(body.proof)
      || typeof body.code !== 'string' || !token.test(body.code)
      || !timingSafeEqual(digest, createHash('sha256').update(body.code).digest())) return deny()
    taken = true
    pending = connect(body.proof, response)
    try { await pending } catch (error) {
      response.writeHead(403).end()
      retire()
      throw error
    }
  }
  lifetime.addEventListener('abort', retire, { once: true })
  if (lifetime.aborted) { await close(); return deny() }
  return Object.freeze({ code, launcherOrigin: 'http://' + host, close, signal: lifetime })
}
