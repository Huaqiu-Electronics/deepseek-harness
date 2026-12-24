/**
 * Discovery of the native helper programs the Windows installer places on disk.
 *
 * A PE file cannot be started from inside `app.asar`, so packaging stages these
 * programs in `resources/native-tools/<platform>-<arch>/` together with the
 * manifest that names them. This module is the only place that turns that layout
 * into paths a plugin can execute: plugins ask the `desktopNativeTools` service
 * and never derive an Electron installation path themselves.
 *
 * Registration happens in the Host's pre-mount setup, before any plugin row runs,
 * so a consumer may resolve as soon as it mounts. The paths stay inside this
 * process — no HTTP route returns them, and a remote Web client never learns where
 * the Desktop application is installed.
 *
 * @module @deepseek-ai/dsh-desktop-host/native-tools
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/** Cordis service key a plugin reads the registry from. */
export const NATIVE_TOOLS_SERVICE = 'desktopNativeTools'

/** Programs the desktop package may provide. */
export type NativeToolName = 'xiaoqiu' | 'gltfpack' | '7za' | 'aria2' | 'kicadOpenPoc' | 'hqdfm'

/** One available program. */
export interface NativeToolDescriptor {
  /** Logical name the consumer asked for. */
  readonly name: NativeToolName
  /** Absolute path of an executable that exists. */
  readonly executablePath: string
  /**
   * Application directory the process must be launched with as its working
   * directory (for single-file tools, the platform native-tools directory; for a
   * Qt application such as HQDFM, its staged application root).
   */
  readonly workingDirectory: string
  /** Version the manifest recorded. */
  readonly version: string
  /** Platform the program was packaged for. */
  readonly platform: string
  /** Architecture the program was packaged for. */
  readonly architecture: string
}

/** Discovery service handed to plugins. */
export interface NativeToolRegistry {
  /**
   * Resolve one packaged program.
   * @param name - logical tool name.
   * @returns the descriptor, or `undefined` when this build does not provide it.
   */
  resolve(name: NativeToolName): Promise<NativeToolDescriptor | undefined>
}

/** One manifest entry as written by packaging. */
interface ManifestTool {
  readonly available?: unknown
  readonly executable?: unknown
  readonly directory?: unknown
  readonly version?: unknown
}

/** Manifest shape read from the packaged directory. */
interface NativeToolsManifest {
  readonly platform?: unknown
  readonly architecture?: unknown
  readonly tools?: unknown
}

/** Discovery inputs. */
export interface NativeToolsOptions {
  /** Electron's `process.resourcesPath`; the packaged `resources` directory. */
  readonly resourcesPath: string
  /** Runtime platform; defaults to this process. */
  readonly platform?: string
  /** Runtime architecture; defaults to this process. */
  readonly architecture?: string
  /** Warning sink for a manifest that exists but cannot be used. */
  readonly warn?: (message: string) => void
}

/**
 * Directory the installer stages native tools in.
 * @param resourcesPath - Electron's `process.resourcesPath`.
 * @param platform - Runtime platform.
 * @param architecture - Runtime architecture.
 * @returns `<resources>/native-tools/<platform>-<arch>`.
 */
export function nativeToolsDirectory(resourcesPath: string, platform: string, architecture: string): string {
  return join(resourcesPath, 'native-tools', `${platform}-${architecture}`)
}

/**
 * Read and shape-check a staged manifest.
 * @param directory - Staged native-tools directory.
 * @returns the parsed manifest, or `undefined` when absent or malformed.
 */
function readManifest(directory: string): { platform: string; architecture: string; tools: Record<string, ManifestTool> } | undefined {
  const path = join(directory, 'manifest.json')
  if (!existsSync(path)) return undefined
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as NativeToolsManifest
    if (typeof value.platform !== 'string' || typeof value.architecture !== 'string') return undefined
    if (typeof value.tools !== 'object' || value.tools === null) return undefined
    return { platform: value.platform, architecture: value.architecture, tools: value.tools as Record<string, ManifestTool> }
  } catch {
    return undefined
  }
}

