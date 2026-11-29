/**
 * Desktop-owned KiCad Python runtime.
 *
 * The KiCad IPC bindings (`kicad-python`, imported as `kipy`) are shipped inside
 * the bundled Python payload as an isolated site-packages directory. This module
 * is the single owner of that capability in the shell: it resolves the bundled
 * interpreter from application resources, validates that the payload really
 * imports `kipy`, and produces the environment the DSH Host child and its KiCad
 * IPC subprocesses receive.
 *
 * Boundaries:
 *   - The interpreter path identifies a *Python environment*, never a KiCad IPC
 *     session. `KICAD_API_SOCKET` / `KICAD_API_TOKEN` stay KiCad's business; this
 *     module never invents, derives or injects them.
 *   - Validation never installs, upgrades or downloads anything, and never runs
 *     the user's shell: `execFile` with an argument vector, no shell, no PATH
 *     change.
 *   - A failed validation marks the capability unavailable and is reported. It
 *     never stops unrelated Desktop startup and never injects an untested path.
 *
 * @module
 */
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** Payload file the primary-runtime build writes next to `runtime.json`. */
export const KICAD_PYTHON_MANIFEST = 'kicad-python.json'

/** Environment variable naming the interpreter (existing contract, unchanged). */
export const KICAD_PYTHON_ENV = 'DSH_KICAD_PYTHON'

/**
 * Environment variable carrying the validated capability as JSON.
 *
 * Consumers read it instead of probing Python themselves. It is additive: a
 * plugin that only understands {@link KICAD_PYTHON_ENV} keeps working.
 */
export const KICAD_PYTHON_RUNTIME_ENV = 'DSH_KICAD_PYTHON_RUNTIME'

/** Environment variable naming the isolated KiCad site-packages directory. */
export const KICAD_PYTHON_SITE_ENV = 'DSH_KICAD_PYTHON_SITE_PACKAGES'

/** Build-written payload manifest describing where the runtime lives. */
export interface KiCadPythonPayloadManifest {
  /** Locked `kicad-python` distribution version. */
  readonly kicadPython: string
  /** Bundled interpreter version, matching `runtime.json`. */
  readonly python: string
  /** Interpreter path relative to the primary runtime root, `/`-separated. */
  readonly executable: string
  /** Isolated site-packages path relative to the primary runtime root. */
  readonly sitePackages: string
  /** Every locked distribution and its version, for audit and version reporting. */
  readonly packages: Readonly<Record<string, string>>
}

/** Validated, read-only description of the KiCad Python capability. */
export interface KiCadPythonRuntime {
  /** True only after the interpreter ran and every required import succeeded. */
  readonly available: boolean
  /**
   * Where the interpreter came from: `bundled` (this payload), `inherited` (the
   * environment already named one, so Desktop keeps its hands off), or
   * `unavailable` (no usable payload).
   */
  readonly source: 'bundled' | 'inherited' | 'unavailable'
  /** Absolute interpreter path; absent when unavailable. */
  readonly executablePath?: string
  /** Absolute isolated site-packages directory; absent when unavailable. */
  readonly sitePackages?: string
  /** Interpreter version reported by the probe. */
  readonly pythonVersion?: string
  /** Installed `kicad-python` distribution version. */
  readonly kicadPythonVersion?: string
  /** KiCad API version the installed bindings were generated against. */
  readonly apiVersion?: string
  /** Capabilities the payload proved. */
  readonly capabilities: { readonly ipcClient: boolean }
  /** Why the capability is unavailable, for the log; never a stack trace. */
  readonly failure?: string
}

const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate the build-written payload manifest.
 * @param value - Decoded `kicad-python.json` contents.
 * @returns The manifest, or `undefined` when any field is missing or malformed.
 */
