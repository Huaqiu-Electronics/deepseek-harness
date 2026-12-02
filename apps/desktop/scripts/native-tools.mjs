/**
 * Stage the native helper executables a Windows Desktop installation owns.
 *
 * These are not Node packages: they are PE files a plugin starts, so they cannot
 * travel inside `app.asar` (CreateProcess cannot enter an archive) and they must
 * not be downloaded or extracted while the application runs. Packaging collects
 * them once, into a directory Electron Builder copies to `resources/native-tools`
 * and the Host reads from disk.
 *
 * Two kinds of input, two rules:
 *
 * - **Xiaoqiu** is compiled from the plugin repository's own C# source. This
 *   module never compiles it; it runs the package's existing `build.mjs`, so the
 *   assembly version keeps following the package version and there is one
 *   compiler invocation, not two.
 * - **gltfpack** is an upstream release archive. It is optional, pinned by URL
 *   and SHA-256, and cached outside the repository because a 1.4 MB download per
 *   build is pure waste. An archive is only ever used after its digest matches;
 *   anything else is either reacquired (a corrupt cache entry) or refused (a
 *   mismatched download), and refusing leaves the tool out of the package instead
 *   of failing the release, because the PCB preview pipeline works without it.
 *
 * @module desktop/native-tools
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Platform segment of the packaged native-tools directory. */
export const NATIVE_TOOLS_PLATFORM = 'win32'
/** Architecture segment of the packaged native-tools directory. */
export const NATIVE_TOOLS_ARCHITECTURE = 'x64'
/** Upstream meshoptimizer release that ships the pinned gltfpack build. */
export const GLTFPACK_VERSION = '1.3'
/** Archive the pinned release publishes for Windows. */
export const GLTFPACK_ARCHIVE = 'gltfpack-windows.zip'
/** Pinned download; no other version or mirror is substituted. */
export const GLTFPACK_URL = `https://github.com/zeux/meshoptimizer/releases/download/v${GLTFPACK_VERSION}/${GLTFPACK_ARCHIVE}`
/** SHA-256 of {@link GLTFPACK_URL}; an archive that does not match is never used. */
export const GLTFPACK_SHA256 = 'f6e9c09d66af23da3da71b86f0652d2413e81c734e0aecd1cd3d0e6e6e8645c0'
/** Manifest file name inside the packaged directory. */
export const NATIVE_TOOLS_MANIFEST = 'manifest.json'

/**
 * Directory holding the staged per-platform native-tool trees.
 * @param buildRoot - Target build directory (`desktopTargetBuildPaths().root`).
 * @returns the directory Electron Builder copies to `resources/native-tools`.
 */
export function nativeToolsDirectory(buildRoot) {
  return join(buildRoot, 'native-tools')
}

/**
 * Directory one staged platform tree lives in.
 * @param buildRoot - Target build directory.
 * @returns `<root>/native-tools/win32-x64`, whose name the runtime derives.
 */
export function nativeToolsTargetDirectory(buildRoot) {
  return join(nativeToolsDirectory(buildRoot), `${NATIVE_TOOLS_PLATFORM}-${NATIVE_TOOLS_ARCHITECTURE}`)
}

/**
 * Persistent cache root for native-tool archives.
 *
 * `DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR` overrides it; otherwise the archive lives
 * under the user's local cache, never inside the repository (a `git clean` must
 * not cost another download, and a checkout must not grow by build inputs).
 * @param environment - Packaging environment.
 * @param home - Home directory used when no platform cache variable exists.
 * @returns absolute cache root.
 * @throws when the override is not an absolute directory.
 */
export function nativeToolsCacheRoot(environment = process.env, home = homedir()) {
  const override = environment.DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR
  if (override !== undefined && override !== '') {
    if (!isAbsolute(override) || override.includes('\0')) {
      throw new Error('native tools: DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR must be an absolute directory')
    }
    return override
  }
  const platformCache = environment.LOCALAPPDATA ?? environment.XDG_CACHE_HOME ?? join(home, '.cache')
  return join(platformCache, 'huaqiu-dsh-desktop', 'build-cache')
}

