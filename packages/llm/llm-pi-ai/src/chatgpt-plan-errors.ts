/**
 * Mapping from ChatGPT plan transport/SSE failures to the Harness failure
 * vocabulary. Plan-specific machine codes are preserved, structured provider
 * codes are never inferred from free-form diagnostic text, and the mapping
 * tells the host service when a failure must pause requests or require a new
 * sign-in.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-errors
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { isContextWindowExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, ProviderRequestId } from '@deepseek-ai/dsh-llm'
import {
  CHATGPT_PLAN_CODES,
  CHATGPT_PLAN_USAGE_URL,
  ChatgptPlanError,
  isRecord,
} from './chatgpt-plan-shared.ts'
import {
  extractDiagnosticDetail,
  extractStructuredErrorFromBodyText,
  sanitizeProviderText,
  type PlanCallCapture,
  type PlanProviderError,
} from './chatgpt-plan-guard.ts'
import type { PlanModelsFetchResult } from './chatgpt-plan-catalog.ts'

/** Side effect the host service must apply after surfacing this failure. */
export type PlanFailureAction = 'reauth' | 'limit'

/** One mapped failure: the Harness failure facts plus any state transition. */
export interface PlanFailureMapping {
  failure: LlmFailure
  action?: PlanFailureAction
}

function failureWith(
  message: string,
  code: string,
  extra: { status?: number; requestId?: string; providerErrorCode?: string } = {},
): LlmFailure {
  return {
    message,
    code,
    ...extra.status === undefined ? {} : { status: extra.status },
    ...extra.requestId === undefined ? {} : { requestId: brandString<ProviderRequestId>(extra.requestId) },
    ...extra.providerErrorCode === undefined ? {} : { providerErrorCode: extra.providerErrorCode },
  }
}

function providerDetail(providerError: PlanProviderError | undefined, fallbackDetail?: string): string {
  if (providerError?.message !== undefined && providerError.message.length > 0) {
    return sanitizeProviderText(providerError.message, 200)
  }
  if (fallbackDetail !== undefined && fallbackDetail.length > 0) return sanitizeProviderText(fallbackDetail, 200)
  return ''
}

function withDetail(base: string, detail: string): string {
  return detail.length === 0 ? base : `${base} ${detail}`
}

/**
 * Map one structured provider error code (when present) to the plan failure
 * vocabulary. Returns `undefined` when the code is not one this module knows,
 * so the caller can fall back to HTTP-status classification.
 */
function mapStructuredProviderCode(
  providerError: PlanProviderError,
  facts: { status?: number; requestId?: string },
): PlanFailureMapping | undefined {
  const code = providerError.code
  if (code === undefined) return undefined
  const base = { ...facts, providerErrorCode: code }
  const detail = providerDetail(providerError)
  switch (code) {
    case 'subscription_sharing_user_not_eligible':
      return {
        failure: failureWith(
          withDetail('ChatGPT plan is not available for this account or region', detail),
          CHATGPT_PLAN_CODES.notEligible,
          { ...base, status: facts.status ?? 403 },
        ),
      }
    case 'subscription_sharing_route_not_supported':
      return {
        failure: failureWith(
          withDetail('ChatGPT plan is not available for this request route', detail),
          CHATGPT_PLAN_CODES.notEligible,
          { ...base, status: facts.status ?? 403 },
        ),
      }
    case 'subscription_sharing_usage_limit_exceeded':
      return {
        failure: failureWith(
          `You've reached your ChatGPT plan usage limit. Check your usage at ${CHATGPT_PLAN_USAGE_URL} and try again later.`,
          CHATGPT_PLAN_CODES.limitReached,
          { ...base, status: facts.status ?? 429 },
        ),
        action: 'limit',
      }
    case 'subscription_sharing_workplace_individual_usage_limit_exceeded':
      return {
        failure: failureWith(
          `You've reached your ChatGPT workspace's usage limit. Check your usage at ${CHATGPT_PLAN_USAGE_URL} or ask your workspace admin.`,
          CHATGPT_PLAN_CODES.limitReached,
          { ...base, status: facts.status ?? 429 },
        ),
        action: 'limit',
      }
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return {
        failure: failureWith(
          'ChatGPT plan usage is temporarily unavailable. Try again shortly.',
          'SERVER',
          { ...base, status: facts.status ?? 503 },
        ),
      }
    case 'subscription_sharing_unsupported_capability': {
      const param = providerError.param
      return {
        failure: failureWith(
          `ChatGPT plan does not support a capability in this request${param === undefined ? '' : ` (${sanitizeProviderText(param, 80)})`}.`,
          CHATGPT_PLAN_CODES.unsupportedCapability,
          { ...base, status: facts.status ?? 400 },
        ),
      }
    }
    case 'subscription_sharing_invalid_user':
      return {
        failure: failureWith(
          `ChatGPT could not validate this sign-in${detail.length === 0 ? '' : `: ${detail}`}. Sign in again to continue.`,
          CHATGPT_PLAN_CODES.reauthRequired,
          { ...base, status: facts.status ?? 401 },
        ),
        action: 'reauth',
      }
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return {
        failure: failureWith(
          'ChatGPT plan permission is not enabled for this sign-in. Enable ChatGPT plan in Settings, or choose another billing path.',
          CHATGPT_PLAN_CODES.notEnabled,
          { ...base, status: facts.status ?? 403 },
        ),
      }
    default:
      return undefined
  }
}

