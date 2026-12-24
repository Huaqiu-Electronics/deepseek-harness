/**
 * Native-tool discovery as the packaged Host serves it.
 *
 * The registry is the only thing that turns `resources/native-tools/<platform>-<arch>`
 * into executable paths, so these cases pin the two promises consumers rely on: a
 * descriptor's path exists, and anything else is reported as unavailable instead of
 * guessed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  NATIVE_TOOLS_SERVICE, createNativeToolRegistry, installNativeTools, nativeToolsDirectory,
} from '../src/native-tools.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A `resources` directory with one staged platform tree. */
function fixture(manifest: unknown, files: readonly string[] = [
  'Xiaoqiu.exe', '7za.exe', 'gltfpack.exe', 'kicad-open-poc.exe', 'hqdfm/HQDFM-Lite.exe',
]): string {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'desktop-native-tools-'))
  roots.push(resourcesPath)
  const directory = nativeToolsDirectory(resourcesPath, 'win32', 'x64')
  mkdirSync(directory, { recursive: true })
  for (const name of files) {
    const filePath = join(directory, ...name.split('/'))
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, Buffer.alloc(8192, 77))
  }
  if (manifest !== undefined) writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  return resourcesPath
}

/** The manifest packaging writes when all tools are present. */
const full = {
  platform: 'win32',
  architecture: 'x64',
  tools: {
    xiaoqiu: { available: true, executable: 'Xiaoqiu.exe', version: '0.7.29' },
    '7za': { available: true, executable: '7za.exe', version: '26.06' },
    gltfpack: { available: true, executable: 'gltfpack.exe', version: '1.3' },
    kicadOpenPoc: { available: true, executable: 'kicad-open-poc.exe', version: '0.2.0' },
    hqdfm: { available: true, executable: 'HQDFM-Lite.exe', directory: 'hqdfm', version: '0.0.1' },
  },
}

