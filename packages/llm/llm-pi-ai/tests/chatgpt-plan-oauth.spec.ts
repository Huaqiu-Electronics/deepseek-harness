/**
 * Phase B1: host-owned SIWC OAuth sign-in, callback validation, ID-token
 * verification, and loopback listener behavior. Synthetic keys/tokens only.
 */
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHATGPT_PLAN_CODES,
  CHATGPT_PLAN_DIRECT_SCOPE,
  CHATGPT_PLAN_DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_PRODUCT_NAME,
  CHATGPT_PLAN_REQUESTED_SCOPES,
  CHATGPT_PLAN_RESOURCE,
} from '../src/chatgpt-plan-shared.ts'
import {
  SiwcOAuth,
  SiwcOAuthError,
  buildAuthorizeUrl,
  parseCallbackUrl,
} from '../src/chatgpt-plan-oauth.ts'
import { startLoopbackListener } from '../src/chatgpt-plan-loopback.ts'
import {
  authorizeParams,
  callbackUrlFor,
  createPlanHarness,
  idTokenResponse,
  issuedClientId,
  jsonResponse,
  signIn,
  tokenFor,
  type PlanHarness,
} from './plan-doubles.ts'

const harnesses: PlanHarness[] = []

function harness(options?: Parameters<typeof createPlanHarness>[0]): PlanHarness {
  const created = createPlanHarness(options)
  harnesses.push(created)
  return created
}

afterEach(async () => {
  for (const created of harnesses.splice(0)) await created.dispose()
})

describe('SIWC ID token validation', () => {
  async function verifier(harness: PlanHarness): Promise<SiwcOAuth> {
    return new SiwcOAuth({ fetch: harness.server.fetch, now: () => harness.clock.now() })
  }

  it('accepts a signed token for the issued client, nonce, issuer, and expiry', async () => {
    const h = harness()
    const oauth = await verifier(h)
    const token = idTokenResponse({
      issuer: h.server.issuer,
      authorizeUrl: 'https://auth.openai.com/api/accounts/authorize?nonce=nonce-1&state=s',
      clientId: 'client-abc',
      clock: h.clock,
      email: 'person@example.com',
    })
    const verified = await oauth.verifyIdToken(token, { clientId: 'client-abc', nonce: 'nonce-1' })
    expect(verified).toMatchObject({
      issuer: 'https://auth.openai.com',
      subject: 'user-subject-1',
      email: 'person@example.com',
    })
  })

  it('rejects a token signed by a different key', async () => {
    const h = harness()
    const oauth = await verifier(h)
    const token = h.server.issuer.sign({
      iss: 'https://auth.openai.com',
      aud: 'client-abc',
      sub: 'user-1',
      nonce: 'nonce-1',
      exp: Math.floor(h.clock.now() / 1000) + 3600,
    })
    const [header, payload] = token.split('.')
    const forgedSignature = Buffer.from('not-a-real-signature').toString('base64url')
    await expect(oauth.verifyIdToken(`${header}.${payload}.${forgedSignature}`, {
      clientId: 'client-abc', nonce: 'nonce-1',
    })).rejects.toMatchObject({ code: 'id_token_signature_invalid' })
  })

  it('rejects wrong issuer, audience, nonce, expiry, algorithm, and unknown key', async () => {
    const h = harness()
    const oauth = await verifier(h)
    const base = {
      iss: 'https://auth.openai.com',
      aud: 'client-abc',
      sub: 'user-1',
      nonce: 'nonce-1',
      exp: Math.floor(h.clock.now() / 1000) + 3600,
    }
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ iss: 'https://evil.example' }, 'id_token_issuer_mismatch'],
      [{ aud: 'other-client' }, 'id_token_audience_mismatch'],
      [{ azp: 'other-client' }, 'id_token_audience_mismatch'],
      [{ nonce: 'wrong-nonce' }, 'id_token_nonce_mismatch'],
      [{ exp: Math.floor(h.clock.now() / 1000) - 120 }, 'id_token_expired'],
      [{ sub: undefined }, 'id_token_subject_missing'],
    ]
    for (const [override, code] of cases) {
      const token = h.server.issuer.sign({ ...base, ...override })
      await expect(oauth.verifyIdToken(token, { clientId: 'client-abc', nonce: 'nonce-1' }))
        .rejects.toMatchObject({ code })
    }
    const hsToken = h.server.issuer.sign(base, { header: { alg: 'HS256' } })
    await expect(oauth.verifyIdToken(hsToken, { clientId: 'client-abc', nonce: 'nonce-1' }))
      .rejects.toMatchObject({ code: 'id_token_alg_unsupported' })
    const unknownKid = h.server.issuer.sign(base, { header: { kid: 'unknown-kid' } })
    await expect(oauth.verifyIdToken(unknownKid, { clientId: 'client-abc', nonce: 'nonce-1' }))
      .rejects.toMatchObject({ code: 'id_token_key_not_found' })
  })

  it('rejects tampered discovery and unapproved OAuth destinations', async () => {
    const h = harness()
    h.server.onDiscovery = () => jsonResponse({
      issuer: 'https://evil.example',
      authorization_endpoint: 'https://auth.openai.com/api/accounts/authorize',
      token_endpoint: 'https://auth.openai.com/api/accounts/oauth/token',
      revocation_endpoint: 'https://auth.openai.com/api/accounts/oauth/revoke',
      jwks_uri: 'https://auth.openai.com/.well-known/jwks.json',
      id_token_signing_alg_values_supported: ['RS256'],
    })
    const oauth = new SiwcOAuth({ fetch: h.server.fetch, now: () => h.clock.now() })
    await expect(oauth.discovery()).rejects.toMatchObject({ code: 'discovery_mismatch' })
    // No OAuth-bearing request reached a non-allowlisted destination.
    expect(h.server.unexpectedRequests()).toEqual([])
  })
})

