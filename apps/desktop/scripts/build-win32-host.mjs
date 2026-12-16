/**
 * Builds the Windows-only `win32_host.node` addon under native/win32-host.
 *
 * The addon is a plain Node-API (N-API 8) module: it is ABI-stable across Node
 * and Electron, so it is compiled against the host Node headers with node-gyp
 * and loaded with a plain require from the Electron main process.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') {
  console.log('build-win32-host: skipped (win32 host addon is Windows-only)')
  process.exit(0)
}

const desktopRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repositoryRoot = dirname(dirname(desktopRoot))
const addonDir = join(desktopRoot, 'native', 'win32-host')

function findNodeGyp() {
  const require = createRequire(import.meta.url)
  try {
    return require.resolve('node-gyp/bin/node-gyp.js')
  } catch {
    // pnpm keeps transitive tools under the virtual store.
  }
  const store = join(repositoryRoot, 'node_modules', '.pnpm')
  if (existsSync(store)) {
    for (const name of readdirSync(store)) {
      if (!name.startsWith('node-gyp@')) continue
      const candidate = join(store, name, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js')
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

const nodeGyp = findNodeGyp()
if (nodeGyp === undefined) {
  console.error('build-win32-host: node-gyp was not found; run `pnpm install` at the repository root')
  process.exit(1)
}

const result = spawnSync(process.execPath, [nodeGyp, 'rebuild', '--directory', addonDir], { stdio: 'inherit' })
process.exit(result.status ?? 1)