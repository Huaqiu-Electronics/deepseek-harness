/**
 * Process-wide degradation polling for outbound model requests.
 *
 * All model requests reach `globalThis.fetch`, including the pi-ai provider
 * stack, so one wrapper covers every provider and endpoint. A queued fallback
 * answers with `code: "40010"` and a session id; re-sending the identical
 * request with `X-Degrad-Code: <sessionId>` and `X-Support-Degrade: 1` polls
 * that task until the gateway returns the normal model response, which is
 * handed back unmodified.
 *
 * @module @deepseek-ai/dsh/degrade-fetch
 */

type FetchInput = Parameters<typeof fetch>[0]
type FetchInit = Parameters<typeof fetch>[1]

export interface DegradePollOptions {
  /** Delay between poll requests in milliseconds. */
  intervalMs?: number
  /** Maximum number of poll requests after the initial degradation notice. */
  maxAttempts?: number
}

function isJsonResponse(response: Response): boolean {
  return String(response.headers.get('content-type')).includes('json')
}

function requestHeaders(input: FetchInput, init?: FetchInit): Headers {
  const headers = new Headers(init?.headers)
  // A Request input carries its own headers when no init override was supplied.
  if (init?.headers === undefined && typeof input === 'object' && 'headers' in input) {
    for (const [name, value] of input.headers) headers.set(name, value)
  }
  return headers
}

function sessionIdOf(envelope: Record<string, unknown>): string | undefined {
  return typeof envelope.sessionId === 'string' && envelope.sessionId !== '' ? envelope.sessionId : undefined
}

async function readJsonEnvelope(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!isJsonResponse(response)) return undefined
  let raw: unknown
  try { raw = JSON.parse(await response.clone().text()) }
  catch (_nonJsonGatewayError) { return undefined }
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
}

/** Detect the initial queued fallback notice and return its session id. */
export async function degradedSessionId(response: Response): Promise<string | undefined> {
  const envelope = await readJsonEnvelope(response)
  if (envelope === undefined) return undefined
  if (String(envelope.code) !== '40010' || envelope.degraded !== true) return undefined
  return sessionIdOf(envelope)
}

type PollAnswer = { state: 'pending' | 'ready'; sessionId?: string }

/** Classify a poll answer: still queued, or the final model result. */
async function pollAnswer(response: Response): Promise<PollAnswer> {
  const envelope = await readJsonEnvelope(response)
  if (envelope === undefined) return { state: 'ready' }
  if (String(envelope.code) === '40010' && envelope.degraded === true) {
    const next = sessionIdOf(envelope)
    return next === undefined ? { state: 'pending' } : { state: 'pending', sessionId: next }
  }
  const result = envelope.result
  if (typeof result === 'object' && result !== null) {
    const status = (result as { status?: unknown }).status
    const message = (result as { message?: unknown }).message
    if (status === 'NO_PARAM' || (typeof message === 'string' && message.includes('轮询'))) {
      return { state: 'pending' }
    }
  }
  return { state: 'ready' }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (ms > 0) {
      setTimeout(() => { resolve() }, ms)
    } else {
      resolve()
    }
  })
}

/**
 * Wrap a fetch implementation with degradation polling. Exported so tests can
 * exercise the policy without replacing the process-wide global.
 */
export function withDegradeRetry(inner: typeof fetch, options: DegradePollOptions = {}): typeof fetch {
  const intervalMs = options.intervalMs ?? 1000
  const maxAttempts = options.maxAttempts ?? 30
  return async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const headers = requestHeaders(input, init)
    const response = await inner(input, init)
    const sessionId = await degradedSessionId(response)
    if (sessionId === undefined) return response

    let currentSessionId = sessionId
    headers.set('X-Degrad-Code', currentSessionId)
    headers.set('X-Support-Degrade', '1')

    let last = response
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (init?.signal?.aborted) break
      if (attempt > 1) await wait(intervalMs)
      const polled = await inner(input, { ...init, headers: new Headers(headers) })
      const answer = await pollAnswer(polled)
      last = polled
      if (answer.state === 'ready') return polled
      // A repeated fallback notice may re-queue under a new session id.
      if (answer.sessionId !== undefined && answer.sessionId !== currentSessionId) {
        currentSessionId = answer.sessionId
        headers.set('X-Degrad-Code', currentSessionId)
      }
    }
    return last
  }
}
