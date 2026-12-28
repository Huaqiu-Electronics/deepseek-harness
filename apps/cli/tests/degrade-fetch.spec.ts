import { describe, expect, it, vi } from 'vitest'
import { degradedSessionId, withDegradeRetry, type DegradePollOptions } from '../src/degrade-fetch.ts'

const SESSION_ID = '2212ef4b3da4429ebc0dc661889d57c4'
const DEGRADE_BODY = {
  code: '40010',
  message: '当前接口已降级，请求已进入队列，请使用 sessionId 轮询结果',
  degraded: true,
  sessionId: SESSION_ID,
  reason: 'SWITCH',
}
const PENDING_BODY = {
  code: 200000,
  message: 'success',
  result: { sessionId: SESSION_ID, status: 'NO_PARAM', message: '请求尚未就绪，请继续轮询' },
}

function jsonResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': contentType } })
}

function streamResponse(): Response {
  return new Response('data: {"type":"message_start"}\n\n', {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

function requestInit(): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'secret-key' },
    body: '{"model":"auto-model"}',
  }
}

type MockFetch = ReturnType<typeof vi.fn>

function wrap(inner: MockFetch, options: DegradePollOptions = {}): typeof fetch {
  return withDegradeRetry(inner as unknown as typeof fetch, { intervalMs: 0, maxAttempts: 3, ...options })
}

function pollHeaders(inner: MockFetch, call: number): Headers {
  const init = inner.mock.calls[call]?.[1] as RequestInit | undefined
  return new Headers(init?.headers)
}

const URL = 'https://example.test/v1/chat/completions'

describe('degradedSessionId', () => {
  it('recognizes a 40010 degradation envelope', async () => {
    await expect(degradedSessionId(jsonResponse(DEGRADE_BODY))).resolves.toBe(SESSION_ID)
  })

  it('accepts a 503 response carrying the same envelope', async () => {
    await expect(degradedSessionId(jsonResponse(DEGRADE_BODY, 503))).resolves.toBe(SESSION_ID)
  })

  it('accepts a charset-suffixed content-type', async () => {
    await expect(degradedSessionId(jsonResponse(DEGRADE_BODY, 200, 'application/json;charset=UTF-8'))).resolves.toBe(SESSION_ID)
  })

  it.each([
    ['a different code', { ...DEGRADE_BODY, code: '40011' }],
    ['degraded not true', { ...DEGRADE_BODY, degraded: 'true' }],
    ['missing sessionId', { code: '40010', degraded: true }],
    ['empty sessionId', { ...DEGRADE_BODY, sessionId: '' }],
    ['non-string sessionId', { ...DEGRADE_BODY, sessionId: 123 }],
    ['null body', null],
    ['array body', [DEGRADE_BODY]],
  ])('ignores %s', async (_label, body) => {
    await expect(degradedSessionId(jsonResponse(body))).resolves.toBeUndefined()
  })

  it('does not consume a non-JSON (stream) response', async () => {
    const response = streamResponse()
    await expect(degradedSessionId(response)).resolves.toBeUndefined()
    expect(await response.text()).toContain('message_start')
  })

  it('ignores a malformed JSON body', async () => {
    const response = new Response('not json', { headers: { 'content-type': 'application/json' } })
    await expect(degradedSessionId(response)).resolves.toBeUndefined()
  })
})

