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
 * - **gltfpack**, **7za**, **aria2c** and **kicad-open-poc** are pinned release
 *   inputs. They are pinned by URL and SHA-256 and cached outside the repository
 *   because a download per build is pure waste. An input is only ever used after
 *   its digest matches; anything else is either reacquired (a corrupt cache entry)
 *   or refused (a mismatched download). gltfpack and kicad-open-poc are optional —
 *   the PCB preview and KiCad's direct editor launch work without them — while 7za
 *   and aria2c are required: they are the installer's archive extractor and its
 *   downloader, and a build that silently shipped without either would leave every
 *   toolchain install with nothing to run.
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

/** Pinned kicad-open-poc release that provides the Windows one-click KiCad project launch. */
export const KICAD_OPEN_POC_VERSION = '0.2.0'
/** Executable name the pinned release publishes. */
export const KICAD_OPEN_POC_EXECUTABLE = 'kicad-open-poc.exe'
/** Pinned download; no other version or mirror is substituted. */
export const KICAD_OPEN_POC_URL = `https://github.com/Huaqiu-Electronics/kicad-open-poc/releases/download/${KICAD_OPEN_POC_VERSION}/${KICAD_OPEN_POC_EXECUTABLE}`
/** SHA-256 of {@link KICAD_OPEN_POC_URL}; an executable that does not match is never used. */
export const KICAD_OPEN_POC_SHA256 = '7931f4fd7b75f134dcb93ca413e40e94fb06d49ce6e98a770735b6647e3202cf'

/** Upstream 7-Zip release whose "extra" archive ships the console extractor. */
export const SEVENZIP_VERSION = '26.06'
/** Archive the pinned release publishes for its extra binaries. */
export const SEVENZIP_ARCHIVE = '7z2606-extra.7z'
/**
 * Pinned download; no other version or mirror is substituted.
 *
 * The "extra" archive is the only 7-Zip release asset that carries `7za.exe`
 * without an installer wrapper: the standalone console build of the extractor,
 * which needs no DLL beside it.
 */
export const SEVENZIP_URL = `https://github.com/ip7z/7zip/releases/download/${SEVENZIP_VERSION}/${SEVENZIP_ARCHIVE}`
/** SHA-256 of {@link SEVENZIP_URL}; an archive that does not match is never used. */
export const SEVENZIP_SHA256 = '396c180f12d2247c24b0b1fcd482c6fc2a2700f61211ffede1061dd971f5e104'
/** Path of the console extractor inside the 7-Zip archive. */
export const SEVENZIP_ENTRY = 'x64/7za.exe'
/** Name the executable is staged under. */
export const SEVENZIP_EXECUTABLE = '7za.exe'

/** Upstream aria2 release that ships the 64-bit Windows console downloader. */
export const ARIA2_VERSION = '1.37.0'
/** Archive the pinned release publishes for Windows (a plain ZIP, not an installer). */
export const ARIA2_ARCHIVE = `aria2-${ARIA2_VERSION}-win-64bit-build1.zip`
/** Release tag the archive lives under on GitHub. */
export const ARIA2_RELEASE = `release-${ARIA2_VERSION}`
/** Pinned download; no other version or mirror is substituted. */
export const ARIA2_URL = `https://github.com/aria2/aria2/releases/download/${ARIA2_RELEASE}/${ARIA2_ARCHIVE}`
/** SHA-256 of {@link ARIA2_URL}; an archive that does not match is never used. */
export const ARIA2_SHA256 = '67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288'
/** Path of the console downloader inside the aria2 archive. */
export const ARIA2_ENTRY = `aria2-${ARIA2_VERSION}-win-64bit-build1/aria2c.exe`
/** Name the executable is staged under. */
export const ARIA2_EXECUTABLE = 'aria2c.exe'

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
 * Cached archive path for the pinned 7-Zip release.
 * @param cacheRoot - {@link nativeToolsCacheRoot} result.
 * @returns `<cache>/native-tools/7za/v26.06/win32-x64/7z2606-extra.7z`.
 */
export function sevenZipArchivePath(cacheRoot) {
  return join(cacheRoot, 'native-tools', '7za', `v${SEVENZIP_VERSION}`,
    `${NATIVE_TOOLS_PLATFORM}-${NATIVE_TOOLS_ARCHITECTURE}`, SEVENZIP_ARCHIVE)
}

