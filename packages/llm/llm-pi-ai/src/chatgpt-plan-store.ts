/**
 * Protected local records for the ChatGPT plan sign-in: one host identity,
 * one non-secret selection/state record, and one independently protected
 * record per registration. Everything lives in its own `chatgpt-plan/*`
 * credential scope so the ordinary pi-ai credential store never lists,
 * reads, or overwrites it.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-store
 */

import { randomUUID } from 'node:crypto'
import { credentialKey, credentialKeyScope, credentialKeyId } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey, CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import {
  CHATGPT_PLAN_CODES,
  CHATGPT_PLAN_HOST_RECORD_ID,
  CHATGPT_PLAN_RECORD_SCOPE,
  CHATGPT_PLAN_REGISTRATION_ID_PATTERN,
  CHATGPT_PLAN_STATE_RECORD_ID,
  ChatgptPlanError,
  isRecord,
  nonEmptyString,
} from './chatgpt-plan-shared.ts'

/** Tokens stored for one registration; all three are required while signed in. */
export interface StoredChatgptTokens {
  accessToken: string
  refreshToken: string
  idToken: string
  expiresAt: number
}

/** One saved ChatGPT account registration. */
export interface StoredChatgptRegistration {
  schemaVersion: 1
  type: 'registration'
  /** Locally assigned opaque id (`reg-...`). */
  id: string
  /** Stable human-distinguishing label, unique per registration even for one email. */
  label: string
  /** Verified issuer from the ID token. */
  issuer: string
  /** Verified subject from the ID token. */
  subject: string
  email?: string
  /** Issued client id bound to this registration; never `dynamic_agent_client`. */
  clientId: string
  /** Host id active when this registration was last authorized. */
  hostId: string
  /** Authoritative granted scopes from the token response. */
  grantedScopes: string[]
  createdAt: number
  updatedAt: number
  tokens?: StoredChatgptTokens
  /** Terminal refresh/auth failure requires reauthorization before further use. */
  reauthRequired?: boolean
  /** Sign-out completed locally while remote revocation was not confirmed. */
  revokedUnconfirmed?: boolean
  lastSignOutAt?: number
}

/** Non-secret per-profile plan state. */
export interface StoredChatgptPlanState {
  schemaVersion: 1
  type: 'state'
  selectedRegistrationId?: string
  explanationShown?: boolean
  /** Limit pause timestamps by registration id (epoch ms). */
  limitPaused?: Record<string, number>
}

interface StoredChatgptHost {
  schemaVersion: 1
  type: 'host'
  hostId: string
}

const REGISTRATION_RECORD_PREFIX = 'registration-'

/** Validate a locally assigned registration id. */
export function isRegistrationId(value: unknown): value is string {
  return typeof value === 'string' && CHATGPT_PLAN_REGISTRATION_ID_PATTERN.test(value)
}

/** The credential record id for one registration. */
export function registrationRecordId(registrationId: string): string {
  if (!isRegistrationId(registrationId)) {
    throw new Error(`chatgpt-plan: invalid registration id "${String(registrationId)}"`)
  }
  return `${REGISTRATION_RECORD_PREFIX}${registrationId}`
}

function keyFor(recordId: string): CredentialKey {
  return credentialKey(CHATGPT_PLAN_RECORD_SCOPE, recordId)
}

function grantRecord(payload: unknown): CredentialRecord {
  return { kind: 'grant', payload }
}

function recordPayload(record: CredentialRecord | undefined): unknown {
  return record?.kind === 'grant' ? record.payload : undefined
}

function parseTokens(value: unknown): StoredChatgptTokens | undefined {
  if (!isRecord(value)) return undefined
  const { accessToken, refreshToken, idToken, expiresAt } = value
  if (!nonEmptyString(accessToken) || !nonEmptyString(refreshToken) || !nonEmptyString(idToken)) return undefined
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return undefined
  return { accessToken, refreshToken, idToken, expiresAt }
}

