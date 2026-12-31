/**
 * Main-process HQDFM resolution from the staged native-tools manifest.
 *
 * The Electron main process cannot use the Host child's Cordis registry; these
 * cases pin the resolver it uses directly against `resources/native-tools`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostNativeToolsResources, resolveBundledHqdfm } from '../src/native-tools-resolver.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(manifest: unknown, withHqdfm = true): string {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'main-hqdfm-res-'))
  roots.push(resourcesPath)
  const directory = join(resourcesPath, 'native-tools', 'win32-x64')
  mkdirSync(directory, { recursive: true })
  if (withHqdfm) {
    mkdirSync(join(directory, 'hqdfm', 'platforms'), { recursive: true })
    writeFileSync(join(directory, 'hqdfm', 'HQDFM-Lite.exe'), Buffer.alloc(8192, 77))
    writeFileSync(join(directory, 'hqdfm', 'Qt5Core.dll'), Buffer.alloc(8192, 77))
    writeFileSync(join(directory, 'hqdfm', 'platforms', 'qwindows.dll'), Buffer.alloc(8192, 77))
  }
  if (manifest !== undefined) writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  return resourcesPath
}

const manifest = {
  platform: 'win32',
  architecture: 'x64',
  tools: {
    hqdfm: { available: true, executable: 'HQDFM-Lite.exe', directory: 'hqdfm', version: '0.0.1' },
  },
}

describe('resolveBundledHqdfm (Electron main process)', () => {
  it('resolves executable and working directory from a packaged manifest', () => {
    const resourcesPath = fixture(manifest)
    const result = resolveBundledHqdfm({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(result.executablePath).toBe(join(resourcesPath, 'native-tools', 'win32-x64', 'hqdfm', 'HQDFM-Lite.exe'))
    expect(result.workingDirectory).toBe(join(resourcesPath, 'native-tools', 'win32-x64', 'hqdfm'))
    expect(result.version).toBe('0.0.1')
  })

  it('supports DSH_DESKTOP_RESOURCES_DIR and the development staging tree', () => {
    const resourcesPath = fixture(manifest)
    expect(resolveBundledHqdfm({
      platform: 'win32',
      architecture: 'x64',
      environment: { DSH_DESKTOP_RESOURCES_DIR: resourcesPath },
    }).version).toBe('0.0.1')

    const appPath = mkdtempSync(join(tmpdir(), 'main-hqdfm-app-'))
    roots.push(appPath)
    const directory = join(appPath, '.desktop-build', 'targets', 'win-x64', 'native-tools', 'win32-x64')
    mkdirSync(join(directory, 'hqdfm'), { recursive: true })
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
    writeFileSync(join(directory, 'hqdfm', 'HQDFM-Lite.exe'), Buffer.alloc(8192, 77))
    const dev = resolveBundledHqdfm({
      appPath,
      isPackaged: false,
      resourcesPath: join(appPath, 'missing-resources'),
      platform: 'win32',
      architecture: 'x64',
      environment: {},
    })
    expect(dev.workingDirectory).toBe(join(directory, 'hqdfm'))
  })

  it('refuses non-Windows x64 platforms, missing manifest/executable/directory and traversal', () => {
    const resourcesPath = fixture(manifest)
    expect(() => resolveBundledHqdfm({ resourcesPath, platform: 'darwin', architecture: 'x64' })).toThrow(/Windows x64/u)
    expect(() => resolveBundledHqdfm({ resourcesPath, platform: 'win32', architecture: 'arm64' })).toThrow(/Windows x64/u)

    const noManifest = fixture(undefined)
    expect(() => resolveBundledHqdfm({ resourcesPath: noManifest, platform: 'win32', architecture: 'x64', environment: {} }))
      .toThrow(/manifest not found/u)

    const noAppDir = fixture(manifest, false)
    expect(() => resolveBundledHqdfm({ resourcesPath: noAppDir, platform: 'win32', architecture: 'x64', environment: {} }))
      .toThrow(/application directory is missing/u)

    const unavailable = fixture({ ...manifest, tools: { hqdfm: { ...manifest.tools.hqdfm, available: false } } })
    expect(() => resolveBundledHqdfm({ resourcesPath: unavailable, platform: 'win32', architecture: 'x64', environment: {} }))
      .toThrow(/not marked available/u)

    for (const bad of ['../outside', 'hqdfm/..', '/abs', 'C:\\hqdfm']) {
      const traversal = fixture({
        ...manifest,
        tools: { hqdfm: { ...manifest.tools.hqdfm, directory: bad } },
      })
      expect(() => resolveBundledHqdfm({
        resourcesPath: traversal, platform: 'win32', architecture: 'x64', environment: {},
      }), bad).toThrow(/unavailable from the bundled native tools/u)
    }
  })
})

describe('hostNativeToolsResources (Node-mode Host registry)', () => {
  it('uses the packaged resources root when it declares usable native tools', () => {
    const resourcesPath = fixture(manifest)
    expect(hostNativeToolsResources({
      resourcesPath, isPackaged: true, platform: 'win32', architecture: 'x64', environment: {},
    })).toBe(resourcesPath)
  })

  it('falls back to the development staging tree when Electron resources has no manifest', () => {
    const appPath = mkdtempSync(join(tmpdir(), 'host-hqdfm-app-'))
    roots.push(appPath)
    const staging = join(appPath, '.desktop-build', 'targets', 'win-x64')
    const directory = join(staging, 'native-tools', 'win32-x64')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))

    expect(hostNativeToolsResources({
      resourcesPath: join(appPath, 'electron', 'resources'),
      appPath,
      isPackaged: false,
      platform: 'win32',
      architecture: 'x64',
      environment: {},
    })).toBe(staging)
  })

  it('respects DSH_DESKTOP_RESOURCES_DIR and skips malformed or empty manifests', () => {
    const override = fixture(manifest)
    const broken = fixture(undefined)
    writeFileSync(join(broken, 'native-tools', 'win32-x64', 'manifest.json'), '{not-json')
    const empty = fixture({ ...manifest, tools: { hqdfm: { ...manifest.tools.hqdfm, available: false } } })
    expect(hostNativeToolsResources({
      resourcesPath: broken,
      isPackaged: true,
      platform: 'win32',
      architecture: 'x64',
      environment: { DSH_DESKTOP_RESOURCES_DIR: override },
    })).toBe(override)
    expect(hostNativeToolsResources({
      resourcesPath: empty,
      isPackaged: true,
      platform: 'win32',
      architecture: 'x64',
      environment: {},
    })).toBe(empty)
  })
})
