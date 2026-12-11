/**
 * The installer's setup handoff, expressed as a *route* instead of a window.
 *
 * The installer's completion page hands the application a selection and launches
 * it with `--hardware-toolchain-setup`. The application then has to show one
 * surface — the full-page Hardware Environment setup — backed by the Host it just
 * started.
 *
 * That used to be a second `BrowserWindow`, which meant a second document, a
 * second WebSocket cookie grant, a window that could open behind the workspace,
 * and a "which window owns the install" question between two renderers. The task
 * (`docs/tasks/stabilize-the-existing-post-installation-setup.md` §2) prefers the
 * single-window design when it needs no second Host startup, preload or auth —
 * and it needs none: the same window loads the same document at a URL the client
 * plugin recognises, and **Open DSH** navigates that same window back.
 *
 * So this module owns exactly three facts, all testable without Electron:
 *   - the argv flag the installer passes;
 *   - the query flag the client plugin keys its presentation on;
 *   - the URL the primary window loads for the setup surface.
 *
 * @module ./toolchain-setup-route
 */

/** Command-line flag the installer passes when it handed a selection to the app. */
export const TOOLCHAIN_SETUP_ARG = '--hardware-toolchain-setup'

/** Query flag the client plugin keys its dedicated presentation on. */
export const TOOLCHAIN_SETUP_QUERY = 'hardware-toolchain-setup=1'

/**
 * Did this launch come from the installer's Hardware Environment selection?
 * @param argv - the process's own argument list.
 * @returns true when the flag is present.
 */
export function isToolchainSetupLaunch(argv: readonly string[]): boolean {
  return argv.includes(TOOLCHAIN_SETUP_ARG)
}

/**
 * The URL that turns the application's window into the setup surface.
 *
 * Built from the workspace URL so it is the same origin and the same document:
 * the plugin decides what to render from this query, and the Host, the preload
 * and the session cookie are the ones the window already has.
 * @param applicationUrl - the workspace URL the shell normally loads.
 * @returns that URL carrying {@link TOOLCHAIN_SETUP_QUERY}.
 */
export function toolchainSetupUrl(applicationUrl: string): string {
  const url = new URL(applicationUrl)
  url.search = TOOLCHAIN_SETUP_QUERY
  return url.href
}

/**
 * Is this URL the setup surface rather than the workspace?
 *
 * Mirrors the client's own check (`isSetupWindow`) so the shell can decide what
 * the window is showing without asking the renderer.
 * @param url - a `dsh-app://app/…` document URL.
 * @returns true when it carries the setup flag.
 */
export function isToolchainSetupUrl(url: string): boolean {
  try {
    return new URL(url).searchParams.get('hardware-toolchain-setup') === '1'
  } catch {
    return false
  }
}
