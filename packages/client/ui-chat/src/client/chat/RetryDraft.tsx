/**
 * User-confirmed new-turn Retry action rendered inside the terminal turn-error
 * card. The draft stays editable, preserves accessible images, flags missing
 * attachments, shows the recovery instruction and warning, and submits through
 * the existing normal prompt path only on explicit confirmation.
 */

import { useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import {
  bytesToBase64,
  isRetryEligible,
  wrapRetryText,
  type RetryOrigin,
} from './retry-origin.ts'
import css from './MessageItem.module.css'

/** Browser-submitted parts this draft can reconstruct from a durable message. */
export type RetryPromptPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }

/** Business callbacks injected into the Retry action for one Session. */
export interface RetryActionInjected {
  /** Resolve the originating human request for a failed turn from durable events. */
  resolveOrigin: (turn: number) => RetryOrigin
  /** Load one stored image's bytes, or undefined when unavailable. */
  readImage: (attachment: ImageAttachmentRef) => Promise<Uint8Array | undefined>
  /** Submit through the normal same-session prompt API. */
  submitRetry: (parts: readonly RetryPromptPart[]) => Promise<
    { readonly ok: true } | { readonly ok: false; readonly code?: string; readonly message: string }
  >
}

/** Full props of the built-in Retry action. */
export type RetryActionProps =
  PropsRuntime<'conversation.chat.turn-error.action'>
  & InjectFace<RetryActionInjected>
  & PropsLocale<'chat'>

interface DraftAttachment {
  readonly key: string
  readonly type: 'image' | 'file'
  readonly name: string
  readonly mediaType?: ImageMediaType
  readonly data?: string
  status: 'loading' | 'available' | 'missing'
}

function useCooldownSeconds(deadline: number | undefined): number {
  const [remaining, setRemaining] = useState(() => deadline === undefined ? 0 : Math.max(0, deadline - Date.now()))
  useEffect(() => {
    if (deadline === undefined) {
      setRemaining(0)
      return
    }
    const update = (): number => {
      const next = Math.max(0, deadline - Date.now())
      setRemaining(current => current === next ? current : next)
      return next
    }
    if (update() === 0) return
    const timer = window.setInterval(() => {
      if (update() === 0) window.clearInterval(timer)
    }, 1_000)
    return () => { window.clearInterval(timer) }
  }, [deadline])
  return remaining === 0 ? 0 : Math.ceil(remaining / 1_000)
}

/**
 * Render the Retry button and its nonmodal editable draft.
 * @param props - durable failure node, injected Session callbacks and locale.
 * @returns Retry affordance, or null for auth/quota turns owned by other CTAs.
 */
