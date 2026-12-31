/**
 * Provider-routed model-request retry policy on the agent loop's request
 * recovery extension point. Each scheduled retry is durable before its cancellable wait.
 *
 * @module @deepseek-ai/dsh-llm-retry
 */

import { randomUUID } from 'node:crypto'
import type { Context, Events } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmFailure, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-projection'
import { RetryId } from './brand.ts'
import type { LlmRetryEventData } from './types.ts'
import {
  guardAdmittedStream,
  LlmAdmissionController,
  MAX_RETAINED_RETRY_AFTER_MS,
} from './admission.ts'
import type { LlmAdmissionInternals } from './admission.ts'

export type {
  AdmissionLease,
  AdmissionLogger,
  AdmissionOutcome,
  CircuitPhase,
  LlmAdmissionInternals,
  LlmCircuitConfig,
  LlmRoutePolicy,
} from './admission.ts'
export {
  isRouteAttributableFailure,
  LlmAdmissionController,
  MAX_RETAINED_RETRY_AFTER_MS,
} from './admission.ts'
export type { LlmRetryEventData, LlmRetryStartedEventData } from './types.ts'
export { RetryId } from './brand.ts'

export const name = 'llm-retry'
export const inject = ['agents', 'sessionProjections']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Process-local admission and route health for managed provider routes. */
    llmAdmission: LlmAdmissionController
  }
}

/** This policy executor has no config; providers own `retryPolicy`. */
export type Config = Readonly<Record<string, never>>

/** Runtime schema for {@link Config}. */
export const Config = z.object({}) as unknown as z<Config>

function validateConfig(config: Config): void {
  const [key] = Object.keys(config)
  if (key === undefined) return
  if (key === 'retryPolicy') {
    throw new Error('llm-retry: retryPolicy belongs under each provider configuration')
  }
  throw new Error(`llm-retry: unknown key "${key}"`)
}

/** Default elapsed automatic-recovery budget per logical step (120 seconds). */
export const DEFAULT_RECOVERY_BUDGET_MS = 120_000

/** Non-serializable hooks used to make timing policy deterministic in tests. */
export interface RetryInternals {
  /** Random sample in the inclusive zero-to-one range used for jitter. */
  random?: () => number
  /** Monotonic clock in milliseconds for elapsed-budget and eligibility checks. */
  now?: () => number
  /** Override the default 120s automatic recovery budget. */
  recoveryBudgetMs?: number
  /** Deterministic hooks forwarded to the admission controller. */
  admission?: LlmAdmissionInternals
}

type DownstreamOutcome =
  | { readonly type: 'decision'; readonly decision: RequestErrorAction }
  | { readonly type: 'error'; readonly error: unknown }

async function settleDownstream(
  next: () => Promise<RequestErrorAction>,
): Promise<DownstreamOutcome> {
  try {
    return { type: 'decision', decision: await next() }
  } catch (error: unknown) {
    return { type: 'error', error }
  }
}

function localDelay(config: ResolvedRetryPolicy, retry: number, random: () => number): number {
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(config.initialDelayMs * 2 ** exponent, config.maxDelayMs)
  const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random()
  return Math.min(exponential * jitter, config.maxDelayMs)
}

function retryPolicyKey(policy: ResolvedRetryPolicy): string {
  return policy.mode === 'always'
    ? JSON.stringify([policy.mode, policy.initialDelayMs, policy.maxDelayMs, policy.jitterRatio])
    : JSON.stringify([
      policy.mode,
      policy.maxRetries,
      [...policy.retryableCodes].sort(),
      policy.initialDelayMs,
      policy.maxDelayMs,
      policy.jitterRatio,
    ])
}

function retryStateKey(provider: string, policyKey: string): string {
  return JSON.stringify([provider, policyKey])
}

function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface RetryStateEntry {
  retry: number
  retryId: RetryId
}

type LlmRetryState = Record<string, RetryStateEntry>

// The cast bridges the branded retry id, which Zod cannot express directly.
const llmRetryStateSchema: zod.ZodType<LlmRetryState> = zod.record(zod.string(), zod.object({
  retry: zod.number().int().nonnegative(),
  retryId: zod.string(),
})) as unknown as zod.ZodType<LlmRetryState>

