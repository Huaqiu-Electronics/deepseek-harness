/**
 * Process-local inference admission and route health for managed LLM routes.
 *
 * The controller is dormant until a provider plugin registers a route policy.
 * It gates the actual LLM dispatch boundary (`llm/stream`), never a turn or
 * agent lifetime, so direct stream callers share the same bound as retried
 * loop calls. State is process-local and intentionally cleared on restart.
 *
 * @module @deepseek-ai/dsh-llm-retry/admission
 */

import { randomUUID } from 'node:crypto'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Circuit breaker thresholds for one managed route. */
export interface LlmCircuitConfig {
  /** Consecutive eligible route-attributable failures that open the circuit. */
  failureThreshold: number
  /** Sliding window in which qualifying failures are counted. */
  failureWindowMs: number
  /** Initial cooldown after opening. */
  initialCooldownMs: number
  /** Upper bound for doubled cooldowns after failed probes. */
  maxCooldownMs: number
  /** Nonnegative recovery jitter added once per cooldown window. */
  recoveryJitterMs: number
}

/** Admission and health policy registered for one provider route. */
export interface LlmRoutePolicy {
  /** Registered provider route name (for example `huaqiu`). */
  provider: string
  /** Normalized managed endpoint identity; keeps unrelated endpoints distinct. */
  endpoint?: string
  /** Maximum simultaneous dispatches for this route in this process (default 2). */
  maxConcurrent?: number
  /** Maximum time one dispatch may wait for a local permit (default 120000). */
  maxAdmissionWaitMs?: number
  /** Optional circuit overrides. */
  circuit?: Partial<LlmCircuitConfig>
}

/** Non-serializable deterministic hooks used by tests. */
export interface LlmAdmissionInternals {
  /** Monotonic clock in milliseconds. */
  now?: () => number
  /** Random sample in [0, 1) used for recovery jitter. */
  random?: () => number
}

/** Observable route circuit phase. */
export type CircuitPhase = 'closed' | 'open' | 'half-open'

/** Settled outcome of one admitted dispatch. */
export type AdmissionOutcome =
  | { readonly kind: 'success' }
  | { readonly kind: 'failure'; readonly failure: LlmFailure }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'ignored' }

/** One admitted dispatch permit. Release is idempotent. */
export interface AdmissionLease {
  /** Opaque correlation id for sanitized diagnostics. */
  readonly correlationId: string
  /** Route generation captured at admission. */
  readonly generation: number
  /** Settle the dispatch and release its permit. */
  release(outcome: AdmissionOutcome): void
}

/** Sanitized logger surface; never receives prompts, URLs with credentials, or tokens. */
export interface AdmissionLogger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  debug?(message: string, fields?: Record<string, unknown>): void
}

interface Lease extends AdmissionLease {
  released: boolean
  readonly probe: boolean
  readonly routeKey: string
}

const DEFAULT_MAX_CONCURRENT = 2
const DEFAULT_MAX_ADMISSION_WAIT_MS = 120_000
const DEFAULT_CIRCUIT: LlmCircuitConfig = Object.freeze({
  failureThreshold: 3,
  failureWindowMs: 60_000,
  initialCooldownMs: 30_000,
  maxCooldownMs: 120_000,
  recoveryJitterMs: 10_000,
})
/** Maximum server-supplied eligibility delay retained for later sends. */
export const MAX_RETAINED_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000
const SANITY_MAX_DELAY_MS = 2_147_483_647

/** Provider payload codes treated as route-wide server evidence. */
const ROUTE_WIDE_SERVER_CODES: ReadonlySet<string> = new Set([
  'service_unavailable',
  'server_error',
  'overloaded',
])

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(`llm-retry: ${name} must be a positive safe integer`)
  }
  return resolved
}

function nonNegative(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved < 0 || resolved > SANITY_MAX_DELAY_MS) {
    throw new Error(`llm-retry: ${name} must be a non-negative finite number`)
  }
  return resolved
}

