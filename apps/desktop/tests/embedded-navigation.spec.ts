/**
 * The embedded Browser tab's destination hand-off.
 *
 * Two halves: the policy (which destination the shell must open in a Browser tab
 * instead of an application-document iframe) and the wiring (a Browser guest lets
 * that destination load in its own tab, and a popup becomes a new Browser tab).
 * The order URL carries a session token, so the wiring test also pins that the URL
 * crosses to the renderer unchanged and is never written to the console.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: true },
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

import { BROWSER_TAB_HANDOFF_RULES, browserTabHandoff } from '../src/embedded-navigation.ts'
import { DesktopBrowserGuests } from '../src/browser-guests.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'

/** The destination the embedded HQPCB order page navigates to on "next". */
const SMT_BOM = 'https://smt.hqchip.com/bom/index?bomId=1312480975703244846&id=1312480975715827811&type=6&from=2&token=ec4e520a-b35e-5467-928b-ea8530e502dd-6b0da69e'

describe('browserTabHandoff', () => {
  it('claims the SMT BOM destination and keeps its query string', () => {
    // The token authenticates the destination: stripping or rewriting the query
    // would hand the user an unauthenticated page.
    expect(browserTabHandoff(SMT_BOM)).toBe(SMT_BOM)
    expect(browserTabHandoff('https://smt.hqchip.com/bom/index')).toBe('https://smt.hqchip.com/bom/index')
  })

  it('claims the HQPCB PCB and PCBA order pages from their first step', () => {
    for (const value of [
      'https://www.hqpcb.com/mycenter/orders/pcb',
      'https://www.hqpcb.com/mycenter/orders/pcb/quote?type=PCB&id=1&token=t',
      'https://www.hqpcb.com/mycenter/orders/smt',
      'https://www.hqpcb.com/mycenter/orders/smt/quote?id=1&token=t',
    ]) {
      expect(browserTabHandoff(value)).toBe(value)
    }
  })

  it('leaves every destination the pane can frame alone', () => {
    for (const value of [
      'https://www.hqpcb.com/quote?type=PCB&id=1',
      'https://www.hqpcb.com/mycenter/order/pcb/list',
      'https://www.hqpcb.com/mycenter/orders',
      'https://smt.hqchip.com/other/page',
      'https://example.com/bom/index',
      'http://smt.hqchip.com/bom/index',
      'http://www.hqpcb.com/mycenter/orders/pcb',
      'https://smt.hqchip.com.evil.example/bom/index',
      'https://www.hqpcb.com.evil.example/mycenter/orders/smt',
      'not a url',
      'file:///C:/windows/win.ini',
    ]) {
      expect(browserTabHandoff(value)).toBeUndefined()
    }
  })

  it('refuses a destination carrying credentials', () => {
    // A routed URL is opened as a Browser tab; userinfo must not survive the trip.
    expect(browserTabHandoff('https://user:pass@smt.hqchip.com/bom/index')).toBeUndefined()
    expect(browserTabHandoff('https://user:pass@www.hqpcb.com/mycenter/orders/pcb')).toBeUndefined()
  })

  it('matches on host and path, not on a suffix of either', () => {
    expect(BROWSER_TAB_HANDOFF_RULES).toEqual([
      { host: 'www.hqpcb.com', pathPrefix: '/mycenter/orders/pcb' },
      { host: 'www.hqpcb.com', pathPrefix: '/mycenter/orders/smt' },
      { host: 'smt.hqchip.com', pathPrefix: '/bom/' },
    ])
    // `/bom/` prefix: `/bom` and `/bomx` are different routes.
    expect(browserTabHandoff('https://smt.hqchip.com/bom')).toBeUndefined()
    expect(browserTabHandoff('https://smt.hqchip.com/bomx/index')).toBeUndefined()
    // Case does not decide routing.
    expect(browserTabHandoff('https://SMT.HQCHIP.COM/BOM/index?x=1')).toBe('https://smt.hqchip.com/BOM/index?x=1')
    expect(browserTabHandoff('https://WWW.HQPCB.COM/MYCENTER/ORDERS/SMT?id=1')).toBe('https://www.hqpcb.com/MYCENTER/ORDERS/SMT?id=1')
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
  lease: string
  owner: EventEmitter & {
    send: (channel: string, payload: unknown) => void
    isDestroyed: () => boolean
    sent: Array<{ channel: string; payload: unknown }>
  }
  guest: ReturnType<typeof fakeGuest>
} {
  // The renderer receives tab requests through this window; no OS browser exists here.
  const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:5173/')
  const sent: Array<{ channel: string; payload: unknown }> = []
  const owner = Object.assign(new EventEmitter(), {
    sent,
    send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) },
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
  return { guests, lease, owner, guest }
}

describe('embedded Browser tab hand-off', () => {
  it('keeps the SMT next step in a Browser guest tab', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})

    const { owner, guest } = attach()
    const event = { isMainFrame: true, url: SMT_BOM, preventDefault: vi.fn() }
    guest.emit('will-frame-navigate', event)

    // A webview guest can load the destination itself: no popup and no OS launch.
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(owner.sent).toEqual([])
    // The URL carries an order token: it must not reach any log.
    for (const spy of [consoleError, consoleWarn, consoleLog]) {
      expect(spy.mock.calls.flat().join(' ')).not.toContain('ec4e520a')
    }
    consoleError.mockRestore(); consoleWarn.mockRestore(); consoleLog.mockRestore()
  })

  it('opens a popup aimed at the same destination as another Browser tab', () => {
    const { owner, lease, guest } = attach()
    const result = guest.windowOpen?.({ url: SMT_BOM })
    expect(result).toEqual({ action: 'deny' })
    expect(owner.sent).toEqual([{
      channel: DESKTOP_IPC.browserOpenRequested,
      payload: { lease, url: SMT_BOM },
    }])
  })

  it('leaves an ordinary navigation in the tab', () => {
    const { owner, guest } = attach()
    const event = { isMainFrame: true, url: 'https://www.hqpcb.com/mycenter/orders/pcb', preventDefault: vi.fn() }
    guest.emit('will-frame-navigate', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(owner.sent).toEqual([])
  })
})
