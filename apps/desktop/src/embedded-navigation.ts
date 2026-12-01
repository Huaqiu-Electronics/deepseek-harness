/**
 * Which embedded navigations the shell must finish in the system browser.
 *
 * DSH embeds third-party pages two ways: a `<webview>` guest (the sidebar Browser
 * tab, owned by `browser-guests.ts`) and a plain `<iframe>` inside the application
 * document (the Huaqiu order tab, contributed by the hardware UI plugin, since
 * this deployment does not load the sidebar browser kind). Either way the page is
 * framed by the DSH document, and some hosts refuse that framing outright with
 * `Content-Security-Policy: frame-ancestors …`, handing the user a blank pane —
 * no error in the UI, no retry, just white. The Huaqiu order flow is one of them:
 * the SMT quotation portal (`smt.hqchip.com`) allows only its own family of
 * origins as an ancestor, so the "next" step after the embedded HQPCB order page
 * renders nothing inside DSH while working in a normal browser.
 *
 * For this POC the shell intercepts exactly those destinations and finishes the
 * navigation in the operating system's browser instead. Nothing on the server is
 * changed and no script is loosened: the frame never starts the blocked document,
 * and the page opens where its own policy says it belongs.
 *
 * The URL carries the ordering session's token in its query string. It is only
 * handed to the OS browser: never logged, never put in an IPC payload, never
 * persisted.
 *
 * @module dsh-desktop/embedded-navigation
 */

/** One host whose documents DSH cannot frame, and the paths that start the flow. */
export interface ExternalHandoffRule {
  /** Lower-case host the rule matches. */
  readonly host: string
  /** Path prefix; a destination under it goes to the system browser. */
  readonly pathPrefix: string
}

/**
 * The refusal this product acts on.
 *
 * `smt.hqchip.com` sends `frame-ancestors bbs.elecfans.com www.elecfans.com
 * www.hqchip.com tongji.baidu.com www.hqpcb.com smt.hqchip.com scm.huaqiu.com`
 * for its BOM portal, so every embedded `/bom/` page is blocked before it draws.
 * A row is added only for a destination observed to be refused this way —
 * guessing would push pages out of the tab that still render fine in it.
 */
export const EXTERNAL_HANDOFF_RULES: readonly ExternalHandoffRule[] = Object.freeze([
  { host: 'smt.hqchip.com', pathPrefix: '/bom/' },
])

/**
 * The URL to finish in the system browser, when one must not load in the tab.
 *
 * Only `https:` destinations without credentials qualify, so a page can never
 * route the shell into a local file, a custom scheme, or a URL that smuggles
 * user:password into the hand-off.
 * @param value - destination the guest asked for.
 * @returns the href to open externally, or undefined to let the guest handle it.
 */
export function externalHandoff(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
  const hostname = url.hostname.toLowerCase()
  const path = url.pathname.toLowerCase()
  const matched = EXTERNAL_HANDOFF_RULES.some(rule => hostname === rule.host && path.startsWith(rule.pathPrefix))
  // `href` keeps the query string: the destination authenticates with the
  // token the order page put there.
  return matched ? url.href : undefined
}