/**
 * Cached archive path for one pinned release and target.
 * @param cacheRoot - {@link nativeToolsCacheRoot} result.
 * @returns `<cache>/native-tools/gltfpack/v1.3/win32-x64/gltfpack-windows.zip`.
 */
export function gltfpackArchivePath(cacheRoot) {
  return join(cacheRoot, 'native-tools', 'gltfpack', `v${GLTFPACK_VERSION}`,
    `${NATIVE_TOOLS_PLATFORM}-${NATIVE_TOOLS_ARCHITECTURE}`, GLTFPACK_ARCHIVE)
}

/**
 * SHA-256 of a file, lowercase hex.
 * @param path - File to digest.
 * @returns the digest.
 */
export function fileDigest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** The pinned upstream release: one URL, one digest, no substitute. */
export const GLTFPACK_PIN = Object.freeze({ url: GLTFPACK_URL, sha256: GLTFPACK_SHA256 })

/**
 * Whether a file is the archive one pin describes.
 * @param path - Candidate archive.
 * @param sha256 - Expected digest, defaulting to the pinned release.
 * @returns `true` only when the file exists and its digest matches.
 */
export function isPinnedArchive(path, sha256 = GLTFPACK_SHA256) {
  return existsSync(path) && fileDigest(path) === sha256
}

/**
 * Recreate a staging directory so nothing from an earlier build survives.
 * @param directory - Directory to empty.
 * @returns the same directory, now empty.
 */
export function resetDirectory(directory) {
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  return directory
}

/**
 * Whether a staged executable is a plausible PE image.
 *
 * Size alone would accept a truncated copy and an `MZ` header alone would accept
 * an empty stub, so both are checked; a mismatch is a packaging fault.
 * @param path - Candidate executable.
 * @returns `true` when it is a non-trivial `MZ` file.
 */
export function isStagedExecutable(path) {
  if (!existsSync(path)) return false
  const info = statSync(path)
  if (!info.isFile() || info.size < 4096) return false
  const header = Buffer.alloc(2)
  const descriptor = openSync(path, 'r')
  try {
    readSync(descriptor, header, 0, header.length, 0)
  } finally {
    closeSync(descriptor)
  }
  return header.toString('ascii') === 'MZ'
}

/**
 * Read a package version for the manifest.
 * @param packageFile - `package.json` path.
 * @returns the declared version.
 */
export function packageVersion(packageFile) {
  const manifest = JSON.parse(readFileSync(packageFile, 'utf8'))
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error(`native tools: ${packageFile} declares no version`)
  }
  return manifest.version
}

/**
 * Compile Xiaoqiu with the plugin's own build and stage the executable.
 *
 * The build script owns the compiler invocation, the resource embedding and the
 * package-version-to-assembly-version rewrite; re-implementing any of that here
 * would create a second source of truth for a file this repository does not own.
 * @param options - Staging inputs.
 * @param options.sourceDirectory - `packages/dsh-xiaoqiu` checkout.
 * @param options.destination - Staged native-tools directory.
 * @param options.run - Command runner; injected by tests.
 * @returns the staged executable name and version.
 * @throws when the source has no build script, the build fails, or it produced no executable.
 */
export function stageXiaoqiu({ sourceDirectory, destination, run = runBuild }) {
  const build = join(sourceDirectory, 'build.mjs')
  if (!existsSync(build)) {
    throw new Error(`native tools: no Xiaoqiu build at ${build}. `
      + 'Set DSH_DESKTOP_XIAOQIU_SOURCE to the dsh-pcb-eda checkout that owns packages/dsh-xiaoqiu.')
  }
  run(sourceDirectory)
  const built = join(sourceDirectory, 'lib', 'Xiaoqiu.exe')
  if (!isStagedExecutable(built)) {
    throw new Error(`native tools: Xiaoqiu build produced no usable executable at ${built}`)
  }
  copyFileSync(built, join(destination, 'Xiaoqiu.exe'))
  return { executable: 'Xiaoqiu.exe', version: packageVersion(join(sourceDirectory, 'package.json')) }
}

