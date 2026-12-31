/**
 * Validated native-tools manifest resolution for the Electron main process.
 *
 * The Cordis `desktopNativeTools` service lives in the DSH Host child process, so
 * the main process — which owns the embedded DFM window — resolves bundled tools
 * directly from the staged `resources/native-tools/<platform>-<arch>` tree. Both
 * the executable path and the working directory come from the validated manifest
 * on disk, never from renderer input.
 *
 * @module desktop/native-tools-resolver
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

/** Result of resolving a staged native tool to its executable and application directory. */
export interface BundledNativeToolResolution {
  readonly executablePath: string
  readonly workingDirectory: string
  readonly version: string
  readonly platform: string
  readonly architecture: string
}

/** Inputs for bundled HQDFM discovery in the Electron main process. */
export interface BundledHqdfmOptions {
  /** Electron `process.resourcesPath`. */
  readonly resourcesPath?: string
  /** Electron `app.getAppPath()` (used only for the development staging fallback). */
  readonly appPath?: string
  /** Electron `app.isPackaged`; development builds may also check the prepared build tree. */
  readonly isPackaged?: boolean
  /** Environment holding an optional `DSH_DESKTOP_RESOURCES_DIR` override. */
  readonly environment?: NodeJS.ProcessEnv
  readonly platform?: string
  readonly architecture?: string
}

interface ManifestTool {
  readonly available?: unknown
  readonly executable?: unknown
  readonly directory?: unknown
  readonly version?: unknown
}

/**
 * Resolve an optional relative `directory` value strictly inside `root`.
 * @param root - Trusted native-tools platform directory.
 * @param raw - Manifest `directory` value or `undefined`.
 * @returns contained absolute directory, or `undefined` when invalid.
 */
export function resolveContainedDirectory(root: string, raw: unknown): string | undefined {
  if (raw === undefined) return root
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0') || raw.includes(':')) return undefined
  if (isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\')) return undefined
  const segments = raw.split(/[\\/]/u)
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  const resolved = resolve(root, ...segments)
  const rel = relative(root, resolved)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  return resolved
}

/**
 * Directory `manifest.json` for native tools lives in under a `resources` root.
 * @param resourcesRoot - Directory containing `native-tools/`.
 * @param platform - Runtime platform.
 * @param architecture - Runtime architecture.
 * @returns `<resourcesRoot>/native-tools/<platform>-<arch>`.
 */
export function nativeToolsDirectory(resourcesRoot: string, platform: string, architecture: string): string {
  return join(resourcesRoot, 'native-tools', `${platform}-${architecture}`)
}

/**
 * Try one native-tools root for HQDFM.
 * @param resourcesRoot - Directory containing `native-tools/`.
 * @param platform - Runtime platform.
 * @param architecture - Runtime architecture.
 * @returns the resolution on success, or a human-readable `reason` for diagnostics.
 */
export function tryResolveHqdfmFrom(
  resourcesRoot: string,
  platform: string,
  architecture: string,
): { readonly resolution?: BundledNativeToolResolution; readonly reason: string } {
  const directory = nativeToolsDirectory(resourcesRoot, platform, architecture)
  const manifestPath = join(directory, 'manifest.json')
  if (!existsSync(manifestPath)) return { reason: `native-tools manifest not found at ${manifestPath}` }
  let parsed: { platform?: unknown; architecture?: unknown; tools?: Record<string, ManifestTool> }
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof parsed
  } catch {
    return { reason: `native-tools manifest is not valid JSON at ${manifestPath}` }
  }
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.tools !== 'object' || parsed.tools === null) {
    return { reason: `native-tools manifest is malformed at ${manifestPath}` }
  }
  const entry = parsed.tools.hqdfm
  if (entry === undefined || entry.available !== true) return { reason: 'HQDFM is not marked available in the native-tools manifest' }
  if (typeof entry.version !== 'string' || entry.version === '') return { reason: 'HQDFM manifest entry has no version' }
  const exe = entry.executable
  if (typeof exe !== 'string' || exe === '' || exe.includes('/') || exe.includes('\\') || exe === '.' || exe === '..') {
    return { reason: 'HQDFM manifest executable name is invalid' }
  }
  const workingDirectory = resolveContainedDirectory(directory, entry.directory)
  if (workingDirectory === undefined) return { reason: 'HQDFM manifest directory is invalid or escapes the native-tools root' }
  if (!existsSync(workingDirectory) || !statSync(workingDirectory).isDirectory()) {
    return { reason: `HQDFM application directory is missing at ${workingDirectory}` }
  }
  const executablePath = join(workingDirectory, exe)
  if (!existsSync(executablePath) || !statSync(executablePath).isFile()) {
    return { reason: `HQDFM executable is missing at ${executablePath}` }
  }
  return {
    resolution: {
      executablePath,
      workingDirectory,
      version: entry.version,
      platform: typeof parsed.platform === 'string' ? parsed.platform : platform,
      architecture: typeof parsed.architecture === 'string' ? parsed.architecture : architecture,
    },
    reason: '',
  }
}

