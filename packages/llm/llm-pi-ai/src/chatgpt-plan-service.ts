/**
 * Host-owned ChatGPT plan service: SIWC sign-in orchestration, protected
 * account records, serialized token refresh, model catalog caching, and the
 * request gate used by the dedicated `openai-chatgpt-plan` route.
 *
 * The service never exposes tokens, authorization URLs, codes, or hints in a
 * return value. Its public `ChatgptPlanStatus` projection carries only safe
 * identity labels, scopes, and state flags for the presentation plugin.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-service
 */

import { randomBytes } from 'node:crypto'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { LlmFailure, LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import {
  CHATGPT_PLAN_CODES,
  CHATGPT_PLAN_DISPLAY_NAME,
  CHATGPT_PLAN_DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_ISSUER,
  CHATGPT_PLAN_PRODUCT_NAME,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_PLAN_SETTINGS_URL,
  CHATGPT_PLAN_USAGE_URL,
  ChatgptPlanError,
  isRecord,
  type FetchLike,
} from './chatgpt-plan-shared.ts'
import {
  SiwcOAuth,
  SiwcOAuthError,
  buildAuthorizeUrl,
  classifyRefreshFailure,
  createPkce,
  isDynamicClientId,
  parseCallbackUrl,
  planScopesEnabled,
  randomUrlSafeToken,
  sanitizeDiagnostic,
  type SiwcCallback,
  type SiwcCodeExchangeResult,
  type VerifiedIdToken,
} from './chatgpt-plan-oauth.ts'
import {
  openSystemBrowser,
  startLoopbackListener,
  type LoopbackListener,
  type LoopbackReply,
} from './chatgpt-plan-loopback.ts'
import {
  ChatgptPlanStore,
  isRegistrationId,
  type StoredChatgptPlanState,
  type StoredChatgptRegistration,
  type StoredChatgptTokens,
} from './chatgpt-plan-store.ts'
import {
  buildPlanModel,
  buildPlanModelInfo,
  buildPlanModelListEntry,
  requestPlanModels,
  type PlanCatalogEntry,
  type PlanModelDescriptor,
} from './chatgpt-plan-catalog.ts'
import { llmErrorFromPlanError, mapPlanModelsFailure } from './chatgpt-plan-errors.ts'

/** Safe per-account state shown to presentation surfaces. */
export type ChatgptPlanAccountState = 'connected' | 'plan-disabled' | 'reauth-required' | 'signed-out' | 'limit'

/** Safe per-account projection; never carries a token, client id, or hint. */
export interface ChatgptPlanAccountStatus {
  id: string
  label: string
  email?: string
  planEnabled: boolean
  grantedScopes: string[]
  state: ChatgptPlanAccountState
  selected: boolean
  reauthRequired: boolean
  tokensPresent: boolean
  revocationUnconfirmed: boolean
  limitPausedAt?: number
  lastSignOutAt?: number
}

/** Safe projection of one pending sign-in attempt. */
export interface ChatgptPlanPendingStatus {
  attemptId: string
  mode: 'register' | 'reauth' | 'enable-plan'
  registrationId?: string
  startedAt: number
  expiresAt: number
}

/** Overall sign-in state for the selected account. */
export type ChatgptPlanOverallState =
  | 'signed-out'
  | 'connecting'
  | 'connected'
  | 'plan-disabled'
  | 'reauth-required'
  | 'limit'

/** Safe status returned by every capability method. */
export interface ChatgptPlanStatus {
  available: boolean
  state: ChatgptPlanOverallState
  selectedRegistrationId?: string
  selected?: ChatgptPlanAccountStatus
  accounts: ChatgptPlanAccountStatus[]
  pending?: ChatgptPlanPendingStatus
  explanationShown: boolean
  catalogError?: string
  usageUrl: string
  settingsUrl: string
  provider: { id: string; name: string }
}

/** Options accepted by `startSignIn`. */
export interface StartSignInOptions {
  /** Saved registration to reauthorize or enable plan for; omit to register a new account. */
  registrationId?: string
  /** Add `prompt=consent` to the authorization request (used for explicit plan enablement). */
  forceConsent?: boolean
}

/** Constructor dependencies; tests inject deterministic transports and clocks. */
export interface ChatgptPlanServiceOptions {
  credentials: () => CredentialProvider | undefined
  fetch?: FetchLike
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  openBrowser?: (url: string) => Promise<void>
  startLoopback?: (onCallback: (url: URL) => Promise<LoopbackReply>) => Promise<LoopbackListener>
  /** Whole sign-in attempt timeout in milliseconds. */
  signInTimeoutMs?: number
  /** Refresh an access token this long before expiry. */
  refreshSkewMs?: number
  revokeAttempts?: number
  revokeBaseDelayMs?: number
  /** Bound on waiting for aborted in-flight requests to settle on sign-out. */
  drainTimeoutMs?: number
  onModelsUpdated?: (provider: string) => void
  warn?: (message: string) => void
}

/** Captured account binding for one prepared call. */
export interface PlanAccountSnapshot {
  registrationId: string
  epoch: number
}

/** Prepared metadata for one exact plan model call. */
export interface PreparedPlanCall {
  snapshot: PlanAccountSnapshot
  modelInfo: LlmResolvedModelInfo
  descriptor: PlanModelDescriptor
}

/** One registered in-flight request the service can abort and drain. */
export interface ActivePlanStream {
  controller: AbortController
  /** Mark the request finished and remove it from the active set. Idempotent. */
  release: () => void
}

/**
 * Narrow host capability exposed to presentation plugins. Every method returns
 * safe status projections; none exposes tokens, client ids, authorization
 * URLs, or callback secrets.
 */
export interface ChatgptPlanCapability {
  getStatus(): Promise<ChatgptPlanStatus>
  startSignIn(options?: StartSignInOptions): Promise<ChatgptPlanPendingStatus>
  cancelSignIn(attemptId?: string): Promise<ChatgptPlanStatus>
  submitCallbackUrl(attemptId: string, rawUrl: string): Promise<ChatgptPlanStatus>
  selectAccount(registrationId: string): Promise<ChatgptPlanStatus>
  refreshModels(): Promise<ChatgptPlanStatus>
  acknowledgeExplanation(): Promise<ChatgptPlanStatus>
  signOut(registrationId: string): Promise<ChatgptPlanStatus>
}

type PendingMode = 'register' | 'reauth' | 'enable-plan'

interface PendingAttempt {
  attemptId: string
  mode: PendingMode
  registrationId?: string
  expectedClientId?: string
  hostId: string
  state: string
  nonce: string
  codeVerifier: string
  redirectUri: string
  listener: LoopbackListener
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
  cleanupPromise?: Promise<void>
  startedAt: number
  expiresAt: number
  settled: boolean
  queue: Promise<void>
}

interface CallbackOutcome {
  ok: boolean
  code: string
  message: string
  /** Whether this outcome ended the pending attempt. */
  final: boolean
  cleanup?: () => Promise<void>
}

type RefreshOutcome =
  | { kind: 'ok'; accessToken: string; registration: StoredChatgptRegistration }
  | { kind: 'reauth' }
  | { kind: 'sign-in' }
  | { kind: 'cancelled' }
  | { kind: 'error'; error: ChatgptPlanError }

const DEFAULT_SIGN_IN_TIMEOUT_MS = 5 * 60_000
const DEFAULT_REFRESH_SKEW_MS = 60_000
const DEFAULT_REVOKE_ATTEMPTS = 3
const DEFAULT_REVOKE_BASE_DELAY_MS = 500
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000
const ISSUED_CLIENT_ID_PATTERN = /^[A-Za-z0-9_.-]{1,256}$/

function baseState(state: StoredChatgptPlanState): StoredChatgptPlanState {
  return {
    schemaVersion: 1,
    type: 'state',
    ...state.selectedRegistrationId === undefined ? {} : { selectedRegistrationId: state.selectedRegistrationId },
    ...state.explanationShown === true ? { explanationShown: true } : {},
    ...state.limitPaused === undefined || Object.keys(state.limitPaused).length === 0 ? {} : { limitPaused: { ...state.limitPaused } },
  }
}

/** State record with one account's limit pause cleared; an empty map is omitted. */
function stateAfterClearingLimitPause(state: StoredChatgptPlanState, registrationId: string): StoredChatgptPlanState {
  const { limitPaused, ...base } = baseState(state)
  if (limitPaused === undefined) return base
  const remaining = Object.fromEntries(
    Object.entries(limitPaused).filter(([id]) => id !== registrationId),
  )
  return Object.keys(remaining).length === 0 ? base : { ...base, limitPaused: remaining }
}

function cleanRegistration(registration: StoredChatgptRegistration): StoredChatgptRegistration {
  return {
    schemaVersion: 1,
    type: 'registration',
    id: registration.id,
    label: registration.label,
    issuer: registration.issuer,
    subject: registration.subject,
    ...registration.email === undefined ? {} : { email: registration.email },
    clientId: registration.clientId,
    hostId: registration.hostId,
    grantedScopes: [...registration.grantedScopes],
    createdAt: registration.createdAt,
    updatedAt: registration.updatedAt,
    ...registration.tokens === undefined ? {} : { tokens: { ...registration.tokens } },
    ...registration.reauthRequired === true ? { reauthRequired: true } : {},
    ...registration.revokedUnconfirmed === true ? { revokedUnconfirmed: true } : {},
    ...registration.lastSignOutAt === undefined ? {} : { lastSignOutAt: registration.lastSignOutAt },
  }
}

function isValidIssuedClientId(value: string): boolean {
  return !isDynamicClientId(value) && ISSUED_CLIENT_ID_PATTERN.test(value)
}

function safeOAuthMessage(error: unknown): string {
  if (error instanceof SiwcOAuthError) return sanitizeDiagnostic(error.message, 200)
  if (error instanceof Error) return sanitizeDiagnostic(error.message, 200)
  return 'unexpected error'
}

function callbackErrorMessage(error: unknown): string {
  if (!(error instanceof SiwcOAuthError)) return 'The callback URL could not be used.'
  switch (error.code) {
    case 'callback_state_mismatch':
      return 'The callback URL does not belong to the pending sign-in attempt.'
    case 'callback_redirect_mismatch':
      return 'The callback URL does not match this sign-in attempt\'s loopback address.'
    case 'callback_unexpected_secret':
      return 'Paste only the browser address-bar URL; tokens and codes are never accepted here.'
    case 'callback_missing_code':
      return 'The callback URL does not contain an authorization code.'
    case 'callback_invalid_url':
      return 'That is not a valid callback URL.'
    default:
      return 'The callback URL could not be used.'
  }
}

/**
 * Host-owned ChatGPT plan service. One instance owns one profile's sign-in
 * attempts, records, catalog cache, and in-flight request registry.
 */
export class ChatgptPlanService {
  private readonly store: ChatgptPlanStore
  private readonly oauth: SiwcOAuth
  private readonly fetchImpl: FetchLike
  private readonly clock: () => number
  private readonly openBrowser: (url: string) => Promise<void>
  private readonly startLoopback: (onCallback: (url: URL) => Promise<LoopbackReply>) => Promise<LoopbackListener>
  private readonly signInTimeoutMs: number
  private readonly refreshSkewMs: number
  private readonly revokeAttempts: number
  private readonly revokeBaseDelayMs: number
  private readonly drainTimeoutMs: number
  private readonly onModelsUpdated: ((provider: string) => void) | undefined
  private readonly warn: ((message: string) => void) | undefined

  private pending: PendingAttempt | undefined
  private disposed = false
  private startQueue: Promise<void> = Promise.resolve()
  /** Bumped when the selected account or a registration's auth state materially changes. */
  private selectionEpoch = 0
  private readonly signingOut = new Set<string>()
  private readonly runtimeReauth = new Set<string>()
  private readonly activeStreams = new Map<string, Set<{ controller: AbortController; done: Promise<void>; resolve: () => void }>>()
  private readonly registrationLocks = new Map<string, Promise<void>>()
  private readonly catalog = new Map<string, PlanModelDescriptor[]>()
  private readonly catalogErrors = new Map<string, string>()
  private readonly catalogVersions = new Map<string, number>()
  private readonly catalogInflight = new Map<string, { version: number; promise: Promise<PlanModelDescriptor[]> }>()

  constructor(options: ChatgptPlanServiceOptions) {
    this.store = new ChatgptPlanStore(options.credentials)
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.clock = options.now ?? Date.now
    this.openBrowser = options.openBrowser ?? openSystemBrowser
    this.startLoopback = options.startLoopback ?? startLoopbackListener
    this.signInTimeoutMs = options.signInTimeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS
    this.refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS
    this.revokeAttempts = options.revokeAttempts ?? DEFAULT_REVOKE_ATTEMPTS
    this.revokeBaseDelayMs = options.revokeBaseDelayMs ?? DEFAULT_REVOKE_BASE_DELAY_MS
    this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
    this.onModelsUpdated = options.onModelsUpdated
    this.warn = options.warn
    this.oauth = new SiwcOAuth({
      fetch: this.fetchImpl,
      now: this.clock,
      ...options.sleep === undefined ? {} : { sleep: options.sleep },
    })
  }

  /* ------------------------------------------------------------------ */
  /* Public capability                                                   */
  /* ------------------------------------------------------------------ */

  /** Safe status for Settings and the billing-path indicator. */
  async getStatus(): Promise<ChatgptPlanStatus> {
    const base = {
      usageUrl: CHATGPT_PLAN_USAGE_URL,
      settingsUrl: CHATGPT_PLAN_SETTINGS_URL,
      provider: { id: CHATGPT_PLAN_PROVIDER_ID, name: CHATGPT_PLAN_DISPLAY_NAME },
    }
    if (!this.store.available()) {
      return {
        available: false,
        state: 'signed-out',
        accounts: [],
        explanationShown: false,
        ...base,
      }
    }
    const state = await this.store.readState()
    const registrations = await this.store.listRegistrations()
    const limitPaused = state.limitPaused ?? {}
    const selectedId = state.selectedRegistrationId
    const selectedRegistration = selectedId === undefined
      ? undefined
      : registrations.find(registration => registration.id === selectedId)
    const accounts = registrations.map(registration => this.accountStatus(
      registration,
      registration.id === selectedId,
      limitPaused[registration.id],
    ))
    const selected = selectedRegistration === undefined
      ? undefined
      : accounts.find(account => account.id === selectedRegistration.id)
    const pending = this.pendingStatus()
    const catalogError = selectedId === undefined ? undefined : this.catalogErrors.get(selectedId)
    return {
      available: true,
      state: pending !== undefined ? 'connecting' : selected?.state ?? 'signed-out',
      ...selectedId === undefined ? {} : { selectedRegistrationId: selectedId },
      ...selected === undefined ? {} : { selected },
      accounts,
      ...pending === undefined ? {} : { pending },
      explanationShown: state.explanationShown === true,
      ...catalogError === undefined ? {} : { catalogError },
      ...base,
    }
  }

  /**
   * Start a new sign-in attempt. A new registration uses
   * `dynamic_agent_client`; a supplied registration reauthorizes (or enables
   * plan for) that saved account using its issued client id. Only one attempt
   * can be pending per profile; a second call supersedes the first.
   */
  startSignIn(options: StartSignInOptions = {}): Promise<ChatgptPlanPendingStatus> {
    const run = this.startQueue.then(() => this.startSignInInner(options))
    this.startQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Cancel the pending attempt by id (or any pending attempt when omitted). Idempotent. */
  async cancelSignIn(attemptId?: string): Promise<ChatgptPlanStatus> {
    const pending = this.pending
    if (pending !== undefined && (attemptId === undefined || attemptId === pending.attemptId)) {
      await this.cancelPending(pending)
    }
    return this.getStatus()
  }

  /**
   * Accept a pasted full loopback callback URL for the matching pending
   * attempt, with the same state/redirect/URI validation as the browser
   * callback. Never accepts tokens.
   */
  async submitCallbackUrl(attemptId: string, rawUrl: string): Promise<ChatgptPlanStatus> {
    const pending = this.pending
    if (pending === undefined || pending.attemptId !== attemptId || pending.settled) {
      throw new ChatgptPlanError(
        'There is no matching pending ChatGPT sign-in attempt. Start sign-in again.',
        CHATGPT_PLAN_CODES.signInInvalid,
      )
    }
    if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 8192) {
      throw new ChatgptPlanError('That is not a valid callback URL.', 'callback_invalid_url')
    }
    const outcome = await this.processCallback(pending, rawUrl)
    if (outcome.cleanup !== undefined) await outcome.cleanup()
    if (!outcome.ok) throw new ChatgptPlanError(outcome.message, outcome.code)
    return this.getStatus()
  }

  /** Select the active saved account and load its model catalog. */
  async selectAccount(registrationId: string): Promise<ChatgptPlanStatus> {
    this.assertUsable()
    if (!isRegistrationId(registrationId)) {
      throw new ChatgptPlanError('Unknown ChatGPT account registration.', CHATGPT_PLAN_CODES.accountChanged)
    }
    const registration = await this.store.readRegistration(registrationId)
    if (registration === undefined) {
      throw new ChatgptPlanError('That saved ChatGPT account no longer exists.', CHATGPT_PLAN_CODES.accountChanged)
    }
    const previous = await this.store.updateState((state) => {
      const next = { ...baseState(state), selectedRegistrationId: registrationId }
      return { next, result: state.selectedRegistrationId }
    })
    if (previous !== registrationId) this.selectionEpoch += 1
    // A pending reauth for a different account stays valid; switching does not
    // touch any other registration's credentials.
    this.invalidateCatalog(registrationId)
    await this.loadCatalogBestEffort(registrationId)
    this.notifyModelsUpdated()
    return this.getStatus()
  }

  /** Refresh the selected account's model list (explicit model-picker refresh). */
  async refreshModels(): Promise<ChatgptPlanStatus> {
    this.assertUsable()
    const state = await this.store.readState()
    const selectedId = state.selectedRegistrationId
    if (selectedId === undefined) {
      throw new ChatgptPlanError(
        'Sign in with ChatGPT before refreshing ChatGPT plan models.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    const registration = await this.store.readRegistration(selectedId)
    if (registration === undefined) {
      throw new ChatgptPlanError('The selected ChatGPT account no longer exists.', CHATGPT_PLAN_CODES.signInRequired)
    }
    this.invalidateCatalog(selectedId)
    try {
      await this.loadCatalog(registration)
    } catch (error) {
      if (error instanceof ChatgptPlanError) throw error
      throw new ChatgptPlanError('Could not refresh ChatGPT plan models.', CHATGPT_PLAN_CODES.modelsUnavailable)
    }
    await this.store.updateState(current => ({
      next: stateAfterClearingLimitPause(current, selectedId),
      result: undefined,
    }))
    this.notifyModelsUpdated()
    return this.getStatus()
  }

  /** Mark the one-time first-success explanation as shown. */
  async acknowledgeExplanation(): Promise<ChatgptPlanStatus> {
    this.assertUsable()
    await this.store.updateState((state) => {
      if (state.explanationShown === true) return { next: state, result: undefined }
      return { next: { ...baseState(state), explanationShown: true }, result: undefined }
    })
    return this.getStatus()
  }

  /**
   * Sign out one saved registration: stop new calls, cancel and drain its
   * in-flight requests, revoke the refresh token (bounded retry), clear local
   * tokens, and retain the non-secret account mapping and host id.
   */
  async signOut(registrationId: string): Promise<ChatgptPlanStatus> {
    this.assertUsable()
    if (!isRegistrationId(registrationId)) {
      throw new ChatgptPlanError('Unknown ChatGPT account registration.', CHATGPT_PLAN_CODES.accountChanged)
    }
    return this.withRegistrationLock(registrationId, () => this.signOutInner(registrationId))
  }

  /** Stop all background work and release any pending listener. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const pending = this.pending
    if (pending !== undefined) await this.cancelPending(pending)
    for (const entry of this.activeStreams.values()) {
      for (const stream of entry) stream.controller.abort(new Error('chatgpt-plan service disposed'))
    }
    this.activeStreams.clear()
    this.catalog.clear()
    this.catalogErrors.clear()
    this.catalogInflight.clear()
  }

  /* ------------------------------------------------------------------ */
  /* Adapter-facing surface                                              */
  /* ------------------------------------------------------------------ */

  /** Gate and prepare one exact plan model call, capturing the active account binding. */
  async preparePlanCall(model: string, signal?: AbortSignal): Promise<PreparedPlanCall> {
    this.assertUsable()
    if (signal?.aborted === true) {
      throw new ChatgptPlanError('ChatGPT plan request was cancelled.', 'ABORTED')
    }
    const epoch = this.selectionEpoch
    const state = await this.store.readState()
    const selectedId = state.selectedRegistrationId
    if (selectedId === undefined) {
      throw new ChatgptPlanError(
        'Sign in with ChatGPT in Settings to use the ChatGPT plan route.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    let registration = await this.store.readRegistration(selectedId)
    if (registration === undefined) {
      throw new ChatgptPlanError(
        'The selected ChatGPT account no longer exists. Select another account or sign in again.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    this.assertAccountUsable(registration, state)
    const descriptors = await this.loadCatalog(registration)
    if (this.selectionEpoch !== epoch) {
      throw new ChatgptPlanError(
        'The active ChatGPT account changed while the request was being prepared. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    const currentState = await this.store.readState()
    if (currentState.selectedRegistrationId !== selectedId) {
      throw new ChatgptPlanError(
        'The active ChatGPT account changed while the request was being prepared. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    registration = (await this.store.readRegistration(selectedId)) ?? registration
    this.assertAccountUsable(registration, currentState)
    const entry = descriptors.find(candidate => candidate.entry.slug === model)
    if (entry === undefined) {
      throw new ChatgptPlanError(
        `Model "${model}" is not available for the selected ChatGPT plan account. Refresh the model list or choose another model.`,
        CHATGPT_PLAN_CODES.modelUnavailable,
      )
    }
    const descriptor = buildPlanModel(entry.entry)
    return {
      snapshot: { registrationId: selectedId, epoch },
      modelInfo: buildPlanModelInfo(CHATGPT_PLAN_PROVIDER_ID, descriptor),
      descriptor,
    }
  }

  /**
   * Resolve the access token for an already-prepared call. Re-verifies the
   * account binding so a concurrent switch, sign-out, or state change can
   * never pair a prepared model with a different account's token.
   */
  async acquireInferenceAccess(
    snapshot: PlanAccountSnapshot,
    signal?: AbortSignal,
  ): Promise<{ accessToken: string; registration: StoredChatgptRegistration }> {
    this.assertUsable()
    if (signal?.aborted === true) {
      throw new ChatgptPlanError('ChatGPT plan request was cancelled.', 'ABORTED')
    }
    if (this.selectionEpoch !== snapshot.epoch) {
      throw new ChatgptPlanError(
        'The active ChatGPT account changed before this request was sent. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    const state = await this.store.readState()
    if (state.selectedRegistrationId !== snapshot.registrationId) {
      throw new ChatgptPlanError(
        'The active ChatGPT account changed before this request was sent. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    const registration = await this.store.readRegistration(snapshot.registrationId)
    if (registration === undefined) {
      throw new ChatgptPlanError(
        'The selected ChatGPT account no longer exists. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    this.assertAccountUsable(registration, state)
    const resolved = await this.resolveAccessToken(registration, signal)
    if (this.selectionEpoch !== snapshot.epoch) {
      throw new ChatgptPlanError(
        'The active ChatGPT account changed before this request was sent. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    const latestState = await this.store.readState()
    if (latestState.selectedRegistrationId !== snapshot.registrationId) {
      throw new ChatgptPlanError(
        'The active ChatGPT account changed before this request was sent. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    const latest = await this.store.readRegistration(snapshot.registrationId)
    if (latest === undefined) {
      throw new ChatgptPlanError(
        'The selected ChatGPT account no longer exists. Send the request again with the selected account.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    this.assertAccountUsable(latest, latestState)
    return { accessToken: resolved.accessToken, registration: latest }
  }

  /** Register one in-flight inference call so sign-out can abort and drain it. */
  registerActiveStream(registrationId: string): ActivePlanStream {
    const controller = new AbortController()
    let settled = false
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const entry = { controller, done, resolve: resolveDone }
    let set = this.activeStreams.get(registrationId)
    if (set === undefined) {
      set = new Set()
      this.activeStreams.set(registrationId, set)
    }
    set.add(entry)
    return {
      controller,
      release: () => {
        if (settled) return
        settled = true
        set?.delete(entry)
        if (set !== undefined && set.size === 0) this.activeStreams.delete(registrationId)
        resolveDone()
      },
    }
  }

  /** Apply state transitions implied by a mapped inference failure. */
  async onInferenceFailure(registrationId: string, failure: LlmFailure): Promise<void> {
    if (this.disposed) return
    if (failure.code === CHATGPT_PLAN_CODES.reauthRequired) {
      await this.markReauthRequired(registrationId)
    } else if (failure.code === CHATGPT_PLAN_CODES.limitReached) {
      await this.markLimitReached(registrationId)
    }
  }

  /** Account-specific model list for the dedicated route. */
  async listModels(): Promise<readonly LlmModelInfo[]> {
    this.assertUsable()
    if (!this.store.available()) return []
    const state = await this.store.readState()
    const selectedId = state.selectedRegistrationId
    if (selectedId === undefined) return []
    const registration = await this.store.readRegistration(selectedId)
    if (registration === undefined || registration.tokens === undefined) return []
    if (this.signingOut.has(selectedId) || registration.reauthRequired === true || this.runtimeReauth.has(selectedId)) return []
    if (!planScopesEnabled(registration.grantedScopes)) return []
    try {
      const descriptors = await this.loadCatalog(registration)
      return descriptors.map(descriptor => buildPlanModelListEntry(CHATGPT_PLAN_PROVIDER_ID, descriptor))
    } catch (error) {
      if (error instanceof ChatgptPlanError) throw llmErrorFromPlanError(error)
      throw error
    }
  }

  /** Exact model metadata resolved from the selected account's catalog. */
  async resolveModelInfo(model: string): Promise<LlmResolvedModelInfo> {
    const fallback: LlmResolvedModelInfo = { provider: CHATGPT_PLAN_PROVIDER_ID, id: model, name: model }
    if (this.disposed || !this.store.available()) return fallback
    try {
      const state = await this.store.readState()
      const selectedId = state.selectedRegistrationId
      if (selectedId === undefined) return fallback
      const registration = await this.store.readRegistration(selectedId)
      if (registration === undefined || registration.tokens === undefined) return fallback
      if (registration.reauthRequired === true || this.runtimeReauth.has(selectedId)) return fallback
      if (!planScopesEnabled(registration.grantedScopes)) return fallback
      const cached = this.catalog.get(selectedId)
      const descriptors = cached ?? await this.loadCatalog(registration)
      const descriptor = descriptors.find(candidate => candidate.entry.slug === model)
      return descriptor === undefined
        ? fallback
        : buildPlanModelInfo(CHATGPT_PLAN_PROVIDER_ID, descriptor)
    } catch {
      return fallback
    }
  }

  /* ------------------------------------------------------------------ */
  /* Sign-in orchestration                                               */
  /* ------------------------------------------------------------------ */

  private async startSignInInner(options: StartSignInOptions): Promise<ChatgptPlanPendingStatus> {
    this.assertUsable()
    if (!this.store.available()) {
      throw new ChatgptPlanError(
        'ChatGPT sign-in is unavailable because this profile has no credential store.',
        CHATGPT_PLAN_CODES.unavailable,
      )
    }
    await this.cancelPendingExisting('superseded by a new sign-in attempt')
    if (this.pending !== undefined) await this.cancelPending(this.pending)
    const hostId = await this.store.ensureHostId()

    let registration: StoredChatgptRegistration | undefined
    const requestedId = options.registrationId
    if (requestedId !== undefined) {
      if (!isRegistrationId(requestedId)) {
        throw new ChatgptPlanError('Unknown ChatGPT account registration.', CHATGPT_PLAN_CODES.accountChanged)
      }
      registration = await this.store.readRegistration(requestedId)
      if (registration === undefined) {
        throw new ChatgptPlanError('That saved ChatGPT account no longer exists.', CHATGPT_PLAN_CODES.accountChanged)
      }
      if (!isValidIssuedClientId(registration.clientId)) {
        throw new ChatgptPlanError(
          'The saved ChatGPT account has no usable issued client id. Sign in again to add it.',
          CHATGPT_PLAN_CODES.clientInvalid,
        )
      }
    }
    const mode: PendingMode = registration === undefined
      ? 'register'
      : registration.reauthRequired === true || planScopesEnabled(registration.grantedScopes)
        ? 'reauth'
        : 'enable-plan'
    const clientId = registration === undefined ? CHATGPT_PLAN_DYNAMIC_CLIENT_ID : registration.clientId
    const pkce = createPkce()
    const state = randomUrlSafeToken(32)
    const nonce = randomUrlSafeToken(32)
    const attemptId = randomUrlSafeToken(18)
    const controller = new AbortController()

    const attemptRef: { current: PendingAttempt | undefined } = { current: undefined }
    const listener = await this.startLoopback(async (url): Promise<LoopbackReply> => {
      if (attemptRef.current === undefined) {
        return { status: 503, body: 'ChatGPT sign-in is still starting. Return to the app and try again.' }
      }
      return this.handleLoopback(attemptRef.current, url)
    })
    const now = this.clock()
    const created: PendingAttempt = {
      attemptId,
      mode,
      ...registration === undefined ? {} : { registrationId: registration.id, expectedClientId: registration.clientId },
      hostId,
      state,
      nonce,
      codeVerifier: pkce.verifier,
      redirectUri: listener.redirectUri,
      listener,
      controller,
      startedAt: now,
      expiresAt: now + this.signInTimeoutMs,
      settled: false,
      queue: Promise.resolve(),
    }
    attemptRef.current = created
    this.pending = created
    const timer = setTimeout(() => { void this.expirePending(created) }, this.signInTimeoutMs)
    timer.unref?.()
    created.timer = timer

    const authorizeUrl = buildAuthorizeUrl({
      clientId,
      redirectUri: listener.redirectUri,
      state,
      nonce,
      codeChallenge: pkce.challenge,
      hostId,
      ...mode === 'register' ? { agentNameHint: CHATGPT_PLAN_PRODUCT_NAME } : {},
      ...registration?.tokens?.idToken === undefined ? {} : { idTokenHint: registration.tokens.idToken },
      ...registration?.email === undefined ? {} : { loginHint: registration.email },
      ...mode === 'enable-plan' || options.forceConsent === true ? { promptConsent: true } : {},
    })
    try {
      await this.openBrowser(authorizeUrl)
    } catch {
      if (this.pending === created) await this.cancelPending(created)
      throw new ChatgptPlanError(
        'Could not open the system browser for ChatGPT sign-in. Check the default browser and try again.',
        CHATGPT_PLAN_CODES.browserOpenFailed,
      )
    }
    if (this.pending !== created || created.settled) {
      await this.cancelPending(created)
      throw new ChatgptPlanError(
        'The ChatGPT sign-in attempt was cancelled before it started.',
        CHATGPT_PLAN_CODES.signInInvalid,
      )
    }
    return this.pendingStatusOf(created)
  }

  private async cancelPendingExisting(reason: string): Promise<void> {
    const existing = this.pending
    if (existing === undefined) return
    if (existing.settled) {
      this.pending = undefined
      return
    }
    if (existing.timer !== undefined) {
      clearTimeout(existing.timer)
      delete existing.timer
    }
    existing.settled = true
    this.pending = undefined
    existing.controller.abort(new Error(reason))
    await existing.listener.close().catch(() => {})
  }

  private pendingStatus(): ChatgptPlanPendingStatus | undefined {
    const pending = this.pending
    if (pending === undefined || pending.settled) return undefined
    return this.pendingStatusOf(pending)
  }

  private pendingStatusOf(pending: PendingAttempt): ChatgptPlanPendingStatus {
    return {
      attemptId: pending.attemptId,
      mode: pending.mode,
      ...pending.registrationId === undefined ? {} : { registrationId: pending.registrationId },
      startedAt: pending.startedAt,
      expiresAt: pending.expiresAt,
    }
  }

  private async expirePending(attempt: PendingAttempt): Promise<void> {
    if (this.pending !== attempt || attempt.settled) return
    await this.cancelPending(attempt)
  }

  /** Mark an attempt finished and return the cleanup to run once its reply is flushed. */
  private settleAttempt(attempt: PendingAttempt): () => Promise<void> {
    attempt.settled = true
    if (attempt.timer !== undefined) {
      clearTimeout(attempt.timer)
      delete attempt.timer
    }
    if (this.pending === attempt) this.pending = undefined
    return () => this.cleanupAttempt(attempt)
  }

  private cleanupAttempt(attempt: PendingAttempt): Promise<void> {
    if (attempt.cleanupPromise === undefined) {
      attempt.controller.abort(new Error('sign-in attempt finished'))
      attempt.cleanupPromise = attempt.listener.close().catch(() => {})
    }
    return attempt.cleanupPromise
  }

  private async cancelPending(attempt: PendingAttempt): Promise<void> {
    attempt.settled = true
    if (attempt.timer !== undefined) {
      clearTimeout(attempt.timer)
      delete attempt.timer
    }
    if (this.pending === attempt) this.pending = undefined
    attempt.controller.abort(new Error('sign-in cancelled'))
    await this.cleanupAttempt(attempt)
  }

  private async handleLoopback(attempt: PendingAttempt, url: URL): Promise<LoopbackReply> {
    if (attempt.settled || (this.pending !== attempt && this.pending !== undefined)) {
      return { status: 409, body: 'This ChatGPT sign-in attempt is no longer active. Return to the app and start sign-in again.' }
    }
    const outcome = await this.processCallback(attempt, url.toString())
    if (outcome.cleanup !== undefined) {
      const cleanup = outcome.cleanup
      // Let the HTTP response reach the browser before tearing down the socket.
      setTimeout(() => { void cleanup() }, 25)
    }
    return {
      status: outcome.ok ? 200 : 400,
      body: outcome.ok
        ? 'You are signed in to ChatGPT. You can close this tab and return to the app.'
        : `${outcome.message} You can close this tab and return to the app.`,
    }
  }

  private processCallback(attempt: PendingAttempt, rawUrl: string): Promise<CallbackOutcome> {
    const run = async (): Promise<CallbackOutcome> => {
      if (attempt.settled || this.pending !== attempt) {
        return {
          ok: false,
          code: CHATGPT_PLAN_CODES.signInInvalid,
          message: 'This sign-in attempt is no longer active. Start sign-in again.',
          final: false,
        }
      }
      let callback: SiwcCallback
      try {
        callback = parseCallbackUrl(rawUrl, { state: attempt.state, redirectUri: attempt.redirectUri })
      } catch (error) {
        const code = error instanceof SiwcOAuthError ? error.code : 'callback_invalid'
        return { ok: false, code, message: callbackErrorMessage(error), final: false }
      }
      if (callback.kind === 'error') {
        const denied = callback.error === 'access_denied'
        const cleanup = this.settleAttempt(attempt)
        return {
          ok: false,
          code: denied ? 'sign_in_denied' : 'oauth_error',
          message: denied
            ? 'ChatGPT sign-in was cancelled. No account was changed.'
            : `ChatGPT sign-in failed (${sanitizeDiagnostic(callback.error, 60)}). No account was changed.`,
          final: true,
          cleanup,
        }
      }

      let issuedClientId: string
      if (attempt.mode === 'register') {
        if (callback.clientId === undefined || !isValidIssuedClientId(callback.clientId)) {
          return {
            ok: false,
            code: 'callback_client_invalid',
            message: 'The sign-in response did not include a valid issued client ID. No account was changed.',
            final: true,
            cleanup: this.settleAttempt(attempt),
          }
        }
        issuedClientId = callback.clientId
      } else {
        const expected = attempt.expectedClientId
        if (expected === undefined || !isValidIssuedClientId(expected)) {
          return {
            ok: false,
            code: CHATGPT_PLAN_CODES.clientInvalid,
            message: 'The saved ChatGPT account has no usable issued client id. Sign in again to add it.',
            final: true,
            cleanup: this.settleAttempt(attempt),
          }
        }
        if (callback.clientId !== undefined && callback.clientId !== expected) {
          return {
            ok: false,
            code: 'callback_client_mismatch',
            message: 'The sign-in response does not match the selected ChatGPT account. No account was changed.',
            final: true,
            cleanup: this.settleAttempt(attempt),
          }
        }
        issuedClientId = expected
      }

      const cancelledOutcome = (): CallbackOutcome => ({
        ok: false,
        code: 'sign_in_cancelled',
        message: 'ChatGPT sign-in was cancelled. No account was changed.',
        final: true,
      })
      if (attempt.settled || this.pending !== attempt) return cancelledOutcome()

      let exchanged: SiwcCodeExchangeResult
      try {
        exchanged = await this.oauth.exchangeAuthorizationCode({
          clientId: issuedClientId,
          code: callback.code,
          redirectUri: attempt.redirectUri,
          codeVerifier: attempt.codeVerifier,
          signal: attempt.controller.signal,
        })
      } catch (error) {
        if (attempt.settled || this.pending !== attempt) return cancelledOutcome()
        const oauthError = error instanceof SiwcOAuthError ? error.oauthError : undefined
        const cleanup = this.settleAttempt(attempt)
        return {
          ok: false,
          code: oauthError === undefined ? 'exchange_failed' : `exchange_${oauthError}`,
          message: oauthError === 'invalid_grant'
            ? 'The sign-in code was rejected or expired. Start sign-in again. No account was changed.'
            : `Could not complete ChatGPT sign-in: ${safeOAuthMessage(error)}. No account was changed.`,
          final: true,
          cleanup,
        }
      }
      if (attempt.settled || this.pending !== attempt) return cancelledOutcome()

      const saved = attempt.mode === 'register' || attempt.registrationId === undefined
        ? undefined
        : await this.store.readRegistration(attempt.registrationId)
      if (attempt.mode !== 'register') {
        if (saved === undefined || attempt.registrationId === undefined) {
          return {
            ok: false,
            code: CHATGPT_PLAN_CODES.accountChanged,
            message: 'The saved ChatGPT account no longer exists. No account was changed.',
            final: true,
            cleanup: this.settleAttempt(attempt),
          }
        }
        if (saved.clientId !== issuedClientId) {
          return {
            ok: false,
            code: 'callback_client_mismatch',
            message: 'The sign-in response does not match the selected ChatGPT account. No account was changed.',
            final: true,
            cleanup: this.settleAttempt(attempt),
          }
        }
      }

      let verified: VerifiedIdToken
      try {
        verified = await this.oauth.verifyIdToken(exchanged.idToken, {
          clientId: issuedClientId,
          nonce: attempt.nonce,
          issuer: saved?.issuer ?? CHATGPT_PLAN_ISSUER,
          signal: attempt.controller.signal,
        })
      } catch (error) {
        if (attempt.settled || this.pending !== attempt) return cancelledOutcome()
        return {
          ok: false,
          code: 'id_token_invalid',
          message: `ChatGPT sign-in could not be verified: ${safeOAuthMessage(error)}. No account was changed.`,
          final: true,
          cleanup: this.settleAttempt(attempt),
        }
      }
      if (saved !== undefined && (verified.subject !== saved.subject || verified.issuer !== saved.issuer)) {
        return {
          ok: false,
          code: 'id_token_subject_mismatch',
          message: 'The signed-in ChatGPT account does not match the saved account. No account was changed.',
          final: true,
          cleanup: this.settleAttempt(attempt),
        }
      }
      if (attempt.settled || this.pending !== attempt) return cancelledOutcome()

      const now = this.clock()
      const grantedScopes = [...exchanged.scopes]
      const tokens: StoredChatgptTokens = {
        accessToken: exchanged.accessToken,
        refreshToken: exchanged.refreshToken,
        idToken: exchanged.idToken,
        expiresAt: now + exchanged.expiresIn * 1000,
      }
      let registrationId: string
      try {
        if (attempt.mode === 'register') {
          registrationId = await this.createNewRegistration({ attempt, verified, issuedClientId, grantedScopes, tokens, now })
        } else {
          registrationId = await this.updateExistingRegistration({
            attempt,
            saved: saved as StoredChatgptRegistration,
            verified,
            grantedScopes,
            tokens,
            now,
          })
        }
      } catch (error) {
        if (attempt.settled || this.pending !== attempt) return cancelledOutcome()
        const message = error instanceof ChatgptPlanError
          ? error.message
          : 'Could not save the ChatGPT sign-in locally. No account was changed.'
        return {
          ok: false,
          code: error instanceof ChatgptPlanError ? error.code : 'storage_failed',
          message: message.endsWith('No account was changed.') ? message : `${message} No account was changed.`,
          final: true,
          cleanup: this.settleAttempt(attempt),
        }
      }
      if (attempt.settled || this.pending !== attempt) {
        // A cancel raced the local write; the validated registration remains
        // saved but is not made active.
        return cancelledOutcome()
      }
      await this.store.updateState((state) => {
        const next = stateAfterClearingLimitPause(state, registrationId)
        if (attempt.mode === 'register' || state.selectedRegistrationId === undefined || state.selectedRegistrationId === registrationId) {
          next.selectedRegistrationId = registrationId
        }
        return { next, result: undefined }
      })
      this.runtimeReauth.delete(registrationId)
      this.selectionEpoch += 1
      this.invalidateCatalog(registrationId)
      await this.loadCatalogBestEffort(registrationId)
      this.notifyModelsUpdated()
      return {
        ok: true,
        code: 'ok',
        message: 'You are signed in to ChatGPT. Return to the app.',
        final: true,
        cleanup: this.settleAttempt(attempt),
      }
    }
    const result = attempt.queue.then(run)
    attempt.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private async createNewRegistration(input: {
    attempt: PendingAttempt
    verified: VerifiedIdToken
    issuedClientId: string
    grantedScopes: string[]
    tokens: StoredChatgptTokens
    now: number
  }): Promise<string> {
    const { attempt, verified, issuedClientId, grantedScopes, tokens, now } = input
    for (let index = 0; index < 5; index++) {
      const id = `reg-${randomBytes(8).toString('hex')}`
      const suffix = id.slice(-4)
      const label = verified.email === undefined ? `ChatGPT account (${suffix})` : `${verified.email} (${suffix})`
      const registration: StoredChatgptRegistration = {
        schemaVersion: 1,
        type: 'registration',
        id,
        label,
        issuer: verified.issuer,
        subject: verified.subject,
        ...verified.email === undefined ? {} : { email: verified.email },
        clientId: issuedClientId,
        hostId: attempt.hostId,
        grantedScopes,
        createdAt: now,
        updatedAt: now,
        tokens,
      }
      try {
        await this.store.createRegistration(registration)
        return id
      } catch (error) {
        if (error instanceof ChatgptPlanError && error.code === CHATGPT_PLAN_CODES.accountChanged) continue
        throw error
      }
    }
    throw new Error('chatgpt-plan: could not allocate a unique registration id')
  }

  private async updateExistingRegistration(input: {
    attempt: PendingAttempt
    saved: StoredChatgptRegistration
    verified: VerifiedIdToken
    grantedScopes: string[]
    tokens: StoredChatgptTokens
    now: number
  }): Promise<string> {
    const { saved, verified, grantedScopes, tokens, now } = input
    let found = false
    await this.store.modifyRegistration(saved.id, async (current) => {
      if (current === undefined) return { result: undefined }
      if (current.subject !== saved.subject || current.issuer !== saved.issuer || current.clientId !== saved.clientId) {
        return { result: undefined }
      }
      found = true
      const email = verified.email ?? current.email
      const next = cleanRegistration({
        ...current,
        issuer: verified.issuer,
        subject: verified.subject,
        ...email === undefined ? {} : { email },
        hostId: input.attempt.hostId,
        grantedScopes: [...grantedScopes],
        updatedAt: now,
        tokens: { ...tokens },
      })
      // A fresh validation clears terminal-failure and unconfirmed-revocation flags.
      delete next.reauthRequired
      delete next.revokedUnconfirmed
      return { next, result: undefined }
    })
    if (!found) {
      throw new ChatgptPlanError('The saved ChatGPT account changed during sign-in.', CHATGPT_PLAN_CODES.accountChanged)
    }
    return saved.id
  }

  /* ------------------------------------------------------------------ */
  /* Account state, gate, and tokens                                     */
  /* ------------------------------------------------------------------ */

  private assertUsable(): void {
    if (this.disposed) {
      throw new ChatgptPlanError(
        'The ChatGPT plan capability is unavailable in this profile.',
        CHATGPT_PLAN_CODES.unavailable,
      )
    }
  }

  private accountStatus(
    registration: StoredChatgptRegistration,
    selected: boolean,
    limitPausedAt: number | undefined,
  ): ChatgptPlanAccountStatus {
    const tokensPresent = registration.tokens !== undefined
    const reauthRequired = registration.reauthRequired === true || this.runtimeReauth.has(registration.id)
    const state = this.accountStateOf(registration, limitPausedAt)
    return {
      id: registration.id,
      label: registration.label,
      ...registration.email === undefined ? {} : { email: registration.email },
      planEnabled: planScopesEnabled(registration.grantedScopes),
      grantedScopes: [...registration.grantedScopes],
      state,
      selected,
      reauthRequired,
      tokensPresent,
      revocationUnconfirmed: registration.revokedUnconfirmed === true,
      ...limitPausedAt === undefined ? {} : { limitPausedAt },
      ...registration.lastSignOutAt === undefined ? {} : { lastSignOutAt: registration.lastSignOutAt },
    }
  }

  private accountStateOf(registration: StoredChatgptRegistration, limitPausedAt: number | undefined): ChatgptPlanAccountState {
    if (this.signingOut.has(registration.id)) return 'signed-out'
    if (registration.reauthRequired === true || this.runtimeReauth.has(registration.id)) return 'reauth-required'
    if (registration.tokens === undefined) return 'signed-out'
    if (!planScopesEnabled(registration.grantedScopes)) return 'plan-disabled'
    if (limitPausedAt !== undefined) return 'limit'
    return 'connected'
  }

  private assertAccountUsable(registration: StoredChatgptRegistration, state: StoredChatgptPlanState): void {
    if (this.signingOut.has(registration.id)) {
      throw new ChatgptPlanError(
        'The selected ChatGPT account is signing out. Select another account or sign in again.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    if (registration.reauthRequired === true || this.runtimeReauth.has(registration.id)) {
      throw new ChatgptPlanError(
        'The ChatGPT sign-in needs to be renewed. Open Settings and sign in with ChatGPT again.',
        CHATGPT_PLAN_CODES.reauthRequired,
      )
    }
    if (registration.tokens === undefined) {
      throw new ChatgptPlanError(
        'Sign in with ChatGPT in Settings to use the ChatGPT plan route.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    if (!planScopesEnabled(registration.grantedScopes)) {
      throw new ChatgptPlanError(
        'ChatGPT plan permission is not enabled for this sign-in. Enable ChatGPT plan in Settings, or choose another billing path.',
        CHATGPT_PLAN_CODES.notEnabled,
      )
    }
    const pausedAt = state.limitPaused?.[registration.id]
    if (pausedAt !== undefined) {
      throw new ChatgptPlanError(
        `You've reached your ChatGPT plan usage limit. Check your usage at ${CHATGPT_PLAN_USAGE_URL} and try again later.`,
        CHATGPT_PLAN_CODES.limitReached,
      )
    }
  }

  private transientRefreshError(error: unknown): ChatgptPlanError {
    if (error instanceof SiwcOAuthError) {
      if (error.kind === 'timeout') {
        return new ChatgptPlanError('Renewing the ChatGPT sign-in timed out. Try again.', 'TIMEOUT')
      }
      if (error.status === 429) {
        return new ChatgptPlanError('Renewing the ChatGPT sign-in was rate-limited. Try again shortly.', 'RATE_LIMIT', { status: 429 })
      }
      if (error.status !== undefined && error.status >= 500) {
        return new ChatgptPlanError('OpenAI is temporarily unavailable while renewing the ChatGPT sign-in. Try again shortly.', 'SERVER', { status: error.status })
      }
      return new ChatgptPlanError('Could not reach OpenAI to renew the ChatGPT sign-in. Check the network and try again.', 'TRANSPORT')
    }
    return new ChatgptPlanError('Could not renew the ChatGPT sign-in. Check the network and try again.', 'TRANSPORT')
  }

  private async resolveAccessToken(
    initial: StoredChatgptRegistration,
    signal?: AbortSignal,
  ): Promise<{ accessToken: string; registration: StoredChatgptRegistration }> {
    if (initial.tokens === undefined) {
      throw new ChatgptPlanError(
        'Sign in with ChatGPT in Settings to use the ChatGPT plan route.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    if (initial.reauthRequired === true || this.runtimeReauth.has(initial.id)) {
      throw new ChatgptPlanError(
        'The ChatGPT sign-in needs to be renewed. Open Settings and sign in with ChatGPT again.',
        CHATGPT_PLAN_CODES.reauthRequired,
      )
    }
    if (signal?.aborted === true) {
      throw new ChatgptPlanError('ChatGPT plan request was cancelled.', 'ABORTED')
    }
    if (initial.tokens.expiresAt - this.clock() > this.refreshSkewMs) {
      return { accessToken: initial.tokens.accessToken, registration: initial }
    }
    const snapshotExpiresAt = initial.tokens.expiresAt
    const { result } = await this.store.modifyRegistration<RefreshOutcome>(initial.id, async (current) => {
      if (current === undefined || current.tokens === undefined) {
        return { result: { kind: 'sign-in' } }
      }
      if (current.reauthRequired === true) {
        return { result: { kind: 'reauth' } }
      }
      const now = this.clock()
      if (current.tokens.expiresAt !== snapshotExpiresAt && current.tokens.expiresAt - now > this.refreshSkewMs) {
        return { result: { kind: 'ok', accessToken: current.tokens.accessToken, registration: current } }
      }
      try {
        const refreshed = await this.oauth.refreshAccessToken({
          clientId: current.clientId,
          refreshToken: current.tokens.refreshToken,
          ...signal === undefined ? {} : { signal },
        })
        let idToken = current.tokens.idToken
        if (refreshed.idToken !== undefined) {
          const verified = await this.oauth.verifyIdToken(refreshed.idToken, {
            clientId: current.clientId,
            issuer: current.issuer,
            ...signal === undefined ? {} : { signal },
          })
          if (verified.subject !== current.subject || verified.issuer !== current.issuer) {
            throw new SiwcOAuthError(
              'The renewed ChatGPT ID token does not match the saved account',
              'refresh_id_token_mismatch',
              { kind: 'id_token' },
            )
          }
          idToken = refreshed.idToken
        }
        const grantedScopes = refreshed.scopes === undefined ? [...current.grantedScopes] : [...refreshed.scopes]
        const next = cleanRegistration({
          ...current,
          grantedScopes,
          updatedAt: this.clock(),
          tokens: {
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken ?? current.tokens.refreshToken,
            idToken,
            expiresAt: this.clock() + refreshed.expiresIn * 1000,
          },
        })
        delete next.reauthRequired
        delete next.revokedUnconfirmed
        return {
          next,
          result: { kind: 'ok', accessToken: refreshed.accessToken, registration: next },
        }
      } catch (error) {
        if (error instanceof SiwcOAuthError && error.kind === 'cancelled') {
          return { result: { kind: 'cancelled' } }
        }
        if (error instanceof SiwcOAuthError && error.kind === 'id_token') {
          const cleared = this.clearedForReauth(current, now)
          return { next: cleared, result: { kind: 'reauth' } }
        }
        const classification = classifyRefreshFailure(error)
        if (classification === 'terminal-grant' || classification === 'terminal-client') {
          const cleared = this.clearedForReauth(current, now)
          return { next: cleared, result: { kind: 'reauth' } }
        }
        if (classification === 'transient') {
          return { result: { kind: 'error', error: this.transientRefreshError(error) } }
        }
        const detail = error instanceof SiwcOAuthError && error.oauthError !== undefined
          ? ` (${sanitizeDiagnostic(error.oauthError, 60)})`
          : ''
        return {
          result: {
            kind: 'error',
            error: new ChatgptPlanError(
              `Could not renew the ChatGPT sign-in${detail}. Try again or sign in again.`,
              CHATGPT_PLAN_CODES.requestFailed,
            ),
          },
        }
      }
    })
    switch (result.kind) {
      case 'ok':
        return { accessToken: result.accessToken, registration: result.registration }
      case 'sign-in':
        throw new ChatgptPlanError(
          'Sign in with ChatGPT in Settings to use the ChatGPT plan route.',
          CHATGPT_PLAN_CODES.signInRequired,
        )
      case 'reauth':
        await this.noteReauthDetected(initial.id)
        throw new ChatgptPlanError(
          'The ChatGPT sign-in needs to be renewed. Open Settings and sign in with ChatGPT again.',
          CHATGPT_PLAN_CODES.reauthRequired,
        )
      case 'cancelled':
        throw new ChatgptPlanError('ChatGPT plan request was cancelled.', 'ABORTED')
      case 'error':
        throw result.error
    }
  }

  private clearedForReauth(current: StoredChatgptRegistration, now: number): StoredChatgptRegistration {
    const next = cleanRegistration({ ...current, updatedAt: now })
    delete next.tokens
    delete next.revokedUnconfirmed
    next.reauthRequired = true
    return next
  }

  private async noteReauthDetected(registrationId: string): Promise<void> {
    this.runtimeReauth.add(registrationId)
    this.invalidateCatalog(registrationId)
    this.selectionEpoch += 1
    this.notifyModelsUpdated()
  }

  private async markReauthRequired(registrationId: string): Promise<void> {
    if (this.disposed) return
    this.runtimeReauth.add(registrationId)
    try {
      await this.store.modifyRegistration(registrationId, async (current) => {
        if (current === undefined || current.reauthRequired === true) return { result: undefined }
        return {
          next: cleanRegistration({ ...current, reauthRequired: true, updatedAt: this.clock() }),
          result: undefined,
        }
      })
    } catch (error) {
      this.warn?.(`chatgpt-plan: could not record reauthorization state (${error instanceof Error ? error.message : 'unknown error'})`)
    }
    this.invalidateCatalog(registrationId)
    this.selectionEpoch += 1
    this.notifyModelsUpdated()
  }

  private async markLimitReached(registrationId: string): Promise<void> {
    if (this.disposed) return
    try {
      await this.store.updateState((state) => {
        const limitPaused = { ...state.limitPaused, [registrationId]: this.clock() }
        return { next: { ...baseState(state), limitPaused }, result: undefined }
      })
    } catch (error) {
      this.warn?.(`chatgpt-plan: could not record ChatGPT plan limit pause (${error instanceof Error ? error.message : 'unknown error'})`)
    }
  }

  private notifyModelsUpdated(): void {
    try {
      this.onModelsUpdated?.(CHATGPT_PLAN_PROVIDER_ID)
    } catch (error) {
      this.warn?.(`chatgpt-plan: models-updated listener failed (${error instanceof Error ? error.message : 'unknown error'})`)
    }
  }

  /* ------------------------------------------------------------------ */
  /* Catalog                                                             */
  /* ------------------------------------------------------------------ */

  private invalidateCatalog(registrationId: string): void {
    this.catalog.delete(registrationId)
    this.catalogErrors.delete(registrationId)
    this.catalogInflight.delete(registrationId)
    this.catalogVersions.set(registrationId, (this.catalogVersions.get(registrationId) ?? 0) + 1)
  }

  private async loadCatalogBestEffort(registrationId: string): Promise<void> {
    try {
      const registration = await this.store.readRegistration(registrationId)
      if (registration === undefined) return
      await this.loadCatalog(registration)
    } catch {
      // The error is recorded with the catalog and surfaced through status or listModels.
    }
  }

  private loadCatalog(registration: StoredChatgptRegistration): Promise<PlanModelDescriptor[]> {
    const cached = this.catalog.get(registration.id)
    if (cached !== undefined) return Promise.resolve(cached)
    const version = this.catalogVersions.get(registration.id) ?? 0
    const inflight = this.catalogInflight.get(registration.id)
    if (inflight !== undefined && inflight.version === version) return inflight.promise
    const promise = this.fetchCatalog(registration, version).finally(() => {
      if (this.catalogInflight.get(registration.id)?.version === version) this.catalogInflight.delete(registration.id)
    })
    this.catalogInflight.set(registration.id, { version, promise })
    return promise
  }

  private async fetchCatalog(registration: StoredChatgptRegistration, version: number): Promise<PlanModelDescriptor[]> {
    if (registration.tokens === undefined) {
      throw new ChatgptPlanError(
        'Sign in with ChatGPT in Settings to use the ChatGPT plan route.',
        CHATGPT_PLAN_CODES.signInRequired,
      )
    }
    if (registration.reauthRequired === true) {
      throw new ChatgptPlanError(
        'The ChatGPT sign-in needs to be renewed. Open Settings and sign in with ChatGPT again.',
        CHATGPT_PLAN_CODES.reauthRequired,
      )
    }
    if (!planScopesEnabled(registration.grantedScopes)) {
      throw new ChatgptPlanError(
        'ChatGPT plan permission is not enabled for this sign-in. Enable ChatGPT plan in Settings, or choose another billing path.',
        CHATGPT_PLAN_CODES.notEnabled,
      )
    }
    const access = await this.resolveAccessToken(registration)
    if ((this.catalogVersions.get(registration.id) ?? 0) !== version) {
      throw new ChatgptPlanError(
        'The ChatGPT account changed while its models were loading. Refresh the model list.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    const result = await requestPlanModels({ fetch: this.fetchImpl, accessToken: access.accessToken })
    if ((this.catalogVersions.get(registration.id) ?? 0) !== version) {
      throw new ChatgptPlanError(
        'The ChatGPT account changed while its models were loading. Refresh the model list.',
        CHATGPT_PLAN_CODES.accountChanged,
      )
    }
    if (!result.ok) {
      const mapping = mapPlanModelsFailure(result)
      if (mapping.action === 'reauth') {
        await this.markReauthRequired(registration.id)
      } else if (mapping.action === 'limit') {
        await this.markLimitReached(registration.id)
      }
      const failure = mapping.failure
      const error = new ChatgptPlanError(failure.message, failure.code, {
        ...failure.status === undefined ? {} : { status: failure.status },
        ...failure.requestId === undefined ? {} : { requestId: failure.requestId },
        ...failure.providerErrorCode === undefined ? {} : { providerErrorCode: failure.providerErrorCode },
      })
      this.catalogErrors.set(registration.id, error.message)
      throw error
    }
    const descriptors = result.models.map(entry => buildPlanModel(entry))
    this.catalog.set(registration.id, descriptors)
    this.catalogErrors.delete(registration.id)
    return descriptors
  }

  /* ------------------------------------------------------------------ */
  /* Sign-out                                                            */
  /* ------------------------------------------------------------------ */

  private async signOutInner(registrationId: string): Promise<ChatgptPlanStatus> {
    const existing = await this.store.readRegistration(registrationId)
    if (existing === undefined) return this.getStatus()
    const pending = this.pending
    if (pending !== undefined && pending.registrationId === registrationId) {
      await this.cancelPending(pending)
    }
    this.signingOut.add(registrationId)
    try {
      await this.abortAndDrain(registrationId)
      await this.store.modifyRegistration(registrationId, async (current) => {
        if (current === undefined) return { result: undefined }
        const tokens = current.tokens
        let confirmed = true
        if (tokens !== undefined) {
          const revoked = await this.oauth.revokeRefreshToken({
            clientId: current.clientId,
            refreshToken: tokens.refreshToken,
            attempts: this.revokeAttempts,
            baseDelayMs: this.revokeBaseDelayMs,
          })
          confirmed = revoked.confirmed
        }
        const now = this.clock()
        const next = cleanRegistration({ ...current, updatedAt: now, lastSignOutAt: now })
        delete next.tokens
        delete next.reauthRequired
        if (confirmed) delete next.revokedUnconfirmed
        else next.revokedUnconfirmed = true
        return { next, result: undefined }
      })
      await this.store.updateState(state => ({
        next: stateAfterClearingLimitPause(state, registrationId),
        result: undefined,
      }))
      this.runtimeReauth.delete(registrationId)
      this.invalidateCatalog(registrationId)
      this.selectionEpoch += 1
      this.notifyModelsUpdated()
      return this.getStatus()
    } finally {
      this.signingOut.delete(registrationId)
    }
  }

  private async abortAndDrain(registrationId: string): Promise<void> {
    const set = this.activeStreams.get(registrationId)
    if (set === undefined || set.size === 0) return
    const entries = [...set]
    for (const entry of entries) entry.controller.abort(new Error('ChatGPT account signed out'))
    await Promise.race([
      Promise.allSettled(entries.map(entry => entry.done)),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.drainTimeoutMs)
        timer.unref?.()
      }),
    ])
  }

  private async withRegistrationLock<T>(registrationId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.registrationLocks.get(registrationId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.registrationLocks.set(registrationId, tail)
    await previous
    try {
      return await run()
    } finally {
      release()
      if (this.registrationLocks.get(registrationId) === tail) this.registrationLocks.delete(registrationId)
    }
  }
}

/** Type guard for plain records received from untrusted JSON (kept for callers). */
export function isChatgptPlanRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
}

/** Unused re-export guard so tree-shaking keeps the catalog helper types available. */
export type { PlanCatalogEntry }