/**
 * Run the plugin's build script in its own package directory.
 * @param directory - Package directory.
 */
function runBuild(directory) {
  execFileSync(process.execPath, ['build.mjs'], { cwd: directory, stdio: 'inherit' })
}

/**
 * Place the pinned archive in the cache, downloading it only when needed.
 *
 * Order matters: a valid cache entry is reused without touching the network, a
 * cache entry that fails its digest is deleted and reacquired (a truncated
 * download from an earlier interrupted run), and a freshly downloaded archive is
 * verified *before* it is visible under the cache name, so a concurrent build
 * never sees bytes that were not checked.
 * @param options - Cache inputs.
 * @param options.cacheRoot - {@link nativeToolsCacheRoot} result.
 * @param options.download - Fetch-and-write implementation.
 * @param options.warn - Warning sink for an unavailable optional tool.
 * @param options.pin - URL and digest to acquire; packaging always passes {@link GLTFPACK_PIN},
 *   tests pass a stand-in so a cache hit can be produced from local bytes.
 * @returns the verified archive path, or `undefined` when it could not be acquired.
 */
export async function ensureGltfpackArchive({ cacheRoot, download = downloadArchive, warn, pin = GLTFPACK_PIN }) {
  const target = gltfpackArchivePath(cacheRoot)
  if (isPinnedArchive(target, pin.sha256)) return target
  if (existsSync(target)) {
    warn(`native tools: cached gltfpack archive failed SHA-256 verification, reacquiring ${target}`)
    rmSync(target, { force: true })
  }
  mkdirSync(join(target, '..'), { recursive: true })
  const temporary = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`
  try {
    await download(pin.url, temporary)
    const digest = fileDigest(temporary)
    if (digest !== pin.sha256) {
      throw new Error(`downloaded gltfpack archive has SHA-256 ${digest}, expected the pinned ${pin.sha256}`)
    }
    // Rename last: a concurrent build either sees the old state or the verified archive,
    // never a name that points at bytes nothing has checked.
    renameSync(temporary, target)
    return target
  } catch (error) {
    rmSync(temporary, { force: true })
    warn(`native tools: gltfpack is unavailable (${error instanceof Error ? error.message : String(error)}); `
      + 'packaging continues without it')
    return undefined
  }
}

/**
 * Download one archive to a path.
 * @param url - Pinned URL.
 * @param destination - Temporary file the caller verifies before renaming.
 */
async function downloadArchive(url, destination) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`${String(response.status)} ${response.statusText} from ${url}`)
  writeFileSync(destination, Buffer.from(await response.arrayBuffer()))
}

/**
 * Extract `gltfpack.exe` and validate it.
 * @param options - Extraction inputs.
 * @param options.archive - Verified archive.
 * @param options.destination - Staged native-tools directory.
 * @param options.extract - Archive extractor; injected by tests.
 * @returns `true` when a usable executable was staged, `false` when the archive had none.
 */
export async function stageGltfpack({ archive, destination, extract = extractArchive }) {
  const staging = join(destination, `.unpack-${String(process.pid)}-${String(Date.now())}`)
  mkdirSync(staging, { recursive: true })
  try {
    await extract(archive, staging)
    const candidates = [join(staging, 'gltfpack.exe'), join(staging, 'bin', 'gltfpack.exe')]
    const found = candidates.find(candidate => isStagedExecutable(candidate))
    if (found === undefined) return false
    copyFileSync(found, join(destination, 'gltfpack.exe'))
    return isStagedExecutable(join(destination, 'gltfpack.exe'))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/**
 * Extract an archive directory.
 * @param archive - Archive path.
 * @param directory - Destination directory.
 */
async function extractArchive(archive, directory) {
  const { default: extract } = await import('extract-zip')
  await extract(archive, { dir: directory })
}

/**
 * Write the manifest that tells the runtime what was staged.
 * @param directory - Staged native-tools directory.
 * @param manifest - Manifest to write.
 * @returns the manifest path.
 */
export function writeManifest(directory, manifest) {
  const path = join(directory, NATIVE_TOOLS_MANIFEST)
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
  return path
}

/**
 * Stage every native tool for the Windows distribution.
 *
 * Failure policy follows ownership: Xiaoqiu is required, so a failed build throws
 * and blocks packaging; gltfpack is optional, so a failed acquisition only warns
 * and is omitted from both the directory and the manifest. A stale `gltfpack.exe`
 * can never survive, because the staging directory is recreated from nothing.
 * @param options - Staging inputs.
 * @param options.buildRoot - Target build directory.
 * @param options.xiaoqiuSource - `packages/dsh-xiaoqiu` checkout.
 * @param options.cacheRoot - Native-tool cache root.
 * @param options.warn - Warning sink.
 * @param options.stageXiaoqiu - Xiaoqiu stager; injected by tests.
 * @param options.ensureArchive - Archive acquirer; injected by tests.
 * @param options.stageGltfpack - gltfpack stager; injected by tests.
 * @returns the staged directory and manifest.
 */
export async function stageNativeTools({
  buildRoot, xiaoqiuSource, cacheRoot, warn = message => { console.warn(message) },
  stageXiaoqiu: stageXiaoqiuImpl = stageXiaoqiu,
  ensureArchive = ensureGltfpackArchive,
  stageGltfpack: stageGltfpackImpl = stageGltfpack,
}) {
  const directory = resetDirectory(nativeToolsTargetDirectory(buildRoot))
  const xiaoqiu = stageXiaoqiuImpl({ sourceDirectory: xiaoqiuSource, destination: directory })
  const tools = {
    xiaoqiu: { available: true, executable: xiaoqiu.executable, version: xiaoqiu.version },
  }
  const archive = await ensureArchive({ cacheRoot, warn })
  if (archive !== undefined) {
    const staged = await stageGltfpackImpl({ archive, destination: directory })
    if (staged) {
      tools.gltfpack = {
        available: true,
        executable: 'gltfpack.exe',
        version: GLTFPACK_VERSION,
        source: GLTFPACK_URL,
        sha256: GLTFPACK_SHA256,
      }
    } else {
      warn('native tools: the gltfpack archive contained no usable executable; packaging continues without it')
    }
  }
  const manifest = {
    platform: NATIVE_TOOLS_PLATFORM,
    architecture: NATIVE_TOOLS_ARCHITECTURE,
    tools,
  }
  writeManifest(directory, manifest)
  validateStagedNativeTools(directory, manifest)
  return { directory, manifest }
}

/**
 * Assert the staged directory matches its manifest.
 * @param directory - Staged native-tools directory.
 * @param manifest - Manifest describing it.
 * @throws when a required tool is missing, an advertised tool is unusable, or an
 * unadvertised executable is present.
 */
export function validateStagedNativeTools(directory, manifest) {
  const xiaoqiu = manifest.tools.xiaoqiu
  if (xiaoqiu === undefined || !isStagedExecutable(join(directory, xiaoqiu.executable))) {
    throw new Error(`native tools: staged ${String(xiaoqiu?.executable ?? 'Xiaoqiu.exe')} is missing or unusable in ${directory}`)
  }
  const gltfpack = manifest.tools.gltfpack
  const stagedGltfpack = join(directory, 'gltfpack.exe')
  if (gltfpack === undefined) {
    if (existsSync(stagedGltfpack)) {
      throw new Error('native tools: gltfpack.exe is staged but not in the manifest')
    }
  } else if (!isStagedExecutable(stagedGltfpack)) {
    throw new Error('native tools: the manifest advertises gltfpack but its executable is unusable')
  }
  if (!existsSync(join(directory, NATIVE_TOOLS_MANIFEST))) {
    throw new Error(`native tools: ${NATIVE_TOOLS_MANIFEST} was not written to ${directory}`)
  }
}
