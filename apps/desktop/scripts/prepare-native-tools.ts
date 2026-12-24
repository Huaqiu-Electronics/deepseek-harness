/**
 * Stage the native helper executables a Windows Desktop release installs.
 *
 * Runs inside the release pipeline before Electron Builder, so the staged tree is
 * already on disk when the builder copies it to `resources/native-tools`. Only the
 * Windows target has native tools; other targets skip this step by not calling it.
 *
 * Xiaoqiu is compiled from the plugin repository's checkout — this repository does
 * not own that source and must not keep a second copy of it. `DSH_DESKTOP_XIAOQIU_SOURCE`
 * names the checkout; without it, the workspace layout (`../dsh-pcb-eda/packages/dsh-xiaoqiu`)
 * is used when it is present, and a missing checkout fails the build instead of
 * shipping a desktop without its companion window.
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

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { nativeToolsCacheRoot, stageNativeTools } from './native-tools.mjs'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')

/**
 * Locate the Xiaoqiu package checkout this build compiles.
 * @param environment - Packaging environment.
 * @returns absolute package directory.
 * @throws when no checkout has the package's build script.
 */
export function resolveXiaoqiuSource(environment: NodeJS.ProcessEnv): string {
  const configured = environment.DSH_DESKTOP_XIAOQIU_SOURCE
  if (configured !== undefined && configured.trim() !== '') {
    const directory = resolve(configured)
    if (!existsSync(join(directory, 'build.mjs'))) {
      throw new Error(`desktop native tools: DSH_DESKTOP_XIAOQIU_SOURCE has no build.mjs: ${directory}`)
    }
    return directory
  }
  const sibling = join(REPOSITORY_ROOT, '..', 'dsh-pcb-eda', 'packages', 'dsh-xiaoqiu')
  if (existsSync(join(sibling, 'build.mjs'))) return sibling
  throw new Error('desktop native tools: no Xiaoqiu checkout found. '
    + `Set DSH_DESKTOP_XIAOQIU_SOURCE to packages/dsh-xiaoqiu (looked in ${sibling}).`)
}

/**
 * Stage native tools when the selected Desktop target is Windows x64.
 *
 * Non-Windows targets return without resolving Xiaoqiu, touching the cache, or
 * downloading anything — their installers do not carry `resources/native-tools`.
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
    xiaoqiuSource: resolveXiaoqiuSource(environment),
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
