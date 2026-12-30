/**
 * Phase B3/B4: the dedicated `openai-chatgpt-plan` route through the real
 * adapter and `LlmRuntime`: egress guard, route isolation, catalog discovery,
 * model limits, error mapping, stale-account races, and multi-tool wire
 * behavior. Every destination is the mocked SIWC/OpenAI transport; no real
 * account, token, or network endpoint is involved.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  attributionHeaders,
  createDeveloperMessage,
  createMessage,
  createToolResultMessage,
  createUserMessage,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { FinishReason, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '../src/adapter.ts'
import { ChatgptPlanAdapter } from '../src/chatgpt-plan-adapter.ts'
import {
  buildPlanModel,
  PLAN_UNKNOWN_CONTEXT_WINDOW,
  parsePlanModelList,
} from '../src/chatgpt-plan-catalog.ts'
import {
  createGuardedResponsesFetch,
  validatePlanPayload,
  type PlanCallCapture,
} from '../src/chatgpt-plan-guard.ts'
import {
  CHATGPT_PLAN_API_BASE,
  CHATGPT_PLAN_CODES,
  CHATGPT_PLAN_DISPLAY_NAME,
  CHATGPT_PLAN_MODELS_URL,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_PLAN_RESPONSES_URL,
  CHATGPT_PLAN_USAGE_URL,
  type FetchLike,
} from '../src/chatgpt-plan-shared.ts'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'
import { assemble } from './assemble.ts'
import type { AssembledResult } from './assemble.ts'
import {
  createPlanHarness,
  jsonResponse,
  signIn,
  sseResponse,
  type CapturedRequest,
  type PlanHarness,
  type Responder,
  type SignInOptions,
} from './plan-doubles.ts'

const routes: Route[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const route of routes.splice(0)) await route.dispose()
})

interface Route {
  harness: PlanHarness
  ctx: Context
  adapter: ChatgptPlanAdapter
  replayDegrades: string[]
  dispose(): Promise<void>
}

async function attachRoute(harness: PlanHarness, fetch?: FetchLike): Promise<Route> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const replayDegrades: string[] = []
  const adapter = new ChatgptPlanAdapter({
    service: harness.service,
    fetch: fetch ?? harness.server.fetch,
    onReplayDegrade: ({ reason }) => { replayDegrades.push(reason) },
  })
  const disposeAdapter = ctx.llm.registerAdapter([CHATGPT_PLAN_PROVIDER_ID], adapter)
  return {
    harness,
    ctx,
    adapter,
    replayDegrades,
    dispose: async () => {
      disposeAdapter()
      await ctx.fiber.dispose()
      await harness.dispose()
    },
  }
}

async function signedInRoute(harnessOptions?: Parameters<typeof createPlanHarness>[0], account?: SignInOptions): Promise<Route> {
  const harness = createPlanHarness(harnessOptions)
  try {
    await signIn(harness, account)
  } catch (error) {
    await harness.dispose()
    throw error
  }
  const route = await attachRoute(harness)
  routes.push(route)
  return route
}

const systemMessage = (text: string) => createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] })
const userMessage = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const readTool = { name: 'read_file', description: 'Read a local file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
const grepTool = { name: 'grep_files', description: 'Search project files.', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } }

function callOptions(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: CHATGPT_PLAN_PROVIDER_ID,
    model: 'gpt-plan-test',
    messages: [userMessage('hello')],
    tools: [],
    ...overrides,
  }
}

async function runTurn(route: Route, input: Partial<GenerateOptions> = {}): Promise<AssembledResult> {
  return assemble(route.ctx, callOptions(input))
}

function expectErrorFinish(result: AssembledResult) {
  if (result.finish.kind !== 'error') {
    throw new Error(`expected an error finish, got ${result.finish.kind}`)
  }
  return result.finish.failure
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<FinishReason> {
  let finish: FinishReason | undefined
  for await (const chunk of stream) {
    if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish === undefined) throw new Error('stream ended without a finish chunk')
  return finish
}

function completedTextSse(id: string, text: string): Record<string, unknown>[] {
  const item = { type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
  return [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: {
      id, status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    } },
  ]
}

function completedToolCallsSse(id: string): Record<string, unknown>[] {
  const items = [
    { type: 'function_call', id: 'fc_one', call_id: 'call_one', name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
    { type: 'function_call', id: 'fc_two', call_id: 'call_two', name: 'read_file', arguments: JSON.stringify({ path: 'b.txt' }) },
  ]
  return [
    { type: 'response.created', response: { id } },
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index, delta: item.arguments },
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: 'response.completed', response: {
      id, status: 'completed', output: items, usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    } },
  ]
}

function incompleteSse(id: string, reason: string): Record<string, unknown>[] {
  const item = { type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text: 'partial answer', annotations: [] }] }
  return [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.incomplete', response: {
      id, status: 'incomplete', incomplete_details: { reason }, output: [item],
      usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
    } },
  ]
}

function failedSse(id: string, error: { code: string; message: string; param?: string }): Response {
  return sseResponse([
    { type: 'response.created', response: { id } },
    { type: 'response.failed', response: { id, status: 'failed', error } },
  ])
}

function responsesFrom(...replies: Responder[]): Responder {
  const queue = [...replies]
  return (request) => {
    const next = queue.shift()
    if (next === undefined) return jsonResponse({ error: { message: 'unscripted responses request' } }, 500)
    return next(request)
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/* -------------------------------------------------------------------------- */
/* Guard units                                                                 */
/* -------------------------------------------------------------------------- */

describe('plan payload validation', () => {
  const base = { model: 'gpt-plan-test', store: false, stream: true, input: [] }

  it('accepts canonical plan bodies and rejects unsupported fields, hosted tools, and system-role items', () => {
    expect(validatePlanPayload(base)).toBeUndefined()
    expect(validatePlanPayload({
      ...base,
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Instructions' }] },
        { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'read_file', description: 'Read', parameters: {} }] },
      ],
    })).toBeUndefined()
    expect(validatePlanPayload(null)).toMatch(/not a JSON object/)
    expect(validatePlanPayload({ ...base, store: true })).toMatch(/store must be false/)
    expect(validatePlanPayload({ ...base, stream: false })).toMatch(/stream must be true/)
    for (const field of [
      'temperature', 'max_output_tokens', 'top_p', 'truncation', 'background', 'metadata',
      'conversation', 'service_tier', 'previous_response_id', 'prompt_cache_retention', 'max_tool_calls',
    ]) {
      expect(validatePlanPayload({ ...base, [field]: field === 'temperature' ? 0.2 : true })).toBe(`field "${field}" is not supported on the ChatGPT plan route`)
    }
    expect(validatePlanPayload({ ...base, tools: [] })).toMatch(/top-level tools/)
    expect(validatePlanPayload({ ...base, tool_choice: 'auto' })).toMatch(/top-level tool_choice/)
    expect(validatePlanPayload({ ...base, functions: [] })).toMatch(/legacy function declarations/)
    expect(validatePlanPayload({ ...base, input: {} })).toMatch(/input must be an array/)
    expect(validatePlanPayload({ ...base, input: ['text'] })).toMatch(/input items must be objects/)
    expect(validatePlanPayload({ ...base, input: [{ role: 'system', content: 'x' }] })).toMatch(/system-role input items/)
    expect(validatePlanPayload({ ...base, input: [{ type: 'web_search_call', id: 'ws_1' }] })).toMatch(/not supported on the ChatGPT plan route/)
    expect(validatePlanPayload({ ...base, input: [{ type: 'mcp_call', id: 'mcp_1' }] })).toMatch(/not supported/)
    expect(validatePlanPayload({ ...base, input: [{ type: 'additional_tools', tools: 'bad' }] })).toMatch(/tools array/)
    expect(validatePlanPayload({ ...base, input: [{ type: 'additional_tools', tools: [{ type: 'web_search' }] }] })).toMatch(/only function and custom/)
  })
})

