/**
 * Bundled Browser guest customization: artifact integrity, page matching, document-start
 * source resolution, same-origin iframe policy, and disposal without touching form data.
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainEvent, WebContents, WebFrameMain, WebPreferences } from 'electron'
import {
  DesktopBrowserCustomizations,
  matchesCustomizationBundle,
  type CustomizationBundle,
} from '../src/browser-guest/customization/index.ts'
import {
  HUAQIU_UI_CUSTOM_CLEANUP,
  loadHuaqiuUiCustom,
} from '../src/browser-guest/customization/huaqiu-ui-custom.ts'
import { DesktopBrowserGuests } from '../src/browser-guests.ts'

vi.mock('electron', () => ({
  app: { isPackaged: true },
  shell: { openExternal: vi.fn(async () => {}) },
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() },
    })),
  },
}))

const RESOURCE_DIRECTORY = fileURLToPath(new URL('../resources/huaqiu-ui-custom', import.meta.url))
const BOM_URL = 'https://smt.hqchip.com/bom/index?bomId=1&token=ec4e520a'
const PCB_URL = 'https://smt.hqchip.com/bom/pcb-3d?token=ec4e520a'

interface FakeFrame {
  url: string
  origin: string
  top: FakeFrame | null
  framesInSubtree: FakeFrame[]
  destroyed: boolean
  executed: string[]
  isDestroyed(): boolean
  executeJavaScript(code: string): Promise<unknown>
}

/** One frame double exposing the WebFrameMain members read by the customization host. */
function frame(url: string, options: { origin?: string; parent?: FakeFrame } = {}): FakeFrame {
  const parsed = new URL(url)
  const self: FakeFrame = {
    url,
    origin: options.origin ?? parsed.origin,
    top: null,
    framesInSubtree: [],
    destroyed: false,
    executed: [],
    isDestroyed: () => self.destroyed,
    executeJavaScript: (code: string) => { self.executed.push(code); return Promise.resolve(undefined) },
  }
  if (options.parent === undefined) {
    self.top = self
    self.framesInSubtree.push(self)
  } else {
    self.top = options.parent.top
    self.top?.framesInSubtree.push(self)
  }
  return self
}

/** One guest double exposing the WebContents members read by the customization host. */
function guestWith(top: FakeFrame): { guest: WebContents; destroy: () => void } {
  let destroyed = false
  const guest = {
    isDestroyed: () => destroyed,
    mainFrame: top,
    once: vi.fn(),
  }
  return {
    guest: guest as never,
    destroy: () => { destroyed = true; top.destroyed = true },
  }
}

function request(sender: WebContents, senderFrame: WebFrameMain | null): { event: IpcMainEvent; value: () => unknown } {
  const event = { sender, senderFrame, returnValue: undefined }
  return { event: event as never, value: () => event.returnValue }
}

