/**
 * Plugin wiring for the dedicated `openai-chatgpt-plan` route: the real
 * `llm-pi-ai` plugin mounts with no plan provider, publishes it only once the
 * profile holds a signed-in plan registration (through the host-owned
 * `ctx.chatgptPlan` capability and the real credential seam), serves turns and
 * catalog reads over the mocked SIWC/OpenAI transport, restores from saved
 * records on a fresh process, and withdraws the provider after the last
 * account signs out.
 *
 * The system browser launch is stubbed; every network destination is the fake
 * plan transport and every credential record lives in a throwaway file.
 */
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import * as LlmPiAi from '../src/index.ts'
import {
  CHATGPT_PLAN_DISPLAY_NAME,
  CHATGPT_PLAN_MODELS_URL,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_PLAN_REQUESTED_SCOPES,
  CHATGPT_PLAN_RESPONSES_URL,
} from '../src/chatgpt-plan-shared.ts'
import { assemble } from './assemble.ts'
import {
  PlanServer,
  callbackUrlFor,
  idTokenResponse,
  jsonResponse,
  sseResponse,
  tokenResponseBody,
  type PlanClock,
} from './plan-doubles.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const spawn = vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void }
    child.unref = () => {}
    setTimeout(() => { child.emit('spawn') }, 0)
    return child
  })
  return { ...actual, spawn, default: { ...actual, spawn } }
})

const hosts: Host[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.mocked(spawn).mockClear()
  for (const host of hosts.splice(0)) await host.dispose()
})

interface Host {
  dir: string
  ctx: Context
  server: PlanServer
  dispose(): Promise<void>
}

/** A fresh profile whose plugin mounts dormant; fetch is the fake plan transport. */
async function bootHost(server = new PlanServer(), dir?: string): Promise<Host> {
  const home = dir ?? await mkdtemp(join(tmpdir(), 'dsh-plan-wiring-'))
  vi.stubGlobal('fetch', server.fetch)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LocalCredentialProvider, { path: join(home, '.credentials.yaml'), watch: false })
  await ctx.plugin(LlmPiAi, {})
  const host: Host = {
    dir: home,
    ctx,
    server,
    dispose: async () => {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    },
  }
  hosts.push(host)
  return host
}

const realClock: PlanClock = { now: () => Date.now(), advance: () => {} }

/**
 * Drive the plugin-owned `ctx.chatgptPlan.startSignIn` through `submitCallbackUrl`
 * with the fake token endpoint; returns the saved registration id.
 */
async function signInThroughCapability(
  host: Host,
  options: { subject?: string; email?: string; accessToken?: string } = {},
): Promise<string> {
  const pending = await host.ctx.chatgptPlan.startSignIn()
  const spawnArgs = vi.mocked(spawn).mock.calls.at(-1)?.[1] as string[] | undefined
  const authorizeUrl = spawnArgs?.at(-1)
  if (authorizeUrl === undefined || !authorizeUrl.startsWith('https://')) {
    throw new Error('sign-in did not attempt to open the official authorization URL')
  }
  const issuedClientId = 'chatgpt-test-client-1'
  host.server.onToken = () => {
    const idToken = idTokenResponse({
      issuer: host.server.issuer,
      authorizeUrl,
      clientId: issuedClientId,
      clock: realClock,
      ...options.subject === undefined ? {} : { subject: options.subject },
      ...options.email === undefined ? {} : { email: options.email },
    })
    return jsonResponse(tokenResponseBody({
      accessToken: options.accessToken ?? 'plan-access-token',
      refreshToken: 'plan-refresh-token',
      idToken,
      expiresIn: 3600,
      scope: [...CHATGPT_PLAN_REQUESTED_SCOPES].join(' '),
    }))
  }
  const callback = callbackUrlFor(authorizeUrl, { clientId: issuedClientId })
  const status = await host.ctx.chatgptPlan.submitCallbackUrl(pending.attemptId, callback)
  if (status.selected === undefined) throw new Error('sign-in completed without a selected account')
  return status.selected.id
}