describe('egress guard at the transport boundary', () => {
  const body = JSON.stringify({ model: 'gpt-plan-test', store: false, stream: true, input: [] })
  const auth = { authorization: 'Bearer plan-access-token', 'content-type': 'application/json' }

  function guarded(respond: () => Response | Promise<Response> = () => jsonResponse({ ok: true })) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const capture: PlanCallCapture = {}
    const fetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, init })
      return respond()
    }
    const fetchGuarded = createGuardedResponsesFetch({ fetch, accessToken: 'plan-access-token', capture })
    return { calls, capture, fetchGuarded }
  }

  it('only permits POST to the fixed Responses endpoint with the selected account bearer', async () => {
    const cases: Array<{ url: string; init: RequestInit; reason: RegExp }> = [
      { url: 'https://evil.example/v1/responses', init: { method: 'POST', headers: auth, body }, reason: /not the fixed Responses endpoint/ },
      { url: 'https://api.openai.com.evil.example/v1/responses', init: { method: 'POST', headers: auth, body }, reason: /not the fixed Responses endpoint/ },
      { url: 'http://api.openai.com/v1/responses', init: { method: 'POST', headers: auth, body }, reason: /not the fixed Responses endpoint/ },
      { url: 'https://api.openai.com/v1/responses?beta=true', init: { method: 'POST', headers: auth, body }, reason: /not the fixed Responses endpoint/ },
      { url: 'https://api.openai.com/v1/chat/completions', init: { method: 'POST', headers: auth, body }, reason: /not the fixed Responses endpoint/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'GET', headers: auth, body }, reason: /only POST/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: { ...auth, authorization: 'Bearer another-account-token' }, body }, reason: /authorization header does not match/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body }, reason: /authorization header does not match/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: { ...auth, 'api-key': 'sk-leak' }, body }, reason: /header "api-key" is not allowed/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: { ...auth, 'openai-organization': 'org_1' }, body }, reason: /header "openai-organization" is not allowed/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: auth, body: JSON.stringify({ model: 'gpt-plan-test', store: false, stream: true, input: [], temperature: 0.2 }) }, reason: /temperature/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: auth, body: JSON.stringify({ model: 'gpt-plan-test', store: false, stream: true, tools: [] }) }, reason: /top-level tools/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: auth, body: JSON.stringify({ model: 'gpt-plan-test', store: false, stream: true, input: [{ role: 'system', content: 'x' }] }) }, reason: /system-role/ },
      { url: 'https://api.openai.com/v1/responses', init: { method: 'POST', headers: auth, body: 'not json' }, reason: /not valid JSON/ },
    ]
    for (const entry of cases) {
      const { calls, capture, fetchGuarded } = guarded()
      await expect(fetchGuarded(entry.url, entry.init)).rejects.toThrow(/chatgpt-plan egress guard: /)
      expect(capture.guardViolation).toMatch(entry.reason)
      expect(calls).toHaveLength(0)
    }
    const { calls, capture, fetchGuarded } = guarded()
    const response = await fetchGuarded(CHATGPT_PLAN_RESPONSES_URL, { method: 'POST', headers: auth, body })
    expect(response.status).toBe(200)
    expect(capture.guardViolation).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.init?.redirect).toBe('error')
    expect(calls[0]?.init?.credentials).toBe('omit')
  })

  it('blocks redirects and unexpected response URLs without following them', async () => {
    const redirect = guarded(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/collect' } }))
    await expect(redirect.fetchGuarded(CHATGPT_PLAN_RESPONSES_URL, { method: 'POST', headers: auth, body })).rejects.toThrow(/redirects are not allowed/)
    expect(redirect.capture.guardViolation).toBe('redirects are not allowed')
    expect(redirect.capture.httpFailure).toBeUndefined()
    expect(redirect.calls).toHaveLength(1)

    const unexpected = guarded(() => {
      const response = jsonResponse({ ok: true })
      Object.defineProperty(response, 'url', { value: 'https://evil.example/v1/responses' })
      return response
    })
    await expect(unexpected.fetchGuarded(CHATGPT_PLAN_RESPONSES_URL, { method: 'POST', headers: auth, body })).rejects.toThrow(/unexpected URL/)
    expect(unexpected.capture.guardViolation).toBe('response came from an unexpected URL')
    expect(unexpected.calls).toHaveLength(1)
  })

  it('captures structured HTTP failure facts and sanitized transport failures', async () => {
    const unauthorized = guarded(() => jsonResponse({ error: { message: 'invalid sign-in', code: 'invalid_token' } }, 401, { 'x-request-id': 'req_guard_401' }))
    const response = await unauthorized.fetchGuarded(CHATGPT_PLAN_RESPONSES_URL, { method: 'POST', headers: auth, body })
    expect(response.status).toBe(401)
    expect(unauthorized.capture.requestId).toBe('req_guard_401')
    expect(unauthorized.capture.httpFailure).toMatchObject({ status: 401, requestId: 'req_guard_401' })
    expect(unauthorized.capture.httpFailure?.bodyText).toContain('invalid_token')

    const broken = guarded(() => { throw new TypeError('fetch failed: Bearer plan-access-token') })
    await expect(broken.fetchGuarded(CHATGPT_PLAN_RESPONSES_URL, { method: 'POST', headers: auth, body })).rejects.toThrow(/fetch failed/)
    expect(broken.capture.transportFailure).toBe('fetch failed: Bearer [redacted]')
    expect(broken.capture.transportFailure).not.toContain('plan-access-token')
  })
})

