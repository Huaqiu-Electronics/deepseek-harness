/**
 * Test doubles for the ChatGPT plan OAuth service, store, and route tests:
 * an in-memory credential record store, a generated RSA signing key with
 * signed ID tokens, a scripted fake OpenAI/SIWC transport, and a harness that
 * wires a real {@link ChatgptPlanService} to both.
 *
 * No real account, token, or network destination is involved.
 */
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto'
import type { CredentialKey, CredentialProvider, CredentialRecord, CredentialRecordEntry, CredentialRecordInfo } from '@deepseek-ai/dsh-credentials'
import { ChatgptPlanService } from '../src/chatgpt-plan-service.ts'
import type { ChatgptPlanServiceOptions } from '../src/chatgpt-plan-service.ts'
import type { StartSignInOptions } from '../src/chatgpt-plan-service.ts'
import {
  CHATGPT_PLAN_DISCOVERY_URL,
  CHATGPT_PLAN_ISSUER,
  CHATGPT_PLAN_JWKS_URL,
  CHATGPT_PLAN_MODELS_URL,
  CHATGPT_PLAN_REQUESTED_SCOPES,
  CHATGPT_PLAN_RESPONSES_URL,
  CHATGPT_PLAN_REVOKE_URL,
  CHATGPT_PLAN_TOKEN_URL,
  type FetchLike,
} from '../src/chatgpt-plan-shared.ts'

/** A controllable wall clock. */
export interface PlanClock {
  now(): number
  advance(ms: number): void
}

/** Create a clock starting at a fixed instant. */
export function createClock(start = 1_800_000_000_000): PlanClock {
  let current = start
  return {
    now: () => current,
    advance: (ms: number) => { current += ms },
  }
}

/** Serialized in-memory credential records over the seam shape the store uses. */
export class MemoryCredentials {
  readonly records = new Map<string, CredentialRecord>()
  private readonly tails = new Map<string, Promise<unknown>>()

  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    const record = this.records.get(key)
    return record === undefined ? undefined : structuredClone(record)
  }

  async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
    const record = this.records.get(key)
    return record === undefined
      ? { configured: false, writable: true }
      : { configured: true, kind: record.kind, writable: true }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return [...this.records.entries()].map(([key, record]) => ({ key: key as CredentialKey, kind: record.kind }))
  }

  async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const run = previous.then(async () => {
      const current = this.records.get(key)
      const next = await mutate(current === undefined ? undefined : structuredClone(current))
      if (next !== undefined) this.records.set(key, structuredClone(next))
    })
    this.tails.set(key, run.then(() => undefined, () => undefined))
    await run
    const result = this.records.get(key)
    return result === undefined ? undefined : structuredClone(result)
  }

  async deleteRecord(key: CredentialKey): Promise<void> {
    this.records.delete(key)
  }

  /** The raw stored credential record for assertions. */
  record(scope: string, id: string): CredentialRecord | undefined {
    return this.records.get(`${scope}/${id}`)
  }
}

/** Cast the record-store double to the abstract seam type it satisfies structurally. */
export function asCredentialProvider(credentials: MemoryCredentials): CredentialProvider {
  return credentials as unknown as CredentialProvider
}

/** A generated RS256 key pair that mints signed ID tokens and a matching JWKS document. */
export class TestIdTokenIssuer {
  readonly kid: string
  private readonly privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']
  private readonly publicKey: ReturnType<typeof generateKeyPairSync>['publicKey']

  constructor(kid = 'siwc-test-key') {
    this.kid = kid
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    this.privateKey = pair.privateKey
    this.publicKey = pair.publicKey
  }

  jwks(): Record<string, unknown> {
    const jwk = this.publicKey.export({ format: 'jwk' }) as Record<string, unknown>
    return { keys: [{ ...jwk, kid: this.kid, use: 'sig', alg: 'RS256' }] }
  }

  sign(claims: Record<string, unknown>, options: { header?: Record<string, unknown>; privateKey?: typeof this.privateKey } = {}): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: this.kid, typ: 'JWT', ...options.header })).toString('base64url')
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
    const signature = createSign('RSA-SHA256')
      .update(`${header}.${payload}`)
      .sign(options.privateKey ?? this.privateKey)
      .toString('base64url')
    return `${header}.${payload}.${signature}`
  }
}

