/** Loader for the vendored Huaqiu UI customization runtime bundle. */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { CustomizationBundle, CustomizationPageMatch } from './index.ts'

/** Package name recorded by the source project's manifest. */
export const HUAQIU_UI_CUSTOM_NAME = 'huaqiu-ui-custom'

/**
 * Main-world teardown shared by both runtime modules of the bundle.
 * It removes styles, root classes, injected DOM nodes, and listeners without resetting website form data.
 */
export const HUAQIU_UI_CUSTOM_CLEANUP = `(() => {
  try { window.__huaqiuUiCustom?.cleanup() } catch (_error) { /* The page may have replaced its globals. */ }
  try { window.__huaqiuUiCustomBoot?.destroy({ removeStyles: true }) } catch (_error) { /* The page may have replaced its globals. */ }
})()`

interface VersionMetadata {
  readonly version: string
  readonly artifact: string
  readonly sha256: string
}

interface UserscriptMetadata {
  readonly version: string | undefined
  readonly matches: readonly string[]
}

function parseVersionMetadata(text: string): VersionMetadata {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: invalid version.json`, { cause: error })
  }
  if (typeof value !== 'object' || value === null) throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: version.json must be an object`)
  const version = 'version' in value ? value.version : undefined
  const artifact = 'artifact' in value ? value.artifact : undefined
  const sha256 = 'sha256' in value ? value.sha256 : undefined
  if (typeof version !== 'string' || version.length === 0) throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: version.json has no version`)
  if (typeof artifact !== 'string' || artifact.length === 0 || basename(artifact) !== artifact || artifact.startsWith('.')) {
    throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: version.json artifact must be a plain file name`)
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/iu.test(sha256)) {
    throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: version.json sha256 must be a 64-digit hex digest`)
  }
  return { version, artifact, sha256: sha256.toLowerCase() }
}

function parseUserscriptMetadata(source: string): UserscriptMetadata {
  const lines = source.split(/\r?\n/u, 80)
  const start = lines.findIndex(line => /^\/\/\s*==UserScript==\s*$/u.test(line))
  if (start < 0) throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: artifact has no UserScript metadata block`)
  let version: string | undefined
  const matches: string[] = []
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (/^\/\/\s*==\/UserScript==\s*$/u.test(line)) return { version, matches }
    const field = /^\/\/\s*@(\S+)\s+(.+?)\s*$/u.exec(line)
    if (field === null) continue
    if (field[1] === 'version') version = field[2]
    if (field[1] === 'match' && field[2] !== undefined) matches.push(field[2])
  }
  throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: artifact metadata block is not closed`)
}

function parsePageMatch(pattern: string): CustomizationPageMatch {
  const match = /^https:\/\/([a-z0-9.-]+)(\/[^?#*]*?)\*?$/iu.exec(pattern)
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: unsupported @match pattern ${pattern}`)
  }
  return { host: match[1].toLowerCase(), pathPrefix: match[2] }
}

/**
 * Read the versioned runtime artifact and its metadata from one directory.
 * The artifact bytes must match the recorded SHA-256, and its page rules come from its own `@match` lines.
 * @param directory - directory holding `version.json` and the recorded runtime artifact.
 * @returns frozen bundle ready for in-memory document-start injection.
 */
export async function loadHuaqiuUiCustom(directory: string): Promise<CustomizationBundle> {
  const metadata = parseVersionMetadata(await readFile(join(directory, 'version.json'), 'utf8'))
  const bytes = await readFile(join(directory, metadata.artifact))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== metadata.sha256) {
    throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: sha256 mismatch for ${metadata.artifact}`)
  }
  const source = bytes.toString('utf8')
  const userscript = parseUserscriptMetadata(source)
  if (userscript.version !== metadata.version) {
    throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: artifact version ${String(userscript.version)} does not match version.json ${metadata.version}`)
  }
  const pages: CustomizationPageMatch[] = []
  const seen = new Set<string>()
  for (const pattern of userscript.matches) {
    const page = parsePageMatch(pattern)
    const key = `${page.host}\0${page.pathPrefix}`
    if (seen.has(key)) continue
    seen.add(key)
    pages.push(page)
  }
  if (pages.length === 0) throw new Error(`${HUAQIU_UI_CUSTOM_NAME}: artifact declares no @match pages`)
  return Object.freeze({
    name: HUAQIU_UI_CUSTOM_NAME,
    version: metadata.version,
    artifact: metadata.artifact,
    sha256,
    source,
    pages: Object.freeze(pages),
    cleanupScript: HUAQIU_UI_CUSTOM_CLEANUP,
  })
}
