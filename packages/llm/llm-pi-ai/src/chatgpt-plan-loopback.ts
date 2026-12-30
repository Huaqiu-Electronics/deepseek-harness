/**
 * Loopback callback listener and system-browser launcher for the ChatGPT plan
 * sign-in flow. The listener binds 127.0.0.1 only, prefers port 1455, and falls
 * back to an ephemeral port when 1455 is taken without ever touching the
 * process already holding it. The launcher accepts only the official OpenAI
 * authorization endpoint.
 *
 * @module dsh-llm-pi-ai/chatgpt-plan-loopback
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import {
  CHATGPT_PLAN_AUTHORIZE_URL,
  CHATGPT_PLAN_CALLBACK_HOST,
  CHATGPT_PLAN_CALLBACK_PATH,
  CHATGPT_PLAN_PREFERRED_CALLBACK_PORT,
} from './chatgpt-plan-shared.ts'

/** A bound loopback listener for one pending sign-in attempt. */
export interface LoopbackListener {
  /** Concrete port bound on 127.0.0.1. */
  readonly port: number
  /** Exact redirect URI sent in the authorization request and token exchange. */
  readonly redirectUri: string
  /** Stop listening and destroy any open connections. Idempotent. */
  close(): Promise<void>
}

/** Handler result rendered as a tiny no-store text page. */
export interface LoopbackReply {
  status: number
  body: string
}

/** Escape text for the minimal HTML page returned to the browser. */
function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Write one short HTML response that browsers render cleanly. */
function reply(res: ServerResponse, reply: LoopbackReply): void {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ChatGPT sign-in</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;line-height:1.5"><p>${escapeHtml(reply.body)}</p></body></html>`
  res.writeHead(reply.status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  res.end(html)
}

/** Resolve or reject a listen attempt. */
function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen({ host: CHATGPT_PLAN_CALLBACK_HOST, port, exclusive: true })
  })
}

/** Close a server and destroy its sockets; never rejects. */
function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  return new Promise((resolve) => {
    server.close(() => resolve())
  })
}

/**
 * Start the loopback listener on 127.0.0.1. Port 1455 is tried first; if it is
 * occupied (or otherwise unavailable) an ephemeral port is bound instead.
 * @param onCallback - called with the full callback URL for `GET /auth/callback`.
 * @returns the bound listener with its concrete redirect URI.
 */
export async function startLoopbackListener(
  onCallback: (url: URL) => Promise<LoopbackReply>,
): Promise<LoopbackListener> {
  const sockets = new Set<Socket>()
  const handler: (url: URL) => Promise<LoopbackReply> = onCallback
  let closed = false
  // Assigned once the listener binds; the request handler only runs after that.
  let boundPort: number | undefined
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req).then(result => reply(res, result), () => {
      reply(res, { status: 500, body: 'The local callback handler failed. Return to the app and try again.' })
    })
  })
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
  })
  const handleRequest = async (req: IncomingMessage): Promise<LoopbackReply> => {
    let url: URL
    try {
      const authority = boundPort === undefined
        ? CHATGPT_PLAN_CALLBACK_HOST
        : `${CHATGPT_PLAN_CALLBACK_HOST}:${boundPort}`
      url = new URL(req.url ?? '/', `http://${authority}`)
    } catch {
      return { status: 400, body: 'Bad request.' }
    }
    if (url.pathname !== CHATGPT_PLAN_CALLBACK_PATH) {
      return { status: 404, body: 'Not found.' }
    }
    if (req.method !== 'GET') {
      return { status: 405, body: 'Method not allowed.' }
    }
    return handler(url)
  }
  try {
    await listen(server, CHATGPT_PLAN_PREFERRED_CALLBACK_PORT)
    boundPort = CHATGPT_PLAN_PREFERRED_CALLBACK_PORT
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EADDRINUSE' && code !== 'EACCES') {
      await closeServer(server, sockets)
      throw error
    }
    try {
      await listen(server, 0)
    } catch (fallbackError) {
      await closeServer(server, sockets)
      throw fallbackError
    }
    const address = server.address()
    if (address === null || typeof address === 'string') {
      await closeServer(server, sockets)
      throw new Error('chatgpt-plan: loopback listener bound without a TCP port')
    }
    boundPort = address.port
  }
  const port = boundPort
  const redirectUri = `http://${CHATGPT_PLAN_CALLBACK_HOST}:${port}${CHATGPT_PLAN_CALLBACK_PATH}`
  return {
    port,
    redirectUri,
    async close() {
      if (closed) return
      closed = true
      // Stop accepting new callbacks before tearing down existing sockets so a
      // late request can never reach a completed attempt.
      await closeServer(server, sockets)
    },
  }
}

/** The default system-browser launcher. Accepts only the official authorize endpoint. */
export async function openSystemBrowser(url: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('chatgpt-plan: refusing to open an invalid authorization URL')
  }
  if (parsed.origin + parsed.pathname !== CHATGPT_PLAN_AUTHORIZE_URL) {
    throw new Error('chatgpt-plan: refusing to open a non-official authorization URL')
  }
  const command = process.platform === 'darwin'
    ? { file: 'open', args: [url] }
    : process.platform === 'win32'
      ? { file: 'rundll32', args: ['url.dll,FileProtocolHandler', url] }
      : { file: 'xdg-open', args: [url] }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.file, command.args, { detached: true, stdio: 'ignore' })
    const onError = (error: Error): void => {
      child.off('spawn', onSpawn)
      reject(error)
    }
    const onSpawn = (): void => {
      child.off('error', onError)
      child.unref()
      resolve()
    }
    child.once('error', onError)
    child.once('spawn', onSpawn)
  })
}
