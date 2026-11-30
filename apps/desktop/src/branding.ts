/**
 * Huaqiu Desktop product identity.
 *
 * These are the runtime-facing halves of the distribution identity: the name the
 * About panel and installer show, and the OS URL scheme the installer registers.
 * The build-time halves (`productName`, `appId`, artifact names, icons) live in
 * `scripts/electron-builder-config.mjs` and the packaging environment.
 *
 * Keep the package name (`@deepseek-ai/dsh-desktop`) and the in-app document
 * scheme (`dsh-app`, `ipc.ts`) unchanged: the package name is the upstream identity
 * existing profiles and integrations name. Electron's default `userData` follows that
 * package name, so `src/electron-identity.ts` overrides the path for the packaged
 * product instead of renaming the package — the official DeepSeek Harness keeps the
 * package-derived directory and its own single-instance lock.
 */

/** Product name shown in the About panel, installer and window title. */
export const DESKTOP_PRODUCT_NAME = 'Huaqiu Electronic Design Agent Platform'

/** OS URL scheme this distribution claims (`huaqiu://open`). */
export const DESKTOP_PROTOCOL_SCHEME = 'huaqiu'

/**
 * Scheme the previous distribution registered. Huaqiu keeps answering it so
 * links already handed to users (`dsh://open`) still focus the workspace.
 */
export const DESKTOP_LEGACY_PROTOCOL_SCHEME = 'dsh'