function resolveCircuit(config: Partial<LlmCircuitConfig> | undefined): LlmCircuitConfig {
  return {
    failureThreshold: positiveInteger(config?.failureThreshold, DEFAULT_CIRCUIT.failureThreshold, 'circuit.failureThreshold'),
    failureWindowMs: positiveInteger(config?.failureWindowMs, DEFAULT_CIRCUIT.failureWindowMs, 'circuit.failureWindowMs'),
    initialCooldownMs: positiveInteger(config?.initialCooldownMs, DEFAULT_CIRCUIT.initialCooldownMs, 'circuit.initialCooldownMs'),
    maxCooldownMs: positiveInteger(config?.maxCooldownMs, DEFAULT_CIRCUIT.maxCooldownMs, 'circuit.maxCooldownMs'),
    recoveryJitterMs: nonNegative(config?.recoveryJitterMs, DEFAULT_CIRCUIT.recoveryJitterMs, 'circuit.recoveryJitterMs'),
  }
}

/**
 * Whether a terminal failure is attributable to the managed route for shared
 * route health. Local network/TLS failures, cancellations, account throttles,
 * auth/quota errors and unclassified transport failures are excluded.
 * @param failure - normalized provider or transport failure.
 * @returns true only for explicit route-wide server evidence.
 */
export function isRouteAttributableFailure(
  failure: Pick<LlmFailure, 'code' | 'status' | 'providerErrorCode'>,
): boolean {
  // A specific account or validation failure takes precedence over the HTTP status.
  if (failure.code !== 'SERVER') return false
  if (failure.status === 502 || failure.status === 503 || failure.status === 504) return true
  if (failure.providerErrorCode !== undefined && ROUTE_WIDE_SERVER_CODES.has(failure.providerErrorCode)) return true
  return false
}

interface Waiter {
  readonly priority: number
  readonly sequence: number
  readonly signal: AbortSignal | undefined
  readonly resolve: (lease: Lease) => void
  readonly reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | undefined
  onAbort: (() => void) | undefined
  settled: boolean
}

interface ResolvedRoutePolicy {
  readonly provider: string
  readonly endpoint: string | undefined
  readonly maxConcurrent: number
  readonly maxAdmissionWaitMs: number
  readonly circuit: LlmCircuitConfig
}

interface RouteState {
  readonly key: string
  policy: ResolvedRoutePolicy
  phase: CircuitPhase
  generation: number
  failureTimes: number[]
  openUntil: number
  cooldownMs: number
  probeInFlight: boolean
  active: number
  queue: Waiter[]
  retryAfterUntil: number
  sequence: number
}

function routeKeyOf(provider: string, endpoint: string | undefined): string {
  if (endpoint === undefined || endpoint === '') return `${provider}@*`
  let normalized = endpoint.replace(/\/+$/, '').toLowerCase()
  try {
    const parsed = new URL(endpoint)
    // Drop userinfo, query and fragment so diagnostics never carry credentials.
    normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase()
  } catch {
    // Non-URL endpoint identities stay as a plain normalized string.
  }
  return `${provider}@${normalized}`
}

function priorityOf(options: Pick<GenerateOptions, 'purpose'>): number {
  // Foreground conversation calls leave `purpose` unset. Known auxiliary
  // purposes queue behind foreground work; metadata-poor callers fall back to
  // FIFO within the foreground class rather than being reclassified.
  const purpose: unknown = options.purpose
  if (typeof purpose !== 'string' || purpose === '') return 0
  if (purpose.toLowerCase().includes('subagent')) return 1
  return 2
}

function abortError(signal: AbortSignal): LlmError {
  return new LlmError('request aborted while waiting for an AI request slot', 'ABORTED', { cause: signal.reason })
}

/**
 * Process-local admission permits, Retry-After eligibility and circuit health.
 */
export class LlmAdmissionController {
  private readonly routes = new Map<string, RouteState>()
  private readonly recoveryDeadlines = new WeakMap<AbortSignal, number>()
  private readonly now: () => number
  private readonly random: () => number
  private disposed = false

  /**
   * @param logger - optional sanitized diagnostic sink.
   * @param internals - deterministic clock and random hooks for tests.
   */
  constructor(
    private readonly logger?: AdmissionLogger,
    internals: LlmAdmissionInternals = {},
  ) {
    this.now = internals.now ?? (() => performance.now())
    this.random = internals.random ?? Math.random
  }

