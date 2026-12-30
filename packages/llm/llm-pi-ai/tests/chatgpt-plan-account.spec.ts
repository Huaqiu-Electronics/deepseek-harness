/**
 * Phase B2: account records, selection, rotating refresh serialization,
 * transient vs terminal refresh failures, sign-out/revocation, and the
 * catalog/limit state used by the dedicated route.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHATGPT_PLAN_CODES,
  CHATGPT_PLAN_MODELS_URL,
  CHATGPT_PLAN_TOKEN_URL,
} from '../src/chatgpt-plan-shared.ts'
import {
  createPlanHarness,
  jsonResponse,
  signIn,
  tokenResponseBody,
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

function refreshedResponse(harness: PlanHarness, input: {
  accessToken: string
  refreshToken?: string
  subject?: string
  clientId: string
}): Response {
  return jsonResponse(tokenResponseBody({
    accessToken: input.accessToken,
    refreshToken: input.refreshToken ?? 'refresh-rotated',
    idToken: harness.server.issuer.sign({
      iss: 'https://auth.openai.com',
      aud: input.clientId,
      sub: input.subject ?? 'subject-1',
      iat: Math.floor(harness.clock.now() / 1000),
      exp: Math.floor(harness.clock.now() / 1000) + 3600,
    }),
    expiresIn: 3600,
    // Refreshes omit `scope`, so the stored grant is retained.
  }))
}

describe('account records and selection', () => {
  it('keeps two registrations for the same email and switches without touching the other', async () => {
    const h = harness()
    await signIn(h, { email: 'same@example.com', subject: 'subject-a', issuedClientId: 'chatgpt-client-a', accessToken: 'access-a', refreshToken: 'refresh-a' })
    const first = await h.service.getStatus()
    const firstId = first.selected?.id as string
    await signIn(h, { email: 'same@example.com', subject: 'subject-b', issuedClientId: 'chatgpt-client-b', accessToken: 'access-b', refreshToken: 'refresh-b' })
    const afterSecond = await h.service.getStatus()
    const secondId = afterSecond.selected?.id as string
    expect(secondId).not.toBe(firstId)
    expect(afterSecond.accounts).toHaveLength(2)
    expect(afterSecond.accounts.every(account => account.email === 'same@example.com')).toBe(true)
    expect(afterSecond.accounts.map(account => account.label)).toEqual(expect.arrayContaining([
      expect.stringMatching(/same@example\.com \([a-z0-9]{4}\)$/),
    ]))
    expect(new Set(afterSecond.accounts.map(account => account.label)).size).toBe(2)
    expect(afterSecond.selected?.email).toBe('same@example.com')
    expect(afterSecond.selected?.planEnabled).toBe(true)

    const switched = await h.service.selectAccount(firstId)
    expect(switched.selected?.id).toBe(firstId)
    expect(switched.accounts.find(account => account.id === firstId)?.selected).toBe(true)
    expect(switched.accounts.find(account => account.id === secondId)?.selected).toBe(false)

    // Selection survives a restart with the same credential store.
    const restarted = createPlanHarness({ credentials: h.credentials, server: h.server, clock: h.clock })
    harnesses.push(restarted)
    const restartedStatus = await restarted.service.getStatus()
    expect(restartedStatus.selected?.id).toBe(firstId)
    expect(restartedStatus.accounts).toHaveLength(2)
    expect(restartedStatus.state).toBe('connected')
  })

  it('keeps one persistent host id and never copies tokens into host/state records', async () => {
    const h = harness()
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-test', display_name: 'GPT Test', visibility: 'list' }] })
    const signed = await signIn(h, { email: 'host@example.com', issuedClientId: 'chatgpt-client-host', accessToken: 'secret-access-value', refreshToken: 'secret-refresh-value' })
    const host = JSON.stringify(h.credentials.record('chatgpt-plan', 'host'))
    const state = JSON.stringify(h.credentials.record('chatgpt-plan', 'state'))
    expect(host).toContain('urn:uuid:')
    for (const secret of ['secret-access-value', 'secret-refresh-value', signed.idToken]) {
      expect(host).not.toContain(secret)
      expect(state).not.toContain(secret)
      expect(JSON.stringify(await h.service.getStatus())).not.toContain(secret)
    }
    // Selecting a model catalog is metadata-only and never lands in credentials.
    await h.service.preparePlanCall('gpt-test')
    for (const record of h.credentials.records.values()) {
      expect(JSON.stringify(record)).not.toContain('gpt-test')
    }
  })
})

describe('rotating refresh', () => {
  it('serializes concurrent refreshes and reuses the token another caller already rotated', async () => {
    const h = harness()
    const clientId = 'chatgpt-client-refresh'
    await signIn(h, { issuedClientId: clientId, subject: 'subject-1', accessToken: 'access-initial', refreshToken: 'refresh-initial', expiresInSeconds: 3600, email: 'refresh@example.com' })
    // Cache the catalog while the token is still valid.
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    const prepared = await h.service.preparePlanCall('gpt-plan-test')
    h.server.clearRequests()
    h.clock.advance(3600 * 1000 - 30_000)

    let refreshCalls = 0
    h.server.onToken = () => {
      refreshCalls += 1
      return refreshedResponse(h, {
        accessToken: `access-refreshed-${refreshCalls}`,
        refreshToken: `refresh-rotated-${refreshCalls}`,
        clientId,
        subject: 'subject-1',
      })
    }
    const [first, second] = await Promise.all([
      h.service.acquireInferenceAccess(prepared.snapshot),
      h.service.acquireInferenceAccess(prepared.snapshot),
    ])
    expect(first.accessToken).toBe('access-refreshed-1')
    expect(second.accessToken).toBe('access-refreshed-1')
    expect(refreshCalls).toBe(1)
    const refreshRequest = h.server.requestsTo(CHATGPT_PLAN_TOKEN_URL).find(request => request.form?.grant_type === 'refresh_token')
    expect(refreshRequest?.form).toMatchObject({
      client_id: clientId,
      refresh_token: 'refresh-initial',
      resource: 'https://api.openai.com/v1',
    })
    expect(refreshRequest?.form).not.toHaveProperty('scope')
    const registration = h.credentials.record('chatgpt-plan', `registration-${prepared.snapshot.registrationId}`) as {
      payload: { tokens: { accessToken: string; refreshToken: string } }
    }
    expect(registration.payload.tokens).toMatchObject({
      accessToken: 'access-refreshed-1',
      refreshToken: 'refresh-rotated-1',
    })
    // A later caller uses the rotated access token without refreshing again.
    const third = await h.service.acquireInferenceAccess(prepared.snapshot)
    expect(third.accessToken).toBe('access-refreshed-1')
    expect(refreshCalls).toBe(1)
  })

  it('retains credentials across a transient refresh failure and succeeds on retry', async () => {
    const h = harness()
    const clientId = 'chatgpt-client-transient'
    await signIn(h, { issuedClientId: clientId, subject: 'subject-1', accessToken: 'access-old', refreshToken: 'refresh-old', email: 'transient@example.com' })
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    const prepared = await h.service.preparePlanCall('gpt-plan-test')
    h.clock.advance(3600 * 1000 - 10_000)
    h.server.onToken = () => jsonResponse({ error: 'temporarily_unavailable' }, 503)
    await expect(h.service.acquireInferenceAccess(prepared.snapshot)).rejects.toMatchObject({
      code: 'SERVER',
      status: 503,
    })
    const kept = h.credentials.record('chatgpt-plan', `registration-${prepared.snapshot.registrationId}`) as {
      payload: { tokens: { accessToken: string; refreshToken: string }; reauthRequired?: boolean }
    }
    expect(kept.payload.tokens).toMatchObject({ accessToken: 'access-old', refreshToken: 'refresh-old' })
    expect(kept.payload.reauthRequired).toBeUndefined()
    expect((await h.service.getStatus()).state).toBe('connected')

    h.server.onToken = () => refreshedResponse(h, {
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      clientId,
      subject: 'subject-1',
    })
    const retried = await h.service.acquireInferenceAccess(prepared.snapshot)
    expect(retried.accessToken).toBe('access-new')
    expect((await h.service.getStatus()).state).toBe('connected')
  })

  it('clears tokens and requires reauthorization on a terminal refresh failure', async () => {
    const h = harness()
    const clientId = 'chatgpt-client-terminal'
    await signIn(h, { issuedClientId: clientId, subject: 'subject-1', accessToken: 'access-old', refreshToken: 'refresh-old', email: 'terminal@example.com' })
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    const prepared = await h.service.preparePlanCall('gpt-plan-test')
    h.clock.advance(3600 * 1000 - 10_000)
    h.server.onToken = () => jsonResponse({ error: 'invalid_grant' }, 400)
    await expect(h.service.acquireInferenceAccess(prepared.snapshot)).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.reauthRequired,
    })
    const status = await h.service.getStatus()
    expect(status.state).toBe('reauth-required')
    expect(status.selected?.reauthRequired).toBe(true)
    expect(status.selected?.tokensPresent).toBe(false)
    const record = h.credentials.record('chatgpt-plan', `registration-${prepared.snapshot.registrationId}`) as {
      payload: { tokens?: unknown; clientId: string; subject: string; email?: string }
    }
    expect(record.payload.tokens).toBeUndefined()
    expect(record.payload.clientId).toBe(clientId)
    expect(record.payload.subject).toBe('subject-1')
    // No further token request is attempted while reauth is required.
    h.server.clearRequests()
    await expect(h.service.preparePlanCall('gpt-plan-test')).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.reauthRequired,
    })
    expect(h.server.requestsTo(CHATGPT_PLAN_TOKEN_URL)).toHaveLength(0)
  })

  it('treats a rotated ID token for another subject as a terminal mismatch', async () => {
    const h = harness()
    const clientId = 'chatgpt-client-subject-rotate'
    await signIn(h, { issuedClientId: clientId, subject: 'subject-1', accessToken: 'access-old', refreshToken: 'refresh-old' })
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    const prepared = await h.service.preparePlanCall('gpt-plan-test')
    h.clock.advance(3600 * 1000 - 10_000)
    h.server.onToken = () => refreshedResponse(h, {
      accessToken: 'access-other',
      refreshToken: 'refresh-other',
      clientId,
      subject: 'subject-2',
    })
    await expect(h.service.acquireInferenceAccess(prepared.snapshot)).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.reauthRequired,
    })
    const record = h.credentials.record('chatgpt-plan', `registration-${prepared.snapshot.registrationId}`) as {
      payload: { tokens?: unknown; reauthRequired?: boolean }
    }
    expect(record.payload.tokens).toBeUndefined()
    expect(record.payload.reauthRequired).toBe(true)
  })
})

describe('sign-out and revocation', () => {
  it('revokes the refresh token, clears local tokens, and keeps the non-secret mapping', async () => {
    const h = harness()
    const clientId = 'chatgpt-client-signout'
    await signIn(h, { issuedClientId: clientId, subject: 'subject-1', email: 'signout@example.com', refreshToken: 'refresh-to-revoke' })
    const registrationId = (await h.service.getStatus()).selected?.id as string
    const revoked: Array<Record<string, string> | undefined> = []
    h.server.onRevoke = (request) => {
      revoked.push(request.form)
      return new Response('', { status: 200 })
    }
    const status = await h.service.signOut(registrationId)
    expect(revoked).toEqual([{
      token: 'refresh-to-revoke',
      token_type_hint: 'refresh_token',
      client_id: clientId,
    }])
    expect(status.state).toBe('signed-out')
    expect(status.selected?.tokensPresent).toBe(false)
    expect(status.selected?.revocationUnconfirmed).toBe(false)
    expect(status.selected?.lastSignOutAt).toBe(h.clock.now())
    expect(status.accounts).toHaveLength(1)
    const record = h.credentials.record('chatgpt-plan', `registration-${registrationId}`) as {
      payload: { tokens?: unknown; clientId: string; subject: string; email?: string; hostId: string }
    }
    expect(record.payload.tokens).toBeUndefined()
    expect(record.payload.clientId).toBe(clientId)
    expect(record.payload.subject).toBe('subject-1')
    expect(record.payload.email).toBe('signout@example.com')
    expect(record.payload.hostId).toMatch(/^urn:uuid:/)
    // A signed-out account offers no models and cannot serve requests.
    await expect(h.service.listModels()).resolves.toEqual([])
    await expect(h.service.preparePlanCall('gpt-plan-test')).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.signInRequired,
    })
  })

  it('retries revocation on 5xx and reports unconfirmed revocation without keeping tokens', async () => {
    const h = harness()
    const clientId = 'chatgpt-client-revoke-retry'
    await signIn(h, { issuedClientId: clientId, subject: 'subject-1', email: 'retry@example.com' })
    const registrationId = (await h.service.getStatus()).selected?.id as string
    let attempts = 0
    h.server.onRevoke = () => {
      attempts += 1
      return attempts === 1 ? jsonResponse({ error: 'temporarily_unavailable' }, 503) : new Response('', { status: 200 })
    }
    const confirmed = await h.service.signOut(registrationId)
    expect(attempts).toBe(2)
    expect(confirmed.selected?.revocationUnconfirmed).toBe(false)

    // Second account: revocation stays unconfirmed after the bounded retries.
    const secondClient = 'chatgpt-client-revoke-fail'
    await signIn(h, { issuedClientId: secondClient, subject: 'subject-2', email: 'fail@example.com' })
    const secondId = (await h.service.getStatus()).selected?.id as string
    h.server.clearRequests()
    let failedAttempts = 0
    h.server.onRevoke = () => {
      failedAttempts += 1
      return jsonResponse({ error: 'temporarily_unavailable' }, 503)
    }
    const unconfirmed = await h.service.signOut(secondId)
    expect(failedAttempts).toBe(2)
    expect(unconfirmed.selected?.revocationUnconfirmed).toBe(true)
    expect(unconfirmed.selected?.tokensPresent).toBe(false)
    const record = h.credentials.record('chatgpt-plan', `registration-${secondId}`) as {
      payload: { tokens?: unknown; revokedUnconfirmed?: boolean }
    }
    expect(record.payload.tokens).toBeUndefined()
    expect(record.payload.revokedUnconfirmed).toBe(true)
  })

  it('aborts and drains an in-flight request before clearing the account', async () => {
    const h = harness({ drainTimeoutMs: 50 })
    await signIn(h, { issuedClientId: 'chatgpt-client-drain', subject: 'subject-1' })
    const registrationId = (await h.service.getStatus()).selected?.id as string
    const active = h.service.registerActiveStream(registrationId)
    let released = false
    const signOutPromise = h.service.signOut(registrationId)
    // The controller is aborted synchronously once sign-out reaches the drain.
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(active.controller.signal.aborted).toBe(true)
    active.release()
    released = true
    const status = await signOutPromise
    expect(released).toBe(true)
    expect(status.selected?.tokensPresent).toBe(false)
  })
})

describe('limit pause and model refresh', () => {
  it('pauses new plan calls after a usage-limit failure until an explicit model refresh', async () => {
    const h = harness()
    await signIn(h, { issuedClientId: 'chatgpt-client-limit', subject: 'subject-1' })
    const registrationId = (await h.service.getStatus()).selected?.id as string
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    const prepared = await h.service.preparePlanCall('gpt-plan-test')
    expect(prepared.snapshot.registrationId).toBe(registrationId)

    await h.service.onInferenceFailure(registrationId, {
      message: 'Usage limit reached',
      code: CHATGPT_PLAN_CODES.limitReached,
    })
    const limited = await h.service.getStatus()
    expect(limited.state).toBe('limit')
    expect(limited.selected?.limitPausedAt).toBe(h.clock.now())
    await expect(h.service.preparePlanCall('gpt-plan-test')).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.limitReached,
    })
    h.server.clearRequests()
    // The cached account catalog remains visible for display, but no new plan call runs.
    await expect(h.service.listModels()).resolves.toMatchObject([{ id: 'gpt-plan-test' }])
    expect(h.server.requestsTo(CHATGPT_PLAN_MODELS_URL)).toHaveLength(0)

    const refreshed = await h.service.refreshModels()
    expect(refreshed.state).toBe('connected')
    expect(refreshed.selected?.limitPausedAt).toBeUndefined()
    const models = await h.service.listModels()
    expect(models.map(model => model.id)).toEqual(['gpt-plan-test'])
  })

  it('refreshes the account catalog on demand and records an actionable failure', async () => {
    const h = harness()
    await signIn(h, { issuedClientId: 'chatgpt-client-catalog', subject: 'subject-1' })
    h.server.onModels = () => jsonResponse({ models: [{ slug: 'gpt-plan-test', display_name: 'Plan Test', visibility: 'list' }] })
    expect((await h.service.refreshModels()).selected?.planEnabled).toBe(true)
    expect((await h.service.listModels()).map(model => ({ id: model.id, name: model.name }))).toEqual([
      { id: 'gpt-plan-test', name: 'Plan Test' },
    ])
    h.server.onModels = () => jsonResponse({ models: [] }, 403)
    await expect(h.service.refreshModels()).rejects.toMatchObject({
      code: CHATGPT_PLAN_CODES.notEligible,
      status: 403,
    })
    const status = await h.service.getStatus()
    expect(status.catalogError).toBeTruthy()
  })
})