/**
 * Cached archive path for the pinned aria2 release.
 * @param cacheRoot - {@link nativeToolsCacheRoot} result.
 * @returns `<cache>/native-tools/aria2/v1.37.0/win32-x64/aria2-1.37.0-win-64bit-build1.zip`.
 */
export function aria2ArchivePath(cacheRoot) {
  return join(cacheRoot, 'native-tools', 'aria2', `v${ARIA2_VERSION}`,
    `${NATIVE_TOOLS_PLATFORM}-${NATIVE_TOOLS_ARCHITECTURE}`, ARIA2_ARCHIVE)
}

/**
 * Cached executable path for the pinned kicad-open-poc release.
 * @param cacheRoot - {@link nativeToolsCacheRoot} result.
 * @returns `<cache>/native-tools/kicad-open-poc/v0.2.0/win32-x64/kicad-open-poc.exe`.
 */
export function kicadOpenPocPath(cacheRoot) {
  return join(cacheRoot, 'native-tools', 'kicad-open-poc', `v${KICAD_OPEN_POC_VERSION}`,
    `${NATIVE_TOOLS_PLATFORM}-${NATIVE_TOOLS_ARCHITECTURE}`, KICAD_OPEN_POC_EXECUTABLE)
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
/** The pinned 7-Zip release: one URL, one digest, no substitute. */
export const SEVENZIP_PIN = Object.freeze({ url: SEVENZIP_URL, sha256: SEVENZIP_SHA256 })
/** The pinned aria2 release: one URL, one digest, no substitute. */
export const ARIA2_PIN = Object.freeze({ url: ARIA2_URL, sha256: ARIA2_SHA256 })
/** The pinned kicad-open-poc release: one URL, one digest, no substitute. */
export const KICAD_OPEN_POC_PIN = Object.freeze({ url: KICAD_OPEN_POC_URL, sha256: KICAD_OPEN_POC_SHA256 })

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
 * Place a pinned archive in the cache, downloading it only when needed.
 *
 * Order matters: a valid cache entry is reused without touching the network, a
 * cache entry that fails its digest is deleted and reacquired (a truncated
 * download from an earlier interrupted run), and a freshly downloaded archive is
 * verified *before* it is visible under the cache name, so a concurrent build
 * never sees bytes that were not checked.
 * @param options - Cache inputs.
 * @param options.path - Cache entry to produce.
 * @param options.label - Tool name for messages.
 * @param options.download - Fetch-and-write implementation.
 * @param options.warn - Warning sink for an unavailable optional tool.
 * @param options.pin - URL and digest to acquire.
 * @returns the verified archive path, or `undefined` when it could not be acquired.
 */
export async function ensurePinnedArchive({ path, label, download = downloadArchive, warn, pin }) {
  const target = path
  if (isPinnedArchive(target, pin.sha256)) return target
  if (existsSync(target)) {
    warn(`native tools: cached ${label} archive failed SHA-256 verification, reacquiring ${target}`)
    rmSync(target, { force: true })
  }
  mkdirSync(join(target, '..'), { recursive: true })
  const temporary = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`
  try {
    await download(pin.url, temporary)
    const digest = fileDigest(temporary)
    if (digest !== pin.sha256) {
      throw new Error(`downloaded ${label} archive has SHA-256 ${digest}, expected the pinned ${pin.sha256}`)
    }
    // Rename last: a concurrent build either sees the old state or the verified archive,
    // never a name that points at bytes nothing has checked.
    renameSync(temporary, target)
    return target
  } catch (error) {
    rmSync(temporary, { force: true })
    warn(`native tools: ${label} is unavailable (${error instanceof Error ? error.message : String(error)}); `
      + 'packaging continues without it')
    return undefined
  }
}

/**
 * Acquire the pinned gltfpack archive.
 * @param options - Cache inputs, as {@link ensurePinnedArchive}.
 * @returns the verified archive path, or `undefined` when unavailable.
 */
export async function ensureGltfpackArchive(options) {
  return ensurePinnedArchive({
    ...options,
    path: gltfpackArchivePath(options.cacheRoot),
    label: 'gltfpack',
    pin: options.pin ?? GLTFPACK_PIN,
  })
}

/**
 * Acquire the pinned 7-Zip archive.
 * @param options - Cache inputs, as {@link ensurePinnedArchive}.
 * @returns the verified archive path, or `undefined` when unavailable.
 */
export async function ensureSevenZipArchive(options) {
  return ensurePinnedArchive({
    ...options,
    path: sevenZipArchivePath(options.cacheRoot),
    label: '7za',
    pin: options.pin ?? SEVENZIP_PIN,
  })
}

/**
 * Acquire the pinned aria2 archive.
 * @param options - Cache inputs, as {@link ensurePinnedArchive}.
 * @returns the verified archive path, or `undefined` when unavailable.
 */
export async function ensureAria2Archive(options) {
  return ensurePinnedArchive({
    ...options,
    path: aria2ArchivePath(options.cacheRoot),
    label: 'aria2',
    pin: options.pin ?? ARIA2_PIN,
  })
}

/**
 * Acquire the pinned kicad-open-poc executable.
 * @param options - Cache inputs, as {@link ensurePinnedArchive}.
 * @returns the verified executable path, or `undefined` when unavailable.
 */
export async function ensureKicadOpenPoc(options) {
  return ensurePinnedArchive({
    ...options,
    path: kicadOpenPocPath(options.cacheRoot),
    label: 'kicad-open-poc',
    download: options.download ?? downloadKicadOpenPoc,
    pin: options.pin ?? KICAD_OPEN_POC_PIN,
  })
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
 * Acquire kicad-open-poc from its pinned URL, or seed it from a verified local build.
 *
 * `DSH_DESKTOP_KICAD_OPEN_POC_SOURCE` names a local `kicad-open-poc.exe` for
 * builds that cannot reach GitHub; the file still has to match the pinned digest,
 * so a local build is accepted only when it is byte-identical to the release.
 * @param url - Pinned URL.
 * @param destination - Temporary file the caller verifies before renaming.
 */
export async function downloadKicadOpenPoc(url, destination) {
  const localSource = process.env.DSH_DESKTOP_KICAD_OPEN_POC_SOURCE
  if (localSource !== undefined && localSource.trim() !== '') {
    const source = localSource.trim()
    if (!isAbsolute(source)) {
      throw new Error('DSH_DESKTOP_KICAD_OPEN_POC_SOURCE must be an absolute path')
    }
    copyFileSync(source, destination)
    return
  }
  await downloadArchive(url, destination)
}

/**
 * Stage the verified kicad-open-poc executable.
 * @param options - Staging inputs.
 * @param options.executable - Verified cached executable.
 * @param options.destination - Staged native-tools directory.
 * @param options.sha256 - Expected digest; overridable by tests.
 * @returns `true` when the executable was verified and staged.
 */
export function stageKicadOpenPoc({ executable, destination, sha256 = KICAD_OPEN_POC_SHA256 }) {
  if (!existsSync(executable) || fileDigest(executable) !== sha256) return false
  const target = join(destination, KICAD_OPEN_POC_EXECUTABLE)
  copyFileSync(executable, target)
  return isStagedExecutable(target) && fileDigest(target) === sha256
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
 * Extract `7za.exe` out of the pinned 7-Zip "extra" archive.
 *
 * The archive is a `.7z`, so the ZIP reader gltfpack uses cannot open it, and the
 * executable it contains is the very extractor that would otherwise unpack it —
 * a chicken-and-egg the build cannot resolve by asking the machine. A WebAssembly
 * build of 7-Zip (`7z-wasm`, a dev dependency) is the extractor instead: no
 * system 7-Zip installation, no subprocess, and the same pinned bytes as any
 * other build step.
 * @param options - Extraction inputs.
 * @param options.archive - Verified archive.
 * @param options.destination - Staged native-tools directory.
 * @param options.extract - Archive extractor; injected by tests.
 * @returns `true` when a usable executable was staged, `false` when the archive had none.
 */
export async function stageSevenZip({ archive, destination, extract = extractSevenZipArchive }) {
  const staging = join(destination, `.unpack-7za-${String(process.pid)}-${String(Date.now())}`)
  mkdirSync(staging, { recursive: true })
  try {
    await extract(archive, staging)
    const found = join(staging, ...SEVENZIP_ENTRY.split('/'))
    if (!isStagedExecutable(found)) return false
    copyFileSync(found, join(destination, SEVENZIP_EXECUTABLE))
    return isStagedExecutable(join(destination, SEVENZIP_EXECUTABLE))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/**
 * Read one entry out of a `.7z` archive through the WebAssembly 7-Zip build.
 *
 * `callMain` extracts into the module's in-memory filesystem; the entry is then
 * written to the destination. The whole archive is 1.7 MB, so reading it into
 * memory is cheaper than streaming it out of the virtual filesystem.
 * @param archive - Verified `.7z` archive.
 * @param directory - Destination directory the entry is written into.
 */
async function extractSevenZipArchive(archive, directory) {
  const { default: SevenZip } = await import('7z-wasm')
  const module = await SevenZip({ print: () => {} })
  module.FS.writeFile('/archive.7z', readFileSync(archive))
  mkdirSync('/out', { recursive: true })
  // Extracting everything and picking the entry afterwards avoids 7-Zip's
  // backslash-separated wildcard matching, which does not accept the `/` form.
  const exit = module.callMain(['x', '/archive.7z', '-o/out', '-y', '-bso0', '-bsp0'])
  if (exit !== 0) throw new Error(`7z-wasm exited ${String(exit)} while unpacking ${archive}`)
  const bytes = module.FS.readFile(`/out/${SEVENZIP_ENTRY}`)
  const target = join(directory, ...SEVENZIP_ENTRY.split('/'))
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, bytes)
}

/**
 * Extract `aria2c.exe` out of the pinned aria2 ZIP.
 *
 * The release publishes one plain ZIP per platform, holding the console
 * downloader beside its README, changelog and licences; only the executable is
 * staged, because nothing else is started or shipped.
 * @param options - Extraction inputs.
 * @param options.archive - Verified archive.
 * @param options.destination - Staged native-tools directory.
 * @param options.extract - Archive extractor; injected by tests.
 * @returns `true` when a usable executable was staged, `false` when the archive had none.
 */
export async function stageAria2({ archive, destination, extract = extractArchive }) {
  const staging = join(destination, `.unpack-aria2-${String(process.pid)}-${String(Date.now())}`)
  mkdirSync(staging, { recursive: true })
  try {
    await extract(archive, staging)
    const found = join(staging, ...ARIA2_ENTRY.split('/'))
    if (!isStagedExecutable(found)) return false
    copyFileSync(found, join(destination, ARIA2_EXECUTABLE))
    return isStagedExecutable(join(destination, ARIA2_EXECUTABLE))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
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
 * Failure policy follows ownership: Xiaoqiu, 7za and aria2 are required, so a
 * failed build or acquisition throws and blocks packaging; gltfpack and
 * kicad-open-poc are optional, so a failed acquisition only warns and is omitted
 * from both the directory and the manifest. A stale executable can never survive,
 * because the staging directory is recreated from nothing.
 * @param options - Staging inputs.
 * @param options.buildRoot - Target build directory.
 * @param options.xiaoqiuSource - `packages/dsh-xiaoqiu` checkout.
 * @param options.cacheRoot - Native-tool cache root.
 * @param options.warn - Warning sink.
 * @param options.stageXiaoqiu - Xiaoqiu stager; injected by tests.
 * @param options.ensureArchive - gltfpack archive acquirer; injected by tests.
 * @param options.stageGltfpack - gltfpack stager; injected by tests.
 * @param options.ensureSevenZip - 7za archive acquirer; injected by tests.
 * @param options.stageSevenZip - 7za stager; injected by tests.
 * @param options.ensureAria2 - aria2 archive acquirer; injected by tests.
 * @param options.stageAria2 - aria2 stager; injected by tests.
 * @param options.ensureKicadOpenPoc - kicad-open-poc acquirer; injected by tests.
 * @param options.stageKicadOpenPoc - kicad-open-poc stager; injected by tests.
 * @returns the staged directory and manifest.
 */
export async function stageNativeTools({
  buildRoot, xiaoqiuSource, cacheRoot, warn = message => { console.warn(message) },
  stageXiaoqiu: stageXiaoqiuImpl = stageXiaoqiu,
  ensureArchive = ensureGltfpackArchive,
  stageGltfpack: stageGltfpackImpl = stageGltfpack,
  ensureSevenZip = ensureSevenZipArchive,
  stageSevenZip: stageSevenZipImpl = stageSevenZip,
  ensureAria2 = ensureAria2Archive,
  stageAria2: stageAria2Impl = stageAria2,
  ensureKicadOpenPoc: ensureKicadOpenPocImpl = ensureKicadOpenPoc,
  stageKicadOpenPoc: stageKicadOpenPocImpl = stageKicadOpenPoc,
}) {
  const directory = resetDirectory(nativeToolsTargetDirectory(buildRoot))
  const xiaoqiu = stageXiaoqiuImpl({ sourceDirectory: xiaoqiuSource, destination: directory })
  const tools = {
    xiaoqiu: { available: true, executable: xiaoqiu.executable, version: xiaoqiu.version },
  }
  const sevenZipArchive = await ensureSevenZip({ cacheRoot, warn })
  if (sevenZipArchive === undefined) {
    throw new Error('native tools: the pinned 7-Zip archive could not be acquired, so 7za.exe cannot be staged. '
      + 'Seed the cache with a copy of 7z2606-extra.7z, or point DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR at one that has it.')
  }
  if (!await stageSevenZipImpl({ archive: sevenZipArchive, destination: directory })) {
    throw new Error('native tools: the 7-Zip archive contained no usable x64/7za.exe')
  }
  tools['7za'] = {
    available: true,
    executable: SEVENZIP_EXECUTABLE,
    version: SEVENZIP_VERSION,
    source: SEVENZIP_URL,
    sha256: SEVENZIP_SHA256,
  }
  const aria2Archive = await ensureAria2({ cacheRoot, warn })
  if (aria2Archive === undefined) {
    throw new Error('native tools: the pinned aria2 archive could not be acquired, so aria2c.exe cannot be staged. '
      + `Seed the cache with a copy of ${ARIA2_ARCHIVE} at ${aria2ArchivePath(cacheRoot)}, `
      + 'or point DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR at a cache that has it.')
  }
  if (!await stageAria2Impl({ archive: aria2Archive, destination: directory })) {
    throw new Error(`native tools: the aria2 archive contained no usable ${ARIA2_ENTRY}`)
  }
  tools.aria2 = {
    available: true,
    executable: ARIA2_EXECUTABLE,
    version: ARIA2_VERSION,
    source: ARIA2_URL,
    sha256: ARIA2_SHA256,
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
  const kicadOpenPoc = await ensureKicadOpenPocImpl({ cacheRoot, warn })
  if (kicadOpenPoc !== undefined) {
    const staged = await stageKicadOpenPocImpl({ executable: kicadOpenPoc, destination: directory })
    if (staged) {
      tools.kicadOpenPoc = {
        available: true,
        executable: KICAD_OPEN_POC_EXECUTABLE,
        version: KICAD_OPEN_POC_VERSION,
        source: KICAD_OPEN_POC_URL,
        sha256: KICAD_OPEN_POC_SHA256,
      }
    } else {
      warn('native tools: kicad-open-poc is unusable; packaging continues without it')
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
  const sevenZip = manifest.tools['7za']
  const stagedSevenZip = join(directory, SEVENZIP_EXECUTABLE)
  if (sevenZip === undefined) {
    if (existsSync(stagedSevenZip)) {
      throw new Error(`native tools: ${SEVENZIP_EXECUTABLE} is staged but not in the manifest`)
    }
    throw new Error(`native tools: staged ${SEVENZIP_EXECUTABLE} is missing from ${directory}`)
  } else if (!isStagedExecutable(stagedSevenZip)) {
    throw new Error(`native tools: the manifest advertises 7za but ${SEVENZIP_EXECUTABLE} is unusable`)
  }
  const aria2 = manifest.tools.aria2
  const stagedAria2 = join(directory, ARIA2_EXECUTABLE)
  if (aria2 === undefined) {
    if (existsSync(stagedAria2)) {
      throw new Error(`native tools: ${ARIA2_EXECUTABLE} is staged but not in the manifest`)
    }
    throw new Error(`native tools: staged ${ARIA2_EXECUTABLE} is missing from ${directory}`)
  } else if (!isStagedExecutable(stagedAria2)) {
    throw new Error(`native tools: the manifest advertises aria2 but ${ARIA2_EXECUTABLE} is unusable`)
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
  const kicadOpenPoc = manifest.tools.kicadOpenPoc
  const stagedKicadOpenPoc = join(directory, KICAD_OPEN_POC_EXECUTABLE)
  if (kicadOpenPoc === undefined) {
    if (existsSync(stagedKicadOpenPoc)) {
      throw new Error(`native tools: ${KICAD_OPEN_POC_EXECUTABLE} is staged but not in the manifest`)
    }
  } else if (!isStagedExecutable(stagedKicadOpenPoc)) {
    throw new Error('native tools: the manifest advertises kicadOpenPoc but its executable is unusable')
  }
  if (!existsSync(join(directory, NATIVE_TOOLS_MANIFEST))) {
    throw new Error(`native tools: ${NATIVE_TOOLS_MANIFEST} was not written to ${directory}`)
  }
}
