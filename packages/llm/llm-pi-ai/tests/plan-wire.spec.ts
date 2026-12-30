/**
 * Phase A wire evidence: with a non-`sk-` bearer on the canonical OpenAI
 * endpoint, pi-ai 1.4.0 recognizes a ChatGPT-plan request and serializes the
 * Responses contract that the plan route requires. The transport is a stubbed
 * global fetch so no live API or real credential is involved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createDeveloperMessage, createMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'
import { assemble } from './assemble.ts'

interface CapturedRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

const captured: CapturedRequest[] = []
let scripted: string[] = []

function sse(events: Record<string, unknown>[]): Response {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function completedText(id: string, text: string): Record<string, unknown>[] {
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

function completedToolCalls(id: string): Record<string, unknown>[] {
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

beforeEach(() => {
  captured.length = 0
  scripted = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const text = await request.clone().text()
    captured.push({
      url: request.url,
      headers: Object.fromEntries([...request.headers.entries()]),
      body: text.length === 0 ? {} : JSON.parse(text) as Record<string, unknown>,
    })
    const next = scripted.shift()
    if (next === undefined) throw new Error('stubbed transport script exhausted')
    return new Response(next, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const system = (text: string) => createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] })
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const readTool = { name: 'read_file', description: 'Read a local file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
const grepTool = { name: 'grep_files', description: 'Search project files.', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } }

/** Real adapter, canonical OpenAI endpoint, fake non-`sk-` bearer => plan request mode. */
async function send(options: Omit<GenerateOptions, 'provider'>, model = 'gpt-5.4', apiKey = 'fake-plan-access-token') {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({ openai: { transport: 'sse' } }),
    resolveApiKey: () => Promise.resolve(apiKey),
    auth: memoryAuth(),
  })
  const dispose = ctx.llm.registerAdapter(['openai'], adapter)
  try {
    const result = await assemble(ctx, { provider: 'openai', model, ...options })
    return { result, request: captured.at(-1)! }
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }
}

