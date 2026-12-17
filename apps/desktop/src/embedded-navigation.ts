/**
 * Destinations the shell opens in the embedded Browser tab instead of a framed
 * page.
 *
 * DSH embeds third-party pages two ways: a `<webview>` guest (the sidebar Browser
 * tab, owned by `browser-guests.ts`) and a plain `<iframe>` inside the application
 * document. The Huaqiu order flow starts on the HQPCB PCB and PCBA order forms
 * (`www.hqpcb.com/mycenter/orders/{pcb,smt}`) and continues to the SMT quotation
 * portal (`smt.hqchip.com/bom/`). Those pages belong in the Browser tab from the
 * first step: the order flow then stays in one guest, the user keeps the same
 * Browser chrome and customization throughout, and the SMT portal's
 * `frame-ancestors` policy never turns an embedded pane blank.
 *
 * The shell intercepts exactly those destinations: it cancels the iframe
 * navigation and asks the renderer to open the URL in a new Browser tab. Nothing
 * on the server is changed and no script is loosened.
 *
 * The URL carries the ordering session's token in its query string. It travels
 * only to the trusted application renderer over the dedicated tab-request channel
 * and the Browser guest; it is never logged or persisted by the shell.
 *
 * @module dsh-desktop/embedded-navigation
 */

/** One host whose documents open in the embedded Browser tab, and the paths that start the flow. */
export interface BrowserTabHandoffRule {
  /** Lower-case host the rule matches. */
  readonly host: string
  /** Path prefix; a destination under it opens in a Browser tab. */
  readonly pathPrefix: string
}

/**
 * The destinations that must finish in the embedded Browser tab.
 *
 * The two HQPCB order forms are the entry points of the Huaqiu order flow and
 * open in the Browser tab immediately, so `Next` continues in that same tab
 * instead of migrating out of an iframe mid-flow. `smt.hqchip.com` is kept as
 * well: its BOM portal sends `frame-ancestors` refusing the application
 * document, so any iframe or popup that still reaches it must leave the pane.
 */
export const BROWSER_TAB_HANDOFF_RULES: readonly BrowserTabHandoffRule[] = Object.freeze([
  { host: 'www.hqpcb.com', pathPrefix: '/mycenter/orders/pcb' },
  { host: 'www.hqpcb.com', pathPrefix: '/mycenter/orders/smt' },
  { host: 'smt.hqchip.com', pathPrefix: '/bom/' },
])

/**
 * The URL to open in a Browser tab, when one must not load in the pane.
 *
 * Only `https:` destinations without credentials qualify, so a page can never
 * route the shell into a local file, a custom scheme, or a URL that smuggles
 * user:password into the hand-off.
 * @param value - destination the pane asked for.
 * @returns the href to open in the Browser tab, or undefined to let the pane handle it.
 */
export function browserTabHandoff(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
  const hostname = url.hostname.toLowerCase()
  const path = url.pathname.toLowerCase()
  const matched = BROWSER_TAB_HANDOFF_RULES.some(rule => hostname === rule.host && path.startsWith(rule.pathPrefix))
  // `href` keeps the query string: the destination authenticates with the
  // token the order page put there.
  return matched ? url.href : undefined
}
