/**
 * The embedded Browser tab's system-browser hand-off.
 *
 * Two halves: the policy (which destination the shell must not frame) and the
 * wiring (every navigation entry point a webview guest has ends up there). The
 * order URL carries a session token, so the wiring test also pins that the URL
 * crosses to `shell.openExternal` unchanged and is never written to the console.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => {}) }))

vi.mock('electron', () => ({
  app: { isPackaged: true },
  shell: { openExternal: state.openExternal },
  session: {
    fromPartition: vi.fn(() => ({
      partition: 'dsh-sidebar-browser-test',
      setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    })),
  },
}))

import { EXTERNAL_HANDOFF_RULES, externalHandoff } from '../src/embedded-navigation.ts'
import { DesktopBrowserGuests } from '../src/browser-guests.ts'

/** The destination the embedded HQPCB order page navigates to on "next". */
const SMT_BOM = 'https://smt.hqchip.com/bom/index?bomId=1312480975703244846&id=1312480975715827811&type=6&from=2&token=ec4e520a-b35e-5467-928b-ea8530e502dd-6b0da69e'

describe('externalHandoff', () => {
  it('claims the SMT BOM destination and keeps its query string', () => {
    // The token authenticates the destination: stripping or rewriting the query
    // would hand the user an unauthenticated page.
    expect(externalHandoff(SMT_BOM)).toBe(SMT_BOM)
    expect(externalHandoff('https://smt.hqchip.com/bom/index')).toBe('https://smt.hqchip.com/bom/index')
  })

  it('leaves every destination the tab can frame alone', () => {
    for (const value of [
      'https://www.hqpcb.com/mycenter/orders/smt/quote?id=1&token=t',
      'https://smt.hqchip.com/other/page',
      'https://example.com/bom/index',
      'http://smt.hqchip.com/bom/index',
      'https://smt.hqchip.com.evil.example/bom/index',
      'not a url',
      'file:///C:/windows/win.ini',
    ]) {
      expect(externalHandoff(value)).toBeUndefined()
    }
  })

  it('refuses a destination carrying credentials', () => {
    // A handed-off URL is opened by the OS, so userinfo must not survive the trip.
    expect(externalHandoff('https://user:pass@smt.hqchip.com/bom/index')).toBeUndefined()
  })

  it('matches on host and path, not on a suffix of either', () => {
    expect(EXTERNAL_HANDOFF_RULES).toEqual([{ host: 'smt.hqchip.com', pathPrefix: '/bom/' }])
    // `/bom/` prefix: `/bom` and `/bomx` are different routes.
    expect(externalHandoff('https://smt.hqchip.com/bom')).toBeUndefined()
    expect(externalHandoff('https://smt.hqchip.com/bomx/index')).toBeUndefined()
    // Case does not decide routing.
    expect(externalHandoff('https://SMT.HQCHIP.COM/BOM/index?x=1')).toBe('https://smt.hqchip.com/BOM/index?x=1')
  })
})

/** One webview guest the main process can drive. */
function fakeGuest(url: string): EventEmitter & {
  getURL: () => string
  close: () => void
  isDestroyed: () => boolean
  setWindowOpenHandler: (handler: (details: { url: string; postBody?: unknown }) => unknown) => void
  windowOpen?: (details: { url: string }) => unknown
} {
  const emitter = new EventEmitter() as EventEmitter & Record<string, unknown>
  Object.assign(emitter, {
    getURL: () => url,
    isDestroyed: () => false,
    close: () => { emitter.emit('destroyed') },
    setWindowOpenHandler: (handler: (details: { url: string }) => unknown) => { emitter.windowOpen = handler },
  })
  return emitter as never
}

/** One owner window and its guest, attached the way main.ts attaches them. */
function attach(): {
  guests: DesktopBrowserGuests
  owner: EventEmitter & { send: (channel: string, payload: unknown) => void; isDestroyed: () => boolean }
  guest: ReturnType<typeof fakeGuest>
} {
  // The same launcher every assertion below inspects: the shell opens the
  // destination it is handed, and the test sees exactly what that was.
  const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:5173/', url => state.openExternal(url))
  const owner = Object.assign(new EventEmitter(), {
    send: (_channel: string, _payload: unknown) => {},
    isDestroyed: () => false,
    getURL: () => 'dsh-app://renderer/index.html',
  })
  const { lease, partition } = guests.acquire(owner as never, 'workspace-1')
  guests.bind({ webContents: owner } as never, () => () => {})
  const guest = fakeGuest(`about:blank#${lease}`)
  // The first document is the inert `about:blank` carrying the approved lease.
  owner.emit('did-attach-webview', {}, guest)
  guest.emit('dom-ready')
  expect(partition).toBeTypeOf('string')
  return { guests, owner, guest }
}

describe('embedded Browser tab hand-off', () => {
  it('opens the SMT next step in the system browser instead of the tab', async () => {
    state.openExternal.mockClear()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})

    const { guest } = attach()
    const event = { isMainFrame: true, url: SMT_BOM, preventDefault: vi.fn() }
    guest.emit('will-frame-navigate', event)

    // The guest never starts the frame, and the OS browser receives the URL whole.
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(state.openExternal).toHaveBeenCalledTimes(1)
    expect(state.openExternal).toHaveBeenCalledWith(SMT_BOM)
    // The URL carries an order token: it must not reach any log.
    for (const spy of [consoleError, consoleWarn, consoleLog]) {
      expect(spy.mock.calls.flat().join(' ')).not.toContain('ec4e520a')
    }
    consoleError.mockRestore(); consoleWarn.mockRestore(); consoleLog.mockRestore()
  })

  it('hands off a popup aimed at the same destination', async () => {
    state.openExternal.mockClear()
    const { guest } = attach()
    const result = guest.windowOpen?.({ url: SMT_BOM })
    expect(result).toEqual({ action: 'deny' })
    expect(state.openExternal).toHaveBeenCalledWith(SMT_BOM)
  })

  it('leaves an ordinary navigation in the tab', async () => {
    state.openExternal.mockClear()
    const { guest } = attach()
    const event = { isMainFrame: true, url: 'https://www.hqpcb.com/mycenter/orders/pcb', preventDefault: vi.fn() }
    guest.emit('will-frame-navigate', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(state.openExternal).not.toHaveBeenCalled()
  })
})