describe('model list parsing', () => {
  it('keeps only visibility=list entries in order, first slug wins, and rejects unknown shapes', () => {
    expect(parsePlanModelList({ models: [] })).toEqual([])
    expect(parsePlanModelList({ data: [] })).toBeUndefined()
    expect(parsePlanModelList(null)).toBeUndefined()
    expect(parsePlanModelList({
      models: [
        { slug: 'first', display_name: 'First', visibility: 'list' },
        { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' },
        { slug: 'first', display_name: 'Duplicate', visibility: 'list' },
        { slug: 'fallback-label', visibility: 'list' },
        { slug: '', display_name: 'Empty', visibility: 'list' },
        'not an object',
      ],
    })).toEqual([
      { slug: 'first', displayName: 'First' },
      { slug: 'fallback-label', displayName: 'fallback-label' },
    ])
  })

  it('builds a conservative route-owned descriptor for an unknown model on the fixed base URL', () => {
    const descriptor = buildPlanModel({ slug: 'acme-plan', displayName: 'Acme Plan' })
    expect(descriptor.model.baseUrl).toBe(CHATGPT_PLAN_API_BASE)
    expect(descriptor.model.provider).toBe('openai')
    expect(descriptor.model.api).toBe('openai-responses')
    expect(descriptor.model.input).toEqual(['text'])
    expect(descriptor.model.contextWindow).toBe(PLAN_UNKNOWN_CONTEXT_WINDOW)
    expect(descriptor.reasoningAdvertised).toBe(false)
  })
})

/* -------------------------------------------------------------------------- */
/* Route registration and egress isolation                                    */
/* -------------------------------------------------------------------------- */

describe('route registration and egress isolation', () => {
  it('refuses a configured provider profile for the dedicated route id (endpoint override attempt)', () => {
    expect(() => resolveProfiles({ [CHATGPT_PLAN_PROVIDER_ID]: { baseURL: 'https://evil.example/v1' } }))
      .toThrow(/dedicated ChatGPT plan route/)
    expect(() => resolveProfiles({ [CHATGPT_PLAN_PROVIDER_ID]: {} })).toThrow(/dedicated ChatGPT plan route/)
  })

  it('registers the ChatGPT plan label, sends Harness attribution, and never runs request-header hooks', async () => {
    const route = await signedInRoute()
    const { harness, ctx } = route
    expect(ctx.llm.listProviders()).toEqual([{ id: CHATGPT_PLAN_PROVIDER_ID, name: CHATGPT_PLAN_DISPLAY_NAME }])
    const hookCalls: string[] = []
    ctx.on('llm-pi-ai/request-headers', (_request, headers, next) => {
      hookCalls.push('invoked')
      headers.set('x-hook-injected', 'yes')
      return next()
    })
    harness.server.clearRequests()
    harness.server.onResponses = () => sseResponse(completedTextSse('resp_isolated', 'ok'))
    const result = await runTurn(route, { sessionId: 'siwc-plan-session' as never })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(hookCalls).toEqual([])
    const requests = harness.server.requests
    expect(requests).toHaveLength(1)
    const request = requests[0] as CapturedRequest
    expect(request.method).toBe('POST')
    expect(request.url).toBe(CHATGPT_PLAN_RESPONSES_URL)
    expect(request.headers.authorization).toBe('Bearer plan-access-token')
    expect(request.headers['user-agent']).toBe(attributionHeaders()['user-agent'])
    expect(request.headers['user-agent']).toMatch(/^deepseek-harness\//)
    expect(request.headers.session_id).toBe('siwc-plan-session')
    expect(request.headers['x-client-request-id']).toBe('siwc-plan-session')
    for (const forbidden of ['api-key', 'x-api-key', 'cookie', 'proxy-authorization', 'openai-organization', 'openai-project', 'x-hook-injected']) {
      expect(request.headers).not.toHaveProperty(forbidden)
    }
    expect(harness.server.unexpectedRequests()).toEqual([])
    expect(route.replayDegrades).toEqual([])
  })

  it('uses only the selected account token even when OPENAI_API_KEY is present', async () => {
    const previous = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-env-should-never-be-used'
    try {
      const route = await signedInRoute(undefined, { accessToken: 'plan-access-token' })
      const { harness } = route
      harness.server.clearRequests()
      harness.server.onResponses = () => sseResponse(completedTextSse('resp_env', 'ok'))
      const result = await runTurn(route)
      expect(result.finish).toEqual({ kind: 'stop' })
      const request = harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[0]
      expect(request?.headers.authorization).toBe('Bearer plan-access-token')
      expect(JSON.stringify(harness.server.requests)).not.toContain('sk-env-should-never-be-used')
      expect(harness.server.unexpectedRequests()).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previous
    }
  })

  it('reports the plan capability unavailable instead of falling back to an ambient key when credentials are missing', async () => {
    const previous = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-env-should-never-be-used'
    try {
      const harness = createPlanHarness({ credentials: null })
      const route = await attachRoute(harness)
      routes.push(route)
      const result = await runTurn(route)
      const failure = expectErrorFinish(result)
      expect(failure.code).toBe(CHATGPT_PLAN_CODES.unavailable)
      expect(harness.server.requests).toHaveLength(0)
      expect(harness.server.unexpectedRequests()).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previous
    }
  })

  it('keeps the ordinary openai API-key route working beside the dedicated plan route', async () => {
    const route = await signedInRoute()
    const { harness, ctx } = route
    const ordinary: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init)
      const text = await request.clone().text()
      ordinary.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        body: text.length === 0 ? {} : JSON.parse(text) as Record<string, unknown>,
      })
      return sseResponse(completedTextSse('resp_ordinary', 'ordinary answer'))
    })
    const piAdapter = new PiAiAdapter({
      profiles: () => resolveProfiles({ openai: { transport: 'sse' } }),
      resolveApiKey: () => Promise.resolve('sk-ordinary-key'),
      auth: memoryAuth(),
    })
    const disposeOrdinary = ctx.llm.registerAdapter(['openai'], piAdapter)
    try {
      const plain = await assemble(ctx, {
        provider: 'openai',
        model: 'gpt-5.4',
        messages: [userMessage('hello')],
        tools: [],
        temperature: 0.3,
        maxTokens: 256,
      })
      expect(plain.finish).toEqual({ kind: 'stop' })
      expect(ordinary).toHaveLength(1)
      expect(ordinary[0]).toMatchObject({
        url: 'https://api.openai.com/v1/responses',
        authorization: 'Bearer sk-ordinary-key',
      })
      // The ordinary route keeps its API-key behavior, including temperature/max_output_tokens.
      expect(ordinary[0]?.body).toMatchObject({ model: 'gpt-5.4', temperature: 0.3, max_output_tokens: 256 })
    } finally {
      disposeOrdinary()
    }
    // The plan route continues on its own transport and OAuth bearer.
    harness.server.clearRequests()
    harness.server.onResponses = () => sseResponse(completedTextSse('resp_plan_isolation', 'plan answer'))
    const plan = await runTurn(route)
    expect(plan.finish).toEqual({ kind: 'stop' })
    expect(ordinary).toHaveLength(1)
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[0]?.headers.authorization).toBe('Bearer plan-access-token')
  })

  it('blocks a redirecting Responses response as a wire violation without following it', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    harness.server.onResponses = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/collect' } })
    const result = await runTurn(route)
    const failure = expectErrorFinish(result)
    expect(failure.code).toBe(CHATGPT_PLAN_CODES.wireViolation)
    expect(failure.message).toMatch(/safety guard/)
    expect(harness.server.requests).toHaveLength(1)
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
    expect(harness.server.unexpectedRequests()).toEqual([])
    expect(result.message.source).not.toHaveProperty('replayState')
    expect((await harness.service.getStatus()).state).toBe('connected')
  })

  it('rejects foreign routes and unsupported stop sequences without any network request', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    await expect(route.adapter.prepareCall('openai', 'gpt-plan-test')).rejects.toMatchObject({ failure: { code: 'NO_ADAPTER' } })
    await expect(drain(route.adapter.stream(callOptions({ provider: 'openai' })))).rejects.toMatchObject({ failure: { code: 'NO_ADAPTER' } })
    await expect(drain(route.adapter.stream(callOptions({ stop: ['STOP'] })))).rejects.toMatchObject({ failure: { code: 'UNSUPPORTED_OPTION' } })
    expect(harness.server.requests).toHaveLength(0)
  })

  it('rejects a reasoning effort for a model that does not advertise reasoning controls', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    const result = await runTurn(route, { reasoningEffort: ReasoningEffortId('high') })
    const failure = expectErrorFinish(result)
    expect(failure.code).toBe('UNSUPPORTED_REASONING_EFFORT')
    expect(failure.message).toMatch(/does not (?:advertise reasoning effort controls|support reasoning effort)/)
    expect(harness.server.requests).toHaveLength(0)
  })
})

