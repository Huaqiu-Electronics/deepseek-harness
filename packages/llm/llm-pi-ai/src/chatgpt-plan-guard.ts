/**
 * Wire-safety checks for the ChatGPT plan route.
 *
 * Two independent checks guard every inference request:
 * 1. `validatePlanPayload` inspects the final serialized Responses body before
 *    it leaves the process, rejecting fields and tools the plan flow forbids.
 * 2. The guarded `fetch` re-checks the outbound URL, method, authorization
 *    header, and body at the transport boundary, refuses redirects, and keeps
 *    the structured HTTP failure facts needed to map errors.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-guard
 */

import {
  CHATGPT_PLAN_GUARD_PREFIX,
  CHATGPT_PLAN_RESPONSES_URL,
  isRecord,
  nonEmptyString,
  type FetchLike,
} from './chatgpt-plan-shared.ts'

/** Structured error facts carried by an OpenAI error body or SSE error event. */
export interface PlanProviderError {
  code?: string
  message?: string
  param?: string
  type?: string
}

/** Facts captured from one non-2xx HTTP response. */
export interface PlanHttpFailure {
  status: number
  requestId?: string
  bodyText: string
}

/** Mutable per-call capture shared by the guard, hooks, and error mapper. */
export interface PlanCallCapture {
  guardViolation?: string
  httpFailure?: PlanHttpFailure
  requestId?: string
  providerError?: PlanProviderError
  transportFailure?: string
}

/** Responses fields the ChatGPT plan route does not support. */
const FORBIDDEN_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  'previous_response_id',
  'service_tier',
] as const

/** Input item types that name hosted capabilities the plan route does not support. */
const FORBIDDEN_ITEM_TYPE = new RegExp(
  '^(?:file_search|image_generation|code_interpreter|computer|mcp|tool_search'
  + '|web_search_call|local_shell|programmatic_tool_calling)',
)

/** Top-level header names that must never ride a plan inference request. */
const FORBIDDEN_HEADERS = [
  'api-key',
  'x-api-key',
  'cookie',
  'proxy-authorization',
  'openai-organization',
  'openai-project',
  'cf-aig-authorization',
  'x-goog-api-key',
] as const

function causeText(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  return 'network error'
}