/** Map a status-only (unstructured) inference failure. */
function mapInferenceStatus(
  status: number,
  detail: string,
  facts: { requestId?: string },
): PlanFailureMapping {
  const base = { status, ...facts }
  if (status === 401) {
    return {
      failure: failureWith(
        withDetail('ChatGPT rejected this sign-in (HTTP 401). Sign in again to continue.', detail),
        CHATGPT_PLAN_CODES.reauthRequired,
        base,
      ),
      action: 'reauth',
    }
  }
  if (status === 403) {
    return {
      failure: failureWith(
        withDetail('ChatGPT plan is not available for this account in the current region or policy (HTTP 403).', detail),
        CHATGPT_PLAN_CODES.notEligible,
        base,
      ),
    }
  }
  if (status === 429) {
    return {
      failure: failureWith(
        withDetail('ChatGPT plan is rate-limited (HTTP 429). Try again later.', detail),
        'RATE_LIMIT',
        base,
      ),
    }
  }
  if (status === 400 || status === 413 || status === 422) {
    const code = isContextWindowExceededError(`${detail}`)
      ? 'CONTEXT_WINDOW_EXCEEDED'
      : 'INVALID_REQUEST'
    return {
      failure: failureWith(
        withDetail(`ChatGPT rejected the request (HTTP ${status}).`, detail),
        code,
        base,
      ),
    }
  }
  if (status === 408 || status === 504) {
    return {
      failure: failureWith(`ChatGPT plan request timed out (HTTP ${status}).`, 'TIMEOUT', base),
    }
  }
  if (status >= 500 && status <= 599) {
    return {
      failure: failureWith(
        withDetail(`ChatGPT plan is temporarily unavailable (HTTP ${status}). Try again shortly.`, detail),
        'SERVER',
        base,
      ),
    }
  }
  return {
    failure: failureWith(
      withDetail(`ChatGPT plan request failed (HTTP ${status}).`, detail),
      CHATGPT_PLAN_CODES.requestFailed,
      base,
    ),
  }
}

/** Parse pi-ai's formatted `OpenAI API error (<status>): <body>` fallback. */
function parseFormattedHttpError(text: string): { status: number; bodyText: string } | undefined {
  const match = /OpenAI API error \((\d{3})\): ([\s\S]*)$/.exec(text)
  if (match === null) return undefined
  const status = Number.parseInt(match[1] as string, 10)
  return Number.isFinite(status) ? { status, bodyText: (match[2] as string) ?? '' } : undefined
}

/**
 * Map one terminal pi-ai inference error into the Harness failure vocabulary.
 * `capture` carries the structured HTTP/SSE facts observed on the guarded
 * transport; `text` is pi-ai's formatted error message.
 */