describe('native tool registry', () => {
  it('resolves a packaged tool to an absolute path and its manifest version', async () => {
    const resourcesPath = fixture(full)
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    const descriptor = await registry.resolve('xiaoqiu')
    expect(descriptor).toEqual({
      name: 'xiaoqiu',
      executablePath: join(nativeToolsDirectory(resourcesPath, 'win32', 'x64'), 'Xiaoqiu.exe'),
      workingDirectory: nativeToolsDirectory(resourcesPath, 'win32', 'x64'),
      version: '0.7.29',
      platform: 'win32',
      architecture: 'x64',
    })
    expect((await registry.resolve('gltfpack'))?.version).toBe('1.3')
  })

  it('resolves the packaged archive extractor the installer prefers', async () => {
    const resourcesPath = fixture(full)
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    const descriptor = await registry.resolve('7za')
    expect(descriptor?.executablePath).toBe(join(nativeToolsDirectory(resourcesPath, 'win32', 'x64'), '7za.exe'))
    expect(descriptor?.version).toBe('26.06')
  })

  it('reports a tool the package does not carry as unavailable', async () => {
    const resourcesPath = fixture({
      platform: 'win32',
      architecture: 'x64',
      tools: { xiaoqiu: { available: true, executable: 'Xiaoqiu.exe', version: '0.7.29' } },
    }, ['Xiaoqiu.exe'])
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(await registry.resolve('gltfpack')).toBeUndefined()
  })

  it('reads a build with no native tools at all as unavailable, without warning', async () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), 'desktop-native-tools-none-'))
    roots.push(resourcesPath)
    const warn = vi.fn()
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64', warn })
    expect(await registry.resolve('xiaoqiu')).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('ignores a platform tree built for another architecture', async () => {
    const resourcesPath = fixture(full)
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'arm64' })
    expect(await registry.resolve('xiaoqiu')).toBeUndefined()
    expect(await registry.resolve('kicadOpenPoc')).toBeUndefined()
  })

  it('resolves kicadOpenPoc only on Windows x64', async () => {
    const resourcesPath = fixture(full)
    const windows = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(await windows.resolve('kicadOpenPoc')).toEqual({
      name: 'kicadOpenPoc',
      executablePath: join(nativeToolsDirectory(resourcesPath, 'win32', 'x64'), 'kicad-open-poc.exe'),
      workingDirectory: nativeToolsDirectory(resourcesPath, 'win32', 'x64'),
      version: '0.2.0',
      platform: 'win32',
      architecture: 'x64',
    })
    for (const platform of ['darwin', 'linux']) {
      const registry = createNativeToolRegistry({ resourcesPath, platform, architecture: 'x64' })
      expect(await registry.resolve('kicadOpenPoc')).toBeUndefined()
    }
  })

  it('omits kicadOpenPoc when the manifest does not declare it', async () => {
    const resourcesPath = fixture({
      platform: 'win32',
      architecture: 'x64',
      tools: { xiaoqiu: full.tools.xiaoqiu },
    }, ['Xiaoqiu.exe', 'kicad-open-poc.exe'])
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(await registry.resolve('kicadOpenPoc')).toBeUndefined()
  })

  it('refuses an entry marked unavailable', async () => {
    const resourcesPath = fixture({
      platform: 'win32',
      architecture: 'x64',
      tools: { gltfpack: { available: false, executable: 'gltfpack.exe', version: '1.3' } },
    })
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(await registry.resolve('gltfpack')).toBeUndefined()
  })

  it('never returns a path that is missing from the package', async () => {
    const resourcesPath = fixture(full, ['Xiaoqiu.exe'])
    const warn = vi.fn()
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64', warn })
    expect(await registry.resolve('gltfpack')).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('does not exist'))
  })

  it('refuses a manifest entry that tries to escape the directory', async () => {
    const resourcesPath = fixture({
      platform: 'win32',
      architecture: 'x64',
      tools: { xiaoqiu: { available: true, executable: '..\\..\\Windows\\System32\\cmd.exe', version: '0.7.29' } },
    })
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(await registry.resolve('xiaoqiu')).toBeUndefined()
  })

  it('treats an unreadable manifest as no tools and says so', async () => {
    const resourcesPath = fixture(undefined)
    const warn = vi.fn()
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64', warn })
    expect(await registry.resolve('xiaoqiu')).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no readable manifest'))
  })

  it('resolves HQDFM inside its application directory on Windows x64 only', async () => {
    const resourcesPath = fixture(full)
    const directory = nativeToolsDirectory(resourcesPath, 'win32', 'x64')
    const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(await registry.resolve('hqdfm')).toEqual({
      name: 'hqdfm',
      executablePath: join(directory, 'hqdfm', 'HQDFM-Lite.exe'),
      workingDirectory: join(directory, 'hqdfm'),
      version: '0.0.1',
      platform: 'win32',
      architecture: 'x64',
    })
    for (const [platform, architecture] of [['darwin', 'x64'], ['linux', 'x64'], ['win32', 'arm64']]) {
      const other = createNativeToolRegistry({ resourcesPath, platform: platform!, architecture: architecture! })
      expect(await other.resolve('hqdfm')).toBeUndefined()
    }
  })

  it('refuses HQDFM when its application directory is missing or the executable is not inside it', async () => {
    const noDir = fixture({
      ...full,
      tools: { ...full.tools, hqdfm: { available: true, executable: 'HQDFM-Lite.exe', directory: 'missing-hqdfm', version: '0.0.1' } },
    })
    const warn = vi.fn()
    expect(await createNativeToolRegistry({ resourcesPath: noDir, platform: 'win32', architecture: 'x64', warn }).resolve('hqdfm'))
      .toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('application directory'))

    const rootExeOnly = fixture({
      ...full,
      tools: { ...full.tools, hqdfm: { available: true, executable: 'HQDFM-Lite.exe', directory: 'hqdfm', version: '0.0.1' } },
    }, ['hqdfm/other.txt'])
    writeFileSync(join(nativeToolsDirectory(rootExeOnly, 'win32', 'x64'), 'HQDFM-Lite.exe'), Buffer.alloc(8192, 77))
    expect(await createNativeToolRegistry({ resourcesPath: rootExeOnly, platform: 'win32', architecture: 'x64' }).resolve('hqdfm'))
      .toBeUndefined()
  })

  it('rejects unsafe HQDFM directory values and missing hqdfm manifest entries', async () => {
    for (const bad of ['..', '../hqdfm', 'hqdfm/../..', 'a//b', './hqdfm', 'C:\\evil', '/abs/hqdfm', '\\abs', 'hqdfm/', '']) {
      const resourcesPath = fixture({
        ...full,
        tools: { ...full.tools, hqdfm: { available: true, executable: 'HQDFM-Lite.exe', directory: bad, version: '0.0.1' } },
      })
      const registry = createNativeToolRegistry({ resourcesPath, platform: 'win32', architecture: 'x64', warn: () => {} })
      expect(await registry.resolve('hqdfm'), bad).toBeUndefined()
    }
    const omitted = fixture({
      platform: 'win32',
      architecture: 'x64',
      tools: { xiaoqiu: full.tools.xiaoqiu },
    })
    expect(await createNativeToolRegistry({ resourcesPath: omitted, platform: 'win32', architecture: 'x64' }).resolve('hqdfm'))
      .toBeUndefined()
  })

  it('publishes the registry under the service key plugins read', async () => {
    const resourcesPath = fixture(full)
    const ctx = new Context()
    const registry = installNativeTools(ctx, { resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(ctx.get(NATIVE_TOOLS_SERVICE)).toBe(registry)
    expect((await registry.resolve('xiaoqiu'))?.executablePath).toContain('Xiaoqiu.exe')
  })
})