/** Validate one stored registration payload; corrupt records read as absent. */
export function parseRegistrationRecord(record: CredentialRecord | undefined): StoredChatgptRegistration | undefined {
  const payload = recordPayload(record)
  if (!isRecord(payload)) return undefined
  if (payload.schemaVersion !== 1 || payload.type !== 'registration') return undefined
  const { id, label, issuer, subject, email, clientId, hostId, grantedScopes, createdAt, updatedAt } = payload
  if (!isRegistrationId(id) || !nonEmptyString(label) || !nonEmptyString(issuer) || !nonEmptyString(subject)) return undefined
  if (!nonEmptyString(clientId) || !nonEmptyString(hostId)) return undefined
  if (!Array.isArray(grantedScopes) || !grantedScopes.every(entry => nonEmptyString(entry))) return undefined
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return undefined
  const tokens = payload.tokens === undefined ? undefined : parseTokens(payload.tokens)
  if (payload.tokens !== undefined && tokens === undefined) return undefined
  if (email !== undefined && typeof email !== 'string') return undefined
  const reauthRequired = payload.reauthRequired
  if (reauthRequired !== undefined && typeof reauthRequired !== 'boolean') return undefined
  const revokedUnconfirmed = payload.revokedUnconfirmed
  if (revokedUnconfirmed !== undefined && typeof revokedUnconfirmed !== 'boolean') return undefined
  const lastSignOutAt = payload.lastSignOutAt
  if (lastSignOutAt !== undefined && (typeof lastSignOutAt !== 'number' || !Number.isFinite(lastSignOutAt))) return undefined
  return {
    schemaVersion: 1,
    type: 'registration',
    id,
    label,
    issuer,
    subject,
    ...email === undefined ? {} : { email },
    clientId,
    hostId,
    grantedScopes: [...grantedScopes],
    createdAt,
    updatedAt,
    ...tokens === undefined ? {} : { tokens },
    ...reauthRequired === true ? { reauthRequired: true } : {},
    ...revokedUnconfirmed === true ? { revokedUnconfirmed: true } : {},
    ...lastSignOutAt === undefined ? {} : { lastSignOutAt },
  }
}

function parseHostRecord(record: CredentialRecord | undefined): StoredChatgptHost | undefined {
  const payload = recordPayload(record)
  if (!isRecord(payload)) return undefined
  if (payload.schemaVersion !== 1 || payload.type !== 'host') return undefined
  if (!nonEmptyString(payload.hostId) || !payload.hostId.startsWith('urn:uuid:')) return undefined
  return { schemaVersion: 1, type: 'host', hostId: payload.hostId }
}

function defaultState(): StoredChatgptPlanState {
  return { schemaVersion: 1, type: 'state' }
}

function parseStateRecord(record: CredentialRecord | undefined): StoredChatgptPlanState {
  const payload = recordPayload(record)
  if (!isRecord(payload) || payload.schemaVersion !== 1 || payload.type !== 'state') return defaultState()
  const { selectedRegistrationId, explanationShown, limitPaused } = payload
  const state: StoredChatgptPlanState = { schemaVersion: 1, type: 'state' }
  if (isRegistrationId(selectedRegistrationId)) state.selectedRegistrationId = selectedRegistrationId
  if (explanationShown === true) state.explanationShown = true
  if (isRecord(limitPaused)) {
    const clean: Record<string, number> = {}
    for (const [id, at] of Object.entries(limitPaused)) {
      if (isRegistrationId(id) && typeof at === 'number' && Number.isFinite(at)) clean[id] = at
    }
    if (Object.keys(clean).length > 0) state.limitPaused = clean
  }
  return state
}

/** One serialized read-modify-write outcome for a registration record. */
export interface RegistrationMutation<T> {
  /** Replacement record; omit to leave the stored record untouched. */
  next?: StoredChatgptRegistration
  /** Caller-visible result, delivered even when nothing is written. */
  result: T
}

/**
 * Durable ChatGPT plan records over the credential seam. All writes go through
 * `modifyRecord`, so a refresh or sign-out serializes against other processes
 * sharing the same profile store.
 */
export class ChatgptPlanStore {
  constructor(private readonly resolveCredentials: () => CredentialProvider | undefined) {}

  /** Whether a credential plane is available at all. */
  available(): boolean {
    return this.resolveCredentials() !== undefined
  }

  private credentials(): CredentialProvider {
    const credentials = this.resolveCredentials()
    if (credentials === undefined) {
      throw new ChatgptPlanError(
        'ChatGPT sign-in is unavailable because this profile has no credential store.',
        CHATGPT_PLAN_CODES.unavailable,
      )
    }
    return credentials
  }

