// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { zh } from '../src/client/locale.ts'
import type { TurnErrorNode } from '../src/client/contract/snapshot.ts'
import {
  isRetryEligible,
  parseRetryWrapper,
  resolveRetryOrigin,
  wrapRetryText,
} from '../src/client/chat/retry-origin.ts'
import { RetryAction, type RetryActionProps, type RetryPromptPart } from '../src/client/chat/RetryDraft.tsx'

const t = makeTranslate(zh, commonZh) as unknown as RetryActionProps['t']

const IMAGE_REF: ImageAttachmentRef = {
  attachmentId: 'sha256:' + 'a'.repeat(64) as ImageAttachmentRef['attachmentId'],
  mediaType: 'image/png',
  bytes: 3,
  width: 1,
  height: 1,
}

function node(overrides: Partial<TurnErrorNode> = {}): TurnErrorNode {
  return {
    kind: 'turn-error',
    seq: 4,
    time: 1_000,
    turn: 1,
    step: 1,
    message: 'upstream unavailable',
    code: 'SERVER',
    ...overrides,
  }
}

function humanMessageEvent(id: string, content: unknown[]) {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      data: { id, content, source: { kind: 'user' } },
    },
  }
}

function renderAction(overrides: Partial<RetryActionProps> = {}) {
  const submitted: RetryPromptPart[][] = []
  const submitRetry = vi.fn(async (parts: readonly RetryPromptPart[]) => {
    submitted.push([...parts])
    return { ok: true as const }
  })
  const props = {
    node: node(),
    resolveOrigin: () => ({ messageId: 'msg-1', text: 'build the board', attachments: [], resolved: true, fromRetry: false }),
    readImage: vi.fn(async () => new Uint8Array([1, 2, 3])),
    submitRetry,
    t,
    ...overrides,
  } as unknown as RetryActionProps
  const view = render(<RetryAction {...props} />)
  return { view, submitRetry, submitted }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('retry provenance wrapper', () => {
  it('round-trips original text and keeps exactly one deterministic instruction', () => {
    const instruction = 'recover once'
    const wrapped = wrapRetryText('msg-1', 'line one\nline two', instruction)
    expect(wrapped).toBe('[DSH-RETRY v1 origin=msg-1]\nline one\nline two\n[/DSH-RETRY v1]\n\nrecover once')
    expect(parseRetryWrapper(wrapped)).toEqual({ originId: 'msg-1', originalText: 'line one\nline two' })
    expect(parseRetryWrapper('ordinary user prose')).toBeUndefined()
    expect(parseRetryWrapper('[DSH-RETRY v1 origin=msg-1]\nunterminated')).toBeUndefined()
  })

  it('resolves the originating human message by durable turn identity', () => {
    const entries = [
      { type: 'event', event: { type: 'turn/start', data: { turn: 1 } } },
      humanMessageEvent('msg-1', [{ type: 'text', text: 'build the board' }]),
      { type: 'event', event: { type: 'turn/end', data: { turn: 1 } } },
      { type: 'event', event: { type: 'turn/start', data: { turn: 2 } } },
      humanMessageEvent('msg-2', [
        { type: 'text', text: wrapRetryText('msg-1', 'build the board', 'old instruction') },
        { type: 'image', attachment: IMAGE_REF },
      ]),
    ] as never
    expect(resolveRetryOrigin(entries, 1)).toMatchObject({
      messageId: 'msg-1',
      text: 'build the board',
      resolved: true,
      fromRetry: false,
    })
    expect(resolveRetryOrigin(entries, 2)).toMatchObject({
      messageId: 'msg-1',
      text: 'build the board',
      resolved: true,
      fromRetry: true,
      attachments: [{ type: 'image', name: 'image' }],
    })
    expect(resolveRetryOrigin(entries, 9)).toMatchObject({ resolved: false, text: '' })
  })

  it('leaves the draft empty when a failed turn has no recorded user message', () => {
    const entries = [
      { type: 'event', event: { type: 'turn/start', data: { turn: 1 } } },
      humanMessageEvent('msg-1', [{ type: 'text', text: 'previous request' }, { type: 'image', attachment: IMAGE_REF }]),
      { type: 'event', event: { type: 'turn/end', data: { turn: 1 } } },
      { type: 'event', event: { type: 'turn/start', data: { turn: 2 } } },
      { type: 'event', event: { type: 'turn/end', data: { turn: 2 } } },
      humanMessageEvent('msg-3', [{ type: 'text', text: 'later request' }]),
    ] as never
    expect(resolveRetryOrigin(entries, 2)).toEqual({ text: '', attachments: [], resolved: false, fromRetry: false })
  })

  it('keeps auth and quota turns owned by their existing CTAs', () => {
    expect(isRetryEligible({ code: 'SERVER' })).toBe(true)
    expect(isRetryEligible({ code: 'ROUTE_COOLDOWN' })).toBe(true)
    expect(isRetryEligible({ code: 'AUTH' })).toBe(false)
    expect(isRetryEligible({ code: 'QUOTA' })).toBe(false)
    expect(isRetryEligible({ code: 'ACCOUNT_SIGNED_OUT' })).toBe(false)
    expect(isRetryEligible({ code: 'PI_AI_ERROR', providerErrorCode: 'insufficient_user_quota' })).toBe(false)
  })
})

describe('RetryAction', () => {
  it('hides Retry for auth/quota turns', () => {
    const { view } = renderAction({ node: node({ code: 'AUTH' }) })
    expect(view.queryByRole('button')).toBeNull()
  })

  it('opens an editable draft with warning and instruction, then sends one wrapped prompt', async () => {
    const { view, submitRetry, submitted } = renderAction()
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    expect(view.getByText('上次操作可能已完成，请先确认当前状态再继续。')).toBeTruthy()
    const textarea = view.getByRole('textbox', { name: '重试请求' }) as HTMLTextAreaElement
    expect(textarea.value).toBe('build the board')
    expect(view.container.querySelector('[data-retry-instruction]')?.textContent).toContain('上一次完成此请求的尝试被中断或失败了')
    fireEvent.change(textarea, { target: { value: 'build the board carefully' } })
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: '发送重试请求' }))
      await Promise.resolve()
    })
    expect(submitRetry).toHaveBeenCalledTimes(1)
    const parts = submitted[0]!
    expect(parts).toHaveLength(1)
    expect(parts[0]!.type).toBe('text')
    const text = parts[0]!.type === 'text' ? parts[0]!.text : ''
    expect(text).toContain('[DSH-RETRY v1 origin=msg-1]\nbuild the board carefully\n[/DSH-RETRY v1]')
    expect(text.match(/上一次完成此请求的尝试被中断或失败了/g)).toHaveLength(1)
  })

  it('deduplicates repeated confirmation while submission is pending', async () => {
    const deferred = Promise.withResolvers<{ ok: true }>()
    const submitRetry = vi.fn(() => deferred.promise)
    const { view } = renderAction({ submitRetry })
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    const send = view.getByRole('button', { name: '发送重试请求' })
    fireEvent.click(send)
    fireEvent.click(send)
    expect(submitRetry).toHaveBeenCalledTimes(1)
    await act(async () => {
      deferred.resolve({ ok: true })
      await deferred.promise
    })
    expect(view.queryByRole('textbox')).toBeNull()
  })

  it('flags unavailable attachments and requires explicit omission before sending', async () => {
    const { view, submitRetry, submitted } = renderAction({
      resolveOrigin: () => ({
        messageId: 'msg-1',
        text: 'check this file',
        resolved: true,
        fromRetry: false,
        attachments: [{ type: 'file', name: 'board.kicad_pcb' }],
      }),
    })
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    expect(view.getByText('部分原始附件不可用，请重新添加或确认不带附件重试。')).toBeTruthy()
    const send = view.getByRole('button', { name: '发送重试请求' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.click(view.getByRole('checkbox'))
    expect(send.disabled).toBe(false)
    await act(async () => {
      fireEvent.click(send)
      await Promise.resolve()
    })
    expect(submitRetry).toHaveBeenCalledTimes(1)
    expect(submitted[0]).toHaveLength(1)
  })

  it('reconstructs accessible images as structured image parts', async () => {
    const readImage = vi.fn(async () => new Uint8Array([1, 2, 3]))
    const { view, submitted } = renderAction({
      readImage,
      resolveOrigin: () => ({
        messageId: 'msg-1',
        text: 'see screenshot',
        resolved: true,
        fromRetry: false,
        attachments: [{ type: 'image', attachment: IMAGE_REF, name: 'screenshot.png' }],
      }),
    })
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    await act(async () => { await Promise.resolve() })
    expect(readImage).toHaveBeenCalledWith(IMAGE_REF)
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: '发送重试请求' }))
      await Promise.resolve()
    })
    expect(submitted[0]).toEqual([
      expect.objectContaining({ type: 'text' }),
      { type: 'image', mediaType: 'image/png', data: 'AQID', name: 'screenshot.png' },
    ])
  })

  it('shows cooldown eligibility and blocks confirmation until it elapses', async () => {
    const { view, submitRetry } = renderAction({
      node: node({ code: 'ROUTE_COOLDOWN', providerRetryAfterMs: 5_000, time: 9_000 }),
    })
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    const send = view.getByRole('button', { name: '发送重试请求' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(view.getByText('当前设备的 AI 请求暂时暂停，请在 4 秒后重试。')).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(send.disabled).toBe(false)
    await act(async () => {
      fireEvent.click(send)
      await Promise.resolve()
    })
    expect(submitRetry).toHaveBeenCalledTimes(1)
  })

  it('asks the user to resend manually when the origin cannot be resolved', () => {
    const { view } = renderAction({
      resolveOrigin: () => ({ text: '', attachments: [], resolved: false, fromRetry: false }),
    })
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    expect(view.getByText('无法定位原始请求，请手动编辑或重新发送。')).toBeTruthy()
    const send = view.getByRole('button', { name: '发送重试请求' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(view.getByRole('textbox', { name: '重试请求' }), { target: { value: 'please continue' } })
    expect(send.disabled).toBe(false)
  })
})