describe('callback URL validation', () => {
  const expected = { state: 'state-1', redirectUri: 'http://127.0.0.1:1455/auth/callback' }

  it('accepts a matching code callback with optional client id and scope', () => {
    expect(parseCallbackUrl('http://127.0.0.1:1455/auth/callback?code=abc&state=state-1&client_id=client-1&scope=openid', expected))
      .toEqual({ kind: 'code', code: 'abc', clientId: 'client-1', scope: 'openid' })
  })

  it('rejects wrong host/port/path, missing or wrong state, missing code, and token parameters', () => {
    const cases: Array<[string, string]> = [
      ['http://127.0.0.1:1456/auth/callback?code=abc&state=state-1', 'callback_redirect_mismatch'],
      ['http://localhost:1455/auth/callback?code=abc&state=state-1', 'callback_redirect_mismatch'],
      ['http://127.0.0.1:1455/other?code=abc&state=state-1', 'callback_redirect_mismatch'],
      ['http://127.0.0.1:1455/auth/callback?code=abc&state=wrong', 'callback_state_mismatch'],
      ['http://127.0.0.1:1455/auth/callback?code=abc', 'callback_state_mismatch'],
      ['http://127.0.0.1:1455/auth/callback?state=state-1', 'callback_missing_code'],
      ['http://127.0.0.1:1455/auth/callback?code=abc&state=state-1&access_token=secret', 'callback_unexpected_secret'],
      ['not a url', 'callback_invalid_url'],
    ]
    for (const [url, code] of cases) {
      expect(() => parseCallbackUrl(url, expected)).toThrowError(SiwcOAuthError)
      try {
        parseCallbackUrl(url, expected)
      } catch (error) {
        expect((error as SiwcOAuthError).code).toBe(code)
      }
    }
  })

  it('recognizes provider error callbacks without requiring a code', () => {
    expect(parseCallbackUrl('http://127.0.0.1:1455/auth/callback?error=access_denied&error_description=User+denied&state=state-1', expected))
      .toEqual({ kind: 'error', error: 'access_denied', errorDescription: 'User denied' })
  })
})

