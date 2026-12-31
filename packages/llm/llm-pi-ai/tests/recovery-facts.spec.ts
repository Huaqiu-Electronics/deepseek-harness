import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { createTransportCapture, parseRetryAfter } from '../src/adapter.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

async function harness(baseURL: string, overrides: Record<string, unknown> = {}): Promise<Context> {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: { deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL, ...overrides } },
  })
  return ctx
}

const userMessage = createUserMessage({
  content: [{ type: 'text', text: 'hi' }],
  source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
})

beforeEach(() => {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await closeMockServers()
})

describe('Retry-After parsing', () => {
  it('accepts delta-seconds and future HTTP-dates, ignoring invalid and past values', () => {
    expect(parseRetryAfter('2')).toBe(2_000)
    expect(parseRetryAfter(' 0.5 ')).toBe(500)
    expect(parseRetryAfter('0')).toBeUndefined()
    expect(parseRetryAfter('-3')).toBeUndefined()
    expect(parseRetryAfter('not-a-date')).toBeUndefined()
    expect(parseRetryAfter(null)).toBeUndefined()
    const wallNow = Date.parse('Thu, 01 Jan 2026 00:00:00 GMT')
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', wallNow)).toBe(5_000)
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:59 GMT', wallNow)).toBeUndefined()
  })
})

describe('transport fact capture', () => {
  it('captures status, Retry-After and payload code without consuming the response', async () => {
    const original = new Response(JSON.stringify({ code: 'service_unavailable', message: 'busy' }), {
      status: 503,
      headers: { 'retry-after': '3' },
    })
    const fetch = vi.fn<typeof globalThis.fetch>(async () => original)
    vi.stubGlobal('fetch', fetch)
    const capture = createTransportCapture()
    const response = await capture.fetch('https://example.invalid/chat', {})
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'service_unavailable' })
    expect(capture.facts).toMatchObject({
      status: 503,
      retryAfterMs: 3_000,
      providerErrorCode: 'service_unavailable',
    })
  })

  it('records only a sanitized local transport code on network errors', async () => {
    const error = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })
    vi.stubGlobal('fetch', vi.fn(async () => { throw error }))
    const capture = createTransportCapture()
    await expect(capture.fetch('https://example.invalid/chat', {})).rejects.toBe(error)
    expect(capture.facts).toEqual({ transportErrorCode: 'ECONNREFUSED' })
  })
})

describe('adapter recovery facts', () => {
  it('preserves 503 status, Retry-After and structured route-wide code', async () => {
    const server = await mockServer([{
      status: 503,
      headers: { 'retry-after': '2' },
      body: JSON.stringify({ code: 'service_unavailable', message: 'upstream unavailable' }),
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [userMessage] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: {
        code: 'SERVER',
        status: 503,
        providerRetryAfterMs: 2_000,
        providerErrorCode: 'service_unavailable',
      },
    })
  })

  it('keeps quota classification and no retry hint for insufficient_user_quota', async () => {
    const server = await mockServer([{
      status: 429,
      body: JSON.stringify({ code: 'insufficient_user_quota', message: 'quota exhausted' }),
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [userMessage] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: {
        code: 'QUOTA',
        status: 429,
        providerErrorCode: 'insufficient_user_quota',
      },
    })
  })

  it('classifies an HTTP 200 streaming error envelope without reporting success', async () => {
    const server = await mockServer([{
      events: ['{"error":{"message":"upstream overloaded","code":"overloaded"}}'],
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [userMessage] })
    expect(result.finish.kind).toBe('error')
    if (result.finish.kind === 'error') {
      expect(result.finish.failure.status).toBe(200)
      expect(result.finish.failure.providerErrorCode).toBe('overloaded')
    }
  })

  it('times out when no meaningful first output arrives within the configured deadline', async () => {
    const server = await mockServer([{ events: [], holdOpen: true }])
    const ctx = await harness(server.url, { firstOutputTimeoutMs: 40 })
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [userMessage] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
  })

  it('succeeds normally when meaningful output arrives before the first-output deadline', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, { firstOutputTimeoutMs: 2_000 })
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [userMessage] })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
  })
})
