/**
 * Model catalog and descriptors for the dedicated ChatGPT plan route.
 *
 * The account's own `GET /v1/models` list is authoritative for which models
 * exist and in what order: entries with `visibility: "list"` are shown in
 * server order, `slug` is the request id, and `display_name` is the label.
 * pi-ai's static metadata supplies capability details only for models it
 * already describes; an unknown model gets a conservative, route-owned
 * descriptor that advertises text-only, non-reasoning behavior.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-catalog
 */

import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all'
import type { Api, Model, OpenAIResponsesCompat } from '@earendil-works/pi-ai'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmResolvedModelInfo, LlmReasoningEffortInfo } from '@deepseek-ai/dsh-llm'
import {
  CHATGPT_PLAN_API_BASE,
  CHATGPT_PLAN_MODELS_URL,
  isRecord,
  nonEmptyString,
  type FetchLike,
} from './chatgpt-plan-shared.ts'
import { sanitizeProviderText } from './chatgpt-plan-guard.ts'
import { conversationUpdates, getSupportedThinkingLevels } from './models.ts'

/** One account-listed model after visibility filtering. */
export interface PlanCatalogEntry {
  /** Request `slug`. */
  slug: string
  /** Display label (`display_name`, falling back to the slug). */
  displayName: string
}

/** A route-owned pi-ai model descriptor plus what the product may advertise. */
export interface PlanModelDescriptor {
  entry: PlanCatalogEntry
  /** Canonical pi-ai descriptor (`provider: "openai"`, fixed endpoint). */
  model: Model<Api>
  /** Whether reasoning controls may be advertised to the user. */
  reasoningAdvertised: boolean
}

/** Conservative capacity floor for a model pi-ai does not describe. */
export const PLAN_UNKNOWN_CONTEXT_WINDOW = 128_000
/** Conservative output floor for a model pi-ai does not describe. */
export const PLAN_UNKNOWN_MAX_TOKENS = 16_384

type BuiltinLookup = (provider: string, modelId: string) => Model<Api> | undefined
const builtinModel = getBuiltinModel as unknown as BuiltinLookup

/**
 * Parse the plan model-list body: keep only `visibility === "list"` entries,
 * preserve server order, keep the first occurrence of each slug, and never
 * fabricate an entry. Returns `undefined` when the response shape is not a
 * plan model list at all.
 */
export function parsePlanModelList(body: unknown): PlanCatalogEntry[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.models)) return undefined
  const seen = new Set<string>()
  const models: PlanCatalogEntry[] = []
  for (const item of body.models) {
    if (!isRecord(item)) continue
    if (item.visibility !== 'list') continue
    if (!nonEmptyString(item.slug)) continue
    if (seen.has(item.slug)) continue
    seen.add(item.slug)
    const displayName = nonEmptyString(item.display_name) ? item.display_name : item.slug
    models.push({ slug: item.slug, displayName })
  }
  return models
}

/** Build the route-owned pi-ai descriptor for one account model. */
export function buildPlanModel(entry: PlanCatalogEntry): PlanModelDescriptor {
  const builtin = builtinModel('openai', entry.slug)
  const builtinCompat = builtin?.compat as OpenAIResponsesCompat | undefined
  // A reasoning=true descriptor makes pi-ai emit developer-role instructions,
  // which the plan flow accepts (system-role input items are rejected). For a
  // model pi-ai does not describe, `off: null` keeps pi-ai from sending a
  // `reasoning` block while DSH advertises no reasoning controls at all.
  const reasoningAdvertised = builtin?.reasoning === true
  const compat: OpenAIResponsesCompat = {
    ...builtinCompat,
    supportsDeveloperRole: true,
    supportsMidConvoSystemMessages: true,
    supportsAdditionalTools: true,
    supportsToolSearch: false,
    supportsOpenAIGrammarTools: false,
    supportsMidConvoEffort: false,
    supportsExplicitPromptCacheMode: false,
    supportsLongCacheRetention: false,
    supportsMaxOutputTokens: false,
    supportsStrictMode: builtinCompat?.supportsStrictMode ?? false,
    sessionAffinityFormat: 'openai',
  }
  const thinkingLevelMap = builtin?.thinkingLevelMap ?? { off: null }
  const model: Model<Api> = {
    id: entry.slug,
    name: entry.displayName,
    api: 'openai-responses',
    provider: 'openai',
    baseUrl: CHATGPT_PLAN_API_BASE,
    input: [...builtin?.input ?? ['text']],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: builtin?.contextWindow ?? PLAN_UNKNOWN_CONTEXT_WINDOW,
    maxTokens: builtin?.maxTokens ?? PLAN_UNKNOWN_MAX_TOKENS,
    reasoning: true,
    thinkingLevelMap: { ...thinkingLevelMap },
    compat,
  }
  return { entry, model, reasoningAdvertised }
}