  /**
   * Register or replace the admission policy for one provider route.
   * @param policy - managed route policy.
   * @returns disposer removing the registration when idle.
   */
  registerRoute(policy: LlmRoutePolicy): () => void {
    const resolved: ResolvedRoutePolicy = {
      provider: policy.provider,
      endpoint: policy.endpoint,
      maxConcurrent: positiveInteger(policy.maxConcurrent, DEFAULT_MAX_CONCURRENT, 'maxConcurrent'),
      maxAdmissionWaitMs: positiveInteger(policy.maxAdmissionWaitMs, DEFAULT_MAX_ADMISSION_WAIT_MS, 'maxAdmissionWaitMs'),
      circuit: resolveCircuit(policy.circuit),
    }
    const key = routeKeyOf(policy.provider, policy.endpoint)
    const existing = this.routes.get(key)
    if (existing !== undefined) {
      existing.policy = resolved
      return () => { /* replaced registration keeps the shared route state */ }
    }
    this.routes.set(key, {
      key,
      policy: resolved,
      phase: 'closed',
      generation: 0,
      failureTimes: [],
      openUntil: 0,
      cooldownMs: resolved.circuit.initialCooldownMs,
      probeInFlight: false,
      active: 0,
      queue: [],
      retryAfterUntil: 0,
      sequence: 0,
    })
    return () => {
      const state = this.routes.get(key)
      if (state === undefined) return
      if (state.active === 0 && state.queue.length === 0) this.routes.delete(key)
    }
  }

  /**
   * Whether a managed route policy is registered for this provider.
   * @param provider - registered provider route name.
   * @returns true when dispatch admission applies.
   */
  hasRoute(provider: string): boolean {
    return this.routeForProvider(provider) !== undefined
  }

  /**
   * Current route health for diagnostics and tests.
   * @param provider - registered provider route name.
   * @returns a detached phase snapshot, or undefined for an unmanaged route.
   */
  healthOf(provider: string): {
    readonly phase: CircuitPhase
    readonly generation: number
    readonly active: number
    readonly queued: number
    readonly cooldownRemainingMs: number
    readonly retryAfterRemainingMs: number
  } | undefined {
    const state = this.routeForProvider(provider)
    if (state === undefined) return undefined
    const now = this.now()
    return {
      phase: state.phase,
      generation: state.generation,
      active: state.active,
      queued: state.queue.length,
      cooldownRemainingMs: Math.max(0, state.openUntil - now),
      retryAfterRemainingMs: Math.max(0, state.retryAfterUntil - now),
    }
  }

  /**
   * Record a server-supplied minimum eligibility delay for the managed route.
   * Only valid positive delays are retained; values above the 24h scheduling
   * sanity limit are reported as unrepresentable and are not auto-scheduled.
   * @param provider - registered provider route name.
   * @param delayMs - delay relative to receipt.
   * @returns whether the deadline was retained.
   */
  noteRetryAfter(provider: string, delayMs: number): boolean {
    const state = this.routeForProvider(provider)
    if (state === undefined) return false
    if (!Number.isFinite(delayMs) || delayMs <= 0) return false
    if (delayMs > MAX_RETAINED_RETRY_AFTER_MS) {
      this.logger?.warn('llm-retry: retry-after window exceeds scheduling sanity limit', {
        event: 'retry-after',
        provider,
        routeKey: state.key,
        waitMs: Math.round(delayMs),
        decision: 'unrepresentable',
      })
      return false
    }
    const deadline = this.now() + delayMs
    if (deadline > state.retryAfterUntil) state.retryAfterUntil = deadline
    this.logger?.info('llm-retry: recorded route retry-after eligibility', {
      event: 'retry-after',
      provider,
      routeKey: state.key,
      waitMs: Math.round(delayMs),
      decision: 'deferred',
    })
    return true
  }

  /**
   * Limit only the next retry dispatch for this turn. A cancelled turn releases
   * its pending deadline with the signal even if dispatch never starts.
   * @param signal - turn cancellation signal shared by recovery and dispatch.
   * @param deadline - monotonic deadline in milliseconds.
   */
  setRecoveryDeadline(signal: AbortSignal, deadline: number): void {
    this.recoveryDeadlines.set(signal, deadline)
  }