describe('withDegradeRetry', () => {
  it('polls with the same session id until a stream result arrives', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(jsonResponse(PENDING_BODY))
      .mockResolvedValueOnce(streamResponse())
    const init = requestInit()

    const response = await wrap(inner)(URL, init)

    expect(inner).toHaveBeenCalledTimes(3)
    expect(inner.mock.calls[0]?.[0]).toBe(URL)
    expect(pollHeaders(inner, 0).has('X-Support-Degrade')).toBe(false)
    expect(pollHeaders(inner, 0).has('X-Degrad-Code')).toBe(false)
    for (const call of [1, 2]) {
      const entry = inner.mock.calls[call]
      expect(entry?.[0]).toBe(URL)
      const retried = entry?.[1] as RequestInit | undefined
      expect(retried?.method).toBe('POST')
      expect(retried?.body).toBe(init.body)
      const headers = new Headers(retried?.headers)
      expect(headers.get('X-Degrad-Code')).toBe(SESSION_ID)
      expect(headers.get('X-Support-Degrade')).toBe('1')
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('authorization')).toBe('secret-key')
    }
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toContain('message_start')
  })

  it('returns a ready JSON completion without another poll', async () => {
    const ready = jsonResponse({ id: 'chatcmpl-1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] })
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(ready)

    const response = await wrap(inner)(URL, requestInit())

    expect(inner).toHaveBeenCalledTimes(2)
    expect(await response.json()).toMatchObject({ id: 'chatcmpl-1' })
  })

  it('does not retry a normal stream response', async () => {
    const inner = vi.fn().mockResolvedValueOnce(streamResponse())

    await wrap(inner)('https://example.test/v1/messages', requestInit())

    expect(inner).toHaveBeenCalledTimes(1)
    expect(pollHeaders(inner, 0).has('X-Support-Degrade')).toBe(false)
  })

  it('adds X-Support-Degrade only after a 40010 notice', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(streamResponse())
    const init: RequestInit = { method: 'POST', headers: { 'X-Support-Degrade': '0' }, body: '{}' }

    await wrap(inner)(URL, init)

    expect(pollHeaders(inner, 0).get('X-Support-Degrade')).toBe('0')
    expect(pollHeaders(inner, 1).get('X-Support-Degrade')).toBe('1')
    expect(pollHeaders(inner, 1).get('X-Degrad-Code')).toBe(SESSION_ID)
  })

  it('does not retry an ordinary JSON error', async () => {
    const inner = vi.fn().mockResolvedValueOnce(jsonResponse({ error: { message: 'bad request' } }, 400))

    const response = await wrap(inner)('https://example.test/v1/messages', requestInit())

    expect(inner).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(400)
  })

  it('keeps polling through several NO_PARAM answers', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(jsonResponse(PENDING_BODY))
      .mockResolvedValueOnce(jsonResponse(PENDING_BODY))
      .mockResolvedValueOnce(streamResponse())

    const response = await wrap(inner)(URL, requestInit())

    expect(inner).toHaveBeenCalledTimes(4)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
  })

  it('adopts a new session id when the queue re-envelopes', async () => {
    const requeueId = 'requeued-session-id-0002'
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(jsonResponse({ ...DEGRADE_BODY, sessionId: requeueId }))
      .mockResolvedValueOnce(streamResponse())

    await wrap(inner)(URL, requestInit())

    expect(inner).toHaveBeenCalledTimes(3)
    expect(pollHeaders(inner, 1).get('X-Degrad-Code')).toBe(SESSION_ID)
    expect(pollHeaders(inner, 1).get('X-Support-Degrade')).toBe('1')
    expect(pollHeaders(inner, 2).get('X-Degrad-Code')).toBe(requeueId)
    expect(pollHeaders(inner, 2).get('X-Support-Degrade')).toBe('1')
  })

  it('stops after maxAttempts and returns the last response', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockImplementation(() => Promise.resolve(jsonResponse(PENDING_BODY)))

    const response = await wrap(inner, { maxAttempts: 2 })(URL, requestInit())

    expect(inner).toHaveBeenCalledTimes(3)
    expect(await response.json()).toMatchObject({ code: 200000 })
  })

  it('stops polling when the caller aborts', async () => {
    const controller = new AbortController()
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockImplementation(() => {
        controller.abort()
        return Promise.resolve(jsonResponse(PENDING_BODY))
      })

    await wrap(inner, { maxAttempts: 5 })(URL, { ...requestInit(), signal: controller.signal })

    expect(inner).toHaveBeenCalledTimes(2)
  })

  it('preserves Headers instances and does not mutate the caller init', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(streamResponse())
    const init: RequestInit = { method: 'POST', headers: new Headers({ 'x-api-key': 'secret' }), body: 'payload' }

    await wrap(inner)(URL, init)

    expect(new Headers(init.headers).has('X-Degrad-Code')).toBe(false)
    expect(new Headers(init.headers).has('X-Support-Degrade')).toBe(false)
    const retried = pollHeaders(inner, 1)
    expect(retried.get('x-api-key')).toBe('secret')
    expect(retried.get('X-Degrad-Code')).toBe(SESSION_ID)
    expect(retried.get('X-Support-Degrade')).toBe('1')
  })

  it('merges headers from a Request input', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockResolvedValueOnce(streamResponse())
    const request = new Request(URL, {
      method: 'POST', headers: { 'x-api-key': 'secret' }, body: 'payload',
    })

    await wrap(inner)(request)

    expect(new Headers(request.headers).has('X-Support-Degrade')).toBe(false)
    expect(new Headers(request.headers).has('X-Degrad-Code')).toBe(false)
    const retried = pollHeaders(inner, 1)
    expect(retried.get('x-api-key')).toBe('secret')
    expect(retried.get('X-Degrad-Code')).toBe(SESSION_ID)
    expect(retried.get('X-Support-Degrade')).toBe('1')
  })

  it('propagates a failed poll request', async () => {
    const inner = vi.fn()
      .mockResolvedValueOnce(jsonResponse(DEGRADE_BODY))
      .mockRejectedValueOnce(new Error('poll boom'))

    await expect(wrap(inner)(URL, requestInit())).rejects.toThrow('poll boom')
    expect(inner).toHaveBeenCalledTimes(2)
  })

  it('propagates a failed initial request', async () => {
    const inner = vi.fn().mockRejectedValueOnce(new Error('network down'))

    await expect(wrap(inner)(URL, requestInit())).rejects.toThrow('network down')
    expect(inner).toHaveBeenCalledTimes(1)
  })
})