describe('plan-mode Responses wire contract through the real adapter (pi-ai 1.4.0)', () => {
  it('sends developer instructions, additional_tools, and omits unsupported options', async () => {
    scripted.push(sseText(completedText('resp_first', 'checking')))
    const { result, request } = await send({
      system: 'You are inspecting a sample KiCad project.',
      messages: [system('Initial developer prompt.'), user('Inspect the project.')],
      tools: [readTool, grepTool],
      temperature: 0.3,
      maxTokens: 512,
      sessionId: 'siwc-wire-session' as never,
    })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(request.url).toBe('https://api.openai.com/v1/responses')
    expect(request.headers['authorization']).toBe('Bearer fake-plan-access-token')
    const body = request.body
    expect(body.store).toBe(false)
    expect(body.stream).toBe(true)
    expect(body).not.toHaveProperty('previous_response_id')
    expect(body).toMatchObject({ model: 'gpt-5.4' })
    // Unsupported plan-route keys are omitted even though the caller asked.
    for (const key of ['temperature', 'max_output_tokens', 'top_p', 'truncation', 'background', 'metadata', 'conversation', 'service_tier']) {
      expect(body).not.toHaveProperty(key)
    }
    // No flat top-level function/custom tools and no system-role input items.
    expect(body).not.toHaveProperty('tools')
    const input = body.input as Record<string, unknown>[]
    expect(input.some(item => item['role'] === 'system')).toBe(false)
    expect(input.filter(item => item['type'] === 'additional_tools')).toHaveLength(1)
    expect(input[0]).toMatchObject({
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'function', name: 'read_file', description: readTool.description },
        { type: 'function', name: 'grep_files', description: grepTool.description },
      ],
    })
    // No hosted tools of any kind.
    expect(JSON.stringify(body)).not.toContain('web_search')
    expect(JSON.stringify(body)).not.toContain('file_search')
    expect(JSON.stringify(body)).not.toContain('tool_search')
    expect(JSON.stringify(body)).not.toContain('code_interpreter')
    expect(JSON.stringify(body)).not.toContain('computer_use')
    expect(JSON.stringify(body)).not.toContain('mcp')
  })

  it('declares later tool additions through additional_tools instead of flat tools', async () => {
    scripted.push(sseText(completedText('resp_updates', 'ok')))
    const addition = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [
      { type: 'text', text: 'Tool set changed.' }, { type: 'tool-addition', toolName: grepTool.name },
    ] })
    const removal = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [
      { type: 'tool-removal', toolName: readTool.name },
    ] })
    const { result, request } = await send({
      messages: [system('Prompt.'), user('start'), addition, removal],
      tools: [grepTool],
      toolHistory: { tools: [readTool, grepTool], updates: [
        { messageId: addition.id, additions: [grepTool] },
        { messageId: removal.id, additions: [] },
      ] },
    })
    expect(result.finish).toEqual({ kind: 'stop' })
    const input = request.body.input as Record<string, unknown>[]
    expect(request.body).not.toHaveProperty('tools')
    const declarations = input.filter(item => item['type'] === 'additional_tools')
    expect(declarations.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(input)).toContain('grep_files')
    expect(input.every(item => item['role'] !== 'system')).toBe(true)
    // The removed tool is no longer declared anywhere on the wire.
    expect(JSON.stringify(input)).not.toContain('read_file')
  })

  it('keeps full multi-turn history with parallel tool calls and results', async () => {
    scripted.push(sseText(completedToolCalls('resp_tools')))
    const tools = [readTool, grepTool]
    const first = await send({
      messages: [system('Prompt.'), user('Read both files.')],
      tools,
    })
    expect(first.result.finish).toEqual({ kind: 'tool-calls' })
    const calls = first.result.message.content.filter(block => block.type === 'tool-call')
    expect(calls).toHaveLength(2)
    // DSH keeps pi-ai's item id beside the wire call id as `<call>|<item>`.
    expect(calls.map(call => call.id)).toEqual(['call_one|fc_one', 'call_two|fc_two'])

    // Next model step: the tool results join the same session history.
    const toolResults = calls.map(call => createToolResultMessage({
      callId: call.id, content: [{ type: 'text', text: `result for ${call.id}` }], isError: false,
    }))
    scripted.push(sseText(completedText('resp_answer', 'done')))
    const second = await send({
      messages: [system('Prompt.'), user('Read both files.'), first.result.message, ...toolResults],
      tools,
    })
    expect(second.result.finish).toEqual({ kind: 'stop' })
    const secondBody = second.request.body
    expect(secondBody).not.toHaveProperty('previous_response_id')
    const input = secondBody.input as Record<string, unknown>[]
    expect(JSON.stringify(input)).toContain('call_one')
    expect(JSON.stringify(input)).toContain('call_two')
    const callItems = input.filter(item => item['type'] === 'function_call')
    expect(callItems).toMatchObject([
      { call_id: 'call_one', name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
      { call_id: 'call_two', name: 'read_file', arguments: JSON.stringify({ path: 'b.txt' }) },
    ])
    const resultItems = input.filter(item => item['type'] === 'function_call_output')
    expect(resultItems).toHaveLength(2)
    expect(resultItems.map(item => item['call_id'])).toEqual(['call_one', 'call_two'])
    expect(input.some(item => item['role'] === 'system')).toBe(false)

    // Third turn replays the complete history instead of chaining server state.
    scripted.push(sseText(completedText('resp_followup', 'followed up')))
    const third = await send({
      messages: [system('Prompt.'), user('Read both files.'), first.result.message, ...toolResults,
        second.result.message, user('Summarize what you found.')],
      tools,
    })
    expect(third.result.finish).toEqual({ kind: 'stop' })
    const thirdInput = third.request.body.input as Record<string, unknown>[]
    expect(thirdInput.filter(item => item['type'] === 'function_call')).toHaveLength(2)
    expect(thirdInput.filter(item => item['type'] === 'function_call_output')).toHaveLength(2)
    expect(JSON.stringify(thirdInput)).toContain('Summarize what you found.')
    expect(third.request.body).not.toHaveProperty('previous_response_id')
  })

  it('treats a stream without a completion event as failed and keeps replay out of history', async () => {
    scripted.push(sse([
      { type: 'response.created', response: { id: 'resp_truncated' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_partial', role: 'assistant', content: [{ type: 'output_text', text: 'par', annotations: [] }] } },
    ]))
    const { result } = await send({ messages: [user('hello')], tools: [] })
    expect(result.finish.kind).toBe('error')
    expect(result.message.source).not.toHaveProperty('replayState')
  })
})

function sseText(events: Record<string, unknown>[]): string {
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
}