function reasoningInfo(model: Model<Api>): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  const levels = getSupportedThinkingLevels(model)
  if (levels.length === 0) return {}
  const efforts: LlmReasoningEffortInfo[] = levels.map(level => ({
    id: ReasoningEffortId(level),
    name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
  }))
  return { reasoning: { efforts } }
}

/** Exact DSH model metadata for one account model. */
export function buildPlanModelInfo(provider: string, descriptor: PlanModelDescriptor): LlmResolvedModelInfo {
  const { entry, model, reasoningAdvertised } = descriptor
  return {
    provider,
    id: entry.slug,
    name: entry.displayName,
    inputModalities: [...model.input],
    context: { contextWindow: model.contextWindow },
    ...reasoningAdvertised ? reasoningInfo(model) : {},
    ...conversationUpdates(model),
  }
}

/** List entry for one account model. */
export function buildPlanModelListEntry(provider: string, descriptor: PlanModelDescriptor): LlmModelInfo {
  return {
    provider,
    id: descriptor.entry.slug,
    name: descriptor.entry.displayName,
    inputModalities: [...descriptor.model.input],
  }
}

/** Result of one catalog request; failure facts stay structured for mapping. */
export type PlanModelsFetchResult =
  | { ok: true; models: PlanCatalogEntry[]; requestId?: string }
  | {
    ok: false
    status?: number
    requestId?: string
    bodyText?: string
    /** The request was redirected or answered by an unexpected URL. */
    blocked?: string
    /** The transport threw before any response. */
    transport?: string
    /** A 2xx response did not carry a plan model list. */
    invalidResponse?: boolean
  }

/** Fetch the selected account's model list from the fixed catalog endpoint. */
export async function requestPlanModels(options: {
  fetch: FetchLike
  accessToken: string
  signal?: AbortSignal
}): Promise<PlanModelsFetchResult> {
  let response: Response
  try {
    response = await options.fetch(CHATGPT_PLAN_MODELS_URL, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        accept: 'application/json',
      },
      redirect: 'error',
      credentials: 'omit',
      ...options.signal === undefined ? {} : { signal: options.signal },
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    return { ok: false, transport: sanitizeProviderText(error instanceof Error ? error.message : 'network error', 200) }
  }
  const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? undefined
  const withRequestId = requestId === undefined || requestId.length === 0 ? {} : { requestId }
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    void response.body?.cancel?.()
    return { ok: false, status: response.status, blocked: 'redirects are not allowed', ...withRequestId }
  }
  if (response.url !== '' && response.url !== CHATGPT_PLAN_MODELS_URL) {
    void response.body?.cancel?.()
    return { ok: false, status: response.status, blocked: 'response came from an unexpected URL', ...withRequestId }
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    return { ok: false, status: response.status, transport: sanitizeProviderText(error instanceof Error ? error.message : 'response read failed', 200), ...withRequestId }
  }
  if (!response.ok) {
    return { ok: false, status: response.status, bodyText: text.slice(0, 16384), ...withRequestId }
  }
  let body: unknown
  try {
    body = text.length === 0 ? undefined : JSON.parse(text)
  } catch {
    return { ok: false, status: response.status, invalidResponse: true, ...withRequestId }
  }
  const models = parsePlanModelList(body)
  if (models === undefined) {
    return { ok: false, status: response.status, invalidResponse: true, ...withRequestId }
  }
  return { ok: true, models, ...withRequestId }
}
