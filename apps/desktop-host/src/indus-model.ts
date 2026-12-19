/** I/O provider registered in the native Host without provider or OAuth credentials. */
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter, resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai'

/** Private main-to-Host socket capability, valid only for this desktop lifetime. */
export interface IndusHostConnection {
  readonly baseURL: string
  readonly capability: string
  readonly owner?: Readonly<{ userId: string; workspaceId: string }>
}

/**
 * Parse a private IPC connection; remote URLs and persistent credentials are refused.
 * @param value - Untrusted main-to-Host IPC payload.
 * @returns A detached, validated loopback connection.
 */
export function parseIndusHostConnection(value: unknown): IndusHostConnection {
  if (typeof value !== 'object' || value === null || !('baseURL' in value) || !('capability' in value)
    || typeof value.baseURL !== 'string' || typeof value.capability !== 'string'
    || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1$/u.test(value.baseURL)
    || !/^[A-Za-z0-9_-]{43}$/u.test(value.capability)
    || !Object.hasOwn(value, 'baseURL') || !Object.hasOwn(value, 'capability')
    || Object.keys(value).length !== ('owner' in value ? 3 : 2)
    || Object.keys(value).some(key => key !== 'baseURL' && key !== 'capability' && key !== 'owner'))
    throw new Error('Invalid private I/O model connection')
  const parsed = new URL(value.baseURL)
  if (Number(parsed.port) > 65535) throw new Error('Invalid private I/O model port')
  if ('owner' in value) {
    const owner = value.owner
    const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    if (typeof owner !== 'object' || owner === null || !('userId' in owner) || !('workspaceId' in owner)
      || typeof owner.userId !== 'string' || typeof owner.workspaceId !== 'string'
      || !Object.hasOwn(owner, 'userId') || !Object.hasOwn(owner, 'workspaceId')
      || !id.test(owner.userId) || !id.test(owner.workspaceId) || Object.keys(owner).length !== 2)
      throw new Error('Invalid owned I/O model connection')
    return Object.freeze({ baseURL: value.baseURL, capability: value.capability,
      owner: Object.freeze({ userId: owner.userId, workspaceId: owner.workspaceId }) })
  }
  return Object.freeze({ baseURL: value.baseURL, capability: value.capability })
}

type ModelDescriptor = { id: string; name: string; contextWindow: number; maxTokens: number; input: ['text']; reasoningEfforts: false }

function parseCatalog(value: unknown): ModelDescriptor[] {
  if (typeof value !== 'object' || value === null || !('object' in value) || value.object !== 'list'
    || !('data' in value) || !Array.isArray(value.data) || value.data.length > 100)
    throw new LlmError('I/O model catalogue is invalid. Reconnect I/O credits before continuing.', 'INVALID_CONFIG')
  const seen = new Set<string>()
  return value.data.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !('id' in entry) || typeof entry.id !== 'string'
      || entry.id.length === 0 || entry.id.length > 200 || /[\x00-\x20\x7f]/u.test(entry.id) || seen.has(entry.id)
      || !('name' in entry) || typeof entry.name !== 'string' || entry.name.length === 0 || entry.name.length > 200
      || !('context_window' in entry) || typeof entry.context_window !== 'number' || !Number.isSafeInteger(entry.context_window)
      || !('max_output_tokens' in entry) || typeof entry.max_output_tokens !== 'number' || !Number.isSafeInteger(entry.max_output_tokens)
      || entry.max_output_tokens <= 0 || entry.max_output_tokens > 4096 || entry.context_window <= entry.max_output_tokens
      || !('input_modalities' in entry) || !Array.isArray(entry.input_modalities)
      || entry.input_modalities.length !== 1 || entry.input_modalities[0] !== 'text')
      throw new LlmError('I/O model capabilities are not qualified for this build.', 'INVALID_CONFIG')
    seen.add(entry.id)
    return { id: entry.id, name: entry.name, contextWindow: entry.context_window, maxTokens: entry.max_output_tokens, input: ['text'], reasoningEfforts: false }
  })
}

/** Resolves fresh reviewed model capacities before binding a maintained OpenAI adapter. */
export class IndusModelAdapter extends LlmAdapter {
  constructor(
    private readonly connection: IndusHostConnection,
    private readonly lifetime: AbortSignal,
    private readonly read: typeof fetch = fetch,
  ) { super() }