/** Strip control characters and cap a provider diagnostic so failures stay one safe line. */
export function sanitizeProviderText(value: string, limit = 400): string {
  const collapsed = value
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}...` : collapsed
}

/**
 * Validate the final serialized Responses request body against the plan
 * wire contract. Returns a reason string for the first violation, or
 * `undefined` when the body is acceptable. Never echoes user content.
 */
export function validatePlanPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return 'request payload is not a JSON object'
  if (payload.store !== false) return 'store must be false'
  if (payload.stream !== true) return 'stream must be true'
  for (const field of FORBIDDEN_FIELDS) {
    if (payload[field] !== undefined) return `field "${field}" is not supported on the ChatGPT plan route`
  }
  if (payload.tools !== undefined) return 'top-level tools are not supported on the ChatGPT plan route'
  if (payload.tool_choice !== undefined) return 'top-level tool_choice is not supported on the ChatGPT plan route'
  if (payload.functions !== undefined || payload.function_call !== undefined) {
    return 'legacy function declarations are not supported on the ChatGPT plan route'
  }
  const input = payload.input
  if (!Array.isArray(input)) return 'input must be an array'
  for (const item of input) {
    if (!isRecord(item)) return 'input items must be objects'
    if (item.role === 'system') return 'system-role input items are not allowed'
    const type = typeof item.type === 'string' ? item.type : undefined
    if (type !== undefined && FORBIDDEN_ITEM_TYPE.test(type)) {
      return `input item type "${type}" is not supported on the ChatGPT plan route`
    }
    if (type === 'additional_tools') {
      if (!Array.isArray(item.tools)) return 'additional_tools item must carry a tools array'
      for (const tool of item.tools) {
        if (!isRecord(tool) || (tool.type !== 'function' && tool.type !== 'custom')) {
          return 'only function and custom tools are allowed in additional_tools'
        }
      }
    }
  }
  return undefined
}

/** Extract structured `{code, message, param, type}` facts from a provider error value. */
export function extractProviderError(value: unknown): PlanProviderError | undefined {
  if (!isRecord(value)) return undefined
  if (isRecord(value.error)) return extractProviderError(value.error)
  const code = nonEmptyString(value.code) ? value.code : undefined
  const message = nonEmptyString(value.message) ? value.message : undefined
  const param = nonEmptyString(value.param) ? value.param : undefined
  const type = nonEmptyString(value.type) ? value.type : undefined
  if (code === undefined && message === undefined && param === undefined && type === undefined) return undefined
  return {
    ...code === undefined ? {} : { code },
    ...message === undefined ? {} : { message },
    ...param === undefined ? {} : { param },
    ...type === undefined ? {} : { type },
  }
}

/** Parse a JSON body and extract its structured error facts. */
export function extractStructuredErrorFromBodyText(bodyText: string): PlanProviderError | undefined {
  if (!bodyText.startsWith('{') && !bodyText.startsWith('[')) return undefined
  try {
    return extractProviderError(JSON.parse(bodyText))
  } catch {
    return undefined
  }
}

/** Extract the diagnostic-only detail text from a direct-admission body (never a stable code). */
export function extractDiagnosticDetail(bodyText: string): string | undefined {
  const trimmed = bodyText.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) {
        if (typeof parsed.detail === 'string' && parsed.detail.length > 0) {
          return sanitizeProviderText(parsed.detail, 200)
        }
        if (isRecord(parsed.error) && typeof parsed.error.message === 'string' && parsed.error.message.length > 0) {
          return sanitizeProviderText(parsed.error.message, 200)
        }
        if (typeof parsed.message === 'string' && parsed.message.length > 0) {
          return sanitizeProviderText(parsed.message, 200)
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }
  if (/<html[\s>]/i.test(trimmed) || /<!doctype/i.test(trimmed)) return undefined
  return sanitizeProviderText(trimmed, 200)
}

/** Extract structured facts from one raw Responses SSE event. */
export function extractErrorFromSseEvent(event: unknown): PlanProviderError | undefined {
  if (!isRecord(event)) return undefined
  if (event.type === 'error') {
    return extractProviderError({
      code: event.code,
      message: event.message,
      param: event.param,
    })
  }
  if (event.type === 'response.failed' && isRecord(event.response) && isRecord(event.response.error)) {
    return extractProviderError(event.response.error)
  }
  return undefined
}

/**
 * Create the guarded fetch handed to pi-ai for one inference call. The
 * function verifies the final URL, method, authorization, and body before
 * calling the underlying transport and never follows a redirect.
 */
export function createGuardedResponsesFetch(options: {
  fetch: FetchLike
  accessToken: string
  capture: PlanCallCapture
}): FetchLike {
  const { fetch: baseFetch, accessToken, capture } = options
  const expectedAuthorization = `Bearer ${accessToken}`
  return async (input, init) => {
    const violation = (reason: string): never => {
      capture.guardViolation ??= reason
      throw new Error(`${CHATGPT_PLAN_GUARD_PREFIX}${reason}`)
    }
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return violation('request URL is not valid')
    }
    if (url.origin + url.pathname !== CHATGPT_PLAN_RESPONSES_URL || url.search !== '' || url.hash !== ''
      || url.username !== '' || url.password !== '') {
      return violation('request URL is not the fixed Responses endpoint')
    }
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase()
    if (method !== 'POST') return violation('only POST /v1/responses is allowed')
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, name) => { headers.set(name, value) })
    }
    if (headers.get('authorization') !== expectedAuthorization) {
      return violation('authorization header does not match the selected account token')
    }
    for (const name of FORBIDDEN_HEADERS) {
      if (headers.has(name)) return violation(`header "${name}" is not allowed on the ChatGPT plan route`)
    }
    const body = init?.body
    if (typeof body !== 'string') return violation('request body must be a serialized JSON string')
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(body)
    } catch {
      return violation('request body is not valid JSON')
    }
    const bodyProblem = validatePlanPayload(parsedBody)
    if (bodyProblem !== undefined) return violation(bodyProblem)

    let response: Response
    try {
      response = await baseFetch(input, { ...init, redirect: 'error', credentials: 'omit' })
    } catch (error) {
      if (capture.guardViolation === undefined) {
        capture.transportFailure ??= sanitizeProviderText(causeText(error), 200)
      }
      throw error
    }
    if (capture.guardViolation !== undefined) {
      void response.body?.cancel?.()
      throw new Error(`${CHATGPT_PLAN_GUARD_PREFIX}${capture.guardViolation}`)
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel?.()
      return violation('redirects are not allowed')
    }
    if (response.url !== '' && response.url !== CHATGPT_PLAN_RESPONSES_URL) {
      void response.body?.cancel?.()
      return violation('response came from an unexpected URL')
    }
    const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? undefined
    if (requestId !== undefined && requestId.length > 0) capture.requestId = requestId
    if (!response.ok) {
      let bodyText = ''
      try {
        bodyText = await response.clone().text()
      } catch {
        bodyText = ''
      }
      capture.httpFailure = {
        status: response.status,
        bodyText: bodyText.slice(0, 16384),
        ...requestId === undefined || requestId.length === 0 ? {} : { requestId },
      }
    }
    return response
  }
}
