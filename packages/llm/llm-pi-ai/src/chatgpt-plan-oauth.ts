/**
 * Narrow Sign in with ChatGPT (SIWC) OAuth helper owned by the Harness.
 *
 * The installed pi-ai OAuth helper uses a fixed callback port, cannot validate
 * an ID token, and re-registers on every sign-in. This module implements the
 * missing pieces directly against the official SIWC contract: loopback PKCE,
 * dynamic registration hints, official discovery/JWKS ID-token validation,
 * code exchange, rotating refresh, and bounded revocation. It never logs an
 * authorization URL, code, verifier, or token.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-oauth
 */

import { createHash, createPublicKey, constants as cryptoConstants, randomBytes, timingSafeEqual, verify as nodeVerify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import {
  CHATGPT_PLAN_AUTHORIZE_URL,
  CHATGPT_PLAN_CALLBACK_HOST,
  CHATGPT_PLAN_CALLBACK_PATH,
  CHATGPT_PLAN_DIRECT_SCOPE,
  CHATGPT_PLAN_DISCOVERY_URL,
  CHATGPT_PLAN_DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_ISSUER,
  CHATGPT_PLAN_JWKS_URL,
  CHATGPT_PLAN_REQUESTED_SCOPES,
  CHATGPT_PLAN_RESOURCE,
  CHATGPT_PLAN_REVOKE_URL,
  CHATGPT_PLAN_TOKEN_URL,
  isRecord,
  nonEmptyString,
  type FetchLike,
} from './chatgpt-plan-shared.ts'

/** Failure class used to decide recovery (retain vs clear credentials). */
export type SiwcErrorKind =
  | 'network'
  | 'timeout'
  | 'http'
  | 'invalid_response'
  | 'discovery'
  | 'id_token'
  | 'callback'
  | 'configuration'
  | 'cancelled'

/** Safe, structured OAuth failure. Messages never contain tokens or authorization URLs. */
export class SiwcOAuthError extends Error {
  readonly code: string
  readonly kind: SiwcErrorKind
  readonly status: number | undefined
  readonly oauthError: string | undefined

  constructor(
    message: string,
    code: string,
    options: { kind?: SiwcErrorKind; status?: number; oauthError?: string } = {},
  ) {
    super(message)
    this.name = 'SiwcOAuthError'
    this.code = code
    this.kind = options.kind ?? 'http'
    this.status = options.status
    this.oauthError = options.oauthError
  }
}

/** Verified official OIDC discovery facts. */
export interface SiwcDiscovery {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  revocationEndpoint: string
  jwksUri: string
  idTokenAlgs: readonly string[]
}

/** One PKCE verifier/challenge pair (S256). */
export interface SiwcPkce {
  verifier: string
  challenge: string
}

/** Parameters for the browser authorization URL. */
export interface SiwcAuthorizeInput {
  clientId: string
  redirectUri: string
  state: string
  nonce: string
  codeChallenge: string
  hostId: string
  agentNameHint?: string
  idTokenHint?: string
  loginHint?: string
  promptConsent?: boolean
}

/** Code exchange result; all three tokens are required for a stored registration. */
export interface SiwcCodeExchangeResult {
  accessToken: string
  refreshToken: string
  idToken: string
  expiresIn: number
  scopes: readonly string[]
}

/** Refresh result; refresh/id tokens are returned only when the server rotates them. */
export interface SiwcRefreshResult {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresIn: number
  scopes?: readonly string[]
}

/** Validated ID-token identity. */
export interface VerifiedIdToken {
  issuer: string
  subject: string
  email?: string
  expiresAt: number
}

/** Parsed loopback callback. */
export type SiwcCallback =
  | { kind: 'code'; code: string; clientId?: string; scope?: string }
  | { kind: 'error'; error: string; errorDescription?: string }

/** How a refresh failure should be treated by the caller. */
export type RefreshFailureClass = 'terminal-grant' | 'terminal-client' | 'transient' | 'failed'

const OFFICIAL_DISCOVERY = {
  issuer: CHATGPT_PLAN_ISSUER,
  authorization_endpoint: CHATGPT_PLAN_AUTHORIZE_URL,
  token_endpoint: CHATGPT_PLAN_TOKEN_URL,
  revocation_endpoint: CHATGPT_PLAN_REVOKE_URL,
  jwks_uri: CHATGPT_PLAN_JWKS_URL,
} as const

/** The only destinations the OAuth helper may ever contact. */
const OFFICIAL_OAUTH_URLS: ReadonlySet<string> = new Set([
  CHATGPT_PLAN_DISCOVERY_URL,
  CHATGPT_PLAN_TOKEN_URL,
  CHATGPT_PLAN_REVOKE_URL,
  CHATGPT_PLAN_JWKS_URL,
])

const TERMINAL_REFRESH_GRANT_ERRORS: ReadonlySet<string> = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])