const fixtures: string[] = []
afterEach(async () => {
  for (const directory of fixtures.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function fixtureDirectory(bundle: {
  version?: string | number | undefined
  artifactVersion?: string | null
  matches?: string[]
  metadata?: object
} = {}): Promise<{ directory: string; sha256: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'huaqiu-ui-custom-'))
  fixtures.push(directory)
  const artifact = 'huaqiu-ui-custom.user.js'
  const header = [
    '// ==UserScript==',
    ...(bundle.artifactVersion === null ? [] : [`// @version      ${bundle.artifactVersion ?? '0.1.36'}`]),
    ...(bundle.matches ?? ['https://smt.hqchip.com/bom/index*']).map(pattern => `// @match        ${pattern}`),
    '// ==/UserScript==',
    '',
  ].join('\n')
  const source = `${header}console.log('bundle')\n`
  const sha256 = createHash('sha256').update(source).digest('hex')
  await writeFile(join(directory, artifact), source)
  await writeFile(join(directory, 'version.json'), JSON.stringify(bundle.metadata ?? {
    version: 'version' in bundle ? bundle.version : '0.1.36', artifact, sha256,
  }))
  return { directory, sha256 }
}

describe('loadHuaqiuUiCustom', () => {
  it('loads the vendored artifact with verified integrity and @match page rules', async () => {
    const bundle = await loadHuaqiuUiCustom(RESOURCE_DIRECTORY)
    expect(bundle.name).toBe('huaqiu-ui-custom')
    expect(bundle.artifact).toBe('huaqiu-ui-custom.user.js')
    expect(bundle.pages).toContainEqual({ host: 'smt.hqchip.com', pathPrefix: '/bom/index' })
    expect(bundle.pages).toContainEqual({ host: 'smt.hqchip.com', pathPrefix: '/bom/pcb-3d' })
    expect(bundle.pages).toContainEqual({ host: 'www.hqpcb.com', pathPrefix: '/mycenter/orders/pcb/quote' })
    expect(bundle.cleanupScript).toBe(HUAQIU_UI_CUSTOM_CLEANUP)
    expect(bundle.sha256).toBe(createHash('sha256').update(bundle.source).digest('hex'))
  })

  it('rejects a mismatched sha256', async () => {
    const { directory } = await fixtureDirectory({ metadata: { version: '0.1.36', artifact: 'huaqiu-ui-custom.user.js', sha256: '0'.repeat(64) } })
    await expect(loadHuaqiuUiCustom(directory)).rejects.toThrow('sha256 mismatch')
  })

  it.each(['0.1.37', ' 0.1.36'])('loads with informational version %j despite different artifact metadata', async (version) => {
    const { directory, sha256 } = await fixtureDirectory({ version, artifactVersion: '0.1.36' })
    await expect(loadHuaqiuUiCustom(directory)).resolves.toMatchObject({ version: version.trim(), sha256 })
  })

  it.each([undefined, '', '   ', 42])('loads with absent or non-informative version %j', async (version) => {
    const { directory, sha256 } = await fixtureDirectory({ version, artifactVersion: null })
    await expect(loadHuaqiuUiCustom(directory)).resolves.toMatchObject({ version: 'unknown', sha256 })
  })

  it('rejects path traversal in the artifact name and unsupported @match patterns', async () => {
    const traversal = await fixtureDirectory({ metadata: { version: '0.1.36', artifact: '../escape.js', sha256: 'a'.repeat(64) } })
    await expect(loadHuaqiuUiCustom(traversal.directory)).rejects.toThrow('plain file name')
    const unsupported = await fixtureDirectory({ matches: ['http://smt.hqchip.com/bom/*'] })
    await expect(loadHuaqiuUiCustom(unsupported.directory)).rejects.toThrow('unsupported @match pattern')
  })
})

describe('matchesCustomizationBundle', () => {
  const bundle: CustomizationBundle = {
    name: 'probe', version: '1.0.0', artifact: 'probe.user.js', sha256: 'a'.repeat(64), source: 'x', cleanupScript: 'x',
    pages: [{ host: 'smt.hqchip.com', pathPrefix: '/bom/index' }],
  }

  it('matches only HTTPS host and pathname prefixes and ignores query strings', () => {
    expect(matchesCustomizationBundle(bundle, 'https://smt.hqchip.com/bom/index')).toBe(true)
    expect(matchesCustomizationBundle(bundle, 'https://smt.hqchip.com/bom/index?token=secret')).toBe(true)
    expect(matchesCustomizationBundle(bundle, 'https://smt.hqchip.com/bom/index-other')).toBe(true)
    expect(matchesCustomizationBundle(bundle, 'https://smt.hqchip.com/bom/pcb-3d')).toBe(false)
    expect(matchesCustomizationBundle(bundle, 'http://smt.hqchip.com/bom/index')).toBe(false)
    expect(matchesCustomizationBundle(bundle, 'https://user:pass@smt.hqchip.com/bom/index')).toBe(false)
    expect(matchesCustomizationBundle(bundle, 'https://smt.hqchip.com.evil.example/bom/index')).toBe(false)
    expect(matchesCustomizationBundle(bundle, 'about:blank#lease')).toBe(false)
    expect(matchesCustomizationBundle(bundle, 'not a url')).toBe(false)
  })
})

describe('DesktopBrowserCustomizations', () => {
  const bundle: CustomizationBundle = {
    name: 'probe', version: '1.0.0', artifact: 'probe.user.js', sha256: 'a'.repeat(64),
    source: 'window.__injected = true', cleanupScript: 'window.__cleanup?.()',
    pages: [
      { host: 'smt.hqchip.com', pathPrefix: '/bom/index' },
      { host: 'smt.hqchip.com', pathPrefix: '/bom/pcb-3d' },
    ],
  }

  it('adds only the sandboxed preload and subframe preload execution to guest preferences', () => {
    const host = new DesktopBrowserCustomizations({ preload: 'preload-browser-customization.cjs', bundles: [bundle] })
    const preferences: WebPreferences = {
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, nodeIntegrationInSubFrames: false,
    }
    host.configureGuestPreferences(preferences)
    expect(preferences).toEqual({
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
      preload: 'preload-browser-customization.cjs', nodeIntegrationInSubFrames: true,
    })
  })

  it('leaves preferences untouched when no bundle is available', () => {
    const host = new DesktopBrowserCustomizations({ preload: 'preload-browser-customization.cjs' })
    const preferences: WebPreferences = { sandbox: true, contextIsolation: true, nodeIntegrationInSubFrames: false }
    host.configureGuestPreferences(preferences)
    expect(preferences).toEqual({ sandbox: true, contextIsolation: true, nodeIntegrationInSubFrames: false })
    expect(host.active).toBe(false)
  })

  it('answers main-frame and same-origin iframe document-start requests but refuses cross-origin frames and unknown senders', () => {
    const top = frame(BOM_URL)
    const sameOrigin = frame(PCB_URL, { parent: top })
    const crossOrigin = frame('https://ads.example/bom/index', { parent: top })
    const { guest } = guestWith(top)
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })
    const dispose = host.attach(guest)

    const topRequest = request(guest, top as never)
    host.handleSourceRequest(topRequest.event)
    expect(topRequest.value()).toBe('window.__injected = true')

    const frameRequest = request(guest, sameOrigin as never)
    host.handleSourceRequest(frameRequest.event)
    expect(frameRequest.value()).toBe('window.__injected = true')

    for (const refused of [crossOrigin, frame('https://smt.hqchip.com/other', { parent: top }), frame('about:blank')]) {
      const denied = request(guest, refused as never)
      host.handleSourceRequest(denied.event)
      expect(denied.value()).toBeNull()
    }

    const stranger = guestWith(frame(BOM_URL))
    const unknownSender = request(stranger.guest, stranger.guest.mainFrame)
    host.handleSourceRequest(unknownSender.event)
    expect(unknownSender.value()).toBeNull()

    dispose()
  })

  it('cleans matched same-origin documents on disable and disposal without touching cross-origin frames', () => {
    const top = frame(BOM_URL)
    const iframe = frame(PCB_URL, { parent: top })
    const crossOrigin = frame('https://ads.example/bom/index', { parent: top })
    const { guest } = guestWith(top)
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })
    const dispose = host.attach(guest)

    host.setEnabled(false)
    expect(top.executed).toEqual(['window.__cleanup?.()'])
    expect(iframe.executed).toEqual(['window.__cleanup?.()'])
    expect(crossOrigin.executed).toEqual([])
    const deniedWhileDisabled = request(guest, top as never)
    host.handleSourceRequest(deniedWhileDisabled.event)
    expect(deniedWhileDisabled.value()).toBeNull()

    host.setEnabled(true)
    const accepted = request(guest, top as never)
    host.handleSourceRequest(accepted.event)
    expect(accepted.value()).toBe('window.__injected = true')

    dispose()
    expect(top.executed).toEqual(['window.__cleanup?.()', 'window.__cleanup?.()'])
    expect(iframe.executed).toEqual(['window.__cleanup?.()', 'window.__cleanup?.()'])
    dispose()
    expect(top.executed).toHaveLength(2)
  })

  it('enables swappable subframe preloads only for a host when a bundle is active', () => {
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })
    const preferences: WebPreferences = { sandbox: true, contextIsolation: true }
    host.configureHostPreferences(preferences)
    expect(preferences.nodeIntegrationInSubFrames).toBe(true)
    const inactive = new DesktopBrowserCustomizations({ preload: 'preload.cjs' })
    const unchanged: WebPreferences = { sandbox: true, contextIsolation: true }
    inactive.configureHostPreferences(unchanged)
    expect(unchanged.nodeIntegrationInSubFrames).toBeUndefined()
  })

  it('registers the sandboxed session preload and unregisters it on disposal', () => {
    const registered: unknown[] = []
    const unregistered: string[] = []
    const browserSession = {
      registerPreloadScript: vi.fn((script: unknown) => {
        registered.push(script)
        return 'dsh-browser-customization-frame'
      }),
      unregisterPreloadScript: vi.fn((id: string) => { unregistered.push(id) }),
    }
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })
    host.installSessionPreload(browserSession as never)
    expect(registered).toEqual([{
      type: 'frame', filePath: 'preload.cjs', id: 'dsh-browser-customization-frame',
    }])
    host.dispose()
    expect(unregistered).toEqual(['dsh-browser-customization-frame'])
  })

  it('answers matching cross-origin iframe documents embedded in an application host', () => {
    const appDocument = frame('dsh-app://app/index.html')
    const orderFrame = frame(BOM_URL, { parent: appDocument })
    const nestedFrame = frame(PCB_URL, { parent: orderFrame })
    const unrelatedFrame = frame('https://ads.example/bom/index', { parent: appDocument })
    const { guest: hostContents } = guestWith(appDocument)
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })

    // The application host is not authorized until attached.
    const beforeAttach = request(hostContents, orderFrame as never)
    host.handleSourceRequest(beforeAttach.event)
    expect(beforeAttach.value()).toBeNull()

    const dispose = host.attachHost(hostContents)
    for (const accepted of [orderFrame, nestedFrame]) {
      const answer = request(hostContents, accepted as never)
      host.handleSourceRequest(answer.event)
      expect(answer.value()).toBe('window.__injected = true')
    }
    const denied = request(hostContents, unrelatedFrame as never)
    host.handleSourceRequest(denied.event)
    expect(denied.value()).toBeNull()

    dispose()
    expect(orderFrame.executed).toEqual(['window.__cleanup?.()'])
    expect(nestedFrame.executed).toEqual(['window.__cleanup?.()'])
    expect(unrelatedFrame.executed).toEqual([])
  })

  it('skips cleanup for a destroyed guest', () => {
    const top = frame(BOM_URL)
    const { guest, destroy } = guestWith(top)
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })
    const dispose = host.attach(guest)
    destroy()
    dispose()
    expect(top.executed).toEqual([])
  })
})