/**
 * Install provider-routed normal or unbounded request recovery.
 * Recovery admitted during activation awaits projection registration. A
 * registration failure propagates; cancellation or disposal suppresses retries.
 * @param ctx - plugin context that owns the listener and active waits.
 * @param config - empty executor config; provider registrations own policy.
 * @param internals - non-serializable deterministic hooks for tests.
 * @returns when recovery listeners and their projection are ready.
 */
export async function apply(ctx: Context, config: Config = {}, internals: RetryInternals = {}): Promise<void> {
  validateConfig(config)
  const projectionReady = ctx.sessionProjections.register({
    key: 'llmRetry',
    stateVersion: 1,
    stateSchema: llmRetryStateSchema,
    init: () => ({}),
    apply: (state, event) => {
      if (event.type === 'step/start' || event.type === 'turn/end') return {}
      if (event.type !== 'llm/retry') return state
      const key = retryStateKey(event.data.provider, event.data.policyKey)
      const entry = state[key]
      if (entry?.retry === event.data.retry && entry.retryId === event.data.retryId) return state
      return { ...state, [key]: { retry: event.data.retry, retryId: event.data.retryId } }
    },
  })
  const random = internals.random ?? Math.random
  const clock = internals.now ?? (() => performance.now())
  const recoveryBudgetMs = internals.recoveryBudgetMs ?? DEFAULT_RECOVERY_BUDGET_MS
  if (!Number.isFinite(recoveryBudgetMs) || recoveryBudgetMs <= 0) {
    throw new Error('llm-retry: recoveryBudgetMs must be a positive finite number')
  }
  const admission = new LlmAdmissionController(
    ctx.logger,
    { now: internals.admission?.now ?? clock, random: internals.admission?.random ?? random },
  )
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestErrorAction>>()
  // First eligible failed attempt's terminal observation per active logical
  // step. A new step or turn starts a fresh recovery budget.
  const budgetStarts = new Map<string, { key: string; firstFailedAt: number }>()

  function track(operation: Promise<RequestErrorAction>): Promise<RequestErrorAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function backoff(
    agent: Agent,
    turn: number,
    step: number,
    failure: LlmFailure,
    provider: string,
    policy: ResolvedRetryPolicy,
    policyKey: string,
    retry: number,
    retryId: RetryId,
    delayMs: number,
    signal: AbortSignal,
    firstFailedAt: number,
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    const fusedSignal = AbortSignal.any([signal, lifetime.signal])
    const eventData: LlmRetryEventData = policy.mode === 'normal'
      ? {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        maxRetries: policy.maxRetries,
        delayMs,
        failure,
      }
      : {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        delayMs,
        failure,
      }
    agent.session.append('llm/retry', eventData)
    if (!await cancellableDelay(delayMs, fusedSignal)) return
    if (signal.aborted || lifetime.signal.aborted) return
    // A late timer or suspended process must not dispatch past the budget.
    if (policy.mode === 'normal' && clock() - firstFailedAt >= recoveryBudgetMs) {
      ctx.logger.info('llm-retry: automatic recovery budget exhausted after wait', {
        event: 'retry-decision',
        provider,
        code: failure.code,
        status: failure.status,
        retry,
        decision: 'budget-exhausted',
      })
      return next()
    }
    agent.session.append('llm/retry-started', { retryId, turn, step, retry })
    ctx.logger.info('llm-retry: retrying model request', {
      event: 'retry-decision',
      provider,
      code: failure.code,
      status: failure.status,
      retry,
      waitMs: Math.round(delayMs),
      decision: 'retry',
    })
    if (policy.mode === 'normal') admission.setRecoveryDeadline(signal, firstFailedAt + recoveryBudgetMs)
    return { kind: 'retry' }
  }

  async function recover(
    { agent, turn, step, provider, failure, retryPolicy: policy, signal }: Parameters<Events['agent/request-error']>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    if (policy === undefined) return next()
    const llmRetryProjectionHandle = await projectionReady
    if (signal.aborted || ctx.fiber.uid === null || lifetime.signal.aborted) return
    if (policy.mode === 'always') {
      const fusedSignal = AbortSignal.any([signal, lifetime.signal])
      // The loop and plugin lifetime stay open until delegated recovery settles.
      // An abort then wins before the decision or fallback can mutate later state.
      const downstream = await settleDownstream(next)
      if (fusedSignal.aborted) return
      if (downstream.type === 'error') {
        ctx.logger.warn(
          `llm-retry: provider "${provider}" always policy ignored a downstream recovery failure: %o`,
          downstream.error,
        )
      }
      if (downstream.type === 'decision' && downstream.decision?.kind === 'retry') {
        return downstream.decision
      }
    } else if (!policy.retryableCodes.includes(failure.code)) {
      return next()
    }

    const now = clock()
    const stepKey = `${turn}:${step}`
    const sessionKey = String(agent.id)
    const previousBudget = budgetStarts.get(sessionKey)
    const budget = previousBudget?.key === stepKey
      ? previousBudget
      : { key: stepKey, firstFailedAt: now }
    budgetStarts.set(sessionKey, budget)
    const elapsed = now - budget.firstFailedAt
    if (policy.mode === 'normal' && elapsed >= recoveryBudgetMs) {
      ctx.logger.info('llm-retry: automatic recovery budget exhausted', {
        event: 'retry-decision',
        provider,
        code: failure.code,
        status: failure.status,
        decision: 'budget-exhausted',
      })
      return next()
    }

    const policyKey = retryPolicyKey(policy)
    const retryState = llmRetryProjectionHandle.stateOf(agent.session)
    const previous = retryState[retryStateKey(provider, policyKey)]
    const previousRetry = previous?.retry ?? 0
    if (policy.mode === 'normal' && previousRetry >= policy.maxRetries) return next()
    const retry = previousRetry + 1
    const retryId = previous?.retryId ?? RetryId(randomUUID())

    const local = localDelay(policy, retry, random)
    const serverMinimum = failure.providerRetryAfterMs !== undefined
      && Number.isFinite(failure.providerRetryAfterMs)
      && failure.providerRetryAfterMs > 0
      ? failure.providerRetryAfterMs
      : 0
    // The later of local backoff and a server-supplied minimum; jitter never
    // undercuts the server minimum.
    const delayMs = Math.max(local, serverMinimum)
    if (delayMs > MAX_RETAINED_RETRY_AFTER_MS) {
      ctx.logger.info('llm-retry: retry delay exceeds scheduling sanity limit', {
        event: 'retry-decision',
        provider,
        code: failure.code,
        status: failure.status,
        decision: 'unrepresentable-wait',
      })
      return next()
    }
    if (policy.mode === 'normal' && delayMs > recoveryBudgetMs - elapsed) {
      if (serverMinimum > 0) admission.noteRetryAfter(provider, serverMinimum)
      ctx.logger.info('llm-retry: retry delay exceeds remaining recovery budget', {
        event: 'retry-decision',
        provider,
        code: failure.code,
        status: failure.status,
        waitMs: Math.round(delayMs),
        decision: 'retry-after-deferred',
      })
      return next()
    }
    return backoff(agent, turn, step, failure, provider, policy, policyKey, retry, retryId, delayMs, signal, budget.firstFailedAt, next)
  }

  const disposeListener = ctx.on('agent/request-error', (
    payload,
    next: () => Promise<RequestErrorAction>,
  ) => {
    // A waterfall may have captured this callback before its registration was
    // removed. Lifetime cancellation must prevent that stale callback from
    // entering a downstream policy after disposal.
    if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
    return track(recover(payload, next))
  })

  // Gate the actual LLM dispatch boundary for managed routes. Unmanaged
  // providers pass through untouched.
  const disposeStreamGuard = ctx.on('llm/stream', (options, next) => {
    if (lifetime.signal.aborted || !admission.hasRoute(options.provider)) return next()
    return guardAdmittedStream(admission, options.provider, options, next)
  })

  ctx.effect(() => ctx.provide('llmAdmission', admission))
  ctx.effect(() => async () => {
    disposeListener()
    disposeStreamGuard()
    lifetime.abort(new Error('llm-retry plugin disposed'))
    admission.dispose()
    await Promise.allSettled([...active])
  }, 'llm-retry: abort and drain active recovery')
  await projectionReady
}
