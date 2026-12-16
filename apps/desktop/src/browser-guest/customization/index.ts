/** Document-start customization host for leased Browser guests and embedded app frames. */
import type { IpcMainEvent, Session, WebContents, WebFrameMain, WebPreferences } from 'electron'

/** One document scope a customization applies to; query strings never participate in matching. */
export interface CustomizationPageMatch {
  readonly host: string
  readonly pathPrefix: string
}

/** One compiled runtime bundle loaded into memory before any Browser guest exists. */
export interface CustomizationBundle {
  readonly name: string
  readonly version: string
  readonly artifact: string
  readonly sha256: string
  readonly source: string
  readonly pages: readonly CustomizationPageMatch[]
  /** Main-world script that removes injected styles, root classes, DOM nodes, and listeners. */
  readonly cleanupScript: string
}

/**
 * A website customization attached to one Browser guest.
 * The returned disposer removes its effects without resetting website form data.
 */
export interface BrowserGuestCustomization {
  attach(guest: WebContents): () => void
}

/** Construction inputs for the desktop Browser guest customization host. */
export interface DesktopBrowserCustomizationsOptions {
  /** Absolute path of the sandboxed preload that performs document-start injection. */
  readonly preload: string
  readonly bundles?: readonly CustomizationBundle[]
}

/**
 * Decide whether a frame URL is an HTTPS destination under one bundle's match rules.
 * @param bundle - loaded customization bundle.
 * @param value - frame URL, which may carry an order token in its query string.
 * @returns true when the protocol, host, and pathname match; credentials and query strings are ignored.
 */
export function matchesCustomizationBundle(bundle: CustomizationBundle, value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false
  return bundle.pages.some(page => page.host === url.hostname && url.pathname.startsWith(page.pathPrefix))
}

/**
 * Owns bundled customizations and the document-start channel they use.
 * The host decides when and where injection is possible; each bundle decides what to modify.
 */
export class DesktopBrowserCustomizations implements BrowserGuestCustomization {
  private readonly preload: string
  private readonly bundles: readonly CustomizationBundle[]
  private readonly attached = new Map<WebContents, () => void>()
  private readonly attachedHosts = new Map<WebContents, () => void>()
  private readonly preloadDisposers = new Set<() => void>()
  private enabled = true

  /**
   * @param options - preload location and the bundles already read into memory.
   */
  constructor(options: DesktopBrowserCustomizationsOptions) {
    this.preload = options.preload
    this.bundles = Object.freeze([...(options.bundles ?? [])])
  }

  /** @returns true while at least one bundle is available and the customization is enabled. */
  get active(): boolean {
    return this.enabled && this.bundles.length > 0
  }

  /**
   * Add the sandboxed document-start preload to a guest's Web preferences.
   * Sandbox and context isolation stay in force; Node.js access is never added to the page or preload.
   * @param preferences - guest preferences assembled by the Browser guest policy.
   */
  configureGuestPreferences(preferences: WebPreferences): void {
    if (!this.active) return
    preferences.preload = this.preload
    // Sandboxed preloads also run in subframes, so a same-origin iframe is customized in its own document-start.
    preferences.nodeIntegrationInSubFrames = true
  }

  /**
   * Allow the sandboxed document-start preload to run in every frame of an application window.
   * Only frames whose URL matches a bundle receive its source.
   * @param preferences - primary window preferences assembled by the desktop shell.
   */
  configureHostPreferences(preferences: WebPreferences): void {
    if (!this.active) return
    // Sandboxed preloads still run in subframes without granting Node.js to the page.
    preferences.nodeIntegrationInSubFrames = true
  }