  /**
   * Acquire a dispatch permit immediately before actual inference dispatch.
   * @param provider - registered provider route name.
   * @param options - request purpose and cancellation signal.
   * @returns an admitted lease.
   * @throws LlmError ROUTE_COOLDOWN for local cooldown/eligibility, ADMISSION_BUSY
   *   for a local busy timeout, ABORTED on cancellation, or
   *   RECOVERY_BUDGET_EXHAUSTED when the automatic recovery budget elapsed.
   */
  async acquire(
    provider: string,
    options: Pick<GenerateOptions, 'signal' | 'purpose'>,
  ): Promise<AdmissionLease> {
    const state = this.routeForProvider(provider)
    if (state === undefined) throw new Error(`llm-retry: no admission policy for provider "${provider}"`)
    if (this.disposed) throw new LlmError('llm-retry plugin disposed', 'ABORTED')
    const signal = options.signal
    const deadline = signal === undefined ? undefined : this.recoveryDeadlines.get(signal)
    if (signal !== undefined) this.recoveryDeadlines.delete(signal)
    if (signal?.aborted) throw abortError(signal)

    const now = this.now()
    const cooldown = this.localCooldownRemaining(state, now)
    if (cooldown > 0) throw this.cooldownError(state, cooldown)

    if (deadline !== undefined && now >= deadline) {
      throw new LlmError('automatic recovery budget exhausted', 'RECOVERY_BUDGET_EXHAUSTED')
    }

    const maxWait = deadline === undefined
      ? state.policy.maxAdmissionWaitMs
      : Math.max(0, Math.min(state.policy.maxAdmissionWaitMs, deadline - now))
    if (maxWait <= 0) throw new LlmError('automatic recovery budget exhausted', 'RECOVERY_BUDGET_EXHAUSTED')

    const lease = await this.enqueue(state, priorityOf(options), signal, maxWait)
    // Recheck immediately before actual dispatch. A queued request must never
    // dispatch across a cooldown, cancellation or consumed recovery budget.
    const admittedNow = this.now()
    if (signal?.aborted) {
      this.settle(lease, { kind: 'cancelled' })
      throw abortError(signal)
    }
    if (deadline !== undefined && admittedNow >= deadline) {
      this.settle(lease, { kind: 'cancelled' })
      throw new LlmError('automatic recovery budget exhausted', 'RECOVERY_BUDGET_EXHAUSTED')
    }
    // A granted half-open probe owns its reservation; its own admission must
    // not be rejected as if it were another queued demand.
    const remainingCooldown = lease.probe ? 0 : this.localCooldownRemaining(state, admittedNow)
    if (remainingCooldown > 0) {
      this.settle(lease, { kind: 'cancelled' })
      throw this.cooldownError(state, remainingCooldown)
    }
    return lease
  }

  /** Reject all waiters and stop accepting work on disposal. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.routes.values()) {
      for (const waiter of [...state.queue]) {
        this.settleWaiter(state, waiter)
        waiter.reject(new LlmError('llm-retry plugin disposed', 'ABORTED'))
      }
    }
  }

  /**
   * Observe one admitted dispatch's terminal outcome.
   * @param lease - lease returned by {@link acquire}.
   * @param outcome - terminal settlement.
   */
  settle(lease: AdmissionLease, outcome: AdmissionOutcome): void {
    const internal = lease as Lease
    if (internal.released) return
    internal.released = true
    const state = this.routes.get(internal.routeKey)
    if (state === undefined) return
    const now = this.now()
    if (outcome.kind === 'failure') {
      const failure = outcome.failure
      if (failure.providerRetryAfterMs !== undefined && failure.providerRetryAfterMs > 0) {
        this.noteRetryAfter(state.policy.provider, failure.providerRetryAfterMs)
      }
    }
    const current = internal.generation === state.generation
    if (internal.probe) {
      if (current && state.phase === 'half-open') {
        state.probeInFlight = false
        if (outcome.kind === 'success') {
          this.close(state)
        } else if (outcome.kind === 'failure') {
          if (isRouteAttributableFailure(outcome.failure)) {
            state.cooldownMs = Math.min(state.cooldownMs * 2, state.policy.circuit.maxCooldownMs)
          }
          this.reopen(state, state.cooldownMs)
        } else {
          // Cancellation or a noneligible/unknown outcome releases the probe
          // and reopens for the current cooldown without claiming recovery.
          this.reopen(state, state.cooldownMs)
        }
      }
    } else if (current && state.phase === 'closed') {
      if (outcome.kind === 'success') {
        state.failureTimes = []
        state.cooldownMs = state.policy.circuit.initialCooldownMs
      } else if (outcome.kind === 'failure' && isRouteAttributableFailure(outcome.failure)) {
        const window = state.policy.circuit.failureWindowMs
        state.failureTimes = state.failureTimes.filter(time => now - time <= window)
        state.failureTimes.push(now)
        if (state.failureTimes.length >= state.policy.circuit.failureThreshold) {
          state.failureTimes = []
          state.cooldownMs = state.policy.circuit.initialCooldownMs
          this.reopen(state, state.cooldownMs)
        }
      }
    }
    if (outcome.kind === 'failure') {
      this.logger?.debug?.('llm-retry: dispatch failed', {
        event: 'admission',
        provider: state.policy.provider,
        routeKey: state.key,
        phase: state.phase,
        generation: state.generation,
        status: outcome.failure.status,
        code: outcome.failure.code,
        decision: isRouteAttributableFailure(outcome.failure) ? 'route-failure' : 'ignored-for-health',
        correlationId: internal.correlationId,
      })
    }
    this.releasePermit(state)
  }