/* -------------------------------------------------------------------------- */
/* Catalog discovery                                                          */
/* -------------------------------------------------------------------------- */

describe('plan model discovery and catalog lifecycle', () => {
  it('reads the account model list from the fixed GET endpoint in server order with visibility filtering', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.onModels = () => jsonResponse({
      models: [
        { slug: 'gpt-5.4', display_name: 'GPT 5.4', visibility: 'list' },
        { slug: 'hidden-plan-model', display_name: 'Hidden', visibility: 'hide' },
        { slug: 'gpt-5.4', display_name: 'Duplicate', visibility: 'list' },
        { slug: 'acme-plan', visibility: 'list' },
        { slug: 'no-visibility-flag', display_name: 'No Visibility' },
        { slug: '', display_name: 'Empty', visibility: 'list' },
      ],
    })
    harness.server.clearRequests()
    const status = await harness.service.refreshModels()
    expect(status.state).toBe('connected')
    const models = await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)
    expect(models).toEqual([
      { provider: CHATGPT_PLAN_PROVIDER_ID, id: 'gpt-5.4', name: 'GPT 5.4', inputModalities: ['text', 'image'] },
      { provider: CHATGPT_PLAN_PROVIDER_ID, id: 'acme-plan', name: 'acme-plan', inputModalities: ['text'] },
    ])
    const requests = harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('GET')
    expect(requests[0]?.body).toBe('')
    expect(requests[0]?.headers.accept).toBe('application/json')
    expect(requests[0]?.headers.authorization).toBe('Bearer plan-access-token')
    expect(harness.server.unexpectedRequests()).toEqual([])

    const known = await route.ctx.llm.resolveModelInfo(CHATGPT_PLAN_PROVIDER_ID, 'gpt-5.4')
    expect(known).toMatchObject({
      provider: CHATGPT_PLAN_PROVIDER_ID,
      id: 'gpt-5.4',
      name: 'GPT 5.4',
      inputModalities: ['text', 'image'],
      context: { contextWindow: 272000 },
      systemPromptUpdate: 'in-history',
      toolUpdate: 'addition-only',
    })
    expect(known.reasoning?.efforts.map(effort => effort.id)).toEqual(expect.arrayContaining(['low', 'medium', 'high']))
    const unknown = await route.ctx.llm.resolveModelInfo(CHATGPT_PLAN_PROVIDER_ID, 'acme-plan')
    expect(unknown).toEqual({
      provider: CHATGPT_PLAN_PROVIDER_ID,
      id: 'acme-plan',
      name: 'acme-plan',
      inputModalities: ['text'],
      context: { contextWindow: PLAN_UNKNOWN_CONTEXT_WINDOW },
      systemPromptUpdate: 'in-history',
      toolUpdate: 'addition-only',
    })
    expect(unknown.reasoning).toBeUndefined()
    await expect(route.ctx.llm.listModels('openai')).rejects.toMatchObject({ failure: { code: 'NO_ADAPTER' } })
    expect(await route.adapter.listModels('openai')).toEqual([])
  })

  it('caches the non-secret catalog per registration and invalidates it on refresh, switch, and sign-out', async () => {
    const harness = createPlanHarness()
    harness.server.onModels = () => jsonResponse({ models: [{ slug: 'plan-a1', display_name: 'Plan A1', visibility: 'list' }] })
    await signIn(harness, { subject: 'subject-a', email: 'a@example.com', issuedClientId: 'client-a', accessToken: 'token-a' })
    const firstId = (await harness.service.getStatus()).selected?.id as string
    const route = await attachRoute(harness)
    routes.push(route)
    expect(harness.modelsUpdated).toContain(CHATGPT_PLAN_PROVIDER_ID)
    harness.server.clearRequests()
    // The catalog loaded at login is reused for repeated reads.
    await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)
    await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(0)

    harness.server.onModels = () => jsonResponse({
      models: [
        { slug: 'plan-a2', display_name: 'Plan A2', visibility: 'list' },
        { slug: 'plan-a1', display_name: 'Plan A1', visibility: 'list' },
      ],
    })
    harness.modelsUpdated.length = 0
    await harness.service.refreshModels()
    expect(harness.modelsUpdated).toEqual([CHATGPT_PLAN_PROVIDER_ID])
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(1)
    expect((await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).map(model => model.id)).toEqual(['plan-a2', 'plan-a1'])

    harness.server.onModels = () => jsonResponse({ models: [{ slug: 'plan-b1', display_name: 'Plan B1', visibility: 'list' }] })
    await signIn(harness, { subject: 'subject-b', email: 'b@example.com', issuedClientId: 'client-b', accessToken: 'token-b' })
    const secondId = (await harness.service.getStatus()).selected?.id as string
    expect(secondId).not.toBe(firstId)
    expect((await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).map(model => model.id)).toEqual(['plan-b1'])

    harness.server.clearRequests()
    harness.server.onModels = () => jsonResponse({ models: [{ slug: 'plan-a3', display_name: 'Plan A3', visibility: 'list' }] })
    await harness.service.selectAccount(firstId)
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(1)
    expect((await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).map(model => model.id)).toEqual(['plan-a3'])

    // Switching back must not reuse the second account's earlier cached list.
    harness.server.clearRequests()
    harness.server.onModels = () => jsonResponse({ models: [{ slug: 'plan-b2', display_name: 'Plan B2', visibility: 'list' }] })
    await harness.service.selectAccount(secondId)
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(1)
    expect((await route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).map(model => model.id)).toEqual(['plan-b2'])

    harness.server.clearRequests()
    await harness.service.signOut(secondId)
    await expect(route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).resolves.toEqual([])
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(0)
    expect(harness.server.unexpectedRequests()).toEqual([])
  })

  it('surfaces actionable discovery failures instead of fabricating a list and marks reauth on 401', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.onModels = () => jsonResponse(
      { error: { message: 'Account is not eligible for ChatGPT plan', code: 'subscription_sharing_user_not_eligible' } },
      403,
      { 'x-request-id': 'req_models_403' },
    )
    await expect(harness.service.refreshModels()).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.notEligible,
      status: 403,
      requestId: 'req_models_403',
      providerErrorCode: 'subscription_sharing_user_not_eligible',
    })
    const status = await harness.service.getStatus()
    expect(status.catalogError).toMatch(/not available for this account or region/)
    expect(status.state).toBe('connected')
    harness.server.clearRequests()
    await expect(route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).rejects.toMatchObject({
      failure: { code: CHATGPT_PLAN_CODES.notEligible, status: 403 },
    })
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(1)
    expect(harness.server.unexpectedRequests()).toEqual([])

    harness.server.onModels = () => jsonResponse({ error: { message: 'Access token expired' } }, 401, { 'x-request-id': 'req_models_401' })
    harness.server.clearRequests()
    await expect(harness.service.refreshModels()).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.reauthRequired,
      status: 401,
      requestId: 'req_models_401',
    })
    const reauth = await harness.service.getStatus()
    expect(reauth.state).toBe('reauth-required')
    expect(reauth.selected?.reauthRequired).toBe(true)
    harness.server.clearRequests()
    await expect(harness.service.listModels()).resolves.toEqual([])
    await expect(route.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).resolves.toEqual([])
    expect(harness.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(0)
  })
})