  /**
   * Register the sandboxed preload script on a session so matching iframes inside the
   * application document are customized from their own document-start.
   * @param browserSession - application session hosting the primary window.
   * @returns disposer that unregisters the preload script.
   */
  installSessionPreload(browserSession: Session): () => void {
    if (!this.active) return () => {}
    const id = 'dsh-browser-customization-frame'
    const registeredId = browserSession.registerPreloadScript({ type: 'frame', filePath: this.preload, id })
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      this.preloadDisposers.delete(dispose)
      try {
        browserSession.unregisterPreloadScript(registeredId)
      } catch (_error: unknown) {
        // The session may already be shutting down.
      }
    }
    this.preloadDisposers.add(dispose)
    return dispose
  }

  /**
   * Register one leased guest whose frames may receive a bundle.
   * @param guest - attached Browser guest WebContents.
   * @returns idempotent disposer that removes every injected document effect.
   */
  attach(guest: WebContents): () => void {
    if (this.bundles.length === 0) return () => {}
    const existing = this.attached.get(guest)
    if (existing !== undefined) return existing
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (this.attached.get(guest) === dispose) this.attached.delete(guest)
      this.cleanupContents(guest, false)
    }
    this.attached.set(guest, dispose)
    return dispose
  }

  /**
   * Register an application window whose embedded frames (for example a vendor order
   * page iframe) may receive a bundle. Cross-origin iframes are allowed because the
   * preload runs in each frame and only a bundle-matched URL receives its source.
   * @param host - primary application WebContents.
   * @returns idempotent disposer that removes every injected document effect.
   */
  attachHost(host: WebContents): () => void {
    if (this.bundles.length === 0) return () => {}
    const existing = this.attachedHosts.get(host)
    if (existing !== undefined) return existing
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (this.attachedHosts.get(host) === dispose) this.attachedHosts.delete(host)
      this.cleanupContents(host, true)
    }
    this.attachedHosts.set(host, dispose)
    host.once('destroyed', () => { this.attachedHosts.delete(host) })
    return dispose
  }

  /**
   * Synchronous IPC handler answering the sandboxed preload for one document-start request.
   * @param event - IPC event whose senderFrame is the document being created.
   */
  handleSourceRequest = (event: IpcMainEvent): void => {
    event.returnValue = this.resolveSource(event.sender, event.senderFrame) ?? null
  }

  /**
   * Enable or disable document-start injection. Disabling removes effects from attached guests and windows immediately;
   * re-enabling applies to documents created afterwards.
   * @param enabled - whether matched documents receive a bundle.
   */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) {
      for (const guest of this.attached.keys()) this.cleanupContents(guest, false)
      for (const host of this.attachedHosts.keys()) this.cleanupContents(host, true)
    }
  }

  /** Remove every injected document effect, unregister session preloads, and detach all guests. */
  dispose(): void {
    this.enabled = false
    for (const disposePreload of [...this.preloadDisposers]) disposePreload()
    this.preloadDisposers.clear()
    const disposers = [...this.attached.values(), ...this.attachedHosts.values()]
    this.attached.clear()
    this.attachedHosts.clear()
    for (const dispose of disposers) dispose()
  }

  private resolveSource(sender: WebContents, frame: WebFrameMain | null): string | undefined {
    if (!this.active || frame === null || frame.isDestroyed()) return undefined
    const guest = this.attached.has(sender)
    const host = this.attachedHosts.has(sender)
    if (!guest && !host) return undefined
    const top = frame.top
    if (top === null) return undefined
    // A Browser guest only customizes its own top document and same-origin frames.
    // An application window may embed the vendor site as a cross-origin iframe.
    if (guest && frame !== top && frame.origin !== top.origin) return undefined
    return this.bundles.find(bundle => matchesCustomizationBundle(bundle, frame.url))?.source
  }

  private cleanupContents(contents: WebContents, allowCrossOrigin: boolean): void {
    if (contents.isDestroyed()) return
    const top = contents.mainFrame
    if (top.isDestroyed()) return
    for (const frame of top.framesInSubtree) {
      if (frame.isDestroyed() || (!allowCrossOrigin && frame !== top && frame.origin !== top.origin)) continue
      for (const bundle of this.bundles) {
        if (!matchesCustomizationBundle(bundle, frame.url)) continue
        void frame.executeJavaScript(bundle.cleanupScript).catch((_error: unknown) => {
          // The frame may be navigating or already gone; its document effects disappear with it.
        })
      }
    }
  }
}
