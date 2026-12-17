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
import { join } from 'node:path'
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
function fixture(manifest: unknown, files: readonly string[] = ['Xiaoqiu.exe', '7za.exe', 'gltfpack.exe', 'kicad-open-poc.exe']): string {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'desktop-native-tools-'))
  roots.push(resourcesPath)
  const directory = nativeToolsDirectory(resourcesPath, 'win32', 'x64')
  mkdirSync(directory, { recursive: true })
  for (const name of files) writeFileSync(join(directory, name), Buffer.alloc(8192, 77))
  if (manifest !== undefined) writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  return resourcesPath
}

/** The manifest packaging writes when both tools are present. */
const full = {
  platform: 'win32',
  architecture: 'x64',
  tools: {
    xiaoqiu: { available: true, executable: 'Xiaoqiu.exe', version: '0.7.29' },
    '7za': { available: true, executable: '7za.exe', version: '26.06' },
    gltfpack: { available: true, executable: 'gltfpack.exe', version: '1.3' },
    kicadOpenPoc: { available: true, executable: 'kicad-open-poc.exe', version: '0.2.0' },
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

  it('publishes the registry under the service key plugins read', async () => {
    const resourcesPath = fixture(full)
    const ctx = new Context()
    const registry = installNativeTools(ctx, { resourcesPath, platform: 'win32', architecture: 'x64' })
    expect(ctx.get(NATIVE_TOOLS_SERVICE)).toBe(registry)
    expect((await registry.resolve('xiaoqiu'))?.executablePath).toContain('Xiaoqiu.exe')
  })
})