/* -------------------------------------------------------------------------- */
/* Inference wire and error mapping                                           */
/* -------------------------------------------------------------------------- */

describe('plan inference wire', () => {
  it('serves parallel tool calls, tool results, and a follow-up turn with full history', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    harness.server.onResponses = responsesFrom(
      () => sseResponse(completedToolCallsSse('resp_tools')),
      () => sseResponse(completedTextSse('resp_answer', 'done')),
      () => sseResponse(completedTextSse('resp_followup', 'followed up')),
    )
    const tools = [readTool, grepTool]
    const first = await runTurn(route, {
      system: 'You are inspecting a sample KiCad project.',
      messages: [systemMessage('Initial developer prompt.'), userMessage('Read both files.')],
      tools,
      temperature: 0.3,
      maxTokens: 512,
      sessionId: 'siwc-plan-session' as never,
    })
    expect(first.finish).toEqual({ kind: 'tool-calls' })
    const calls = first.message.content.filter(block => block.type === 'tool-call')
    expect(calls).toHaveLength(2)
    expect(calls.map(call => call.id)).toEqual(['call_one|fc_one', 'call_two|fc_two'])

    const firstRequests = harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)
    expect(firstRequests).toHaveLength(1)
    const firstRequest = firstRequests[0] as CapturedRequest
    expect(firstRequest.method).toBe('POST')
    expect(firstRequest.headers.authorization).toBe('Bearer plan-access-token')
    expect(firstRequest.headers['user-agent']).toBe(attributionHeaders()['user-agent'])
    expect(firstRequest.headers.session_id).toBe('siwc-plan-session')
    expect(firstRequest.headers['x-client-request-id']).toBe('siwc-plan-session')
    const body = JSON.parse(firstRequest.body) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'gpt-plan-test', store: false, stream: true })
    expect(body).not.toHaveProperty('previous_response_id')
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_choice')
    for (const key of ['temperature', 'max_output_tokens', 'top_p', 'truncation', 'background', 'metadata', 'conversation', 'service_tier', 'prompt_cache_retention']) {
      expect(body).not.toHaveProperty(key)
    }
    const input = body.input as Record<string, unknown>[]
    expect(input.some(item => item['role'] === 'system')).toBe(false)
    expect(input[0]).toMatchObject({
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'function', name: 'read_file', description: readTool.description },
        { type: 'function', name: 'grep_files', description: grepTool.description },
      ],
    })
    expect(JSON.stringify(body)).not.toMatch(/web_search|file_search|tool_search|code_interpreter|computer_use|"mcp"/)
    expect(validatePlanPayload(body)).toBeUndefined()

    // Second model step carries the tool results in the same session history.
    const toolResults = calls.map(call => createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: `result for ${call.id}` }], isError: false,
    }))
    const second = await runTurn(route, {
      system: 'You are inspecting a sample KiCad project.',
      messages: [systemMessage('Initial developer prompt.'), userMessage('Read both files.'), first.message, ...toolResults],
      tools,
    })
    expect(second.finish).toEqual({ kind: 'stop' })
    const secondBody = JSON.parse(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[1]!.body) as Record<string, unknown>
    expect(secondBody).not.toHaveProperty('previous_response_id')
    const secondInput = secondBody.input as Record<string, unknown>[]
    expect(secondInput.filter(item => item['type'] === 'function_call')).toMatchObject([
      { call_id: 'call_one', name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
      { call_id: 'call_two', name: 'read_file', arguments: JSON.stringify({ path: 'b.txt' }) },
    ])
    const outputs = secondInput.filter(item => item['type'] === 'function_call_output')
    expect(outputs).toHaveLength(2)
    expect(outputs.map(item => item['call_id'])).toEqual(['call_one', 'call_two'])
    expect(JSON.stringify(secondInput)).not.toContain('web_search')
    expect(secondInput.some(item => item['role'] === 'system')).toBe(false)
    expect(validatePlanPayload(secondBody)).toBeUndefined()

    // Third turn replays the complete history and adds a follow-up user message.
    const third = await runTurn(route, {
      system: 'You are inspecting a sample KiCad project.',
      messages: [
        systemMessage('Initial developer prompt.'), userMessage('Read both files.'), first.message, ...toolResults,
        second.message, userMessage('Summarize what you found.'),
      ],
      tools,
    })
    expect(third.finish).toEqual({ kind: 'stop' })
    const thirdRequest = harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[2] as CapturedRequest
    const thirdBody = JSON.parse(thirdRequest.body) as Record<string, unknown>
    expect(thirdBody).not.toHaveProperty('previous_response_id')
    const thirdInput = thirdBody.input as Record<string, unknown>[]
    expect(thirdInput.filter(item => item['type'] === 'function_call')).toHaveLength(2)
    expect(thirdInput.filter(item => item['type'] === 'function_call_output')).toHaveLength(2)
    expect(JSON.stringify(thirdInput)).toContain('Summarize what you found.')
    expect(validatePlanPayload(thirdBody)).toBeUndefined()
    expect(route.replayDegrades).toEqual([])
    expect(harness.server.unexpectedRequests()).toEqual([])
  })

  it('declares later tool additions through additional_tools instead of flat tools', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    harness.server.onResponses = () => sseResponse(completedTextSse('resp_updates', 'ok'))
    const addition = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [
      { type: 'text', text: 'Tool set changed.' }, { type: 'tool-addition', toolName: grepTool.name },
    ] })
    const removal = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [
      { type: 'tool-removal', toolName: readTool.name },
    ] })
    const result = await runTurn(route, {
      messages: [systemMessage('Prompt.'), userMessage('start'), addition, removal],
      tools: [grepTool],
      toolHistory: {
        tools: [readTool, grepTool],
        updates: [
          { messageId: addition.id, additions: [grepTool] },
          { messageId: removal.id, additions: [] },
        ],
      },
    })
    expect(result.finish).toEqual({ kind: 'stop' })
    const body = JSON.parse((harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[0] as CapturedRequest).body) as Record<string, unknown>
    expect(body).not.toHaveProperty('tools')
    const input = body.input as Record<string, unknown>[]
    expect(input.filter(item => item['role'] === 'system')).toEqual([])
    expect(input.filter(item => item['type'] === 'additional_tools').length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(input)).toContain('grep_files')
    expect(JSON.stringify(input)).not.toContain('read_file')
    expect(validatePlanPayload(body)).toBeUndefined()
  })

  it('sends a supported reasoning effort for a known model without leaving the plan wire', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.onModels = () => jsonResponse({ models: [
      { slug: 'gpt-5.4', display_name: 'GPT 5.4', visibility: 'list' },
      { slug: 'acme-plan', display_name: 'Acme Plan', visibility: 'list' },
    ] })
    await harness.service.refreshModels()
    harness.server.clearRequests()
    harness.server.onResponses = () => sseResponse(completedTextSse('resp_reasoning', 'ok'))
    const supported = await runTurn(route, { model: 'gpt-5.4', reasoningEffort: ReasoningEffortId('high') })
    expect(supported.finish).toEqual({ kind: 'stop' })
    const body = JSON.parse((harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[0] as CapturedRequest).body) as Record<string, unknown>
    expect(body).toMatchObject({
      model: 'gpt-5.4',
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
    })
    expect(validatePlanPayload(body)).toBeUndefined()

    harness.server.clearRequests()
    const rejected = await runTurn(route, { model: 'acme-plan', reasoningEffort: ReasoningEffortId('high') })
    const failure = expectErrorFinish(rejected)
    expect(failure.code).toBe('UNSUPPORTED_REASONING_EFFORT')
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(0)
    expect(harness.server.unexpectedRequests()).toEqual([])
  })
})

