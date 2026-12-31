/**
 * Deterministic retry provenance and origin resolution for user-confirmed
 * new-turn retries. The wrapper is explicit, versioned and visible to the
 * model; no fuzzy matching of ordinary user prose is used.
 */

import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { TurnErrorNode } from '../contract/snapshot.ts'

/** Prefix line of the retry provenance wrapper. */
export const RETRY_WRAPPER_PREFIX = '[DSH-RETRY v1 origin='
/** Closing line of the retry provenance wrapper. */
export const RETRY_WRAPPER_SUFFIX = '[/DSH-RETRY v1]'

/** One attachment reconstructed from the originating user message. */
export type RetryOriginAttachment =
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef; readonly name: string }
  | { readonly type: 'file'; readonly name: string }

/** Resolved originating request for a failed turn. */
export interface RetryOrigin {
  /** Durable message id the retry derives from; absent when ambiguous. */
  readonly messageId?: string
  /** Original request text, without any prior wrapper or recovery instruction. */
  readonly text: string
  /** Original structured attachments in display order. */
  readonly attachments: readonly RetryOriginAttachment[]
  /** Whether a reliable originating user message was found. */
  readonly resolved: boolean
  /** Whether the origin was itself a retry wrapper (provenance already unwrapped). */
  readonly fromRetry: boolean
}

/** Parsed retry wrapper content. */
export interface ParsedRetryWrapper {
  readonly originId: string
  readonly originalText: string
}

/**
 * Wrap one original request text with deterministic provenance and append
 * exactly one recovery instruction.
 * @param originId - durable originating message id, or `manual`.
 * @param originalText - request text (possibly user-edited).
 * @param instruction - localized recovery instruction.
 * @returns model-visible text block content.
 */
export function wrapRetryText(originId: string, originalText: string, instruction: string): string {
  const safeOrigin = originId.replace(/[\]\n]/g, '_')
  return `${RETRY_WRAPPER_PREFIX}${safeOrigin}]\n${originalText}\n${RETRY_WRAPPER_SUFFIX}\n\n${instruction}`
}

/**
 * Parse a text block produced by {@link wrapRetryText}. Unrelated prose and
 * malformed wrappers return undefined.
 * @param text - first text block of a user message.
 * @returns wrapper provenance and original text, when present.
 */
export function parseRetryWrapper(text: string): ParsedRetryWrapper | undefined {
  if (!text.startsWith(RETRY_WRAPPER_PREFIX)) return undefined
  const headerEnd = text.indexOf(']\n')
  if (headerEnd < RETRY_WRAPPER_PREFIX.length) return undefined
  const originId = text.slice(RETRY_WRAPPER_PREFIX.length, headerEnd)
  if (originId.length === 0 || /[\]\n]/.test(originId)) return undefined
  const bodyStart = headerEnd + 2
  const separator = `\n${RETRY_WRAPPER_SUFFIX}\n\n`
  const bodyEnd = text.indexOf(separator, bodyStart)
  if (bodyEnd < bodyStart) return undefined
  return { originId, originalText: text.slice(bodyStart, bodyEnd) }
}

interface ContentBlockLike {
  readonly type?: unknown
  readonly text?: unknown
  readonly attachment?: unknown
  readonly offloaded?: unknown
}

function attachmentsOf(content: readonly ContentBlockLike[]): RetryOriginAttachment[] {
  const attachments: RetryOriginAttachment[] = []
  for (const block of content) {
    if (block.type === 'image' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as ImageAttachmentRef
      attachments.push({ type: 'image', attachment: ref, name: ref.name ?? 'image' })
    } else if (block.type === 'file' && typeof block.attachment === 'object' && block.attachment !== null) {
      const ref = block.attachment as { name?: unknown }
      attachments.push({ type: 'file', name: typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : 'file' })
    } else if (block.type !== 'text') {
      // Unsupported structured block: surface it as an unavailable attachment
      // rather than silently flattening or dropping it.
      attachments.push({ type: 'file', name: typeof block.type === 'string' ? block.type : 'attachment' })
    }
  }
  return attachments
}

function parseUserMessage(content: readonly ContentBlockLike[], messageId: string): RetryOrigin {
  const textBlocks = content.filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
  const firstText = textBlocks[0]
  const parsed = firstText === undefined ? undefined : parseRetryWrapper(firstText)
  if (parsed !== undefined) {
    return {
      messageId: parsed.originId,
      text: parsed.originalText,
      attachments: attachmentsOf(content),
      resolved: true,
      fromRetry: true,
    }
  }
  return {
    messageId,
    text: textBlocks.join('\n'),
    attachments: attachmentsOf(content),
    resolved: true,
    fromRetry: false,
  }
}

/**
 * Resolve the originating human request for one failed turn using durable
 * turn/message identity. Returns an unresolved origin when history was
 * trimmed or no human message belongs to the turn.
 * @param entries - durable session event window entries.
 * @param turn - failed turn number.
 * @returns origin content and provenance.
 */
export function resolveRetryOrigin(entries: readonly SessionEventLikeEntry[], turn: number): RetryOrigin {
  let inTurn = false
  for (const entry of entries) {
    if (entry.type !== 'event') continue
    const event = entry.event
    if (event.type === 'turn/start') {
      if (inTurn) break
      inTurn = event.data.turn === turn
      continue
    }
    if (!inTurn) continue
    if (event.type === 'turn/end') break
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      return parseUserMessage(event.data.content, String(event.data.id))
    }
  }
  return { text: '', attachments: [], resolved: false, fromRetry: false }
}

const NON_RETRY_CODES: ReadonlySet<string> = new Set([
  'AUTH',
  'MISSING_CREDENTIAL',
  'ACCOUNT_SIGNED_OUT',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'QUOTA',
  'ACCOUNT_QUOTA',
])

/**
 * Whether a terminal failed turn should offer a generic user-confirmed Retry
 * action. Auth/quota recoveries keep their existing CTAs and take precedence.
 * @param node - durable terminal failure node.
 * @returns true when the Retry action applies.
 */
export function isRetryEligible(node: Pick<TurnErrorNode, 'code' | 'providerErrorCode'>): boolean {
  if (node.providerErrorCode === 'insufficient_user_quota') return false
  if (node.code !== undefined && NON_RETRY_CODES.has(node.code)) return false
  return true
}

/**
 * Encode bytes as standard base64 without spreading large arrays on the stack.
 * @param bytes - encoded image bytes.
 * @returns base64 string.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}