/** One captured request by the fake transport. */
export interface CapturedRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: string
  form?: Record<string, string>
}

/** A scripted responder for one request. */
export type Responder = (request: CapturedRequest) => Response | Promise<Response>

/** JSON response helper. */
export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/** Empty successful response helper. */
export function emptyResponse(status = 200, headers: Record<string, string> = {}): Response {
  return new Response('', { status, headers })
}

const DISCOVERY_DOCUMENT = {
  issuer: CHATGPT_PLAN_ISSUER,
  authorization_endpoint: 'https://auth.openai.com/api/accounts/authorize',
  token_endpoint: CHATGPT_PLAN_TOKEN_URL,
  revocation_endpoint: CHATGPT_PLAN_REVOKE_URL,
  jwks_uri: CHATGPT_PLAN_JWKS_URL,
  id_token_signing_alg_values_supported: ['RS256'],
}

/**
 * Fake OpenAI/SIWC transport. It records every request and answers by URL.
 * Handlers default to empty/minimal responses; tests override them.
 */
export class PlanServer {
  readonly requests: CapturedRequest[] = []
  readonly issuer = new TestIdTokenIssuer()
  onDiscovery?: Responder
  onJwks?: Responder
  onToken?: Responder
  onRevoke?: Responder
  onModels?: Responder
  onResponses?: Responder

  readonly fetch: FetchLike = async (input, init) => {
    const request = input instanceof Request ? input : new Request(typeof input === 'string' ? input : input.toString(), init)
    const url = request.url
    const method = request.method.toUpperCase()
    const cloned = request.clone()
    const body = await cloned.text()
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => { headers[name.toLowerCase()] = value })
    const contentType = headers['content-type'] ?? ''
    const captured: CapturedRequest = {
      method,
      url,
      headers,
      body,
      ...contentType.includes('application/x-www-form-urlencoded') && body.length > 0
        ? { form: Object.fromEntries(new URLSearchParams(body)) }
        : {},
    }
    this.requests.push(captured)
    if (url === CHATGPT_PLAN_DISCOVERY_URL) {
      return this.onDiscovery !== undefined
        ? this.onDiscovery(captured)
        : jsonResponse(DISCOVERY_DOCUMENT)
    }
    if (url === CHATGPT_PLAN_JWKS_URL) {
      return this.onJwks !== undefined ? this.onJwks(captured) : jsonResponse(this.issuer.jwks())
    }
    if (url === CHATGPT_PLAN_TOKEN_URL) {
      return this.onToken !== undefined ? this.onToken(captured) : jsonResponse({ error: 'invalid_request' }, 400)
    }
    if (url === CHATGPT_PLAN_REVOKE_URL) {
      return this.onRevoke !== undefined ? this.onRevoke(captured) : emptyResponse(200)
    }
    if (url === CHATGPT_PLAN_MODELS_URL) {
      return this.onModels !== undefined
        ? this.onModels(captured)
        : jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    }
    if (url === CHATGPT_PLAN_RESPONSES_URL) {
      return this.onResponses !== undefined
        ? this.onResponses(captured)
        : jsonResponse({ error: { message: 'unscripted responses request' } }, 500)
    }
    return jsonResponse({ error: 'unexpected endpoint' }, 404)
  }

  /** Requests whose URL is not one of the official OAuth endpoints or the fixed API endpoints. */
  unexpectedRequests(): CapturedRequest[] {
    const allowed = new Set([
      CHATGPT_PLAN_DISCOVERY_URL,
      CHATGPT_PLAN_JWKS_URL,
      CHATGPT_PLAN_TOKEN_URL,
      CHATGPT_PLAN_REVOKE_URL,
      CHATGPT_PLAN_MODELS_URL,
      CHATGPT_PLAN_RESPONSES_URL,
    ])
    return this.requests.filter(request => !allowed.has(request.url))
  }

  /** Clear captured requests (not handlers). */
  clearRequests(): void {
    this.requests.length = 0
  }

  requestsTo(url: string): CapturedRequest[] {
    return this.requests.filter(request => request.url === url)
  }
}