  override providerInfo(provider: string) { return { id: provider, name: 'Indus Orbit · I/O' } }
  override providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'indus-orbit') }

  #requestSignal(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.lifetime, ...signal === undefined ? [] : [signal]])
  }

  async #adapter(signal?: AbortSignal, model?: string): Promise<PiAiAdapter> {
    const combined = AbortSignal.any([this.lifetime, AbortSignal.timeout(15_000), ...signal === undefined ? [] : [signal]])
    const response = await this.read(`${this.connection.baseURL}/models`, {
      headers: { authorization: `Bearer ${this.connection.capability}` },
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: combined,
    })
    if (!response.ok || response.body === null) {
      await response.body?.cancel()
      if (response.status === 401)
        throw new LlmError('Sign in to Indus Orbit again to load I/O models. No chat request was sent.', 'MISSING_CREDENTIAL')
      if (response.status === 403)
        throw new LlmError('I/O model access was denied. Open “Connect I/O credits” in the I/O Harness menu to check workspace access. If connected, ask the workspace admin to check capacity. No chat request was sent.', 'MISSING_CREDENTIAL')
      throw new LlmError('I/O model access is unavailable. Check your workspace and connection before retrying.', 'SERVER')
    }
    if (this.connection.owner !== undefined
      && (response.headers.get('x-io-harness-user') !== this.connection.owner.userId
        || response.headers.get('x-io-harness-workspace') !== this.connection.owner.workspaceId)) {
      await response.body.cancel()
      throw new LlmError('The owned I/O account or credit workspace could not be verified.', 'MISSING_CREDENTIAL')
    }
    if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
      await response.body.cancel()
      throw new LlmError('I/O model catalogue is invalid.', 'INVALID_CONFIG')
    }
    const reader = response.body.getReader()
    let bytes = 0
    const chunks: Uint8Array[] = []
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength
        if (bytes > 64 * 1024) throw new LlmError('I/O model catalogue exceeds limit.', 'INVALID_CONFIG')
        chunks.push(part.value)
      }
    } finally {
      await reader.cancel().catch((_closedCatalogue: unknown) => undefined)
      reader.releaseLock()
    }
    let raw: unknown
    try { raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch (_invalidJson: unknown) { throw new LlmError('I/O model catalogue is invalid.', 'INVALID_CONFIG') }
    combined.throwIfAborted()
    const models = parseCatalog(raw)
    if (models.length === 0)
      throw new LlmError('No I/O models are available to this workspace. Ask the workspace admin to check which model routes are enabled. No chat request was sent.', 'MISSING_CREDENTIAL')
    if (model === 'io/harness-primary' && !models.some(entry => entry.id === model))
      throw new LlmError('The primary I/O model is unavailable. Ask the workspace admin to check the Telnyx route. No chat request was sent.', 'INVALID_CONFIG')
    if (model !== undefined && !models.some(entry => entry.id === model))
      throw new LlmError('The selected model is no longer available to this workspace. Choose a current I/O model.', 'INVALID_CONFIG')
    const profiles = resolveProfiles({
      'indus-orbit': {
        displayName: 'Indus Orbit · I/O', api: 'openai-completions', baseURL: this.connection.baseURL,
        apiKeyEnv: 'IO_H_PRIVATE_BROKER', models, retryPolicy: { mode: 'normal', maxRetries: 0 },
        compat: { supportsDeveloperRole: false, supportsStore: false, supportsUsageInStreaming: true, supportsReasoningEffort: false, maxTokensField: 'max_tokens' },
      },
    })
    return new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: () => Promise.resolve(this.connection.capability),
      auth: {
        credentials: {
          read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
          modify: () => Promise.reject(new Error('I/O uses the private desktop connection')),
          delete: () => Promise.resolve(),
        },
        authContext: { env: () => Promise.resolve(undefined), fileExists: () => Promise.resolve(false) },
      },
    })
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    try { return await (await this.#adapter()).listModels(provider) }
    catch (error) {
      if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return []
      throw error
    }
  }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return (await this.#adapter(signal, model)).resolveModel(provider, model, signal)
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const adapter = await this.#adapter(signal, model)
    const prepared = await adapter.prepareCall(provider, model, signal)
    return {
      model: prepared.model,
      stream: options => prepared.stream({ ...options, signal: this.#requestSignal(options.signal) }),
    }
  }
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const adapter = await this.#adapter(options.signal, options.model)
    yield* adapter.stream({ ...options, signal: this.#requestSignal(options.signal) })
  }
}

/**
 * Create a registered provider whose private connection never becomes plugin configuration.
 * @param connection - Validated socket capability supplied by the desktop main process.
 * @returns A lifetime-owned Cordis provider plugin.
 */
export function indusModelPlugin(connection: IndusHostConnection) {
  return {
    name: 'llm-indus-orbit', inject: ['llm'],
    apply(ctx: Context): void {
      ctx.effect(() => {
        const lifetime = new AbortController()
        const unregister = ctx.llm.registerAdapter(['indus-orbit'], new IndusModelAdapter(connection, lifetime.signal))
        return () => { lifetime.abort(); unregister() }
      })
    },
  }
}


/**
 * Connect an owned session only to a separately pinned main-process broker.
 * @param connection - validated private IPC connection carrying approved owner metadata.
 * @param lifetime - main-process model resource's revocation signal.
 * @param close - native IPC owner that awaits that dedicated broker's closure.
 * @returns owned provider lease; an ordinary global desktop connection is refused.
 */
export function ownedIndusModelLease(connection: IndusHostConnection, lifetime: AbortSignal, close: () => Promise<void>) {
  if (connection.owner === undefined) throw new LlmError('Owned I/O sessions require a pinned model connection.', 'INVALID_CONFIG')
  return Object.freeze({ ...connection.owner, signal: lifetime, adapter: new IndusModelAdapter(connection, lifetime), close })
}