function completedTextSse(id: string, text: string): Record<string, unknown>[] {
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

describe('plugin-owned ChatGPT plan route', () => {
  it('stays dormant with no saved registration, then publishes the route and serves a turn after sign-in', async () => {
    const host = await bootHost()
    const updated: string[] = []
    host.ctx.on('llm/models-updated', (provider: string) => { updated.push(provider) })
    const adaptersUpdated = vi.fn()
    host.ctx.on('llm/adapters-updated', adaptersUpdated)

    // Let the plugin's initial status probe settle: no account means no route.
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(await host.ctx.chatgptPlan.getStatus()).toMatchObject({ available: true, state: 'signed-out' })
    expect(host.ctx.llm.listProviders()).toEqual([])
    expect(host.server.requests).toEqual([])
    expect(updated).toEqual([])

    const registrationId = await signInThroughCapability(host, { email: 'plan@example.com' })
    expect((await host.ctx.chatgptPlan.getStatus())).toMatchObject({
      state: 'connected',
      selectedRegistrationId: registrationId,
      selected: { id: registrationId, email: 'plan@example.com', state: 'connected', tokensPresent: true },
    })

    await vi.waitFor(() => {
      expect(host.ctx.llm.listProviders()).toEqual([{ id: CHATGPT_PLAN_PROVIDER_ID, name: CHATGPT_PLAN_DISPLAY_NAME }])
    })
    expect(updated).toContain(CHATGPT_PLAN_PROVIDER_ID)
    expect(adaptersUpdated).toHaveBeenCalled()

    // The route's catalog comes from the account-scoped plan models endpoint.
    const models = await host.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)
    expect(models.map(model => model.id)).toEqual(['gpt-plan-test'])
    const modelsRequests = host.server.requestsTo(CHATGPT_PLAN_MODELS_URL)
    expect(modelsRequests).toHaveLength(1)
    expect(modelsRequests[0]!.headers.authorization).toBe('Bearer plan-access-token')

    // One real streamed turn through the registry and the plugin-owned adapter.
    host.server.onResponses = () => sseResponse(completedTextSse('resp_wiring', 'hello from the plan route'))
    const result = await assemble(host.ctx, {
      provider: CHATGPT_PLAN_PROVIDER_ID,
      model: 'gpt-plan-test',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
    })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello from the plan route' }])
    const responses = host.server.requestsTo(CHATGPT_PLAN_RESPONSES_URL)
    expect(responses).toHaveLength(1)
    expect(responses[0]!.headers.authorization).toBe('Bearer plan-access-token')
    expect(host.server.unexpectedRequests()).toEqual([])

    // Signing out of the only account withdraws the route again.
    await host.ctx.chatgptPlan.signOut(registrationId)
    expect((await host.ctx.chatgptPlan.getStatus()).accounts[0]).toMatchObject({ state: 'signed-out', tokensPresent: false })
    await vi.waitFor(() => { expect(host.ctx.llm.listProviders()).toEqual([]) })
  })

  it('republishes the route from saved records on a fresh process without signing in again', async () => {
    const first = await bootHost()
    await signInThroughCapability(first, { subject: 'subject-restore', email: 'restore@example.com' })
    await vi.waitFor(() => {
      expect(first.ctx.llm.listProviders().map(provider => provider.id)).toEqual([CHATGPT_PLAN_PROVIDER_ID])
    })
    const dir = first.dir
    // Keep the credential file for the fresh boot; drop the first host's cleanup.
    hosts.splice(hosts.indexOf(first), 1)
    await first.ctx.fiber.dispose()

    const second = await bootHost(new PlanServer(), dir)
    await vi.waitFor(() => {
      expect(second.ctx.llm.listProviders()).toEqual([{ id: CHATGPT_PLAN_PROVIDER_ID, name: CHATGPT_PLAN_DISPLAY_NAME }])
    })
    expect(await second.ctx.llm.listModels(CHATGPT_PLAN_PROVIDER_ID)).toMatchObject([{ id: 'gpt-plan-test' }])
    expect(second.server.requestsTo(CHATGPT_PLAN_MODELS_URL)[0]!.headers.authorization).toBe('Bearer plan-access-token')
  })
})