/** The pieces one test drives together. */
export interface PlanHarness {
  credentials: MemoryCredentials
  clock: PlanClock
  server: PlanServer
  service: ChatgptPlanService
  /** Authorization URLs passed to the injected browser opener. */
  opened: string[]
  /** Provider ids reported through `onModelsUpdated`. */
  modelsUpdated: string[]
  dispose(): Promise<void>
}

/** Create a service wired to doubles, with an optional injected loopback factory. */
export function createPlanHarness(options: {
  credentials?: MemoryCredentials | null
  clock?: PlanClock
  server?: PlanServer
  startLoopback?: ChatgptPlanServiceOptions['startLoopback']
  signInTimeoutMs?: number
  refreshSkewMs?: number
  revokeAttempts?: number
  drainTimeoutMs?: number
  fetch?: FetchLike
} = {}): PlanHarness {
  const clock = options.clock ?? createClock()
  const credentials = options.credentials === null
    ? undefined
    : (options.credentials ?? new MemoryCredentials())
  const server = options.server ?? new PlanServer()
  const opened: string[] = []
  const modelsUpdated: string[] = []
  const service = new ChatgptPlanService({
    credentials: () => credentials === undefined ? undefined : asCredentialProvider(credentials),
    fetch: options.fetch ?? server.fetch,
    now: () => clock.now(),
    sleep: () => Promise.resolve(),
    openBrowser: async (url) => { opened.push(url) },
    ...options.startLoopback === undefined ? {} : { startLoopback: options.startLoopback },
    ...options.signInTimeoutMs === undefined ? {} : { signInTimeoutMs: options.signInTimeoutMs },
    ...options.refreshSkewMs === undefined ? {} : { refreshSkewMs: options.refreshSkewMs },
    revokeAttempts: options.revokeAttempts ?? 2,
    ...options.revokeBaseDelayMs === undefined ? {} : { revokeBaseDelayMs: 1 },
    ...options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs },
    onModelsUpdated: (provider) => { modelsUpdated.push(provider) },
  })
  return {
    credentials: credentials ?? new MemoryCredentials(),
    clock,
    server,
    service,
    opened,
    modelsUpdated,
    dispose: () => service.dispose(),
  }
}

/** Parse the latest authorization URL's query parameters. */
export function authorizeParams(url: string): URLSearchParams {
  return new URL(url).searchParams
}

/** Build a matching loopback callback URL for the pending authorization request. */
export function callbackUrlFor(
  authorizeUrl: string,
  options: { code?: string; clientId?: string; state?: string; extra?: Record<string, string>; omitState?: boolean } = {},
): string {
  const params = authorizeParams(authorizeUrl)
  const redirectUri = params.get('redirect_uri') as string
  const url = new URL(redirectUri)
  url.searchParams.set('code', options.code ?? 'test-authorization-code')
  if (options.omitState !== true) url.searchParams.set('state', options.state ?? (params.get('state') as string))
  if (options.clientId !== undefined) url.searchParams.set('client_id', options.clientId)
  for (const [name, value] of Object.entries(options.extra ?? {})) url.searchParams.set(name, value)
  return url.toString()
}

/** Build an ID token response for the nonce/client of one authorization URL. */
export function idTokenResponse(options: {
  issuer: TestIdTokenIssuer
  authorizeUrl: string
  clientId: string
  clock: PlanClock
  subject?: string
  email?: string
  expiresInSeconds?: number
  claims?: Record<string, unknown>
}): string {
  const nonce = authorizeParams(options.authorizeUrl).get('nonce') as string
  const nowSeconds = Math.floor(options.clock.now() / 1000)
  return options.issuer.sign({
    iss: CHATGPT_PLAN_ISSUER,
    aud: options.clientId,
    sub: options.subject ?? 'user-subject-1',
    ...options.email === undefined ? {} : { email: options.email },
    nonce,
    iat: nowSeconds,
    exp: nowSeconds + (options.expiresInSeconds ?? 3600),
    ...options.claims,
  })
}

/** Token endpoint JSON body helper. */
export function tokenResponseBody(input: {
  accessToken: string
  refreshToken: string
  idToken: string
  expiresIn?: number
  scope?: string
}): Record<string, unknown> {
  return {
    access_token: input.accessToken,
    refresh_token: input.refreshToken,
    id_token: input.idToken,
    expires_in: input.expiresIn ?? 3600,
    token_type: 'Bearer',
    ...input.scope === undefined ? {} : { scope: input.scope },
  }
}