describe('loopback listener', () => {
  it('serves /auth/callback and falls back to another port when 1455 is occupied', async () => {
    const blocker = createServer()
    const occupied = await new Promise<boolean>((resolve) => {
      blocker.once('error', () => resolve(false))
      blocker.listen({ host: '127.0.0.1', port: 1455, exclusive: true }, () => resolve(true))
    })
    const received: string[] = []
    const listener = await startLoopbackListener(async (url) => {
      received.push(url.toString())
      return { status: 200, body: 'signed in' }
    })
    try {
      expect(listener.port).not.toBe(1455)
      expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
      const ok = await fetch(`${listener.redirectUri}?code=abc&state=xyz`)
      expect(ok.status).toBe(200)
      expect(await ok.text()).toContain('signed in')
      expect(received).toEqual([`${listener.redirectUri}?code=abc&state=xyz`])
      const other = await fetch(`http://127.0.0.1:${listener.port}/other`)
      expect(other.status).toBe(404)
      const wrongMethod = await fetch(listener.redirectUri, { method: 'POST' })
      expect(wrongMethod.status).toBe(405)
    } finally {
      await listener.close()
      // Closing twice is a harmless no-op.
      await listener.close()
      if (occupied) await new Promise<void>((resolve) => { blocker.close(() => resolve()) })
    }
  })
})