const DEFAULT_TOKEN_TIMEOUT_MS = 20_000
const DEFAULT_DISCOVERY_TTL_MS = 10 * 60_000
const DEFAULT_JWKS_TTL_MS = 10 * 60_000
const CLOCK_TOLERANCE_MS = 30_000

/** Build a fresh S256 PKCE pair from 256 bits of randomness. */
export function createPkce(): SiwcPkce {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** Fresh URL-safe random value (state, nonce, attempt ids). */
export function randomUrlSafeToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

/** Constant-time comparison for short secrets of arbitrary length. */
export function safeEqualString(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left).digest()
  const rightDigest = createHash('sha256').update(right).digest()
  return timingSafeEqual(leftDigest, rightDigest) && left.length === right.length
}

/** Strip control characters and cap a provider diagnostic so errors stay one safe line. */
export function sanitizeDiagnostic(value: string, limit = 300): string {
  const collapsed = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}...` : collapsed
}

/** Best-effort safe wording for a fetch rejection (a TLS/DNS failure carries no secret). */
function networkReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'network error'
  return sanitizeDiagnostic(raw, 160) || 'network error'
}

/** Map a token response's `scope` string to a de-duplicated scope list. */
function parseScope(scope: unknown): string[] | undefined {
  if (typeof scope !== 'string') return undefined
  const scopes: string[] = []
  for (const entry of scope.split(/\s+/)) {
    if (entry.length > 0 && !scopes.includes(entry)) scopes.push(entry)
  }
  return scopes
}

/** Decode one base64url JWT segment into a JSON object. */
function decodeJwtSegment(segment: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  } catch {
    throw new SiwcOAuthError(`ChatGPT ID token ${label} is not valid JSON`, 'id_token_malformed', { kind: 'id_token' })
  }
  if (!isRecord(parsed)) {
    throw new SiwcOAuthError(`ChatGPT ID token ${label} is not a JSON object`, 'id_token_malformed', { kind: 'id_token' })
  }
  return parsed
}

/** Verify one signature with the algorithm the JWT header declares, restricted to asymmetric algs. */
function verifySignature(alg: string, key: KeyObject, data: Buffer, signature: Buffer): boolean {
  try {
    switch (alg) {
      case 'RS256': return nodeVerify('sha256', data, key, signature)
      case 'RS384': return nodeVerify('sha384', data, key, signature)
      case 'RS512': return nodeVerify('sha512', data, key, signature)
      case 'PS256':
        return nodeVerify('sha256', data, {
          key,
          padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
          saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
        }, signature)
      case 'PS384':
        return nodeVerify('sha384', data, {
          key,
          padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
          saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
        }, signature)
      case 'PS512':
        return nodeVerify('sha512', data, {
          key,
          padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
          saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
        }, signature)
      case 'ES256': return nodeVerify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
      case 'ES384': return nodeVerify('sha384', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
      case 'ES512': return nodeVerify('sha512', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
      case 'EdDSA': return nodeVerify(null, data, key, signature)
      default: return false
    }
  } catch {
    return false
  }
}

/** Build the official authorization URL. The result is sensitive (id_token_hint) and must not be logged. */
export function buildAuthorizeUrl(input: SiwcAuthorizeInput): string {
  const url = new URL(CHATGPT_PLAN_AUTHORIZE_URL)
  const params = url.searchParams
  params.set('response_type', 'code')
  params.set('client_id', input.clientId)
  params.set('redirect_uri', input.redirectUri)
  params.set('scope', CHATGPT_PLAN_REQUESTED_SCOPES.join(' '))
  params.set('resource', CHATGPT_PLAN_RESOURCE)
  params.set('state', input.state)
  params.set('nonce', input.nonce)
  params.set('code_challenge_method', 'S256')
  params.set('code_challenge', input.codeChallenge)
  params.set('ext_agent_host_id', input.hostId)
  if (input.agentNameHint !== undefined) params.set('agent_name_hint', input.agentNameHint)
  if (input.idTokenHint !== undefined) params.set('id_token_hint', input.idTokenHint)
  if (input.loginHint !== undefined) params.set('login_hint', input.loginHint)
  if (input.promptConsent === true) params.set('prompt', 'consent')
  return url.toString()
}

/**
 * Parse and validate a loopback callback URL (browser redirect or pasted URL)
 * against the pending attempt's exact state and redirect URI. Never accepts
 * tokens in the callback; a token-shaped query parameter is rejected.
 */
export function parseCallbackUrl(
  rawUrl: string,
  expected: { state: string; redirectUri: string },
): SiwcCallback {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new SiwcOAuthError('The callback URL is not a valid URL', 'callback_invalid_url', { kind: 'callback' })
  }
  let expectedUrl: URL
  try {
    expectedUrl = new URL(expected.redirectUri)
  } catch {
    throw new SiwcOAuthError('The pending redirect URI is invalid', 'callback_configuration', { kind: 'configuration' })
  }
  if (url.protocol !== 'http:' || url.username !== '' || url.password !== '' || url.hash !== ''
    || url.hostname !== CHATGPT_PLAN_CALLBACK_HOST || url.port !== expectedUrl.port
    || url.pathname !== CHATGPT_PLAN_CALLBACK_PATH) {
    throw new SiwcOAuthError(
      'The callback URL does not match this sign-in attempt\'s loopback redirect URI',
      'callback_redirect_mismatch',
      { kind: 'callback' },
    )
  }
  for (const forbidden of ['access_token', 'refresh_token', 'id_token', 'code_verifier']) {
    if (url.searchParams.has(forbidden)) {
      throw new SiwcOAuthError(
        'The callback URL must be the browser redirect URL only; do not paste tokens here',
        'callback_unexpected_secret',
        { kind: 'callback' },
      )
    }
  }
  const states = url.searchParams.getAll('state')
  if (states.length !== 1 || !nonEmptyString(states[0]) || !safeEqualString(states[0], expected.state)) {
    throw new SiwcOAuthError(
      'The callback state does not match the pending sign-in attempt',
      'callback_state_mismatch',
      { kind: 'callback' },
    )
  }
  const errors = url.searchParams.getAll('error')
  if (errors.length > 0) {
    const error = errors[0]
    if (errors.length !== 1 || !nonEmptyString(error)) {
      throw new SiwcOAuthError('The callback carried an empty or repeated error parameter', 'callback_invalid', { kind: 'callback' })
    }
    const descriptions = url.searchParams.getAll('error_description')
    const description = descriptions.length === 1 ? descriptions[0] : undefined
    return {
      kind: 'error',
      error,
      ...description !== undefined && description.length > 0 ? { errorDescription: description } : {},
    }
  }
  const codes = url.searchParams.getAll('code')
  if (codes.length !== 1 || !nonEmptyString(codes[0])) {
    throw new SiwcOAuthError('The callback URL does not carry an authorization code', 'callback_missing_code', { kind: 'callback' })
  }
  const clientIds = url.searchParams.getAll('client_id')
  if (clientIds.length > 1 || (clientIds.length === 1 && !nonEmptyString(clientIds[0]))) {
    throw new SiwcOAuthError('The callback carried an invalid client_id parameter', 'callback_invalid', { kind: 'callback' })
  }
  const scopes = url.searchParams.getAll('scope')
  const clientId = clientIds[0]
  const scope = scopes.length === 1 ? scopes[0] : undefined
  return {
    kind: 'code',
    code: codes[0],
    ...clientId !== undefined ? { clientId } : {},
    ...scope !== undefined ? { scope } : {},
  }
}

/** Classify a refresh failure into terminal grant/client vs transient vs other failure. */
export function classifyRefreshFailure(error: unknown): RefreshFailureClass {
  if (!(error instanceof SiwcOAuthError)) return 'transient'
  if (error.kind === 'network' || error.kind === 'timeout' || error.kind === 'invalid_response') return 'transient'
  if (error.oauthError !== undefined) {
    if (TERMINAL_REFRESH_GRANT_ERRORS.has(error.oauthError)) return 'terminal-grant'
    if (error.oauthError === 'invalid_client') return 'terminal-client'
    if (error.status !== undefined && (error.status >= 500 || error.status === 429 || error.status === 408)) return 'transient'
    return 'failed'
  }
  if (error.status !== undefined) {
    if (error.status >= 500 || error.status === 429 || error.status === 408) return 'transient'
    return 'failed'
  }
  return 'transient'
}

/** Constructor options for {@link SiwcOAuth}. */
export interface SiwcOAuthOptions {
  /** Fetch implementation; tests inject an intercepted stub. */
  fetch?: FetchLike
  /** Clock for expiry/cache decisions; defaults to `Date.now`. */
  now?: () => number
  /** Token/refresh/revocation timeout in milliseconds. */
  timeoutMs?: number
  /** Sleep used between bounded revocation retries; tests inject a no-op. */
  sleep?: (ms: number) => Promise<void>
}

/** Official SIWC OAuth client. One instance per host service. */
export class SiwcOAuth {
  private readonly fetchImpl: FetchLike
  private readonly clock: () => number
  private readonly timeoutMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private discoveryCache: { value: SiwcDiscovery; expiresAt: number } | undefined
  private discoveryInflight: Promise<SiwcDiscovery> | undefined
  private jwksCache: { keys: ReadonlyMap<string, Record<string, unknown>>; expiresAt: number } | undefined

  constructor(options: SiwcOAuthOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
    this.clock = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  /** One guarded OAuth request; only the four official endpoints are reachable. */
  private async send(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
    if (!OFFICIAL_OAUTH_URLS.has(url)) {
      throw new SiwcOAuthError('Blocked a request outside the official OpenAI OAuth endpoints', 'unexpected_destination', { kind: 'configuration' })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(new Error('timeout')) }, this.timeoutMs)
    timer.unref?.()
    const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
    try {
      return await this.fetchImpl(url, { ...init, redirect: 'error', signal: combined })
    } catch (error) {
      if (signal?.aborted === true) {
        throw new SiwcOAuthError('The ChatGPT sign-in request was cancelled', 'cancelled', { kind: 'cancelled' })
      }
      if (controller.signal.aborted) {
        throw new SiwcOAuthError('The ChatGPT sign-in request timed out', 'timeout', { kind: 'timeout' })
      }
      throw new SiwcOAuthError(`The ChatGPT sign-in request failed: ${networkReason(error)}`, 'network_error', { kind: 'network' })
    } finally {
      clearTimeout(timer)
    }
  }

  /** Load and validate the official OIDC discovery document (cached briefly). */
  async discovery(signal?: AbortSignal): Promise<SiwcDiscovery> {
    const cached = this.discoveryCache
    if (cached !== undefined && this.clock() < cached.expiresAt) return cached.value
    if (this.discoveryInflight !== undefined) return this.discoveryInflight
    const load = (async (): Promise<SiwcDiscovery> => {
      const response = await this.send(CHATGPT_PLAN_DISCOVERY_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
      }, signal)
      if (!response.ok) {
        throw new SiwcOAuthError(
          `Could not load OpenAI OIDC discovery (HTTP ${response.status})`,
          'discovery_failed',
          { kind: 'discovery', status: response.status },
        )
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        throw new SiwcOAuthError('OpenAI OIDC discovery returned invalid JSON', 'discovery_failed', { kind: 'discovery' })
      }
      if (!isRecord(body)) {
        throw new SiwcOAuthError('OpenAI OIDC discovery is not a JSON object', 'discovery_failed', { kind: 'discovery' })
      }
      for (const [field, expected] of Object.entries(OFFICIAL_DISCOVERY)) {
        if (body[field] !== expected) {
          throw new SiwcOAuthError(
            `OpenAI OIDC discovery field "${field}" does not match the official endpoint`,
            'discovery_mismatch',
            { kind: 'discovery' },
          )
        }
      }
      const algs = body.id_token_signing_alg_values_supported
      if (!Array.isArray(algs) || !algs.every(alg => nonEmptyString(alg)) || !algs.includes('RS256')) {
        throw new SiwcOAuthError('OpenAI OIDC discovery does not advertise RS256 ID tokens', 'discovery_mismatch', { kind: 'discovery' })
      }
      const value: SiwcDiscovery = {
        issuer: CHATGPT_PLAN_ISSUER,
        authorizationEndpoint: CHATGPT_PLAN_AUTHORIZE_URL,
        tokenEndpoint: CHATGPT_PLAN_TOKEN_URL,
        revocationEndpoint: CHATGPT_PLAN_REVOKE_URL,
        jwksUri: CHATGPT_PLAN_JWKS_URL,
        idTokenAlgs: [...algs],
      }
      this.discoveryCache = { value, expiresAt: this.clock() + DEFAULT_DISCOVERY_TTL_MS }
      return value
    })()
    this.discoveryInflight = load
    try {
      return await load
    } finally {
      if (this.discoveryInflight === load) this.discoveryInflight = undefined
    }
  }

  /** Load and index the official JWKS by key id. */
  private async jwks(signal: AbortSignal | undefined, force: boolean): Promise<ReadonlyMap<string, Record<string, unknown>>> {
    const cached = this.jwksCache
    if (!force && cached !== undefined && this.clock() < cached.expiresAt) return cached.keys
    const response = await this.send(CHATGPT_PLAN_JWKS_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
    }, signal)
    if (!response.ok) {
      throw new SiwcOAuthError(
        `Could not load OpenAI signing keys (HTTP ${response.status})`,
        'jwks_failed',
        { kind: 'discovery', status: response.status },
      )
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new SiwcOAuthError('OpenAI signing keys response is not valid JSON', 'jwks_failed', { kind: 'discovery' })
    }
    const keys = new Map<string, Record<string, unknown>>()
    if (isRecord(body) && Array.isArray(body.keys)) {
      for (const entry of body.keys) {
        if (!isRecord(entry) || !nonEmptyString(entry.kid)) continue
        if (entry.use !== undefined && entry.use !== 'sig') continue
        keys.set(entry.kid, entry)
      }
    }
    if (keys.size === 0) {
      throw new SiwcOAuthError('OpenAI signing keys response contained no usable keys', 'jwks_failed', { kind: 'discovery' })
    }
    this.jwksCache = { keys, expiresAt: this.clock() + DEFAULT_JWKS_TTL_MS }
    return keys
  }

  /**
   * Validate an ID token's signature, issuer, audience, expiry, nonce (when
   * expected), and return its verified identity. Any mismatch throws a
   * structured `SiwcOAuthError`.
   */
  async verifyIdToken(
    idToken: string,
    expected: { clientId: string; nonce?: string; issuer?: string; signal?: AbortSignal; clockToleranceMs?: number },
  ): Promise<VerifiedIdToken> {
    const parts = idToken.split('.')
    if (parts.length !== 3 || parts.some(part => part.length === 0)) {
      throw new SiwcOAuthError('ChatGPT ID token is not a compact JWS', 'id_token_malformed', { kind: 'id_token' })
    }
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]
    const header = decodeJwtSegment(headerPart, 'header')
    const payload = decodeJwtSegment(payloadPart, 'payload')
    const alg = header.alg
    if (!nonEmptyString(alg)) {
      throw new SiwcOAuthError('ChatGPT ID token declares no algorithm', 'id_token_alg_unsupported', { kind: 'id_token' })
    }
    const discovery = await this.discovery(expected.signal)
    if (!discovery.idTokenAlgs.includes(alg)) {
      throw new SiwcOAuthError(`ChatGPT ID token algorithm "${alg}" is not advertised by OpenAI`, 'id_token_alg_unsupported', { kind: 'id_token' })
    }
    const kid = header.kid
    if (!nonEmptyString(kid)) {
      throw new SiwcOAuthError('ChatGPT ID token declares no key id', 'id_token_key_not_found', { kind: 'id_token' })
    }
    let keys = await this.jwks(expected.signal, false)
    let jwk = keys.get(kid)
    if (jwk === undefined) {
      keys = await this.jwks(expected.signal, true)
      jwk = keys.get(kid)
    }
    if (jwk === undefined) {
      throw new SiwcOAuthError('ChatGPT ID token names an unknown signing key', 'id_token_key_not_found', { kind: 'id_token' })
    }
    let key: KeyObject
    try {
      key = createPublicKey({ key: jwk as never, format: 'jwk' })
    } catch {
      throw new SiwcOAuthError('OpenAI signing key could not be imported', 'id_token_key_invalid', { kind: 'id_token' })
    }
    const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, 'utf8')
    const signature = Buffer.from(signaturePart, 'base64url')
    if (!verifySignature(alg, key, signingInput, signature)) {
      throw new SiwcOAuthError('ChatGPT ID token signature is invalid', 'id_token_signature_invalid', { kind: 'id_token' })
    }
    const issuer = expected.issuer ?? discovery.issuer
    if (payload.iss !== issuer) {
      throw new SiwcOAuthError('ChatGPT ID token issuer does not match OpenAI', 'id_token_issuer_mismatch', { kind: 'id_token' })
    }
    const audience = payload.aud
    const audiences = typeof audience === 'string'
      ? [audience]
      : Array.isArray(audience) && audience.every(entry => typeof entry === 'string')
        ? audience as string[]
        : undefined
    if (audiences === undefined || !audiences.includes(expected.clientId)) {
      throw new SiwcOAuthError('ChatGPT ID token audience does not match the issued client', 'id_token_audience_mismatch', { kind: 'id_token' })
    }
    if (payload.azp !== undefined && payload.azp !== expected.clientId) {
      throw new SiwcOAuthError('ChatGPT ID token authorized party does not match the issued client', 'id_token_audience_mismatch', { kind: 'id_token' })
    }
    const nowMs = this.clock()
    const toleranceMs = expected.clockToleranceMs ?? CLOCK_TOLERANCE_MS
    const exp = payload.exp
    if (typeof exp !== 'number' || !Number.isFinite(exp) || nowMs >= exp * 1000 + toleranceMs) {
      throw new SiwcOAuthError('ChatGPT ID token is expired or has no expiry', 'id_token_expired', { kind: 'id_token' })
    }
    const nbf = payload.nbf
    if (typeof nbf === 'number' && Number.isFinite(nbf) && nowMs + toleranceMs < nbf * 1000) {
      throw new SiwcOAuthError('ChatGPT ID token is not valid yet', 'id_token_not_yet_valid', { kind: 'id_token' })
    }
    if (expected.nonce !== undefined) {
      const nonce = payload.nonce
      if (!nonEmptyString(nonce) || !nonEmptyString(expected.nonce) || !safeEqualString(nonce, expected.nonce)) {
        throw new SiwcOAuthError('ChatGPT ID token nonce does not match this sign-in attempt', 'id_token_nonce_mismatch', { kind: 'id_token' })
      }
    }
    const subject = payload.sub
    if (!nonEmptyString(subject)) {
      throw new SiwcOAuthError('ChatGPT ID token has no verified subject', 'id_token_subject_missing', { kind: 'id_token' })
    }
    const email = typeof payload.email === 'string' && payload.email.length > 0 ? payload.email : undefined
    return {
      issuer,
      subject,
      ...email === undefined ? {} : { email },
      expiresAt: exp * 1000,
    }
  }

  /** Parse and validate a callback URL for the pending attempt. */
  parseCallback(rawUrl: string, state: string, redirectUri: string): SiwcCallback {
    return parseCallbackUrl(rawUrl, { state, redirectUri })
  }

  /** POST one form to the token endpoint and parse a successful JSON response. */
  private async tokenRequest(
    form: URLSearchParams,
    action: string,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const response = await this.send(CHATGPT_PLAN_TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    }, signal)
    const text = await response.text()
    let body: unknown
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined
    } catch {
      body = undefined
    }
    if (!response.ok) {
      const oauthError = isRecord(body) && nonEmptyString(body.error) ? body.error : undefined
      const description = isRecord(body) && typeof body.error_description === 'string'
        ? sanitizeDiagnostic(body.error_description, 200)
        : ''
      throw new SiwcOAuthError(
        `ChatGPT sign-in ${action} failed (HTTP ${response.status}${oauthError === undefined ? '' : ` ${oauthError}`})${description.length > 0 ? `: ${description}` : ''}`,
        oauthError ?? 'token_request_failed',
        { kind: 'http', status: response.status, ...oauthError === undefined ? {} : { oauthError } },
      )
    }
    if (!isRecord(body)) {
      throw new SiwcOAuthError(`ChatGPT sign-in ${action} returned an invalid JSON response`, 'invalid_token_response', { kind: 'invalid_response' })
    }
    return body
  }

  /** Exchange an authorization code with PKCE and the exact redirect URI. */
  async exchangeAuthorizationCode(input: {
    clientId: string
    code: string
    redirectUri: string
    codeVerifier: string
    signal?: AbortSignal
  }): Promise<SiwcCodeExchangeResult> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      resource: CHATGPT_PLAN_RESOURCE,
    })
    const body = await this.tokenRequest(form, 'token exchange', input.signal)
    const accessToken = body.access_token
    const refreshToken = body.refresh_token
    const idToken = body.id_token
    if (!nonEmptyString(accessToken) || !nonEmptyString(refreshToken) || !nonEmptyString(idToken)) {
      throw new SiwcOAuthError(
        'ChatGPT sign-in token response is missing access, refresh, or ID token',
        'invalid_token_response',
        { kind: 'invalid_response' },
      )
    }
    const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0
      ? body.expires_in
      : 3600
    if (body.expires_in !== undefined && (typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in) || body.expires_in <= 0)) {
      throw new SiwcOAuthError('ChatGPT sign-in token response has an invalid expires_in', 'invalid_token_response', { kind: 'invalid_response' })
    }
    const scopes = parseScope(body.scope) ?? []
    return { accessToken, refreshToken, idToken, expiresIn, scopes }
  }

  /** Refresh an access token; never sends `scope`, so the existing grant cannot escalate. */
  async refreshAccessToken(input: {
    clientId: string
    refreshToken: string
    signal?: AbortSignal
  }): Promise<SiwcRefreshResult> {
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: input.clientId,
      refresh_token: input.refreshToken,
      resource: CHATGPT_PLAN_RESOURCE,
    })
    const body = await this.tokenRequest(form, 'token refresh', input.signal)
    const accessToken = body.access_token
    if (!nonEmptyString(accessToken)) {
      throw new SiwcOAuthError('ChatGPT refresh response is missing an access token', 'invalid_token_response', { kind: 'invalid_response' })
    }
    if (body.expires_in !== undefined && (typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in) || body.expires_in <= 0)) {
      throw new SiwcOAuthError('ChatGPT refresh response has an invalid expires_in', 'invalid_token_response', { kind: 'invalid_response' })
    }
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600
    const refreshToken = nonEmptyString(body.refresh_token) ? body.refresh_token : undefined
    if (body.refresh_token !== undefined && !nonEmptyString(body.refresh_token)) {
      throw new SiwcOAuthError('ChatGPT refresh response has an invalid refresh token', 'invalid_token_response', { kind: 'invalid_response' })
    }
    const idToken = nonEmptyString(body.id_token) ? body.id_token : undefined
    if (body.id_token !== undefined && !nonEmptyString(body.id_token)) {
      throw new SiwcOAuthError('ChatGPT refresh response has an invalid ID token', 'invalid_token_response', { kind: 'invalid_response' })
    }
    const scopes = parseScope(body.scope)
    return {
      accessToken,
      ...refreshToken === undefined ? {} : { refreshToken },
      ...idToken === undefined ? {} : { idToken },
      expiresIn,
      ...scopes === undefined ? {} : { scopes },
    }
  }

  /**
   * Revoke a refresh token at the discovered official revocation endpoint with
   * bounded retry on network failures/5xx. Returns whether revocation was
   * confirmed; never throws.
   */
  async revokeRefreshToken(input: {
    clientId: string
    refreshToken: string
    signal?: AbortSignal
    attempts?: number
    baseDelayMs?: number
  }): Promise<{ confirmed: boolean; status?: number }> {
    const attempts = Math.max(1, input.attempts ?? 3)
    let delay = Math.max(0, input.baseDelayMs ?? 250)
    const form = new URLSearchParams({
      token: input.refreshToken,
      token_type_hint: 'refresh_token',
      client_id: input.clientId,
    })
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let retryable = false
      try {
        const response = await this.send(CHATGPT_PLAN_REVOKE_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form.toString(),
        }, input.signal)
        if (response.ok) return { confirmed: true, status: response.status }
        if (response.status >= 500 || response.status === 429 || response.status === 408) retryable = true
        else return { confirmed: false, status: response.status }
      } catch (error) {
        if (input.signal?.aborted === true) return { confirmed: false }
        if (error instanceof SiwcOAuthError && error.kind === 'cancelled') return { confirmed: false }
        retryable = true
      }
      if (!retryable || attempt >= attempts) {
        return { confirmed: false }
      }
      if (delay > 0) await this.sleep(delay)
      delay *= 2
    }
    return { confirmed: false }
  }
}

/** Whether a granted scope list enables direct ChatGPT plan inference. */
export function planScopesEnabled(scopes: readonly string[]): boolean {
  return scopes.includes(CHATGPT_PLAN_DIRECT_SCOPE)
}

/** Whether a client id is the first-time registration placeholder rather than an issued id. */
export function isDynamicClientId(clientId: string): boolean {
  return clientId === CHATGPT_PLAN_DYNAMIC_CLIENT_ID
}