describe('DesktopBrowserGuests customization wiring', () => {
  it('configures guest preferences and owns the customization lifecycle for each leased guest', async () => {
    const bundle: CustomizationBundle = {
      name: 'probe', version: '1.0.0', artifact: 'probe.user.js', sha256: 'a'.repeat(64),
      source: 'window.__injected = true', cleanupScript: 'window.__cleanup?.()',
      pages: [{ host: 'smt.hqchip.com', pathPrefix: '/bom/index' }],
    }
    const host = new DesktopBrowserCustomizations({ preload: 'preload.cjs', bundles: [bundle] })
    const guests = new DesktopBrowserGuests(() => 'http://127.0.0.1:5173/', host)
    const owner = Object.assign(new EventEmitter(), {
      send: vi.fn(), isDestroyed: () => false, getURL: () => 'dsh-app://renderer/index.html',
    })
    const { lease, partition } = guests.acquire(owner as never, 'workspace-1')
    guests.bind({ webContents: owner } as never, () => () => {})

    const preferences: Record<string, unknown> = {}
    const attachEvent = { preventDefault: vi.fn() }
    owner.emit('will-attach-webview', attachEvent, preferences, { src: `about:blank#${lease}`, partition })
    expect(attachEvent.preventDefault).not.toHaveBeenCalled()
    expect(preferences).toMatchObject({
      partition, sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false,
      preload: 'preload.cjs', nodeIntegrationInSubFrames: true,
    })

    const top = frame(BOM_URL)
    let destroyed = false
    const guestEmitter = Object.assign(new EventEmitter(), {
      getURL: () => `about:blank#${lease}`,
      isDestroyed: () => destroyed,
      mainFrame: top,
      close: () => { destroyed = true; guestEmitter.emit('destroyed') },
      setWindowOpenHandler: vi.fn(),
    })
    owner.emit('did-attach-webview', {}, guestEmitter)
    guestEmitter.emit('dom-ready')

    const sourceRequest = request(guestEmitter as never, top as never)
    host.handleSourceRequest(sourceRequest.event)
    expect(sourceRequest.value()).toBe('window.__injected = true')

    await guests.release(owner as never, lease)
    expect(top.executed).toEqual(['window.__cleanup?.()'])
  })
})
