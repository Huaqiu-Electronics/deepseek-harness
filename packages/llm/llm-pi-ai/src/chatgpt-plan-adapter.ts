/**
 * Dedicated Harness LLM route for the ChatGPT plan (Sign in with ChatGPT).
 *
 * This route is intentionally narrow and separate from every other pi-ai route:
 * it owns no profile, no environment fallback, and no shared `Models`
 * collection. Each request reuses only pi-ai's canonical OpenAI Responses
 * implementation, invoked through a separate module instance with the
 * internally canonical `openai` provider identity so pi-ai's plan-mode request
 * shaping applies. Everything else — credential resolution, endpoint checks,
 * header/payload guards, catalog discovery, and error mapping — is owned by
 * this module and {@link ChatgptPlanService}.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-adapter
 */

import type {
  Api,
  AssistantMessage,
  Context as PiContext,
  Model,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { attributionHeaders, contentHasImage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  AttachmentStore,
  ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import type {
  FinishReason,
  GenerateOptions,
  ImageAttachmentAccess,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ReasoningEffortId,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { toPiContext, requestImageTarget } from './context.ts'
import {
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
} from './config.ts'
import {
  CHATGPT_PLAN_DISPLAY_NAME,
  CHATGPT_PLAN_GUARD_PREFIX,
  CHATGPT_PLAN_PRODUCT_NAME,
  CHATGPT_PLAN_PROVIDER_ID,
  ChatgptPlanError,
  type FetchLike,
} from './chatgpt-plan-shared.ts'
import {
  createGuardedResponsesFetch,
  extractErrorFromSseEvent,
  validatePlanPayload,
  type PlanCallCapture,
} from './chatgpt-plan-guard.ts'
import { getSupportedThinkingLevels } from './models.ts'
import { llmErrorFromPlanError, mapPlanInferenceFailure } from './chatgpt-plan-errors.ts'
import type { PlanModelDescriptor } from './chatgpt-plan-catalog.ts'
import type { ChatgptPlanService, PreparedPlanCall } from './chatgpt-plan-service.ts'
import { toStreamChunks } from './stream.ts'

/** Constructor options for {@link ChatgptPlanAdapter}. */
export interface ChatgptPlanAdapterOptions {
  /** Host-owned SIWC account and catalog service. */
  service: ChatgptPlanService
  /** Transport used for inference (tests inject a mocked fetch). */
  fetch?: FetchLike
  /** Durable attachment service for image input. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Bridge one attachment reference into the current model-tool execution world. */
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  /** Observe assistant history degrading to provider-neutral conversion. */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
}

type PiFetch = NonNullable<SimpleStreamOptions['fetch']>

/** Convert host-service failures and other throws into LLM-seam errors. */
function asLlmError(error: unknown): unknown {
  return error instanceof ChatgptPlanError ? llmErrorFromPlanError(error) : error
}

/** Validate an explicit reasoning effort against this account's model descriptor. */
function resolvePlanReasoning(
  descriptor: PlanModelDescriptor,
  effort: ReasoningEffortId | undefined,
): ThinkingLevel | undefined {
  if (effort === undefined || effort === 'off') return undefined
  if (!descriptor.reasoningAdvertised) {
    throw new LlmError(
      `ChatGPT plan model "${descriptor.entry.slug}" does not advertise reasoning effort controls`,
      'UNSUPPORTED_REASONING_EFFORT',
    )
  }
  const supported = getSupportedThinkingLevels(descriptor.model as Model<Api>)
  if (!supported.some(level => level === effort)) {
    throw new LlmError(
      `ChatGPT plan model "${descriptor.entry.slug}" does not support reasoning effort "${effort}"`,
      'UNSUPPORTED_REASONING_EFFORT',
    )
  }
  return effort as ThinkingLevel
}

/**
 * Dedicated `openai-chatgpt-plan` adapter. The route serves only the selected
 * ChatGPT registration's OAuth access token; it never falls back to an API
 * key, environment variable, custom base URL, or profile headers.
 */
export class ChatgptPlanAdapter extends LlmAdapter {
  private readonly service: ChatgptPlanService
  private readonly fetchImpl: FetchLike
  private readonly resolveAttachments: (() => AttachmentStore | undefined) | undefined
  private readonly resolveImageAccess: ChatgptPlanAdapterOptions['resolveImageAccess']
  private readonly onReplayDegrade: ChatgptPlanAdapterOptions['onReplayDegrade']
  private readonly userAgent: string

  constructor(options: ChatgptPlanAdapterOptions) {
    super()
    this.service = options.service
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.resolveAttachments = options.resolveAttachments
    this.resolveImageAccess = options.resolveImageAccess
    this.onReplayDegrade = options.onReplayDegrade
    this.userAgent = attributionHeaders()['user-agent'] ?? CHATGPT_PLAN_PRODUCT_NAME
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: CHATGPT_PLAN_DISPLAY_NAME }
  }

  override providerRetryPolicy(_provider: string) {
    // Default retry policy: RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT retry via the
    // agent recovery layer; plan-specific failures (limit, reauth, eligibility,
    // unsupported capability, wire violation) are never retried.
    return undefined
  }

  override imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTarget(image, {
      maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
      maxBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
    })
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider !== CHATGPT_PLAN_PROVIDER_ID) return []
    try {
      return await this.service.listModels()
    } catch (error) {
      throw asLlmError(error)
    }
  }

  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    try {
      const info = await this.service.resolveModelInfo(model)
      return { ...info, provider, id: model }
    } catch (error) {
      throw asLlmError(error)
    }
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    if (provider !== CHATGPT_PLAN_PROVIDER_ID) {
      throw new LlmError(`ChatGPT plan adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    try {
      const prepared = await this.service.preparePlanCall(model, signal)
      return {
        model: prepared.modelInfo,
        stream: options => this.streamWithPlan(options, prepared),
      }
    } catch (error) {
      throw asLlmError(error)
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithPlan(options)
  }

  private async * streamWithPlan(
    options: GenerateOptions,
    prepared?: PreparedPlanCall,
  ): AsyncIterable<StreamChunk> {
    if (options.provider !== CHATGPT_PLAN_PROVIDER_ID) {
      throw new LlmError(`ChatGPT plan adapter does not own provider "${options.provider}"`, 'NO_ADAPTER')
    }
    if (options.stop !== undefined) {
      throw new LlmError('the ChatGPT plan route does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    let plan = prepared
    if (plan === undefined) {
      try {
        plan = await this.service.preparePlanCall(options.model, options.signal)
      } catch (error) {
        throw asLlmError(error)
      }
    }
    if (plan.modelInfo.id !== options.model) {
      throw new LlmError(
        `ChatGPT plan prepared model "${plan.modelInfo.id}" does not match requested model "${options.model}"`,
        'INVALID_PREPARED_CALL',
      )
    }
    const descriptor = plan.descriptor
    const model = descriptor.model as Model<Api>
    let reasoning: ThinkingLevel | undefined
    try {
      reasoning = resolvePlanReasoning(descriptor, options.reasoningEffort)
    } catch (error) {
      throw asLlmError(error)
    }

    const registrationId = plan.snapshot.registrationId
    const active = this.service.registerActiveStream(registrationId)
    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? AbortSignal.any([active.controller.signal, consumer.signal])
      : AbortSignal.any([options.signal, active.controller.signal, consumer.signal])

    try {
      let access: { accessToken: string }
      try {
        access = await this.service.acquireInferenceAccess(plan.snapshot, upstream)
      } catch (error) {
        throw asLlmError(error)
      }
      if (upstream.aborted) {
        throw new LlmError('ChatGPT plan request was cancelled.', 'ABORTED')
      }

      const capture: PlanCallCapture = {}
      const guardedFetch = createGuardedResponsesFetch({
        fetch: this.fetchImpl,
        accessToken: access.accessToken,
        capture,
      })

      const containsImage = options.messages.some(message => contentHasImage(message.content))
      if (containsImage && !model.input.includes('image')) {
        throw new LlmError(`ChatGPT plan model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      const attachments = containsImage ? this.resolveAttachments?.() : undefined
      if (containsImage && attachments === undefined) {
        throw new LlmError('ChatGPT plan image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      const onReplayDegrade = (reason: string): void => {
        this.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      }
      let context: PiContext
      try {
        // Same-adapter replay state carries pi-ai's native provider identity
        // (`openai`), while durable assistant sources name this DSH route.
        context = attachments === undefined
          ? toPiContext(options, undefined, onReplayDegrade, true, model.provider)
          : await toPiContext({ ...options, signal: upstream }, {
            attachments,
            resolveImageAccess: ref => this.resolveImageAccess?.(attachments, ref),
            requestImagePolicy: {
              maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
              maxBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
            },
          }, onReplayDegrade, true, model.provider)
      } catch (error) {
        throw asLlmError(error)
      }

      const piOptions: SimpleStreamOptions = {
        apiKey: access.accessToken,
        fetch: guardedFetch as unknown as PiFetch,
        // Harness attribution is the only caller-controlled identity header;
        // no request-header hook, profile header, or environment override runs.
        identity: { userAgent: { custom: this.userAgent }, attribution: null },
        cacheRetention: 'short',
        maxRetries: 0,
        signal: upstream,
        ...reasoning === undefined ? {} : { reasoning },
        ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
        onPayload: (payload: unknown) => {
          const problem = validatePlanPayload(payload)
          if (problem !== undefined) {
            capture.guardViolation ??= problem
            throw new Error(`${CHATGPT_PLAN_GUARD_PREFIX}${problem}`)
          }
          return undefined
        },
        onProviderStreamEvent: (data: unknown) => {
          if (capture.providerError === undefined) {
            const providerError = extractErrorFromSseEvent(data)
            if (providerError !== undefined) capture.providerError = providerError
          }
        },
      }

      const api = openAIResponsesApi()
      const events = api.streamSimple(model, normalizeContext(context), piOptions)
      const mapErrorMessage = async (message: AssistantMessage, signal?: AbortSignal): Promise<FinishReason> => {
        const text = message.errorMessage !== undefined && message.errorMessage.length > 0
          ? message.errorMessage
          : message.stopReason === 'aborted' ? 'aborted' : 'ChatGPT plan request failed'
        const mapped = mapPlanInferenceFailure({ text, capture })
        try {
          await this.service.onInferenceFailure(registrationId, mapped.failure)
        } catch {
          // The terminal failure still surfaces even if recording the state failed.
        }
        const failure = mapped.failure
        if (signal?.aborted === true || message.stopReason === 'aborted' || failure.code === 'ABORTED') {
          return { kind: 'aborted', failure }
        }
        return { kind: 'error', failure }
      }
      const chunks = toStreamChunks(events, model.contextWindow, upstream, model.id, mapErrorMessage)
      for await (const chunk of chunks) yield chunk
    } finally {
      consumer.abort('ChatGPT plan stream consumer stopped')
      active.release()
    }
  }
}
