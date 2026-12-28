/**
 * Stage the native helper executables a Windows Desktop release installs.
 *
 * Runs inside the release pipeline before Electron Builder, so the staged tree is
 * already on disk when the builder copies it to `resources/native-tools`. Only the
 * Windows target has native tools; other targets skip this step by not calling it.
 *
 * HQDFM is the required built-in DFM component on Windows x64: staging fails the
 * Windows build if its pinned archive cannot be verified or extracted. A local
 * `HQDFM.zip` for offline builds may be supplied through
 * `DSH_DESKTOP_HQDFM_ARCHIVE_SOURCE`; it is held to the same SHA-256 pin.
 *
 * kicad-open-poc is the optional pinned helper that opens a KiCad project in its
 * Project Manager and then the requested editor. Without it the plugin keeps the
 * existing direct editor launch.
 */

import { desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { nativeToolsCacheRoot, stageNativeTools } from './native-tools.mjs'

/**
 * Stage native tools when the selected Desktop target is Windows x64.
 *
 * Non-Windows targets return without touching the cache or downloading anything —
 * their installers do not carry `resources/native-tools`.
 * @param target - Desktop build target (`win-x64`, `mac-arm64`, `mac-x64`).
 * @param environment - Packaging environment.
 * @param log - Progress sink.
 * @returns staged directory and manifest, or `undefined` for a non-Windows target.
 */
export async function prepareNativeToolsForTarget(
  target: string,
  environment: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = console.log,
): Promise<{ readonly directory: string; readonly manifest: unknown } | undefined> {
  if (target !== 'win-x64') {
    log(`desktop native tools: ${target} has no native tools; nothing to stage`)
    return undefined
  }
  const paths = desktopTargetBuildPaths(target)
  const { directory, manifest } = await stageNativeTools({
    buildRoot: paths.root,
    cacheRoot: nativeToolsCacheRoot(environment),
    environment,
  })
  const tools = Object.entries(manifest.tools as Record<string, { version: string }>)
    .map(([name, tool]) => `${name} ${tool.version}`)
    .join(', ')
  log(`desktop native tools: staged ${directory} (${tools})`)
  if ((manifest.tools as Record<string, unknown>).gltfpack === undefined) {
    log('desktop native tools: gltfpack omitted; the PCB preview keeps using the KiCad CLI GLB')
  }
  if ((manifest.tools as Record<string, unknown>).kicadOpenPoc === undefined) {
    log('desktop native tools: kicad-open-poc omitted; KiCad open falls back to the direct editor launch')
  }
  return { directory, manifest }
}

async function main(): Promise<void> {
  await prepareNativeToolsForTarget(resolveDesktopBuildTarget(), process.env)
}

if (import.meta.main) await main()