export function mapPlanInferenceFailure(input: { text: string; capture: PlanCallCapture }): PlanFailureMapping {
  const { capture } = input
  const text = input.text.length > 0 ? input.text : 'ChatGPT plan request failed'
  if (capture.guardViolation !== undefined) {
    return {
      failure: failureWith(
        `ChatGPT plan request was blocked by the safety guard: ${sanitizeProviderText(capture.guardViolation, 200)}.`,
        CHATGPT_PLAN_CODES.wireViolation,
      ),
    }
  }
  const requestId = capture.requestId ?? capture.httpFailure?.requestId
  const facts = requestId === undefined || requestId.length === 0 ? {} : { requestId }

  if (/^Response incomplete\b/i.test(text)) {
    return {
      failure: failureWith(
        `ChatGPT plan response was incomplete: ${sanitizeProviderText(text, 200)}`,
        CHATGPT_PLAN_CODES.requestFailed,
        facts,
      ),
    }
  }

  const httpFailure = capture.httpFailure
    ?? (() => {
      const parsed = parseFormattedHttpError(text)
      return parsed === undefined ? undefined : { status: parsed.status, bodyText: parsed.bodyText, ...facts }
    })()
  let providerError = capture.providerError
  if (providerError === undefined) {
    const bodyText = httpFailure?.bodyText
      ?? (/^Error Code [^:]+:/.test(text) || /^[a-z][a-z0-9_]*:\s/.test(text) ? '' : text)
    if (/^Error Code ([^:]+):\s*([\s\S]*)$/.test(text)) {
      const match = /^Error Code ([^:]+):\s*([\s\S]*)$/.exec(text) as RegExpExecArray
      providerError = { code: match[1] as string, message: match[2] as string }
    } else if (/^([a-z][a-z0-9_]*):\s*([\s\S]*)$/.test(text)) {
      const match = /^([a-z][a-z0-9_]*):\s*([\s\S]*)$/.exec(text) as RegExpExecArray
      providerError = { code: match[1] as string, message: match[2] as string }
    }
    if (providerError === undefined && bodyText.length > 0) {
      providerError = extractStructuredErrorFromBodyText(bodyText)
    }
  }

  if (httpFailure !== undefined) {
    if (providerError !== undefined) {
      const mapped = mapStructuredProviderCode(providerError, { status: httpFailure.status, ...facts })
      if (mapped !== undefined) {
        // A structured code's own status is authoritative only when the HTTP
        // response did not carry one; keep the observed status otherwise.
        const failure = mapped.failure
        return {
          ...mapped,
          failure: {
            ...failure,
            ...httpFailure.status === undefined ? {} : { status: httpFailure.status },
          },
        }
      }
    }
    const detail = extractDiagnosticDetail(httpFailure.bodyText) ?? ''
    return mapInferenceStatus(httpFailure.status, detail, facts)
  }

  if (providerError !== undefined) {
    const mapped = mapStructuredProviderCode(providerError, facts)
    if (mapped !== undefined) return mapped
  }

  if (capture.transportFailure !== undefined) {
    return {
      failure: failureWith(
        `Could not reach OpenAI for the ChatGPT plan request: ${sanitizeProviderText(capture.transportFailure, 160)}`,
        'TRANSPORT',
        facts,
      ),
    }
  }
  if (/stream ended (?:before|without)\b/i.test(text)
    || /\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b|other side closed|terminated|premature close/i.test(text)) {
    return {
      failure: failureWith(`ChatGPT plan connection failed: ${sanitizeProviderText(text, 200)}`, 'TRANSPORT', facts),
    }
  }
  if (/\btime(?:d)?\s*out\b/i.test(text)) {
    return {
      failure: failureWith(`ChatGPT plan request timed out: ${sanitizeProviderText(text, 200)}`, 'TIMEOUT', facts),
    }
  }
  if (/aborted|abort/i.test(text)) {
    return {
      failure: failureWith('ChatGPT plan request was cancelled.', 'ABORTED', facts),
    }
  }
  return {
    failure: failureWith(
      `ChatGPT plan request failed: ${sanitizeProviderText(text, 240)}`,
      CHATGPT_PLAN_CODES.requestFailed,
      facts,
    ),
  }
}