export function parseKiCadPythonPayloadManifest(
  value: unknown,
): KiCadPythonPayloadManifest | undefined {
  if (!isRecord(value)) return undefined
  const { kicadPython, python, executable, sitePackages, packages } = value
  if (typeof kicadPython !== 'string' || !VERSION.test(kicadPython)) return undefined
  if (typeof python !== 'string' || !VERSION.test(python)) return undefined
  if (typeof executable !== 'string' || executable.length === 0) return undefined
  if (typeof sitePackages !== 'string' || sitePackages.length === 0) return undefined
  if (!isRecord(packages)) return undefined
  const entries = Object.entries(packages)
  if (entries.length === 0) return undefined
  if (!entries.every(([name, version]) => name.length > 0 && typeof version === 'string')) return undefined
  return {
    kicadPython,
    python,
    executable,
    sitePackages,
    packages: packages as Record<string, string>,
  }
}

/** Absolute locations derived from a manifest. */
export interface KiCadPythonPayload {
  /** Absolute interpreter path. */
  readonly executablePath: string
  /** Absolute isolated site-packages directory. */
  readonly sitePackages: string
  /** Locked `kicad-python` version the payload must report. */
  readonly expectedVersion: string
  /** Manifest contents, for version reporting. */
  readonly manifest: KiCadPythonPayloadManifest
}

/**
 * Convert a manifest's `/`-separated relative paths into absolute ones.
 * @param root - Primary runtime root that contains the payload.
 * @param manifest - Validated manifest.
 * @returns Absolute payload locations.
 */
export function resolveKiCadPythonPayload(
  root: string,
  manifest: KiCadPythonPayloadManifest,
): KiCadPythonPayload {
  return {
    executablePath: join(root, ...manifest.executable.split('/')),
    sitePackages: join(root, ...manifest.sitePackages.split('/')),
    expectedVersion: manifest.kicadPython,
    manifest,
  }
}

/**
 * Read the payload manifest from an application resources tree.
 * @param root - Primary runtime root.
 * @returns Absolute payload locations, or `undefined` when the payload predates
 *   the KiCad runtime or names a malformed manifest.
 */
