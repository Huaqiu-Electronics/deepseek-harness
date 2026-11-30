/**
 * Product-specific Electron shell identity.
 *
 * Electron derives `userData` from the package name, and this product keeps the
 * upstream package name `@deepseek-ai/dsh-desktop` (see `branding.ts`). On a machine
 * that also runs the official DeepSeek Harness the two builds therefore open the same
 * profile directory, and Chromium's `requestSingleInstanceLock()` treats whichever
 * starts second as another instance of the first: it forwards the launch and exits
 * before a window exists.
 *
 * The packaged product claims its own directory under `app.getPath('appData')`
 * before the shell reads any path under the default one. The isolation is an
 * Electron path override, not a package rename, so profiles, sessions, credentials
 * and plugins stay exactly where they were on the Harness side (`~/.huaqiu-eda`).
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** Directory scope this product owns under Electron's `appData`, mirroring its package scope. */
export const DESKTOP_IDENTITY_SCOPE = '@huaqiu'

/** Directory name this product owns inside {@link DESKTOP_IDENTITY_SCOPE}. */
export const DESKTOP_IDENTITY_DIRECTORY = 'dsh-desktop'

/** The subset of Electron's `app` the identity bootstrap needs; tests supply a fake. */
export interface DesktopIdentityApplication {
  readonly isPackaged: boolean
  getPath(name: 'appData'): string
  setPath(name: 'userData' | 'sessionData', path: string): void
}

/** Inputs the process contributes to the identity decision. */
export interface DesktopIdentityOptions {
  /** This process's command line, including Electron's own switches. */
  readonly commandLine: readonly string[]
}

/** Outcome of {@link bootstrapDesktopIdentity}. */
export interface DesktopIdentityResult {
  /** Absolute profile directory this process owns; absent when the default profile was kept. */
  readonly userData?: string
  /** Why the default profile was kept, for one startup log line. */
  readonly reason?: 'development' | 'explicit-profile'
}

/**
 * Whether the process was started with an explicit Chromium profile directory.
 *
 * An unpackaged development launch passes `--user-data-dir` to keep a disposable
 * profile, and QA or a user shell can do the same. Electron already honors that
 * switch, so the product must not override a decision it did not make.
 * @param commandLine - Process command line.
 * @returns true when a `--user-data-dir` switch is present, in either spelling.
 */
export function hasExplicitUserDataDirectory(commandLine: readonly string[]): boolean {
  return commandLine.some(argument => argument === '--user-data-dir' || argument.startsWith('--user-data-dir='))
}

/**
 * Resolve the profile directory this product owns.
 * @param appData - `app.getPath('appData')`, the platform roaming configuration root.
 * @returns Absolute profile directory, which may not exist yet.
 */
export function resolveDesktopIdentityDirectory(appData: string): string {
  return join(appData, DESKTOP_IDENTITY_SCOPE, DESKTOP_IDENTITY_DIRECTORY)
}

/**
 * Give a packaged product its own Electron profile before any subsystem reads the default one.
 *
 * Call once, as the first statement of the main module: `userData` seeds the default
 * session, the logs path, updater state and the single-instance lock, so applying it
 * later would isolate nothing that already opened the shared profile.
 * @param application - Electron application singleton.
 * @param options - Process command line.
 * @returns The claimed directory, or the reason the default profile was kept.
 */
export function bootstrapDesktopIdentity(
  application: DesktopIdentityApplication,
  options: DesktopIdentityOptions,
): DesktopIdentityResult {
  // The unpackaged shell is the upstream-compatible development launcher: it owns a
  // disposable `--user-data-dir` and must keep behaving like the official build.
  if (!application.isPackaged) return { reason: 'development' }
  if (hasExplicitUserDataDirectory(options.commandLine)) return { reason: 'explicit-profile' }
  const userData = resolveDesktopIdentityDirectory(application.getPath('appData'))
  mkdirSync(userData, { recursive: true, mode: 0o700 })
  application.setPath('userData', userData)
  // Chromium keeps cookies, caches and service workers in `sessionData`, which Electron
  // otherwise places beside the default profile.
  application.setPath('sessionData', userData)
  return { userData }
}