/**
 * Resolve an optional relative application directory strictly inside `root`.
 *
 * Absolute paths, drive-prefixed or rooted paths, empty segments and `.`/`..`
 * traversal segments are all refused so a manifest value can never point the
 * working directory outside the native-tools root.
 * @param root - Trusted native-tools root directory.
 * @param raw - Manifest `directory` value, or `undefined` for the root itself.
 * @returns absolute directory path inside `root`, or `undefined` when invalid.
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
 * The parts of a manifest entry a consumer may rely on.
 * @param entry - manifest entry.
 * @returns the executable name and version, or `undefined` when unusable.
 */
function usableTool(entry: ManifestTool | undefined): { executable: string; version: string; directory?: unknown } | undefined {
  if (entry === undefined || entry.available !== true) return undefined
  const name = entry.executable
  if (typeof name !== 'string' || name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    return undefined
  }
  if (typeof entry.version !== 'string' || entry.version === '') return undefined
  return { executable: name, version: entry.version, ...(entry.directory !== undefined ? { directory: entry.directory } : {}) }
}

/**
 * Build the registry one Host process serves.
 * @param options - discovery inputs.
 * @returns registry that never returns a missing path.
 */
export function createNativeToolRegistry(options: NativeToolsOptions): NativeToolRegistry {
  const platform = options.platform ?? process.platform
  const architecture = options.architecture ?? process.arch
  const directory = nativeToolsDirectory(options.resourcesPath, platform, architecture)
  const warn = options.warn ?? ((message: string) => { console.warn(message) })
  const manifest = readManifest(directory)
  if (manifest === undefined && existsSync(directory)) {
    warn(`desktop native tools: ${directory} has no readable manifest.json; no native tool is available`)
  }

  /**
   * Resolve one tool against the manifest and the disk.
   * @param name - logical tool name.
   * @returns the descriptor, or `undefined` when this build cannot provide it.
   */
  function lookup(name: NativeToolName): NativeToolDescriptor | undefined {
    // kicad-open-poc is a Windows x64 PE helper. Non-Windows builds do not stage
    // it, and an unsupported Windows architecture must fall back to KiCad's
    // direct editor launch rather than trying to execute an x64 binary.
    if ((name === 'kicadOpenPoc' || name === 'hqdfm') && (platform !== 'win32' || architecture !== 'x64')) return undefined
    const tool = usableTool(manifest?.tools[name])
    if (manifest === undefined || tool === undefined) return undefined
    const workingDirectory = resolveContainedDirectory(directory, tool.directory)
    if (workingDirectory === undefined) {
      warn(`desktop native tools: ${name} has an unsafe directory entry in the manifest`)
      return undefined
    }
    if (!existsSync(workingDirectory) || !statSync(workingDirectory).isDirectory()) {
      warn(`desktop native tools: ${name} application directory ${workingDirectory} does not exist`)
      return undefined
    }
    const executablePath = join(workingDirectory, tool.executable)
    // A manifest that promises a program it does not ship is a packaging fault; the
    // consumer must see "unavailable" rather than a path that fails to start.
    if (!existsSync(executablePath)) {
      warn(`desktop native tools: ${name} is in the manifest but ${executablePath} does not exist`)
      return undefined
    }
    if (!statSync(executablePath).isFile()) {
      warn(`desktop native tools: ${name} resolves to a non-file at ${executablePath}`)
      return undefined
    }
    return {
      name,
      executablePath,
      workingDirectory,
      version: tool.version,
      platform: manifest.platform,
      architecture: manifest.architecture,
    }
  }

  // Reading a manifest is synchronous, but the service stays asynchronous so a
  // later resolver — a lazily mounted package, a slow disk — does not change the
  // contract consumers awaited.
  return { resolve: name => Promise.resolve(lookup(name)) }
}

/**
 * Provide the native-tools registry to the plugin tree.
 *
 * Called from the Host's pre-mount setup so the service exists before any row
 * mounts; a plugin may therefore resolve without waiting.
 * @param ctx - Host root context.
 * @param options - discovery inputs.
 * @returns the registry now registered.
 */
export function installNativeTools(ctx: Context, options: NativeToolsOptions): NativeToolRegistry {
  const registry = createNativeToolRegistry(options)
  ctx.provide(NATIVE_TOOLS_SERVICE, registry)
  return registry
}