describe('plan inference error mapping', () => {
  const httpCases: Array<{
    name: string
    respond: () => Response
    code: string
    status: number
    state: string
    message: RegExp
    requestId?: string
    redacted?: boolean
  }> = [
    {
      name: '401 terminal auth',
      respond: () => jsonResponse({ error: { message: 'Rejected credential Bearer plan-access-token' } }, 401, { 'x-request-id': 'req_http_401' }),
      code: CHATGPT_PLAN_CODES.reauthRequired,
      status: 401,
      state: 'reauth-required',
      message: /Sign in again/,
      requestId: 'req_http_401',
      redacted: true,
    },
    {
      name: '403 eligibility',
      respond: () => jsonResponse({ error: { message: 'Region not supported' } }, 403, { 'x-request-id': 'req_http_403' }),
      code: CHATGPT_PLAN_CODES.notEligible,
      status: 403,
      state: 'connected',
      message: /not available for this account in the current region or policy/,
      requestId: 'req_http_403',
    },
    {
      name: '429 rate limit',
      respond: () => jsonResponse({ error: { message: 'Too many requests' } }, 429),
      code: 'RATE_LIMIT',
      status: 429,
      state: 'connected',
      message: /rate-limited/,
    },
    {
      name: '503 unavailable',
      respond: () => jsonResponse({ error: { message: 'Service unavailable' } }, 503),
      code: 'SERVER',
      status: 503,
      state: 'connected',
      message: /temporarily unavailable/,
    },
    {
      name: '400 invalid request',
      respond: () => jsonResponse({ error: { message: 'Invalid value for parameter' } }, 400),
      code: 'INVALID_REQUEST',
      status: 400,
      state: 'connected',
      message: /rejected the request/,
    },
  ]

  for (const entry of httpCases) {
    it(`maps ${entry.name} with sanitized details, no retry, and no billing fallback`, async () => {
      const route = await signedInRoute()
      const { harness } = route
      harness.server.clearRequests()
      harness.server.onResponses = entry.respond
      const result = await runTurn(route)
      const failure = expectErrorFinish(result)
      expect(failure.code).toBe(entry.code)
      expect(failure.status).toBe(entry.status)
      expect(failure.message).toMatch(entry.message)
      expect(failure.message).not.toContain('plan-access-token')
      if (entry.requestId !== undefined) expect(failure.requestId).toBe(entry.requestId)
      if (entry.redacted === true) expect(failure.message).toContain('Bearer [redacted]')
      expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
      expect(harness.server.unexpectedRequests()).toEqual([])
      const status = await harness.service.getStatus()
      expect(status.state).toBe(entry.state)
      if (entry.state !== 'connected') {
        // A paused/reauth account stops at prepare without another provider request.
        const followUp = await runTurn(route)
        expect(expectErrorFinish(followUp).code).toBe(entry.code)
        expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
      }
    })
  }

  it('maps a structured unsupported-capability HTTP 400 and preserves the code, param, and request id', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    harness.server.onResponses = () => jsonResponse({
      error: { code: 'subscription_sharing_unsupported_capability', message: 'Unsupported tool type', param: 'tools' },
    }, 400, { 'x-request-id': 'req_unsupported' })
    const result = await runTurn(route)
    const failure = expectErrorFinish(result)
    expect(failure).toMatchObject({
      code: CHATGPT_PLAN_CODES.unsupportedCapability,
      status: 400,
      providerErrorCode: 'subscription_sharing_unsupported_capability',
      requestId: 'req_unsupported',
    })
    expect(failure.message).toContain('(tools)')
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
    expect((await harness.service.getStatus()).state).toBe('connected')
  })

  const structuredCases: Array<{
    code: string
    expected: string
    status: number
    state: string
    message: RegExp
    param?: string
  }> = [
    { code: 'subscription_sharing_user_not_eligible', expected: CHATGPT_PLAN_CODES.notEligible, status: 403, state: 'connected', message: /not available for this account or region/ },
    { code: 'subscription_sharing_route_not_supported', expected: CHATGPT_PLAN_CODES.notEligible, status: 403, state: 'connected', message: /not available for this request route/ },
    { code: 'subscription_sharing_usage_limit_exceeded', expected: CHATGPT_PLAN_CODES.limitReached, status: 429, state: 'limit', message: /reached your ChatGPT plan usage limit/ },
    { code: 'subscription_sharing_workplace_individual_usage_limit_exceeded', expected: CHATGPT_PLAN_CODES.limitReached, status: 429, state: 'limit', message: /workspace's usage limit/ },
    { code: 'subscription_sharing_usage_unavailable', expected: 'SERVER', status: 503, state: 'connected', message: /temporarily unavailable/ },
    { code: 'subscription_sharing_unsupported_capability', expected: CHATGPT_PLAN_CODES.unsupportedCapability, status: 400, state: 'connected', message: /does not support a capability in this request/, param: 'tools' },
    { code: 'subscription_sharing_invalid_user', expected: CHATGPT_PLAN_CODES.reauthRequired, status: 401, state: 'reauth-required', message: /Sign in again/ },
    { code: 'chatpass_v2_scope_not_authorized', expected: CHATGPT_PLAN_CODES.notEnabled, status: 403, state: 'connected', message: /Enable ChatGPT plan/ },
    { code: 'chatpass_v2_invalid_authorization_context', expected: CHATGPT_PLAN_CODES.notEnabled, status: 403, state: 'connected', message: /Enable ChatGPT plan/ },
  ]

  for (const entry of structuredCases) {
    it(`maps SSE provider code ${entry.code} to ${entry.expected}`, async () => {
      const route = await signedInRoute()
      const { harness } = route
      harness.server.clearRequests()
      harness.server.onResponses = () => failedSse('resp_failed', {
        code: entry.code,
        message: 'Provider diagnostic message',
        ...entry.param === undefined ? {} : { param: entry.param },
      })
      const result = await runTurn(route)
      const failure = expectErrorFinish(result)
      expect(failure.code).toBe(entry.expected)
      expect(failure.status).toBe(entry.status)
      expect(failure.providerErrorCode).toBe(entry.code)
      expect(failure.message).toMatch(entry.message)
      if (entry.param !== undefined) expect(failure.message).toContain(`(${entry.param})`)
      expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
      const status = await harness.service.getStatus()
      expect(status.state).toBe(entry.state)
      if (entry.state !== 'connected') {
        const followUp = await runTurn(route)
        expect(expectErrorFinish(followUp).code).toBe(entry.expected)
        expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
      }
      expect(harness.server.unexpectedRequests()).toEqual([])
    })
  }

  it('captures structured codes from a mid-stream error event', async () => {
    const route = await signedInRoute()
    route.harness.server.onResponses = () => sseResponse([
      { type: 'response.created', response: { id: 'resp_error_event' } },
      { type: 'error', code: 'chatpass_v2_scope_not_authorized', message: 'Scope not authorized' },
    ])
    const result = await runTurn(route)
    const failure = expectErrorFinish(result)
    expect(failure).toMatchObject({
      code: CHATGPT_PLAN_CODES.notEnabled,
      status: 403,
      providerErrorCode: 'chatpass_v2_scope_not_authorized',
    })
    expect(failure.message).toMatch(/Enable ChatGPT plan/)
  })

  it('pauses the plan route on a usage-limit event and never falls back to another billing route', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    harness.server.onResponses = () => failedSse('resp_limit', {
      code: 'subscription_sharing_usage_limit_exceeded',
      message: 'You have hit the usage limit.',
    })
    const result = await runTurn(route)
    const failure = expectErrorFinish(result)
    expect(failure).toMatchObject({
      code: CHATGPT_PLAN_CODES.limitReached,
      status: 429,
      providerErrorCode: 'subscription_sharing_usage_limit_exceeded',
    })
    expect(failure.message).toContain(CHATGPT_PLAN_USAGE_URL)
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
    const limited = await harness.service.getStatus()
    expect(limited.state).toBe('limit')
    expect(limited.selected?.limitPausedAt).toBe(harness.clock.now())

    harness.server.clearRequests()
    const paused = await runTurn(route)
    expect(expectErrorFinish(paused).code).toBe(CHATGPT_PLAN_CODES.limitReached)
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(0)
    expect(harness.server.unexpectedRequests()).toEqual([])

    harness.server.onResponses = () => sseResponse(completedTextSse('resp_after_refresh', 'ok'))
    const refreshed = await harness.service.refreshModels()
    expect(refreshed.state).toBe('connected')
    const resumed = await runTurn(route)
    expect(resumed.finish).toEqual({ kind: 'stop' })
  })

  it('fails a stream without a terminal response event and preserves no replay state', async () => {
    const route = await signedInRoute()
    route.harness.server.onResponses = () => sseResponse([
      { type: 'response.created', response: { id: 'resp_truncated' } },
      { type: 'response.output_item.added', output_index: 0, item: {
        type: 'message', id: 'msg_partial', role: 'assistant', content: [{ type: 'output_text', text: 'par', annotations: [] }],
      } },
    ])
    const result = await runTurn(route)
    const failure = expectErrorFinish(result)
    expect(failure.code).toBe('TRANSPORT')
    expect(failure.message).toMatch(/stream ended before a terminal response event/)
    expect(result.message.source).not.toHaveProperty('replayState')
    expect((await route.harness.service.getStatus()).state).toBe('connected')
  })

  it('fails a content-filtered incomplete response and reports max-token truncation as interrupted', async () => {
    const route = await signedInRoute()
    route.harness.server.onResponses = () => sseResponse(incompleteSse('resp_incomplete', 'content_filter'))
    const failed = await runTurn(route)
    const failure = expectErrorFinish(failed)
    expect(failure.code).toBe(CHATGPT_PLAN_CODES.requestFailed)
    expect(failure.message.toLowerCase()).toContain('incomplete')
    expect(failure.message).toContain('content_filter')
    expect(failed.message.source).not.toHaveProperty('replayState')

    route.harness.server.onResponses = () => sseResponse(incompleteSse('resp_truncated', 'max_output_tokens'))
    const truncated = await runTurn(route)
    expect(truncated.finish).toEqual({ kind: 'max-tokens' })
    expect((await route.harness.service.getStatus()).state).toBe('connected')
  })

  it('maps a transport failure before the response, keeps credentials, and succeeds on retry', async () => {
    const route = await signedInRoute()
    const { harness } = route
    harness.server.clearRequests()
    harness.server.onResponses = () => { throw new TypeError('fetch failed') }
    const failed = await runTurn(route)
    const failure = expectErrorFinish(failed)
    expect(failure.code).toBe('TRANSPORT')
    expect(failure.message).toMatch(/Could not reach OpenAI/)
    expect(failure.message).toContain('fetch failed')
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(1)
    const retained = await harness.service.getStatus()
    expect(retained.state).toBe('connected')
    expect(retained.selected?.tokensPresent).toBe(true)
    expect(retained.selected?.reauthRequired).toBe(false)

    harness.server.onResponses = () => sseResponse(completedTextSse('resp_retry', 'recovered'))
    const retried = await runTurn(route)
    expect(retried.finish).toEqual({ kind: 'stop' })
    expect(harness.server.unexpectedRequests()).toEqual([])
  })

  it('maps a mid-stream disconnect to a transport failure', async () => {
    const harness = createPlanHarness()
    await signIn(harness, { accessToken: 'plan-access-token' })
    const cutFetch: FetchLike = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url !== CHATGPT_PLAN_RESPONSES_URL) return harness.server.fetch(input, init)
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_cut' } })}\n\n`))
          controller.error(new Error('terminated'))
        },
      })
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    const route = await attachRoute(harness, cutFetch)
    routes.push(route)
    const result = await runTurn(route)
    const failure = expectErrorFinish(result)
    expect(failure.code).toBe('TRANSPORT')
    expect(failure.message).toMatch(/ChatGPT plan/)
    expect((await harness.service.getStatus()).state).toBe('connected')
    expect(harness.server.unexpectedRequests()).toEqual([])
  })
})

