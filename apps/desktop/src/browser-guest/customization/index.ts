/** Document-start customization host for leased Browser guest webviews. */
import type { IpcMainEvent, WebContents, WebFrameMain, WebPreferences } from 'electron'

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
 * Owns bundled Browser guest customizations and the document-start channel they use.
 * The host decides when and where injection is possible; each bundle decides what to modify.
 */
export class DesktopBrowserCustomizations implements BrowserGuestCustomization {
  private readonly preload: string
  private readonly bundles: readonly CustomizationBundle[]
  private readonly attached = new Map<WebContents, () => void>()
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
      this.cleanupGuest(guest)
    }
    this.attached.set(guest, dispose)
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
   * Enable or disable document-start injection. Disabling removes effects from attached guests immediately;
   * re-enabling applies to documents created afterwards.
   * @param enabled - whether matched documents receive a bundle.
   */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) {
      for (const guest of this.attached.keys()) this.cleanupGuest(guest)
    }
  }

  /** Remove every injected document effect and detach all guests. */
  dispose(): void {
    this.enabled = false
    const disposers = [...this.attached.values()]
    this.attached.clear()
    for (const dispose of disposers) dispose()
  }

  private resolveSource(sender: WebContents, frame: WebFrameMain | null): string | undefined {
    if (!this.active || frame === null || frame.isDestroyed() || !this.attached.has(sender)) return undefined
    const top = frame.top
    if (top === null || (frame !== top && frame.origin !== top.origin)) return undefined
    return this.bundles.find(bundle => matchesCustomizationBundle(bundle, frame.url))?.source
  }

  private cleanupGuest(guest: WebContents): void {
    if (guest.isDestroyed()) return
    const top = guest.mainFrame
    if (top.isDestroyed()) return
    for (const frame of top.framesInSubtree) {
      if (frame.isDestroyed() || (frame !== top && frame.origin !== top.origin)) continue
      for (const bundle of this.bundles) {
        if (!matchesCustomizationBundle(bundle, frame.url)) continue
        void frame.executeJavaScript(bundle.cleanupScript).catch((_error: unknown) => {
          // The frame may be navigating or already gone; its document effects disappear with it.
        })
      }
    }
  }
}