/** Options accepted by {@link signIn}. */
export interface SignInOptions {
  subject?: string
  email?: string
  issuedClientId?: string
  scopes?: string[]
  accessToken?: string
  refreshToken?: string
  expiresInSeconds?: number
  /** Supplied when reauthorizing/enabling plan for an existing registration. */
  registrationId?: string
  forceConsent?: boolean
  /** Omit `client_id` from the callback entirely. */
  omitCallbackClientId?: boolean
  /** Override the callback `client_id` parameter. */
  callbackClientId?: string
  /** Extra claims merged into the ID token. */
  claims?: Record<string, unknown>
  /** Deliver the callback through the real loopback HTTP listener instead of pasted callback submission. */
  viaHttp?: boolean
}

/** Result of one scripted sign-in. */
export interface SignInResult {
  pending: Awaited<ReturnType<ChatgptPlanService['startSignIn']>>
  authorizeUrl: string
  authorization: URLSearchParams
  tokenRequest: CapturedRequest
  idToken: string
}

/**
 * Drive one complete sign-in through the real service. The token endpoint is
 * scripted to return a signed ID token bound to this attempt's nonce and the
 * issued client id; the callback is delivered either as a pasted URL or via
 * the real loopback listener.
 */
export async function signIn(harness: PlanHarness, options: SignInOptions = {}): Promise<SignInResult> {
  const startOptions: StartSignInOptions = {
    ...options.registrationId === undefined ? {} : { registrationId: options.registrationId },
    ...options.forceConsent === undefined ? {} : { forceConsent: options.forceConsent },
  }
  const pending = await harness.service.startSignIn(startOptions)
  const authorizeUrl = harness.opened.at(-1) as string
  const authorization = authorizeParams(authorizeUrl)
  const issuedClientId = options.issuedClientId ?? 'chatgpt-test-client-1'
  const scopes = options.scopes ?? [...CHATGPT_PLAN_REQUESTED_SCOPES]
  let tokenRequest: CapturedRequest | undefined
  let issuedIdToken = ''
  harness.server.onToken = (request) => {
    tokenRequest = request
    issuedIdToken = idTokenResponse({
      issuer: harness.server.issuer,
      authorizeUrl,
      clientId: issuedClientId,
      clock: harness.clock,
      ...options.subject === undefined ? {} : { subject: options.subject },
      ...options.email === undefined ? {} : { email: options.email },
      ...options.expiresInSeconds === undefined ? {} : { expiresInSeconds: options.expiresInSeconds },
      ...options.claims === undefined ? {} : { claims: options.claims },
    })
    return jsonResponse(tokenResponseBody({
      accessToken: options.accessToken ?? 'plan-access-token',
      refreshToken: options.refreshToken ?? 'plan-refresh-token',
      idToken: issuedIdToken,
      expiresIn: options.expiresInSeconds ?? 3600,
      scope: scopes.join(' '),
    }))
  }
  const callback = callbackUrlFor(authorizeUrl, {
    ...options.omitCallbackClientId === true ? {} : { clientId: options.callbackClientId ?? issuedClientId },
  })
  if (options.viaHttp === true) {
    const response = await fetch(callback)
    if (!response.ok) throw new Error(`loopback callback answered HTTP ${response.status}`)
  } else {
    await harness.service.submitCallbackUrl(pending.attemptId, callback)
  }
  if (tokenRequest === undefined) throw new Error('token endpoint was not called')
  return { pending, authorizeUrl, authorization, tokenRequest, idToken: issuedIdToken }
}

/** Build a signed ID token for arbitrary claims. */
export function tokenFor(
  issuer: TestIdTokenIssuer,
  claims: Record<string, unknown>,
  options?: { header?: Record<string, unknown> },
): string {
  return issuer.sign({
    iss: CHATGPT_PLAN_ISSUER,
    iat: Math.floor(Date.now() / 1000) - 60,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  }, options)
}

/** Random stable-looking issued client id. */
export function issuedClientId(prefix = 'client'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

/** One SSE response carrying the supplied JSON events. */
export function sseResponse(events: Record<string, unknown>[], status = 200, headers: Record<string, string> = {}): Response {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream', ...headers } })
}