export function RetryAction({
  node, resolveOrigin, readImage, submitRetry, t,
}: RetryActionProps) {
  const [open, setOpen] = useState(false)
  const [origin, setOrigin] = useState<RetryOrigin | undefined>(undefined)
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<readonly DraftAttachment[]>([])
  const [omitConfirmed, setOmitConfirmed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const submittingRef = useRef(false)
  const cooldownDeadline = node.providerRetryAfterMs === undefined
    ? undefined
    : node.time + node.providerRetryAfterMs
  const cooldownSeconds = useCooldownSeconds(cooldownDeadline)

  const eligible = isRetryEligible(node)
  const openDraft = (): void => {
    const resolved = resolveOrigin(node.turn)
    setOrigin(resolved)
    setText(resolved.text)
    setOmitConfirmed(false)
    setError(undefined)
    setAttachments(resolved.attachments.map((attachment, index) => ({
      key: `${index}:${attachment.name}`,
      type: attachment.type,
      name: attachment.name,
      ...attachment.type === 'image' ? { mediaType: attachment.attachment.mediaType } : {},
      status: attachment.type === 'image' ? 'loading' : 'missing',
    })))
    setOpen(true)
  }

  // Reconstruct accessible images once the draft opens; unavailable files and
  // unreadable images stay visibly flagged instead of being silently dropped.
  useEffect(() => {
    if (!open || origin === undefined) return
    let cancelled = false
    const imageAttachments = origin.attachments.filter(attachment => attachment.type === 'image')
    if (imageAttachments.length === 0) return
    void Promise.all(origin.attachments.map(async (attachment): Promise<Partial<DraftAttachment> | undefined> => {
      if (attachment.type !== 'image') return undefined
      try {
        const bytes = await readImage(attachment.attachment)
        if (bytes === undefined) return { status: 'missing' }
        return { status: 'available', data: bytesToBase64(bytes) }
      } catch {
        return { status: 'missing' }
      }
    })).then((results) => {
      if (cancelled) return
      setAttachments(current => current.map((attachment, index) => {
        const result = results[index]
        return result === undefined ? attachment : { ...attachment, ...result }
      }))
    })
    return () => { cancelled = true }
  }, [open, origin, readImage])

  if (!eligible) return null

  if (!open) {
    return (
      <button type="button" className={css.retryActionButton} onClick={openDraft}>
        {t('message.retry.action')}
      </button>
    )
  }

  const instruction = t('message.retry.recoveryInstruction')
  const loading = attachments.some(attachment => attachment.status === 'loading')
  const missing = attachments.filter(attachment => attachment.status === 'missing')
  const availableImages = attachments.filter(
    attachment => attachment.status === 'available' && attachment.type === 'image' && attachment.data !== undefined,
  )
  const canSend = !submitting
    && !loading
    && cooldownSeconds === 0
    && (missing.length === 0 || omitConfirmed)
    && (text.trim() !== '' || availableImages.length > 0)

  const closeDraft = (): void => {
    if (submittingRef.current) return
    setOpen(false)
    setOrigin(undefined)
    setAttachments([])
    setError(undefined)
    setOmitConfirmed(false)
  }

  const confirm = async (): Promise<void> => {
    if (submittingRef.current || !canSend) return
    // Recheck the durable cooldown at confirmation time; the host admission
    // gate rechecks actual process-local eligibility before dispatch.
    const remainingMs = cooldownDeadline === undefined ? 0 : Math.max(0, cooldownDeadline - Date.now())
    if (remainingMs > 0) {
      setError(t('message.failure.cooldown', { seconds: Math.ceil(remainingMs / 1_000) }))
      return
    }
    const parts: RetryPromptPart[] = [{
      type: 'text',
      text: wrapRetryText(origin?.messageId ?? 'manual', text, instruction),
    }]
    for (const attachment of availableImages) {
      if (attachment.data === undefined || attachment.mediaType === undefined) continue
      parts.push({
        type: 'image',
        mediaType: attachment.mediaType,
        data: attachment.data,
        name: attachment.name,
      })
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      const result = await submitRetry(parts)
      if (!result.ok) {
        setError(result.code === 'ROUTE_COOLDOWN'
          ? t('message.failure.cooldown', { seconds: Math.max(1, Math.ceil(remainingMs / 1_000)) })
          : result.message !== '' ? result.message : t('message.failure.serviceUnavailable'))
        return
      }
      submittingRef.current = false
      setSubmitting(false)
      closeDraft()
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <div className={css.retryDraft} role="group" aria-label={t('message.retry.draftTitle')}>
      <div className={css.retryDraftTitle}>{t('message.retry.draftTitle')}</div>
      <p className={css.retryDraftWarning}>{t('message.retry.draftWarning')}</p>
      {origin?.resolved === false ? (
        <p className={css.retryDraftNotice}>{t('message.retry.originUnavailable')}</p>
      ) : null}
      <textarea
        className={css.retryDraftText}
        aria-label={t('message.retry.draftTitle')}
        value={text}
        rows={3}
        disabled={submitting}
        onChange={(event) => { setText(event.target.value) }}
      />
      <div className={css.retryDraftInstruction} data-retry-instruction>
        {instruction}
      </div>
      {attachments.length > 0 ? (
        <ul className={css.retryDraftAttachments}>
          {attachments.map(attachment => (
            <li
              key={attachment.key}
              data-status={attachment.status}
              title={attachment.status === 'missing' ? t('message.retry.missingAttachments') : undefined}
            >
              {attachment.name}
            </li>
          ))}
        </ul>
      ) : null}
      {missing.length > 0 ? (
        <p className={css.retryDraftWarning} role="alert">{t('message.retry.missingAttachments')}</p>
      ) : null}
      {missing.length > 0 ? (
        <label className={css.retryDraftCheck}>
          <input
            type="checkbox"
            checked={omitConfirmed}
            disabled={submitting}
            onChange={(event) => { setOmitConfirmed(event.target.checked) }}
          />
          <span>{t('message.retry.omitUnavailable')}</span>
        </label>
      ) : null}
      {cooldownSeconds > 0 ? (
        <p className={css.retryDraftNotice} role="status">
          {t('message.failure.cooldown', { seconds: cooldownSeconds })}
        </p>
      ) : null}
      {error !== undefined ? <p className={css.retryDraftError} role="alert">{error}</p> : null}
      <div className={css.retryDraftActions}>
        <button
          type="button"
          className={css.retryDraftPrimary}
          disabled={!canSend}
          onClick={() => { void confirm() }}
        >
          {submitting ? t('message.retry.submitting') : t('message.retry.send')}
        </button>
        <button type="button" className={css.retryActionButton} disabled={submitting} onClick={closeDraft}>
          {t('message.retry.cancel')}
        </button>
      </div>
    </div>
  )
}