  private routeForProvider(provider: string): RouteState | undefined {
    for (const state of this.routes.values()) {
      if (state.policy.provider === provider) return state
    }
    return undefined
  }

  private localCooldownRemaining(state: RouteState, now: number): number {
    if (state.phase === 'open') return Math.max(0, state.openUntil - now)
    if (state.phase === 'half-open' && state.probeInFlight) {
      return Math.max(1, state.policy.circuit.initialCooldownMs)
    }
    return Math.max(0, state.retryAfterUntil - now)
  }

  private cooldownError(state: RouteState, waitMs: number): LlmError {
    return new LlmError(
      'AI requests are temporarily paused on this device',
      'ROUTE_COOLDOWN',
      {
        provider: state.policy.provider,
        providerRetryAfterMs: Math.max(1, Math.ceil(waitMs)),
      },
    )
  }

  private close(state: RouteState): void {
    state.phase = 'closed'
    state.generation += 1
    state.probeInFlight = false
    state.failureTimes = []
    state.cooldownMs = state.policy.circuit.initialCooldownMs
    state.openUntil = 0
    this.logger?.info('llm-retry: route circuit closed after successful probe', {
      event: 'circuit',
      provider: state.policy.provider,
      routeKey: state.key,
      phase: state.phase,
      generation: state.generation,
      decision: 'closed',
    })
  }

  private reopen(state: RouteState, baseCooldownMs: number): void {
    const now = this.now()
    const jitter = state.policy.circuit.recoveryJitterMs > 0
      ? Math.floor(this.random() * state.policy.circuit.recoveryJitterMs)
      : 0
    state.phase = 'open'
    state.generation += 1
    state.probeInFlight = false
    state.openUntil = now + baseCooldownMs + jitter
    this.logger?.info('llm-retry: route circuit opened', {
      event: 'circuit',
      provider: state.policy.provider,
      routeKey: state.key,
      phase: state.phase,
      generation: state.generation,
      waitMs: baseCooldownMs + jitter,
      decision: 'open',
    })
  }

  private enqueue(
    state: RouteState,
    priority: number,
    signal: AbortSignal | undefined,
    maxWaitMs: number,
  ): Promise<Lease> {
    if (state.active < state.policy.maxConcurrent && state.queue.length === 0) {
      return Promise.resolve(this.grant(state))
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        sequence: state.sequence++,
        signal,
        resolve,
        reject,
        timer: undefined,
        onAbort: undefined,
        settled: false,
      }
      if (signal !== undefined) {
        waiter.onAbort = () => {
          if (waiter.settled) return
          this.settleWaiter(state, waiter)
          reject(abortError(signal))
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      waiter.timer = setTimeout(() => {
        if (waiter.settled) return
        this.settleWaiter(state, waiter)
        reject(new LlmError('timed out waiting for an available AI request slot', 'ADMISSION_BUSY', {
          provider: state.policy.provider,
        }))
      }, maxWaitMs)
      state.queue.push(waiter)
    })
  }

  private settleWaiter(state: RouteState, waiter: Waiter): void {
    if (waiter.settled) return
    waiter.settled = true
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    waiter.timer = undefined
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
    waiter.onAbort = undefined
    const index = state.queue.indexOf(waiter)
    if (index >= 0) state.queue.splice(index, 1)
  }