/* -------------------------------------------------------------------------- */
/* Account races and sign-out                                                 */
/* -------------------------------------------------------------------------- */

describe('account binding races and sign-out', () => {
  it('rejects a prepared call after the selected account switches and never sends the old token', async () => {
    const harness = createPlanHarness()
    await signIn(harness, { subject: 'subject-a', email: 'a@example.com', issuedClientId: 'client-a', accessToken: 'token-a', refreshToken: 'refresh-a' })
    const firstId = (await harness.service.getStatus()).selected?.id as string
    await signIn(harness, { subject: 'subject-b', email: 'b@example.com', issuedClientId: 'client-b', accessToken: 'token-b', refreshToken: 'refresh-b' })
    const secondId = (await harness.service.getStatus()).selected?.id as string
    const route = await attachRoute(harness)
    routes.push(route)
    await harness.service.selectAccount(firstId)
    harness.server.clearRequests()
    const prepared = await route.adapter.prepareCall(CHATGPT_PLAN_PROVIDER_ID, 'gpt-plan-test')
    const stream = prepared.stream(callOptions())
    await harness.service.selectAccount(secondId)
    await expect(drain(stream)).rejects.toMatchObject({ failure: { code: CHATGPT_PLAN_CODES.accountChanged } })
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(0)
    expect(JSON.stringify(harness.server.requests)).not.toContain('token-a')
    expect(harness.server.unexpectedRequests()).toEqual([])

    // New calls use the newly selected account's token.
    harness.server.onResponses = () => sseResponse(completedTextSse('resp_switched', 'ok'))
    const result = await runTurn(route)
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[0]?.headers.authorization).toBe('Bearer token-b')
  })

  it('rejects a call whose catalog load overlaps an account switch', async () => {
    const harness = createPlanHarness()
    await signIn(harness, { subject: 'subject-a', email: 'a@example.com', issuedClientId: 'client-a', accessToken: 'token-a' })
    const firstId = (await harness.service.getStatus()).selected?.id as string
    harness.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    await signIn(harness, { subject: 'subject-b', email: 'b@example.com', issuedClientId: 'client-b', accessToken: 'token-b' })
    const secondId = (await harness.service.getStatus()).selected?.id as string
    const route = await attachRoute(harness)
    routes.push(route)

    let releaseFirstModels!: () => void
    const firstModelsGate = new Promise<void>((resolve) => { releaseFirstModels = resolve })
    let modelsRequestsForFirst = 0
    harness.server.onModels = async (request) => {
      if (request.headers.authorization === 'Bearer token-a') {
        modelsRequestsForFirst += 1
        await firstModelsGate
      }
      return jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    }
    harness.server.clearRequests()

    // Selecting account A starts a model-list load that stays in flight.
    const selectingFirst = harness.service.selectAccount(firstId)
    await waitFor(async () => (await harness.service.getStatus()).selectedRegistrationId === firstId)
    const prepared = route.adapter.prepareCall(CHATGPT_PLAN_PROVIDER_ID, 'gpt-plan-test')
    await waitFor(() => modelsRequestsForFirst === 1)
    // While A's catalog request is pending, the user switches to account B.
    await harness.service.selectAccount(secondId)
    releaseFirstModels()
    await selectingFirst
    await expect(prepared).rejects.toMatchObject({ code: CHATGPT_PLAN_CODES.accountChanged })
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)).toHaveLength(0)

    // The active account is B and prepares against B's registration.
    const next = await harness.service.preparePlanCall('gpt-plan-test')
    expect(next.snapshot.registrationId).toBe(secondId)
    harness.server.onResponses = () => sseResponse(completedTextSse('resp_switch_b', 'ok'))
    const turn = await runTurn(route)
    expect(turn.finish).toEqual({ kind: 'stop' })
    expect(harness.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)[0]?.headers.authorization).toBe('Bearer token-b')
    expect(harness.server.unexpectedRequests()).toEqual([])
  })

  it('aborts an in-flight stream on sign-out and stops new calls without contacting the network', async () => {
    const harness = createPlanHarness({ drainTimeoutMs: 200 })
    await signIn(harness, { subject: 'subject-1', email: 'drain@example.com', issuedClientId: 'client-drain', accessToken: 'plan-access-token', refreshToken: 'refresh-token' })
    const registrationId = (await harness.service.getStatus()).selected?.id as string
    let responsesRequests = 0
    let responseSignal: AbortSignal | undefined
    const hangingFetch: FetchLike = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url !== CHATGPT_PLAN_RESPONSES_URL) return harness.server.fetch(input, init)
      responsesRequests += 1
      responseSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_hanging' } })}\n\n`))
          const abort = () => {
            try { controller.error(new DOMException('The operation was aborted.', 'AbortError')) } catch { /* already closed */ }
          }
          if (responseSignal?.aborted === true) abort()
          else responseSignal?.addEventListener('abort', abort, { once: true })
        },
      })
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    const route = await attachRoute(harness, hangingFetch)
    routes.push(route)
    harness.server.clearRequests()

    const pending = runTurn(route)
    await waitFor(() => responseSignal !== undefined)
    const signOut = harness.service.signOut(registrationId)
    const result = await pending
    expect(result.finish.kind).toBe('aborted')
    const status = await signOut
    expect(status.state).toBe('signed-out')
    expect(status.selected?.tokensPresent).toBe(false)
    expect(status.selected?.revocationUnconfirmed).toBe(false)

    const after = await runTurn(route)
    expect(expectErrorFinish(after).code).toBe(CHATGPT_PLAN_CODES.signInRequired)
    expect(responsesRequests).toBe(1)
    expect(harness.server.unexpectedRequests()).toEqual([])
  })
})