/**
 * Candidate `resources` roots in priority order (explicit override, packaged
 * `process.resourcesPath`, then the prepared development build tree).
 * @param options - Resolution options.
 * @returns distinct candidate roots.
 */
export function hqdfmResourcesRoots(options: BundledHqdfmOptions): string[] {
  const environment = options.environment ?? process.env
  const roots: string[] = []
  const configured = environment.DSH_DESKTOP_RESOURCES_DIR
  if (configured !== undefined && configured.trim() !== '') roots.push(configured.trim())
  if (options.resourcesPath !== undefined && options.resourcesPath !== '') roots.push(options.resourcesPath)
  if (options.isPackaged !== true && options.appPath !== undefined && options.appPath !== '') {
    // Mirrors `desktopTargetBuildPaths('win-x64').root` in scripts/desktop-build-paths.mjs.
    roots.push(join(options.appPath, '.desktop-build', 'targets', 'win-x64'))
  }
  return [...new Set(roots)]
}

/**
 * Whether a candidate resources root carries a readable native-tools manifest
 * declaring at least one usable program. The Host's registry reads the same
 * `<resources>/native-tools/<platform>-<arch>/manifest.json` layout.
 * @param root - Candidate resources root.
 * @param platform - Runtime platform.
 * @param architecture - Runtime architecture.
 * @returns true when this root can serve native tools to the Host.
 */
function hasUsableNativeToolsManifest(root: string, platform: string, architecture: string): boolean {
  const manifestPath = join(nativeToolsDirectory(root, platform, architecture), 'manifest.json')
  if (!existsSync(manifestPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { tools?: unknown }
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.tools !== 'object' || parsed.tools === null) return false
    return Object.values(parsed.tools).some((entry) => {
      if (typeof entry !== 'object' || entry === null) return false
      const tool = entry as ManifestTool
      return tool.available === true && typeof tool.executable === 'string' && tool.executable !== ''
    })
  } catch {
    return false
  }
}

/**
 * Choose the resources root handed to the Node-mode Host's native-tool registry.
 *
 * Unpackaged Electron runs with `process.resourcesPath` pointing at Electron's
 * own resources, which has no staged native tools, while the main process finds
 * HQDFM through the development staging tree. Sharing the candidate roots here
 * keeps the Host's `desktopNativeTools` service aligned with the main process so
 * plugins such as `hardware-artifacts` can discover bundled HQDFM in development.
 * @param options - Resolution options.
 * @returns the first candidate root with a usable manifest, or the primary root.
 */
export function hostNativeToolsResources(options: BundledHqdfmOptions = {}): string {
  const roots = hqdfmResourcesRoots(options)
  const platform = options.platform ?? process.platform
  const architecture = options.architecture ?? process.arch
  return roots.find(root => hasUsableNativeToolsManifest(root, platform, architecture)) ?? roots[0] ?? ''
}

/**
 * Resolve the bundled HQDFM installation for the Electron main process.
 * @param options - Resolution options.
 * @returns validated executable path, application working directory and version.
 * @throws when not on Windows x64 or when HQDFM cannot be resolved from any candidate root.
 */
export function resolveBundledHqdfm(options: BundledHqdfmOptions = {}): BundledNativeToolResolution {
  const platform = options.platform ?? process.platform
  const architecture = options.architecture ?? process.arch
  if (platform !== 'win32' || architecture !== 'x64') {
    throw new Error(`HQDFM is only bundled on Windows x64 (current platform: ${platform}-${architecture})`)
  }
  const reasons: string[] = []
  for (const root of hqdfmResourcesRoots(options)) {
    const result = tryResolveHqdfmFrom(root, platform, architecture)
    if (result.resolution !== undefined) return result.resolution
    reasons.push(result.reason)
  }
  throw new Error(`HQDFM is unavailable from the bundled native tools: ${reasons.join('; ') || 'no resources directory configured'}`)
}