/** Map a failed model-list request into the Harness failure vocabulary. */
export function mapPlanModelsFailure(
  result: Extract<PlanModelsFetchResult, { ok: false }>,
): PlanFailureMapping {
  const facts = result.requestId === undefined ? {} : { requestId: result.requestId }
  if (result.blocked !== undefined) {
    return {
      failure: failureWith(
        `Could not load ChatGPT plan models: ${sanitizeProviderText(result.blocked, 120)}.`,
        CHATGPT_PLAN_CODES.modelsUnavailable,
        { ...facts, ...result.status === undefined ? {} : { status: result.status } },
      ),
    }
  }
  if (result.status === 401) {
    return {
      failure: failureWith(
        'ChatGPT rejected this sign-in while listing plan models (HTTP 401). Sign in again to continue.',
        CHATGPT_PLAN_CODES.reauthRequired,
        { ...facts, status: 401 },
      ),
      action: 'reauth',
    }
  }
  if (result.status !== undefined && result.status >= 400 && result.status < 500) {
    const bodyText = result.bodyText ?? ''
    const providerError = extractStructuredErrorFromBodyText(bodyText)
    if (providerError !== undefined) {
      const mapped = mapStructuredProviderCode(providerError, { status: result.status, ...facts })
      if (mapped !== undefined) {
        if (mapped.failure.code === 'SERVER') {
          return {
            failure: failureWith(
              'Could not load ChatGPT plan models right now. Try again shortly.',
              CHATGPT_PLAN_CODES.modelsUnavailable,
              { ...facts, status: result.status },
            ),
          }
        }
        return {
          ...mapped,
          failure: { ...mapped.failure, status: result.status },
        }
      }
    }
    if (result.status === 403) {
      return {
        failure: failureWith(
          'ChatGPT plan is not available for this account or region (HTTP 403).',
          CHATGPT_PLAN_CODES.notEligible,
          { ...facts, status: 403 },
        ),
      }
    }
  }
  if (result.transport !== undefined) {
    return {
      failure: failureWith(
        `Could not reach OpenAI to load ChatGPT plan models: ${sanitizeProviderText(result.transport, 160)}`,
        CHATGPT_PLAN_CODES.modelsUnavailable,
      ),
    }
  }
  if (result.invalidResponse === true) {
    return {
      failure: failureWith(
        'OpenAI returned an unexpected model list for this ChatGPT account.',
        CHATGPT_PLAN_CODES.modelsUnavailable,
        { ...facts, ...result.status === undefined ? {} : { status: result.status } },
      ),
    }
  }
  if (result.status !== undefined) {
    return {
      failure: failureWith(
        `Could not load ChatGPT plan models (HTTP ${result.status}). Try again shortly.`,
        CHATGPT_PLAN_CODES.modelsUnavailable,
        { ...facts, status: result.status },
      ),
    }
  }
  return {
    failure: failureWith('Could not load ChatGPT plan models.', CHATGPT_PLAN_CODES.modelsUnavailable, facts),
  }
}

/** Convert a structured host-service failure into the LLM seam error type. */
export function llmErrorFromPlanError(error: ChatgptPlanError): LlmError {
  return new LlmError(error.message, error.code, {
    ...error.status === undefined ? {} : { status: error.status },
    ...error.requestId === undefined ? {} : { requestId: brandString<ProviderRequestId>(error.requestId) },
    ...error.providerErrorCode === undefined ? {} : { providerErrorCode: error.providerErrorCode },
  })
}

/** Convert a mapped failure into the matching LLM seam error type. */
export function llmErrorFromPlanFailure(failure: LlmFailure): LlmError {
  return new LlmError(failure.message, failure.code, {
    ...failure.status === undefined ? {} : { status: failure.status },
    ...failure.requestId === undefined ? {} : { requestId: failure.requestId },
    ...failure.providerErrorCode === undefined ? {} : { providerErrorCode: failure.providerErrorCode },
  })
}

/** Whether a value is a valid safe status consumer shape (defensive helper). */
export function isPlanRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
}