  private grant(state: RouteState): Lease {
    state.active += 1
    // An open cooldown that elapsed is claimed atomically by this demand as
    // the single half-open probe. No background probe is ever scheduled.
    let probe = false
    if (state.phase === 'open' && this.now() >= state.openUntil) {
      state.phase = 'half-open'
      state.generation += 1
      state.probeInFlight = true
      probe = true
      this.logger?.info('llm-retry: route circuit half-open probe admitted', {
        event: 'circuit',
        provider: state.policy.provider,
        routeKey: state.key,
        phase: state.phase,
        generation: state.generation,
        decision: 'probe',
      })
    } else if (state.phase === 'half-open' && !state.probeInFlight) {
      state.probeInFlight = true
      probe = true
    }
    const lease: Lease = {
      correlationId: randomUUID(),
      generation: state.generation,
      routeKey: state.key,
      released: false,
      probe,
      release: (outcome: AdmissionOutcome) => { this.settle(lease, outcome) },
    }
    this.logger?.debug?.('llm-retry: dispatch admitted', {
      event: 'admission',
      provider: state.policy.provider,
      routeKey: state.key,
      phase: state.phase,
      generation: state.generation,
      correlationId: lease.correlationId,
      decision: 'admitted',
    })
    return lease
  }

  private releasePermit(state: RouteState): void {
    state.active = Math.max(0, state.active - 1)
    while (state.queue.length > 0 && state.active < state.policy.maxConcurrent) {
      const next = this.pickNext(state)
      if (next === undefined) break
      this.settleWaiter(state, next)
      const now = this.now()
      if (next.signal?.aborted === true) {
        next.reject(abortError(next.signal))
        continue
      }
      const cooldown = this.localCooldownRemaining(state, now)
      if (cooldown > 0) {
        next.reject(this.cooldownError(state, cooldown))
        continue
      }
      next.resolve(this.grant(state))
    }
  }

  private pickNext(state: RouteState): Waiter | undefined {
    let best: Waiter | undefined
    for (const waiter of state.queue) {
      if (best === undefined
        || waiter.priority < best.priority
        || (waiter.priority === best.priority && waiter.sequence < best.sequence)) {
        best = waiter
      }
    }
    return best
  }
}

/**
 * Wrap one admitted stream so permits release on every terminal path and
 * route health observes the real outcome.
 * @param controller - admission controller.
 * @param provider - provider route name.
 * @param options - request metadata.
 * @param next - downstream stream factory.
 * @returns guarded chunk stream.
 */
export async function* guardAdmittedStream(
  controller: LlmAdmissionController,
  provider: string,
  options: Pick<GenerateOptions, 'signal' | 'purpose'>,
  next: () => AsyncIterable<StreamChunk>,
): AsyncGenerator<StreamChunk> {
  const lease = await controller.acquire(provider, options)
  let outcome: AdmissionOutcome = { kind: 'cancelled' }
  let completed = false
  try {
    for await (const chunk of next()) {
      if (chunk.type === 'finish') {
        if (chunk.reason.kind === 'error') {
          outcome = { kind: 'failure', failure: { ...chunk.reason.failure, provider } }
        } else if (chunk.reason.kind === 'aborted') {
          outcome = { kind: 'cancelled' }
        } else if (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls') {
          outcome = { kind: 'success' }
        } else {
          outcome = { kind: 'ignored' }
        }
        completed = true
      }
      yield chunk
    }
    if (!completed) {
      outcome = {
        kind: 'failure',
        failure: { message: 'stream ended without terminal event', code: 'STREAM_CLOSED', provider },
      }
    }
  } catch (error: unknown) {
    const failure = failureOfThrown(error, provider)
    outcome = failure === undefined ? { kind: 'ignored' } : { kind: 'failure', failure }
    throw error
  } finally {
    lease.release(outcome)
  }
}

function failureOfThrown(error: unknown, provider: string): LlmFailure | undefined {
  if (error instanceof LlmError) return { ...error.failure, provider }
  if (typeof error === 'object' && error !== null && 'failure' in error) {
    const candidate = (error as { failure?: unknown }).failure
    if (typeof candidate === 'object' && candidate !== null) {
      const value = candidate as Partial<LlmFailure>
      if (typeof value.message === 'string' && typeof value.code === 'string') {
        return { ...value, message: value.message, code: value.code, provider }
      }
    }
  }
  if (error instanceof Error) {
    const rawCode = (error as unknown as { code?: unknown }).code
    const code = typeof rawCode === 'string' ? rawCode : 'UNKNOWN'
    return { message: error.message, code, provider }
  }
  return undefined
}
