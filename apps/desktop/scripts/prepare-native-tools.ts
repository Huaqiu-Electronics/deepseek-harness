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
function resolveXiaoqiuSource(environment: NodeJS.ProcessEnv): string {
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

async function main() {
  const target = resolveDesktopBuildTarget()
  if (target !== 'win-x64') {
    console.log(`desktop native tools: ${target} has no native tools; nothing to stage`)
    return
  }
  const paths = desktopTargetBuildPaths(target)
  const { directory, manifest } = await stageNativeTools({
    buildRoot: paths.root,
    xiaoqiuSource: resolveXiaoqiuSource(process.env),
    cacheRoot: nativeToolsCacheRoot(process.env),
  })
  const tools = Object.entries(manifest.tools as Record<string, { version: string }>)
    .map(([name, tool]) => `${name} ${tool.version}`)
    .join(', ')
  console.log(`desktop native tools: staged ${directory} (${tools})`)
  if ((manifest.tools as Record<string, unknown>).gltfpack === undefined) {
    console.log('desktop native tools: gltfpack omitted; the PCB preview keeps using the KiCad CLI GLB')
  }
}

await main()
