import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import {
  isRouteAttributableFailure,
  LlmAdmissionController,
  MAX_RETAINED_RETRY_AFTER_MS,
} from '../src/admission.ts'

const noJitter = {
  failureThreshold: 3,
  failureWindowMs: 60_000,
  initialCooldownMs: 30_000,
  maxCooldownMs: 120_000,
  recoveryJitterMs: 0,
}

function failure(code: string, extra: Partial<LlmFailure> = {}): LlmFailure {
  return { message: 'failed', code, ...extra }
}

function clock(): { now: () => number; advance: (ms: number) => void } {
  let current = 1_000
  return {
    now: () => current,
    advance: (ms) => { current += ms },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('route-attributable failure classification', () => {
  it('counts only explicit route-wide server evidence', () => {
    expect(isRouteAttributableFailure(failure('SERVER', { status: 503 }))).toBe(true)
    expect(isRouteAttributableFailure(failure('SERVER', { status: 502 }))).toBe(true)
    expect(isRouteAttributableFailure(failure('SERVER', { status: 504 }))).toBe(true)
    expect(isRouteAttributableFailure(failure('SERVER', { providerErrorCode: 'overloaded' }))).toBe(true)
    expect(isRouteAttributableFailure(failure('RATE_LIMIT', { status: 429 }))).toBe(false)
    expect(isRouteAttributableFailure(failure('QUOTA', { providerErrorCode: 'insufficient_user_quota' }))).toBe(false)
    expect(isRouteAttributableFailure(failure('TRANSPORT'))).toBe(false)
    expect(isRouteAttributableFailure(failure('AUTH', { status: 401 }))).toBe(false)
  })
})

describe('LlmAdmissionController', () => {
  it('keeps the circuit closed when a server status accompanies account or validation failures', async () => {
    const controller = new LlmAdmissionController()
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'AUTH', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED']) {
      const lease = await controller.acquire('huaqiu', {})
      lease.release({ kind: 'failure', failure: failure(code, { status: 503 }) })
      expect(controller.healthOf('huaqiu')?.phase).toBe('closed')
    }
    expect(isRouteAttributableFailure(failure('QUOTA', { providerErrorCode: 'overloaded' }))).toBe(false)
  })

  it('allows two simultaneous managed dispatches by default and queues the next', async () => {
    const controller = new LlmAdmissionController()
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    const one = await controller.acquire('huaqiu', {})
    const two = await controller.acquire('huaqiu', {})
    expect(controller.healthOf('huaqiu')?.active).toBe(2)
    let third: Awaited<ReturnType<typeof controller.acquire>> | undefined
    const pending = controller.acquire('huaqiu', {}).then((lease) => { third = lease })
    await Promise.resolve()
    expect(third).toBeUndefined()
    expect(controller.healthOf('huaqiu')?.queued).toBe(1)
    one.release({ kind: 'success' })
    await pending
    expect(third).toBeDefined()
    expect(controller.healthOf('huaqiu')?.active).toBe(2)
    two.release({ kind: 'success' })
    third!.release({ kind: 'success' })
    expect(controller.healthOf('huaqiu')?.active).toBe(0)
  })

  it('orders queued demand foreground before subagent before auxiliary, FIFO within a class', async () => {
    const controller = new LlmAdmissionController()
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    const blocker = await controller.acquire('huaqiu', {})
    const order: string[] = []
    const first = await controller.acquire('huaqiu', {})
    const queued = [
      controller.acquire('huaqiu', { purpose: 'title' as never }).then((lease) => { order.push('aux'); lease.release({ kind: 'success' }) }),
      controller.acquire('huaqiu', { purpose: 'subagent' as never }).then((lease) => { order.push('sub'); lease.release({ kind: 'success' }) }),
      controller.acquire('huaqiu', {}).then((lease) => { order.push('fg1'); lease.release({ kind: 'success' }) }),
      controller.acquire('huaqiu', {}).then((lease) => { order.push('fg2'); lease.release({ kind: 'success' }) }),
    ]
    blocker.release({ kind: 'success' })
    first.release({ kind: 'success' })
    await Promise.all(queued)
    expect(order).toEqual(['fg1', 'fg2', 'sub', 'aux'])
  })

  it('bounds the local admission wait and cancels waiters on abort', async () => {
    vi.useFakeTimers()
    const controller = new LlmAdmissionController()
    controller.registerRoute({ provider: 'huaqiu', maxAdmissionWaitMs: 120_000, circuit: noJitter })
    const one = await controller.acquire('huaqiu', {})
    const two = await controller.acquire('huaqiu', {})
    const busy = controller.acquire('huaqiu', {})
    const busyAssertion = expect(busy).rejects.toMatchObject({ failure: { code: 'ADMISSION_BUSY' } })
    await vi.advanceTimersByTimeAsync(120_000)
    await busyAssertion
    expect(controller.healthOf('huaqiu')?.phase).toBe('closed')

    const abort = new AbortController()
    const cancelled = controller.acquire('huaqiu', { signal: abort.signal })
    const cancelledAssertion = expect(cancelled).rejects.toMatchObject({ failure: { code: 'ABORTED' } })
    abort.abort()
    await cancelledAssertion
    expect(controller.healthOf('huaqiu')?.queued).toBe(0)
    one.release({ kind: 'success' })
    two.release({ kind: 'success' })
  })

  it('opens after three eligible failures, fails fast, probes once, and backs off 30s → 60s → 120s', async () => {
    const time = clock()
    const controller = new LlmAdmissionController(undefined, { now: time.now, random: () => 0 })
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const lease = await controller.acquire('huaqiu', {})
      lease.release({ kind: 'failure', failure: failure('SERVER', { status: 503 }) })
    }
    expect(controller.healthOf('huaqiu')).toMatchObject({ phase: 'open', cooldownRemainingMs: 30_000 })
    await expect(controller.acquire('huaqiu', {})).rejects.toMatchObject({
      failure: { code: 'ROUTE_COOLDOWN', providerRetryAfterMs: 30_000 },
    })
    // Open-circuit rejections are not breaker failures and do not extend cooldown.
    expect(controller.healthOf('huaqiu')?.cooldownRemainingMs).toBe(30_000)

    time.advance(30_000)
    const probe = await controller.acquire('huaqiu', {})
    expect(controller.healthOf('huaqiu')?.phase).toBe('half-open')
    await expect(controller.acquire('huaqiu', {})).rejects.toMatchObject({
      failure: { code: 'ROUTE_COOLDOWN' },
    })
    probe.release({ kind: 'failure', failure: failure('SERVER', { status: 503 }) })
    expect(controller.healthOf('huaqiu')).toMatchObject({ phase: 'open', cooldownRemainingMs: 60_000 })

    time.advance(60_000)
    const secondProbe = await controller.acquire('huaqiu', {})
    secondProbe.release({ kind: 'failure', failure: failure('SERVER', { status: 503 }) })
    expect(controller.healthOf('huaqiu')).toMatchObject({ phase: 'open', cooldownRemainingMs: 120_000 })

    time.advance(120_000)
    const thirdProbe = await controller.acquire('huaqiu', {})
    thirdProbe.release({ kind: 'success' })
    expect(controller.healthOf('huaqiu')).toMatchObject({ phase: 'closed', cooldownRemainingMs: 0 })
  })

  it('ignores stale generations for transitions while still releasing permits', async () => {
    const time = clock()
    const controller = new LlmAdmissionController(undefined, { now: time.now, random: () => 0 })
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    const inFlight = await controller.acquire('huaqiu', {})
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const lease = await controller.acquire('huaqiu', {})
      lease.release({ kind: 'failure', failure: failure('SERVER', { status: 503 }) })
    }
    expect(controller.healthOf('huaqiu')?.phase).toBe('open')
    // A request admitted before the circuit opened settles normally; its stale
    // success must not close the circuit.
    inFlight.release({ kind: 'success' })
    expect(controller.healthOf('huaqiu')?.phase).toBe('open')
    expect(controller.healthOf('huaqiu')?.active).toBe(0)
  })

  it('excludes non-attributable failures and route-retry-after from opening the breaker', async () => {
    const time = clock()
    const controller = new LlmAdmissionController(undefined, { now: time.now, random: () => 0 })
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const lease = await controller.acquire('huaqiu', {})
      lease.release({ kind: 'failure', failure: failure('RATE_LIMIT', { status: 429 }) })
    }
    expect(controller.healthOf('huaqiu')?.phase).toBe('closed')
    const limited = await controller.acquire('huaqiu', {})
    limited.release({ kind: 'failure', failure: failure('RATE_LIMIT', { status: 429, providerRetryAfterMs: 5_000 }) })
    expect(controller.healthOf('huaqiu')?.phase).toBe('closed')
    await expect(controller.acquire('huaqiu', {})).rejects.toMatchObject({
      failure: { code: 'ROUTE_COOLDOWN', providerRetryAfterMs: 5_000 },
    })
    time.advance(5_000)
    const lease = await controller.acquire('huaqiu', {})
    lease.release({ kind: 'success' })
  })

  it('retains retry-after up to 24h and reports longer hints as unrepresentable', () => {
    const time = clock()
    const controller = new LlmAdmissionController(undefined, { now: time.now })
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    expect(controller.noteRetryAfter('huaqiu', 0)).toBe(false)
    expect(controller.noteRetryAfter('huaqiu', Number.NaN)).toBe(false)
    expect(controller.noteRetryAfter('huaqiu', MAX_RETAINED_RETRY_AFTER_MS + 1)).toBe(false)
    expect(controller.healthOf('huaqiu')?.retryAfterRemainingMs).toBe(0)
    expect(controller.noteRetryAfter('huaqiu', 10_000)).toBe(true)
    expect(controller.healthOf('huaqiu')?.retryAfterRemainingMs).toBe(10_000)
    // A shorter later hint never shortens the retained deadline.
    expect(controller.noteRetryAfter('huaqiu', 2_000)).toBe(true)
    expect(controller.healthOf('huaqiu')?.retryAfterRemainingMs).toBe(10_000)
  })

  it('limits only the queued retry by its recovery budget', async () => {
    const time = clock()
    const controller = new LlmAdmissionController(undefined, { now: time.now, random: () => 0 })
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    const signal = new AbortController().signal
    const one = await controller.acquire('huaqiu', {})
    const two = await controller.acquire('huaqiu', {})
    controller.setRecoveryDeadline(signal, time.now() + 5_000)
    const waiting = controller.acquire('huaqiu', { signal })
    const assertion = expect(waiting).rejects.toMatchObject({
      failure: { code: 'RECOVERY_BUDGET_EXHAUSTED' },
    })
    time.advance(5_000)
    one.release({ kind: 'success' })
    two.release({ kind: 'success' })
    await assertion
    const nextStep = await controller.acquire('huaqiu', { signal })
    nextStep.release({ kind: 'success' })
  })

  it('rejects waiters on disposal', async () => {
    const controller = new LlmAdmissionController()
    controller.registerRoute({ provider: 'huaqiu', circuit: noJitter })
    await controller.acquire('huaqiu', {})
    await controller.acquire('huaqiu', {})
    const waiting = controller.acquire('huaqiu', {})
    const assertion = expect(waiting).rejects.toBeInstanceOf(LlmError)
    controller.dispose()
    await assertion
  })
})