export async function readKiCadPythonPayload(root: string): Promise<KiCadPythonPayload | undefined> {
  let text: string
  try {
    text = await readFile(join(root, KICAD_PYTHON_MANIFEST), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const manifest = parseKiCadPythonPayloadManifest(JSON.parse(text) as unknown)
  return manifest === undefined ? undefined : resolveKiCadPythonPayload(root, manifest)
}

/**
 * Python probe: report the interpreter, the distribution versions and whether
 * every import the KiCad scripts need succeeds. Deliberately dependency-free so
 * a half-installed payload reports *why* instead of failing to start.
 */
const PROBE = [
  'import json, sys, importlib, importlib.metadata as metadata',
  'report = {"python": ".".join(str(part) for part in sys.version_info[:3]), "imports": {}, "errors": {}}',
  'for module in ("kipy", "google.protobuf", "pynng", "zstandard", "jsonschema"):',
  '    try:',
  '        importlib.import_module(module)',
  '        report["imports"][module] = True',
  '    except BaseException as error:',
  '        report["imports"][module] = False',
  '        report["errors"][module] = f"{type(error).__name__}: {error}"',
  'try:',
  '    report["kicadPython"] = metadata.version("kicad-python")',
  'except BaseException as error:',
  '    report["errors"]["kicad-python"] = f"{type(error).__name__}: {error}"',
  'try:',
  '    from kipy.kicad_api_version import KICAD_API_VERSION',
  '    report["apiVersion"] = KICAD_API_VERSION',
  'except BaseException as error:',
  '    report["errors"]["kicad_api_version"] = f"{type(error).__name__}: {error}"',
  'print(json.dumps(report))',
].join('\n')

/** Raw probe output. */
interface ProbeReport {
  readonly python?: unknown
  readonly kicadPython?: unknown
  readonly apiVersion?: unknown
  readonly imports?: unknown
  readonly errors?: unknown
}

/**
 * Environment for one probe run: the payload's isolated site-packages is the
 * only addition, and the user site directory stays out so a machine-wide
 * `kicad-python` can never make a broken payload look healthy.
 * @param base - Inherited environment.
 * @param sitePackages - Isolated directory to prepend to `PYTHONPATH`.
 * @returns A new environment object; `base` is never mutated.
 */
export function kiCadPythonProbeEnvironment(
  base: NodeJS.ProcessEnv,
  sitePackages: string,
): NodeJS.ProcessEnv {
  const inherited = base.PYTHONPATH
  return {
    ...base,
    PYTHONPATH: inherited === undefined || inherited === '' ? sitePackages : `${sitePackages}${process.platform === 'win32' ? ';' : ':'}${inherited}`,
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1',
  }
}

/**
 * Turn one probe report into the capability record.
 * @param payload - Resolved payload the report describes.
 * @param report - Parsed probe output.
 * @returns The capability; `available` requires every import and the exact
 *   pinned `kicad-python` version.
 */
export function describeProbe(
  payload: KiCadPythonPayload,
  report: ProbeReport,
): KiCadPythonRuntime {
  const imports = isRecord(report.imports) ? report.imports : {}
  const missing = Object.entries(imports)
    .filter(([, ok]) => ok !== true)
    .map(([module]) => module)
  const errors = isRecord(report.errors) ? report.errors : {}
  const detail = Object.entries(errors)
    .map(([name, error]) => `${name}: ${String(error)}`)
    .join('; ')
  const kicadPythonVersion = typeof report.kicadPython === 'string' ? report.kicadPython : undefined
  const pythonVersion = typeof report.python === 'string' ? report.python : undefined
  const apiVersion = typeof report.apiVersion === 'string' ? report.apiVersion : undefined
  const base = {
    executablePath: payload.executablePath,
    sitePackages: payload.sitePackages,
    ...(pythonVersion === undefined ? {} : { pythonVersion }),
    ...(kicadPythonVersion === undefined ? {} : { kicadPythonVersion }),
    ...(apiVersion === undefined ? {} : { apiVersion }),
  } as const
  if (missing.length > 0) {
    return {
      available: false,
      source: 'unavailable',
      capabilities: { ipcClient: false },
      failure: `bundled KiCad Python cannot import ${missing.join(', ')}${detail === '' ? '' : ` (${detail})`}`,
      ...base,
    }
  }
  if (kicadPythonVersion !== payload.expectedVersion) {
    return {
      available: false,
      source: 'unavailable',
      capabilities: { ipcClient: false },
      failure: `bundled kicad-python is ${kicadPythonVersion ?? 'unknown'}, expected ${payload.expectedVersion}`,
      ...base,
    }
  }
  return { available: true, source: 'bundled', capabilities: { ipcClient: true }, ...base }
}

/**
 * Run the probe against a resolved payload.
 * @param payload - Absolute payload locations.
 * @param options - Inherited environment and probe deadline.
 * @returns The capability. Spawn failures and timeouts degrade to
 *   `available: false` rather than throwing.
 */
export async function validateKiCadPython(
  payload: KiCadPythonPayload,
  options: { environment: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<KiCadPythonRuntime> {
  const unavailable = (failure: string): KiCadPythonRuntime => ({
    available: false,
    source: 'unavailable',
    executablePath: payload.executablePath,
    sitePackages: payload.sitePackages,
    capabilities: { ipcClient: false },
    failure,
  })
  for (const path of [payload.executablePath, payload.sitePackages]) {
    try {
      await stat(path)
    } catch (error) {
      return unavailable(`${path} is not readable (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
    }
  }
  return new Promise<KiCadPythonRuntime>((resolve) => {
    try {
      execFile(
        payload.executablePath,
        ['-B', '-c', PROBE],
        {
          env: kiCadPythonProbeEnvironment(options.environment, payload.sitePackages),
          timeout: options.timeoutMs ?? 8_000,
          windowsHide: true,
          maxBuffer: 1 << 20,
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const reason = (error as NodeJS.ErrnoException).code ?? error.message
            const detail = `${stdout}${stderr}`.trim()
            resolve(unavailable(`KiCad Python probe failed (${reason})${detail === '' ? '' : `: ${detail}`}`))
            return
          }
          let report: ProbeReport
          try {
            report = JSON.parse(stdout.trim().split(/\r?\n/u).at(-1) ?? '') as ProbeReport
          } catch {
            resolve(unavailable(`KiCad Python probe produced no JSON report: ${stdout.slice(0, 400)}`))
            return
          }
          resolve(describeProbe(payload, report))
        },
      )
    } catch (error) {
      // A file that exists but is not an executable this platform can spawn.
      resolve(unavailable(`KiCad Python probe failed (${String((error as Error)?.message ?? error)})`))
    }
  })
}

/**
 * Resolve and validate the bundled runtime in one step.
 * @param root - Primary runtime root from application resources.
 * @param environment - Inherited environment the probe may reuse.
 * @returns The capability; a payload without a manifest is `unavailable`, not
 *   an error, so older installations keep starting.
 */
export async function loadKiCadPythonRuntime(
  root: string | undefined,
  environment: NodeJS.ProcessEnv,
): Promise<KiCadPythonRuntime> {
  const empty: KiCadPythonRuntime = {
    available: false,
    source: 'unavailable',
    capabilities: { ipcClient: false },
  }
  if (root === undefined) return { ...empty, failure: 'no primary runtime directory' }
  try {
    const payload = await readKiCadPythonPayload(root)
    if (payload === undefined) {
      return { ...empty, failure: `no ${KICAD_PYTHON_MANIFEST} in ${root}` }
    }
    return await validateKiCadPython(payload, { environment })
  } catch (error) {
    return { ...empty, failure: String((error as Error)?.message ?? error) }
  }
}

/**
 * Merge the capability into a child process environment.
 *
 * An environment that already names `DSH_KICAD_PYTHON` wins: an operator or a
 * launcher that pinned its own interpreter keeps it, and Desktop reports the
 * capability as `inherited` instead of silently replacing it.
 * @param runtime - Capability from {@link loadKiCadPythonRuntime}.
 * @param base - Environment about to be handed to the DSH Host.
 * @returns `base` unchanged when nothing can be injected, else a new object.
 */
export function applyKiCadPythonRuntime(
  runtime: KiCadPythonRuntime,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const explicit = base[KICAD_PYTHON_ENV]
  if (explicit !== undefined && explicit.trim() !== '') return base
  if (!runtime.available || runtime.executablePath === undefined) return base
  return {
    ...base,
    [KICAD_PYTHON_ENV]: runtime.executablePath,
    ...(runtime.sitePackages === undefined ? {} : { [KICAD_PYTHON_SITE_ENV]: runtime.sitePackages }),
    [KICAD_PYTHON_RUNTIME_ENV]: JSON.stringify({
      available: runtime.available,
      source: runtime.source,
      executablePath: runtime.executablePath,
      ...(runtime.sitePackages === undefined ? {} : { sitePackages: runtime.sitePackages }),
      ...(runtime.pythonVersion === undefined ? {} : { version: runtime.pythonVersion }),
      ...(runtime.kicadPythonVersion === undefined ? {} : { kicadPythonVersion: runtime.kicadPythonVersion }),
      ...(runtime.apiVersion === undefined ? {} : { apiVersion: runtime.apiVersion }),
      capabilities: runtime.capabilities,
    }),
  }
}

/**
 * One-line summary for the shell log.
 * @param runtime - Capability to describe.
 * @returns Stable text naming the state and the paths that matter.
 */
export function describeKiCadPythonRuntime(runtime: KiCadPythonRuntime): string {
  if (!runtime.available) {
    return `desktop KiCad Python runtime unavailable${runtime.failure === undefined ? '' : `: ${runtime.failure}`}`
  }
  return `desktop KiCad Python runtime ready: kicad-python ${String(runtime.kicadPythonVersion)}` +
    `${runtime.apiVersion === undefined ? '' : ` (KiCad API ${runtime.apiVersion})`}` +
    ` on Python ${String(runtime.pythonVersion)} at ${String(runtime.executablePath)}`
}
