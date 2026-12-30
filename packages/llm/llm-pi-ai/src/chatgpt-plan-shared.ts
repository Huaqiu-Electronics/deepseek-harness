/**
 * Shared constants and error vocabulary for the host-owned ChatGPT plan route.
 *
 * The route is deliberately separate from the ordinary `openai` route: its
 * endpoint, authentication, catalog source, and credential records are all
 * owned here, so no user-editable profile can point it at another host or
 * credential.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-shared
 */

/** Provider route key at the Harness seam. */
export const CHATGPT_PLAN_PROVIDER_ID = 'openai-chatgpt-plan'
/** User-facing provider label; `ChatGPT plan` is the billing-path label. */
export const CHATGPT_PLAN_DISPLAY_NAME = 'ChatGPT plan'
/** Stable product name used as `agent_name_hint` on first registration. */
export const CHATGPT_PLAN_PRODUCT_NAME = 'Hardware Engineering'

/**
 * Credential record scope. Deliberately its own scope so the ordinary pi-ai
 * credential store (`llm-pi-ai/*`) never lists or touches these records.
 */
export const CHATGPT_PLAN_RECORD_SCOPE = 'chatgpt-plan'

/** Canonical OpenAI API base; the only inference/models origin this route may reach. */
export const CHATGPT_PLAN_API_BASE = 'https://api.openai.com/v1'
/** OAuth `resource` parameter. */
export const CHATGPT_PLAN_RESOURCE = 'https://api.openai.com/v1'
/** The only inference endpoint this route may reach. */
export const CHATGPT_PLAN_RESPONSES_URL = 'https://api.openai.com/v1/responses'
/** The only catalog endpoint this route may reach. */
export const CHATGPT_PLAN_MODELS_URL = 'https://api.openai.com/v1/models'
/** Official usage settings page linked by the product UI. */
export const CHATGPT_PLAN_USAGE_URL = 'https://chatgpt.com/settings/usage'
/** Official ChatGPT settings page where a user can disconnect the app after an unconfirmed revocation. */
export const CHATGPT_PLAN_SETTINGS_URL = 'https://chatgpt.com/settings'

/** Issuer asserted by the official OIDC discovery document and validated ID tokens. */
export const CHATGPT_PLAN_ISSUER = 'https://auth.openai.com'
/** Official OIDC discovery document. */
export const CHATGPT_PLAN_DISCOVERY_URL = 'https://auth.openai.com/.well-known/openid-configuration'
/** Official authorization endpoint. */
export const CHATGPT_PLAN_AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize'
/** Official authorization-code / refresh token endpoint. */
export const CHATGPT_PLAN_TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token'
/** Official token revocation endpoint. */
export const CHATGPT_PLAN_REVOKE_URL = 'https://auth.openai.com/api/accounts/oauth/revoke'
/** Official JWKS endpoint. */
export const CHATGPT_PLAN_JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json'

/** Loopback callback host; the scheme/host/path never vary between attempts. */
export const CHATGPT_PLAN_CALLBACK_HOST = '127.0.0.1'
/** Fixed loopback callback path. */
export const CHATGPT_PLAN_CALLBACK_PATH = '/auth/callback'
/** Preferred callback port; another available port is used when occupied. */
export const CHATGPT_PLAN_PREFERRED_CALLBACK_PORT = 1455
/** First-time registration client id; never saved as a connection id. */
export const CHATGPT_PLAN_DYNAMIC_CLIENT_ID = 'dynamic_agent_client'
/** Scope whose granted presence enables direct ChatGPT plan inference. */
export const CHATGPT_PLAN_DIRECT_SCOPE = 'chatgpt.tokens.use.direct'
/** Full scope set requested on first registration and explicit plan enablement. */
export const CHATGPT_PLAN_REQUESTED_SCOPES: readonly string[] = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'resource.invoke',
  'chatgpt.tokens.use.direct',
]

/** Credential record id for the persistent host identity. */
export const CHATGPT_PLAN_HOST_RECORD_ID = 'host'
/** Credential record id for the selected registration (non-secret). */
export const CHATGPT_PLAN_STATE_RECORD_ID = 'state'
/** Prefix of one registration record id. */
export const CHATGPT_PLAN_REGISTRATION_PREFIX = 'registration-'
/** Shape of a locally assigned registration id (also a valid credential id segment). */
export const CHATGPT_PLAN_REGISTRATION_ID_PATTERN = /^reg-[a-z0-9]+$/

/** Provider-neutral failure codes this route introduces. */
export const CHATGPT_PLAN_CODES = {
  signInRequired: 'PLAN_SIGN_IN_REQUIRED',
  reauthRequired: 'PLAN_REAUTH_REQUIRED',
  notEnabled: 'PLAN_NOT_ENABLED',
  notEligible: 'PLAN_NOT_ELIGIBLE',
  limitReached: 'PLAN_LIMIT_REACHED',
  unsupportedCapability: 'PLAN_UNSUPPORTED_CAPABILITY',
  modelUnavailable: 'PLAN_MODEL_UNAVAILABLE',
  accountChanged: 'PLAN_ACCOUNT_CHANGED',
  wireViolation: 'PLAN_WIRE_VIOLATION',
  modelsUnavailable: 'PLAN_MODELS_UNAVAILABLE',
  clientInvalid: 'PLAN_CLIENT_INVALID',
  requestFailed: 'PLAN_REQUEST_FAILED',
  unavailable: 'PLAN_UNAVAILABLE',
  signInInvalid: 'PLAN_SIGN_IN_INVALID',
  browserOpenFailed: 'PLAN_BROWSER_OPEN_FAILED',
} as const

/** Prefix every egress-guard violation message carries so it can be classified without parsing prose. */
export const CHATGPT_PLAN_GUARD_PREFIX = 'chatgpt-plan egress guard: '

/** Structured facts a failure may carry into the Harness failure vocabulary. */
export interface ChatgptPlanFailureFacts {
  status?: number
  requestId?: string
  providerErrorCode?: string
}

/**
 * Safe, structured failure raised by the ChatGPT plan host service. Messages
 * are user-visible and never contain tokens, authorization codes, verifiers,
 * or authorization URLs.
 */
export class ChatgptPlanError extends Error {
  readonly code: string
  readonly status: number | undefined
  readonly requestId: string | undefined
  readonly providerErrorCode: string | undefined

  constructor(message: string, code: string, facts: ChatgptPlanFailureFacts = {}) {
    super(message)
    this.name = 'ChatgptPlanError'
    this.code = code
    this.status = facts.status
    this.requestId = facts.requestId
    this.providerErrorCode = facts.providerErrorCode
  }
}

/** The narrow fetch signature every network call in this feature uses. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Narrowing helper for plain JSON records. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrowing helper for non-empty strings. */
export function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}