describe('service sign-in lifecycle', () => {
  it('registers a new account through the official endpoints and stores only protected records', async () => {
    const h = harness()
    const issued = issuedClientId('chatgpt')
    const result = await signIn(h, { email: 'user@example.com', issuedClientId: issued })

    const auth = result.authorization
    expect(auth.get('client_id')).toBe(CHATGPT_PLAN_DYNAMIC_CLIENT_ID)
    expect(auth.get('agent_name_hint')).toBe(CHATGPT_PLAN_PRODUCT_NAME)
    expect(auth.get('resource')).toBe(CHATGPT_PLAN_RESOURCE)
    expect(auth.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    expect(auth.get('code_challenge_method')).toBe('S256')
    expect(auth.get('code_challenge')).toBeTruthy()
    expect(auth.get('state')).toBeTruthy()
    expect(auth.get('nonce')).toBeTruthy()
    expect(auth.get('prompt')).toBeNull()
    expect(auth.get('scope')?.split(' ')).toEqual([...CHATGPT_PLAN_REQUESTED_SCOPES])
    expect(auth.get('ext_agent_host_id')).toMatch(/^urn:uuid:/)

    const form = result.tokenRequest.form as Record<string, string>
    expect(form.grant_type).toBe('authorization_code')
    expect(form.client_id).toBe(issued)
    expect(form.code).toBe('test-authorization-code')
    expect(form.code_verifier).toBeTruthy()
    expect(form.redirect_uri).toBe(auth.get('redirect_uri'))
    expect(form.resource).toBe(CHATGPT_PLAN_RESOURCE)

    const status = await h.service.getStatus()
    expect(status.state).toBe('connected')
    expect(status.selected?.email).toBe('user@example.com')
    expect(status.selected?.planEnabled).toBe(true)
    expect(status.selected?.grantedScopes).toContain(CHATGPT_PLAN_DIRECT_SCOPE)
    expect(status.pending).toBeUndefined()
    expect(status.provider).toEqual({ id: 'openai-chatgpt-plan', name: 'ChatGPT plan' })
    // The browser never sees tokens in the safe status projection.
    const safeJson = JSON.stringify(status)
    expect(safeJson).not.toContain('plan-access-token')
    expect(safeJson).not.toContain('plan-refresh-token')
    expect(safeJson).not.toContain(result.idToken)

    // Host id persisted once, stable across service instances.
    const hostRecord = h.credentials.record('chatgpt-plan', 'host') as { payload: { hostId: string } }
    expect(hostRecord.payload.hostId).toBe(auth.get('ext_agent_host_id'))
    const restarted = createPlanHarness({ credentials: h.credentials, server: h.server, clock: h.clock })
    harnesses.push(restarted)
    const second = await restarted.service.startSignIn()
    const secondAuth = authorizeParams(restarted.opened.at(-1) as string)
    expect(secondAuth.get('ext_agent_host_id')).toBe(hostRecord.payload.hostId)
    await restarted.service.cancelSignIn(second.attemptId)
    // Distinct local installation gets a distinct host id.
    const other = harness()
    await other.service.startSignIn()
    const otherAuth = authorizeParams(other.opened.at(-1) as string)
    expect(otherAuth.get('ext_agent_host_id')).not.toBe(hostRecord.payload.hostId)
    await other.service.cancelSignIn()
  })

  it('delivers sign-in through the real loopback HTTP listener', async () => {
    const h = harness()
    const pending = await h.service.startSignIn()
    const authorizeUrl = h.opened.at(-1) as string
    const clientId = 'chatgpt-loopback-client'
    h.server.onToken = () => jsonResponse({
      access_token: 'access-http',
      refresh_token: 'refresh-http',
      id_token: idTokenResponse({ issuer: h.server.issuer, authorizeUrl, clientId, clock: h.clock, email: 'http@example.com' }),
      expires_in: 3600,
      scope: CHATGPT_PLAN_REQUESTED_SCOPES.join(' '),
    })
    const response = await fetch(callbackUrlFor(authorizeUrl, { clientId }))
    const bodyText = await response.text()
    expect(response.status, bodyText).toBe(200)
    expect(bodyText).toContain('signed in')
    expect(pending.attemptId).toBeTruthy()
    const status = await h.service.getStatus()
    expect(status.state).toBe('connected')
    expect(status.selected?.email).toBe('http@example.com')
  })

  it('reauthorizes a saved account with its issued client id and retained hints', async () => {
    const h = harness()
    const issued = 'chatgpt-issued-client-reauth'
    const first = await signIn(h, { email: 'saver@example.com', issuedClientId: issued, subject: 'subject-save' })
    const firstStatus = await h.service.getStatus()
    const registrationId = firstStatus.selected?.id as string

    const reopened = await signIn(h, {
      registrationId,
      issuedClientId: issued,
      subject: 'subject-save',
      email: 'saver@example.com',
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      omitCallbackClientId: true,
    })
    const auth = reopened.authorization
    expect(auth.get('client_id')).toBe(issued)
    expect(auth.get('agent_name_hint')).toBeNull()
    expect(auth.get('id_token_hint')).toBe(first.idToken)
    expect(auth.get('login_hint')).toBe('saver@example.com')
    expect(auth.get('prompt')).toBeNull()
    expect(reopened.pending.mode).toBe('reauth')
    expect(reopened.pending.registrationId).toBe(registrationId)
    expect(reopened.tokenRequest.form?.client_id).toBe(issued)

    const after = await h.service.getStatus()
    expect(after.state).toBe('connected')
    expect(after.accounts).toHaveLength(1)
    expect(after.selected?.id).toBe(registrationId)
    const registration = h.credentials.record('chatgpt-plan', `registration-${registrationId}`) as { payload: { tokens: { accessToken: string; refreshToken: string } } }
    expect(registration.payload.tokens.accessToken).toBe('rotated-access')
    expect(registration.payload.tokens.refreshToken).toBe('rotated-refresh')
  })

  it('rejects a returning callback for a different client id and leaves the account untouched', async () => {
    const h = harness()
    const issued = 'chatgpt-client-match'
    await signIn(h, { issuedClientId: issued })
    const registrationId = (await h.service.getStatus()).selected?.id as string
    const before = h.credentials.record('chatgpt-plan', `registration-${registrationId}`)
    await expect(signIn(h, {
      registrationId,
      issuedClientId: 'other-client',
      callbackClientId: 'other-client',
    })).rejects.toMatchObject({ code: 'callback_client_mismatch' })
    expect(h.credentials.record('chatgpt-plan', `registration-${registrationId}`)).toEqual(before)
    expect((await h.service.getStatus()).state).toBe('connected')
  })

  it('rejects a returning sign-in whose verified subject differs from the saved account', async () => {
    const h = harness()
    const issued = 'chatgpt-client-subject'
    await signIn(h, { issuedClientId: issued, subject: 'subject-a', email: 'a@example.com' })
    const registrationId = (await h.service.getStatus()).selected?.id as string
    const before = h.credentials.record('chatgpt-plan', `registration-${registrationId}`)
    await expect(signIn(h, {
      registrationId,
      issuedClientId: issued,
      subject: 'subject-b',
      omitCallbackClientId: true,
    })).rejects.toMatchObject({ code: 'id_token_subject_mismatch' })
    expect(h.credentials.record('chatgpt-plan', `registration-${registrationId}`)).toEqual(before)
  })

  it('stores a plan-disabled sign-in when the direct scope is missing and enables plan via consent', async () => {
    const h = harness()
    const issued = 'chatgpt-client-scope'
    await signIn(h, { issuedClientId: issued, scopes: ['openid', 'profile', 'email', 'offline_access'] })
    const disabled = await h.service.getStatus()
    expect(disabled.state).toBe('plan-disabled')
    expect(disabled.selected?.planEnabled).toBe(false)
    await expect(h.service.listModels()).resolves.toEqual([])
    await expect(h.service.preparePlanCall('any-model')).rejects.toMatchObject({ code: CHATGPT_PLAN_CODES.notEnabled })

    // Explicit consent re-authorizes with the full requested scope set.
    const enabled = await signIn(h, {
      registrationId: disabled.selected?.id as string,
      issuedClientId: issued,
      omitCallbackClientId: true,
      email: undefined,
    })
    expect(enabled.pending.mode).toBe('enable-plan')
    expect(enabled.authorization.get('prompt')).toBe('consent')
    expect(enabled.authorization.get('client_id')).toBe(issued)
    expect(enabled.authorization.get('scope')?.split(' ')).toEqual([...CHATGPT_PLAN_REQUESTED_SCOPES])
    const status = await h.service.getStatus()
    expect(status.state).toBe('connected')
    expect(status.selected?.planEnabled).toBe(true)
  })

  it('stores no tokens or registration for failed callback and exchange flows', async () => {
    const h = harness()
    const pending = await h.service.startSignIn()
    const authorizeUrl = h.opened.at(-1) as string
    const mismatch = await h.service.submitCallbackUrl(pending.attemptId, callbackUrlFor(authorizeUrl, { state: 'wrong-state' }))
      .then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(mismatch).toBe('callback_state_mismatch')
    // A non-final rejection keeps the attempt usable; a valid callback still finishes it.
    expect((await h.service.getStatus()).pending?.attemptId).toBe(pending.attemptId)
    // Secret-shaped callback parameters are refused before any token exchange.
    const secret = await h.service.submitCallbackUrl(pending.attemptId, callbackUrlFor(authorizeUrl, {
      extra: { access_token: 'not-accepted' },
    })).then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(secret).toBe('callback_unexpected_secret')
    await h.service.cancelSignIn(pending.attemptId)
    expect((await h.service.getStatus()).state).toBe('signed-out')
    const entries = await h.credentials.listRecords()
    expect(entries.filter(entry => String(entry.key).startsWith('chatgpt-plan/registration-'))).toHaveLength(0)
  })

  it('ends the attempt on access_denied without changing accounts', async () => {
    const h = harness()
    const pending = await h.service.startSignIn()
    const authorizeUrl = h.opened.at(-1) as string
    const code = await h.service.submitCallbackUrl(
      pending.attemptId,
      callbackUrlFor(authorizeUrl, { extra: { error: 'access_denied', error_description: 'User cancelled' } }),
    ).then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(code).toBe('sign_in_denied')
    const status = await h.service.getStatus()
    expect(status.state).toBe('signed-out')
    expect(status.pending).toBeUndefined()
    expect((await h.credentials.listRecords()).filter(entry => String(entry.key).startsWith('chatgpt-plan/registration-'))).toHaveLength(0)
  })

  it('rejects a callback without a valid issued client id for registration', async () => {
    const h = harness()
    const pending = await h.service.startSignIn()
    const authorizeUrl = h.opened.at(-1) as string
    const missing = await h.service.submitCallbackUrl(pending.attemptId, callbackUrlFor(authorizeUrl))
      .then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(missing).toBe('callback_client_invalid')

    const second = await h.service.startSignIn()
    const secondUrl = h.opened.at(-1) as string
    const dynamic = await h.service.submitCallbackUrl(
      second.attemptId,
      callbackUrlFor(secondUrl, { clientId: CHATGPT_PLAN_DYNAMIC_CLIENT_ID }),
    ).then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(dynamic).toBe('callback_client_invalid')
    expect((await h.service.getStatus()).accounts).toHaveLength(0)
  })

  it('stores no tokens when token exchange fails or the ID token is invalid', async () => {
    const h = harness()
    const pending = await h.service.startSignIn()
    const authorizeUrl = h.opened.at(-1) as string
    h.server.onToken = () => jsonResponse({ error: 'invalid_grant', error_description: 'code expired' }, 400)
    const exchangeCode = await h.service.submitCallbackUrl(
      pending.attemptId,
      callbackUrlFor(authorizeUrl, { clientId: 'chatgpt-client-exchange' }),
    ).then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(exchangeCode).toBe('exchange_invalid_grant')
    expect((await h.credentials.listRecords()).filter(entry => String(entry.key).startsWith('chatgpt-plan/registration-'))).toHaveLength(0)

    // A new attempt whose exchange succeeds but whose ID token has the wrong nonce stores nothing.
    const second = await h.service.startSignIn()
    const secondUrl = h.opened.at(-1) as string
    const clientId = 'chatgpt-client-nonce'
    h.server.onToken = () => jsonResponse({
      access_token: 'access-nonce',
      refresh_token: 'refresh-nonce',
      id_token: h.server.issuer.sign({
        iss: 'https://auth.openai.com',
        aud: clientId,
        sub: 'subject-nonce',
        nonce: 'wrong-nonce',
        exp: Math.floor(h.clock.now() / 1000) + 3600,
      }),
      expires_in: 3600,
      scope: CHATGPT_PLAN_REQUESTED_SCOPES.join(' '),
    })
    const nonceCode = await h.service.submitCallbackUrl(
      second.attemptId,
      callbackUrlFor(secondUrl, { clientId }),
    ).then(() => 'resolved', (error: { code?: string }) => error.code)
    expect(nonceCode).toBe('id_token_invalid')
    expect((await h.credentials.listRecords()).filter(entry => String(entry.key).startsWith('chatgpt-plan/registration-'))).toHaveLength(0)
    expect((await h.service.getStatus()).state).toBe('signed-out')
  })

  it('cancels idempotently and supersedes a previous pending attempt', async () => {
    const h = harness()
    const first = await h.service.startSignIn()
    const firstUrl = h.opened.at(-1) as string
    const second = await h.service.startSignIn()
    expect((await h.service.getStatus()).pending?.attemptId).toBe(second.attemptId)
    await expect(h.service.submitCallbackUrl(first.attemptId, callbackUrlFor(firstUrl, { clientId: 'chatgpt-x' })))
      .rejects.toMatchObject({ code: CHATGPT_PLAN_CODES.signInInvalid })
    await h.service.cancelSignIn(second.attemptId)
    await h.service.cancelSignIn(second.attemptId)
    await h.service.cancelSignIn()
    const status = await h.service.getStatus()
    expect(status.pending).toBeUndefined()
    expect(status.state).toBe('signed-out')
  })

  it('expires a pending attempt after the configured timeout', async () => {
    const h = harness({ signInTimeoutMs: 25 })
    const pending = await h.service.startSignIn()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect((await h.service.getStatus()).pending).toBeUndefined()
    await expect(h.service.submitCallbackUrl(pending.attemptId, 'http://127.0.0.1:1/auth/callback?code=x&state=y'))
      .rejects.toMatchObject({ code: CHATGPT_PLAN_CODES.signInInvalid })
  })
})

describe('authorize URL construction', () => {
  it('includes only the optional hints it is given', () => {
    const base = buildAuthorizeUrl({
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:1455/auth/callback',
      state: 'state-1',
      nonce: 'nonce-1',
      codeChallenge: 'challenge-1',
      hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000',
    })
    const params = authorizeParams(base)
    expect(params.get('agent_name_hint')).toBeNull()
    expect(params.get('id_token_hint')).toBeNull()
    expect(params.get('login_hint')).toBeNull()
    expect(params.get('prompt')).toBeNull()
    expect(params.get('code_challenge_method')).toBe('S256')
    const hinted = authorizeParams(buildAuthorizeUrl({
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:1455/auth/callback',
      state: 'state-1',
      nonce: 'nonce-1',
      codeChallenge: 'challenge-1',
      hostId: 'urn:uuid:00000000-0000-4000-8000-000000000000',
      agentNameHint: CHATGPT_PLAN_PRODUCT_NAME,
      idTokenHint: 'token-hint',
      loginHint: 'a@example.com',
      promptConsent: true,
    }))
    expect(hinted.get('agent_name_hint')).toBe(CHATGPT_PLAN_PRODUCT_NAME)
    expect(hinted.get('id_token_hint')).toBe('token-hint')
    expect(hinted.get('login_hint')).toBe('a@example.com')
    expect(hinted.get('prompt')).toBe('consent')
  })

  it('signs a token with explicit claims helper for negative cases', () => {
    const h = harness()
    const token = tokenFor(h.server.issuer, { aud: 'x', sub: 's', nonce: 'n', exp: Math.floor(Date.now() / 1000) + 60 }, { header: { alg: 'RS256' } })
    expect(token.split('.')).toHaveLength(3)
  })
})