  /** Return the stable host identity, creating it atomically before first use. */
  async ensureHostId(): Promise<string> {
    const credentials = this.credentials()
    const committed = await credentials.modifyRecord(keyFor(CHATGPT_PLAN_HOST_RECORD_ID), async (current) => {
      if (parseHostRecord(current) !== undefined) return undefined
      return grantRecord({
        schemaVersion: 1,
        type: 'host',
        hostId: `urn:uuid:${randomUUID()}`,
      } satisfies StoredChatgptHost)
    })
    const host = parseHostRecord(committed)
    if (host === undefined) throw new Error('chatgpt-plan: host identity record could not be established')
    return host.hostId
  }

  /** Read the non-secret selection/state record (defaults when absent). */
  async readState(): Promise<StoredChatgptPlanState> {
    const credentials = this.credentials()
    return parseStateRecord(await credentials.readRecord(keyFor(CHATGPT_PLAN_STATE_RECORD_ID)))
  }

  /** Serialized update of the non-secret state record. */
  async updateState<T>(
    mutate: (current: StoredChatgptPlanState) => { next: StoredChatgptPlanState; result: T },
  ): Promise<T> {
    const credentials = this.credentials()
    let result: T | undefined
    await credentials.modifyRecord(keyFor(CHATGPT_PLAN_STATE_RECORD_ID), async (current) => {
      const outcome = mutate(parseStateRecord(current))
      result = outcome.result
      const next = outcome.next
      const clean: StoredChatgptPlanState = {
        schemaVersion: 1,
        type: 'state',
        ...next.selectedRegistrationId === undefined ? {} : { selectedRegistrationId: next.selectedRegistrationId },
        ...next.explanationShown === true ? { explanationShown: true } : {},
        ...next.limitPaused === undefined || Object.keys(next.limitPaused).length === 0 ? {} : { limitPaused: { ...next.limitPaused } },
      }
      return grantRecord(clean)
    })
    return result as T
  }

  /** Read one registration by its local id. */
  async readRegistration(id: string): Promise<StoredChatgptRegistration | undefined> {
    if (!isRegistrationId(id)) return undefined
    const credentials = this.credentials()
    return parseRegistrationRecord(await credentials.readRecord(keyFor(registrationRecordId(id))))
  }

  /** Enumerate saved registrations in stable creation order. */
  async listRegistrations(): Promise<StoredChatgptRegistration[]> {
    const credentials = this.credentials()
    const entries = await credentials.listRecords()
    const registrations: StoredChatgptRegistration[] = []
    for (const entry of entries) {
      if (credentialKeyScope(entry.key) !== CHATGPT_PLAN_RECORD_SCOPE) continue
      if (!credentialKeyId(entry.key).startsWith(REGISTRATION_RECORD_PREFIX)) continue
      const parsed = parseRegistrationRecord(await credentials.readRecord(entry.key))
      if (parsed !== undefined) registrations.push(parsed)
    }
    registrations.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
    return registrations
  }

  /** Write a brand-new registration record. */
  async createRegistration(registration: StoredChatgptRegistration): Promise<void> {
    const credentials = this.credentials()
    await credentials.modifyRecord(keyFor(registrationRecordId(registration.id)), async (current) => {
      if (current !== undefined) {
        throw new ChatgptPlanError('A ChatGPT account with this local registration already exists.', CHATGPT_PLAN_CODES.accountChanged)
      }
      return grantRecord(registration)
    })
  }

  /**
   * Serialized read-modify-write for one registration. The callback runs under
   * the credential seam's cross-process record lock, which is what makes a
   * rotating refresh token safe.
   */
  async modifyRegistration<T>(
    id: string,
    mutate: (current: StoredChatgptRegistration | undefined) => Promise<RegistrationMutation<T>>,
  ): Promise<{ record: StoredChatgptRegistration | undefined; result: T }> {
    const credentials = this.credentials()
    let result: T | undefined
    let called = false
    const committed = await credentials.modifyRecord(keyFor(registrationRecordId(id)), async (current) => {
      called = true
      const outcome = await mutate(parseRegistrationRecord(current))
      result = outcome.result
      return outcome.next === undefined ? undefined : grantRecord(outcome.next)
    })
    if (!called) throw new Error('chatgpt-plan: credential store did not run the registration mutation')
    return { record: parseRegistrationRecord(committed), result: result as T }
  }
}
