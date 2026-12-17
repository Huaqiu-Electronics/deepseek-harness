/**
 * Staging behaviour for the Windows native-tool payload.
 *
 * The download and the archive extractor are injected, so no case touches the
 * network: what is under test is the decision each step makes — reuse, reacquire,
 * refuse, omit — and what the staged directory provably contains afterwards.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ARIA2_SHA256, ARIA2_URL, GLTFPACK_SHA256, GLTFPACK_URL, KICAD_OPEN_POC_EXECUTABLE, KICAD_OPEN_POC_SHA256,
  KICAD_OPEN_POC_URL, KICAD_OPEN_POC_VERSION, SEVENZIP_SHA256, SEVENZIP_URL,
  aria2ArchivePath, downloadKicadOpenPoc, ensureAria2Archive, ensureGltfpackArchive, ensureKicadOpenPoc,
  ensureSevenZipArchive, fileDigest, gltfpackArchivePath, isPinnedArchive, isStagedExecutable, kicadOpenPocPath,
  nativeToolsCacheRoot, nativeToolsTargetDirectory, resetDirectory, sevenZipArchivePath, stageAria2, stageGltfpack,
  stageKicadOpenPoc, stageNativeTools, stageSevenZip, stageXiaoqiu, validateStagedNativeTools,
} from '../scripts/native-tools.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A directory this case owns and removes afterwards. */
function workspace(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** A fake PE: two header bytes plus enough body to count as an executable. */
function fakeExecutable(tag = 'xiaoqiu'): Buffer {
  return Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8192, tag.charCodeAt(0))])
}

/** A Xiaoqiu checkout whose build script writes `lib/Xiaoqiu.exe` like the real one. */
function xiaoqiuSource(version = '0.7.29'): string {
  const directory = workspace('xiaoqiu-source-')
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@huaqiu/dsh-xiaoqiu', version }))
  writeFileSync(join(directory, 'build.mjs'), [
    "import { mkdirSync, writeFileSync } from 'node:fs'",
    "mkdirSync('lib', { recursive: true })",
    "writeFileSync('lib/Xiaoqiu.exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8192, 88)]))",
  ].join('\n'))
  return directory
}

/**
 * A stand-in pin for cache behaviour.
 *
 * The real release digest cannot be reproduced offline, so reuse (a hit) and
 * reacquisition (a corrupt entry) are exercised against local bytes and a digest
 * computed from them; the production constant stays the only pin packaging uses.
 */
const STAND_IN_BYTES = Buffer.from('gltfpack-windows.zip stand-in')
const STAND_IN_PIN = {
  url: GLTFPACK_URL,
  sha256: createHash('sha256').update(STAND_IN_BYTES).digest('hex'),
}

const KICAD_STAND_IN_BYTES = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8192, 75)])
const KICAD_STAND_IN_PIN = {
  url: KICAD_OPEN_POC_URL,
  sha256: createHash('sha256').update(KICAD_STAND_IN_BYTES).digest('hex'),
}

describe('staged layout', () => {
  it('puts one platform tree under the target build directory', () => {
    expect(nativeToolsTargetDirectory(join('C:', 'build', 'win-x64')))
      .toBe(join('C:', 'build', 'win-x64', 'native-tools', 'win32-x64'))
  })

  it('recreates the staging directory so a previous build cannot leak through', () => {
    const directory = resetDirectory(join(workspace('reset-'), 'native-tools', 'win32-x64'))
    writeFileSync(join(directory, 'gltfpack.exe'), fakeExecutable('gltfpack'))
    resetDirectory(directory)
    expect(() => statSync(join(directory, 'gltfpack.exe'))).toThrow()
  })

  it('accepts only non-trivial MZ files', () => {
    const directory = workspace('exe-')
    const good = join(directory, 'good.exe')
    writeFileSync(good, fakeExecutable())
    expect(isStagedExecutable(good)).toBe(true)
    const tiny = join(directory, 'tiny.exe')
    writeFileSync(tiny, 'MZ')
    expect(isStagedExecutable(tiny)).toBe(false)
    const text = join(directory, 'text.exe')
    writeFileSync(text, Buffer.alloc(8192, 65))
    expect(isStagedExecutable(text)).toBe(false)
    expect(isStagedExecutable(join(directory, 'absent.exe'))).toBe(false)
  })
})

describe('Xiaoqiu staging', () => {
  it('runs the package build and stages its executable with the package version', () => {
    const source = xiaoqiuSource('0.7.30')
    const destination = resetDirectory(workspace('stage-xq-'))
    const staged = stageXiaoqiu({ sourceDirectory: source, destination })
    expect(staged).toEqual({ executable: 'Xiaoqiu.exe', version: '0.7.30' })
    expect(isStagedExecutable(join(destination, 'Xiaoqiu.exe'))).toBe(true)
  })

  it('refuses a checkout with no build script', () => {
    const destination = resetDirectory(workspace('stage-xq-missing-'))
    expect(() => stageXiaoqiu({ sourceDirectory: workspace('empty-'), destination }))
      .toThrow(/no Xiaoqiu build/u)
  })

  it('refuses a build that produced no executable', () => {
    const source = workspace('xq-broken-')
    writeFileSync(join(source, 'package.json'), JSON.stringify({ version: '0.0.0' }))
    writeFileSync(join(source, 'build.mjs'), "console.log('nothing to do')\n")
    const destination = resetDirectory(workspace('stage-xq-broken-'))
    expect(() => stageXiaoqiu({ sourceDirectory: source, destination }))
      .toThrow(/produced no usable executable/u)
  })
})

describe('gltfpack cache', () => {
  it('keeps the archive outside the repository by default', () => {
    const root = nativeToolsCacheRoot({ LOCALAPPDATA: join('C:', 'Users', 'builder', 'AppData', 'Local') })
    expect(root).toBe(join('C:', 'Users', 'builder', 'AppData', 'Local', 'huaqiu-dsh-desktop', 'build-cache'))
    expect(nativeToolsCacheRoot({ DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR: join('C:', 'cache') }))
      .toBe(join('C:', 'cache'))
    expect(() => nativeToolsCacheRoot({ DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR: 'relative' }))
      .toThrow(/absolute/u)
  })

  it('names the cache entry after tool, version, platform and architecture', () => {
    expect(gltfpackArchivePath(join('C:', 'cache')))
      .toBe(join('C:', 'cache', 'native-tools', 'gltfpack', 'v1.3', 'win32-x64', 'gltfpack-windows.zip'))
  })

  it('reuses a verified archive without downloading again', async () => {
    const cacheRoot = workspace('cache-reuse-')
    const target = gltfpackArchivePath(cacheRoot)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, STAND_IN_BYTES)
    expect(isPinnedArchive(target, STAND_IN_PIN.sha256)).toBe(true)
    const download = vi.fn(async () => {})
    const warn = vi.fn()
    const archive = await ensureGltfpackArchive({ cacheRoot, download, warn, pin: STAND_IN_PIN })
    expect(archive).toBe(target)
    expect(download).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('replaces a corrupt cache entry after reacquiring the archive', async () => {
    const cacheRoot = workspace('cache-corrupt-')
    const target = gltfpackArchivePath(cacheRoot)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'truncated download from an interrupted run')
    const download = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, STAND_IN_BYTES) })
    const warn = vi.fn()
    const archive = await ensureGltfpackArchive({ cacheRoot, download, warn, pin: STAND_IN_PIN })
    expect(archive).toBe(target)
    expect(download).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed SHA-256 verification'))
    expect(fileDigest(target)).toBe(STAND_IN_PIN.sha256)
    // No partially downloaded file is left visible under the cache name or beside it.
    expect(readdirSync(join(cacheRoot, 'native-tools', 'gltfpack', 'v1.3', 'win32-x64')))
      .toEqual(['gltfpack-windows.zip'])
  })

  it('refuses a download whose digest does not match the pin', async () => {
    const cacheRoot = workspace('cache-mismatch-')
    const target = gltfpackArchivePath(cacheRoot)
    const download = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, 'not the pinned archive') })
    const warn = vi.fn()
    const archive = await ensureGltfpackArchive({ cacheRoot, download, warn, pin: STAND_IN_PIN })
    expect(archive).toBeUndefined()
    expect(download).toHaveBeenCalledOnce()
    expect(download.mock.calls[0]![0]).toBe(GLTFPACK_URL)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SHA-256'))
    // An unverified archive never becomes a cache entry, and the temp file is gone.
    expect(() => statSync(target)).toThrow()
    expect(readdirSync(join(cacheRoot, 'native-tools', 'gltfpack', 'v1.3', 'win32-x64'))).toEqual([])
  })

  it('reports a network failure as an unavailable tool instead of throwing', async () => {
    const cacheRoot = workspace('cache-offline-')
    const warn = vi.fn()
    const archive = await ensureGltfpackArchive({
      cacheRoot,
      download: async () => { throw new Error('getaddrinfo ENOTFOUND github.com') },
      warn,
    })
    expect(archive).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gltfpack is unavailable'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('getaddrinfo ENOTFOUND'))
  })

  it('extracts only a real executable and cleans its scratch directory', async () => {
    const directory = resetDirectory(workspace('extract-'))
    const archive = join(workspace('archive-'), 'gltfpack-windows.zip')
    writeFileSync(archive, 'zip')

    const staged = await stageGltfpack({
      archive,
      destination: directory,
      extract: async (_archive, target) => { writeFileSync(join(target, 'gltfpack.exe'), fakeExecutable('gltfpack')) },
    })
    expect(staged).toBe(true)
    expect(isStagedExecutable(join(directory, 'gltfpack.exe'))).toBe(true)
    expect(readFileSync(join(directory, 'gltfpack.exe')).subarray(0, 2).toString('ascii')).toBe('MZ')

    const empty = resetDirectory(workspace('extract-empty-'))
    expect(await stageGltfpack({
      archive,
      destination: empty,
      extract: async (_archive, target) => { writeFileSync(join(target, 'README.md'), 'no binary here') },
    })).toBe(false)
    expect(() => statSync(join(empty, 'gltfpack.exe'))).toThrow()
  })
})

describe('7-Zip cache and staging', () => {
  it('names the cache entry after tool, version, platform and architecture', () => {
    expect(sevenZipArchivePath(join('C:', 'cache')))
      .toBe(join('C:', 'cache', 'native-tools', '7za', 'v26.06', 'win32-x64', '7z2606-extra.7z'))
  })

  it('acquires the pinned archive and refuses a download that does not match it', async () => {
    const cacheRoot = workspace('7z-cache-')
    const bytes = Buffer.from('7z2606-extra.7z stand-in')
    const pin = { url: SEVENZIP_URL, sha256: createHash('sha256').update(bytes).digest('hex') }
    const download = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, bytes) })
    const warn = vi.fn()
    expect(await ensureSevenZipArchive({ cacheRoot, download, warn, pin })).toBe(sevenZipArchivePath(cacheRoot))
    expect(warn).not.toHaveBeenCalled()

    const mismatched = workspace('7z-cache-bad-')
    const wrong = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, 'not the pinned archive') })
    expect(await ensureSevenZipArchive({ cacheRoot: mismatched, download: wrong, warn, pin })).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('7za is unavailable'))
    expect(() => statSync(sevenZipArchivePath(mismatched))).toThrow()
  })

  it('stages the console extractor out of the archive and cleans its scratch directory', async () => {
    const directory = resetDirectory(workspace('7z-extract-'))
    const archive = join(workspace('7z-archive-'), '7z2606-extra.7z')
    writeFileSync(archive, '7z')

    expect(await stageSevenZip({
      archive,
      destination: directory,
      extract: async (_archive, target) => {
        mkdirSync(join(target, 'x64'), { recursive: true })
        writeFileSync(join(target, 'x64', '7za.exe'), fakeExecutable('7za'))
        // The archive also carries a 32-bit build and DLLs; none of them ship.
        writeFileSync(join(target, '7za.exe'), fakeExecutable('x86'))
      },
    })).toBe(true)
    expect(isStagedExecutable(join(directory, '7za.exe'))).toBe(true)
    expect(readFileSync(join(directory, '7za.exe')).equals(fakeExecutable('7za'))).toBe(true)
    // Only the executable is staged, and no scratch directory survives.
    expect(readdirSync(directory)).toEqual(['7za.exe'])

    const empty = resetDirectory(workspace('7z-extract-empty-'))
    expect(await stageSevenZip({
      archive,
      destination: empty,
      extract: async (_archive, target) => { writeFileSync(join(target, 'readme.txt'), 'no binary here') },
    })).toBe(false)
    expect(readdirSync(empty)).toEqual([])
  })
})

describe('aria2 cache and staging', () => {
  it('names the cache entry after tool, version, platform and architecture', () => {
    expect(aria2ArchivePath(join('C:', 'cache')))
      .toBe(join('C:', 'cache', 'native-tools', 'aria2', 'v1.37.0', 'win32-x64', 'aria2-1.37.0-win-64bit-build1.zip'))
  })

  it('acquires the pinned archive and refuses a download that does not match it', async () => {
    const cacheRoot = workspace('aria2-cache-')
    const bytes = Buffer.from('aria2-1.37.0-win-64bit-build1.zip stand-in')
    const pin = { url: ARIA2_URL, sha256: createHash('sha256').update(bytes).digest('hex') }
    const download = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, bytes) })
    const warn = vi.fn()
    expect(await ensureAria2Archive({ cacheRoot, download, warn, pin })).toBe(aria2ArchivePath(cacheRoot))
    expect(download.mock.calls[0]![0]).toBe(ARIA2_URL)
    expect(warn).not.toHaveBeenCalled()

    const mismatched = workspace('aria2-cache-bad-')
    const wrong = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, 'not the pinned archive') })
    expect(await ensureAria2Archive({ cacheRoot: mismatched, download: wrong, warn, pin })).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('aria2 is unavailable'))
    expect(() => statSync(aria2ArchivePath(mismatched))).toThrow()
  })

  it('stages the console downloader out of the archive and cleans its scratch directory', async () => {
    const directory = resetDirectory(workspace('aria2-extract-'))
    const archive = join(workspace('aria2-archive-'), 'aria2-1.37.0-win-64bit-build1.zip')
    writeFileSync(archive, 'zip')

    expect(await stageAria2({
      archive,
      destination: directory,
      extract: async (_archive, target) => {
        mkdirSync(join(target, 'aria2-1.37.0-win-64bit-build1'), { recursive: true })
        writeFileSync(join(target, 'aria2-1.37.0-win-64bit-build1', 'aria2c.exe'), fakeExecutable('aria2'))
        // The release also ships READMEs, a changelog and licences; none of them ship.
        writeFileSync(join(target, 'aria2-1.37.0-win-64bit-build1', 'README.mingw'), 'docs')
      },
    })).toBe(true)
    expect(isStagedExecutable(join(directory, 'aria2c.exe'))).toBe(true)
    expect(readFileSync(join(directory, 'aria2c.exe')).equals(fakeExecutable('aria2'))).toBe(true)
    expect(readdirSync(directory)).toEqual(['aria2c.exe'])

    const empty = resetDirectory(workspace('aria2-extract-empty-'))
    expect(await stageAria2({
      archive,
      destination: empty,
      extract: async (_archive, target) => { writeFileSync(join(target, 'readme.txt'), 'no binary here') },
    })).toBe(false)
    expect(readdirSync(empty)).toEqual([])
  })
})

describe('kicad-open-poc cache and staging', () => {
  it('pins the v0.2.0 Windows x64 release and names its cache entry', () => {
    expect(KICAD_OPEN_POC_VERSION).toBe('0.2.0')
    expect(KICAD_OPEN_POC_EXECUTABLE).toBe('kicad-open-poc.exe')
    expect(KICAD_OPEN_POC_URL).toBe('https://github.com/Huaqiu-Electronics/kicad-open-poc/releases/download/0.2.0/kicad-open-poc.exe')
    expect(KICAD_OPEN_POC_SHA256).toBe('7931f4fd7b75f134dcb93ca413e40e94fb06d49ce6e98a770735b6647e3202cf')
    expect(kicadOpenPocPath(join('C:', 'cache')))
      .toBe(join('C:', 'cache', 'native-tools', 'kicad-open-poc', 'v0.2.0', 'win32-x64', 'kicad-open-poc.exe'))
  })

  it('reuses a verified executable without downloading', async () => {
    const cacheRoot = workspace('kicad-cache-reuse-')
    const target = kicadOpenPocPath(cacheRoot)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, KICAD_STAND_IN_BYTES)
    const download = vi.fn(async () => {})
    const warn = vi.fn()
    expect(await ensureKicadOpenPoc({ cacheRoot, download, warn, pin: KICAD_STAND_IN_PIN })).toBe(target)
    expect(download).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('replaces a corrupt cache entry with a freshly verified download', async () => {
    const cacheRoot = workspace('kicad-cache-corrupt-')
    const target = kicadOpenPocPath(cacheRoot)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'truncated helper')
    const download = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, KICAD_STAND_IN_BYTES) })
    const warn = vi.fn()
    expect(await ensureKicadOpenPoc({ cacheRoot, download, warn, pin: KICAD_STAND_IN_PIN })).toBe(target)
    expect(download).toHaveBeenCalledOnce()
    expect(download.mock.calls[0]![0]).toBe(KICAD_OPEN_POC_URL)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed SHA-256 verification'))
    expect(fileDigest(target)).toBe(KICAD_STAND_IN_PIN.sha256)
  })

  it('refuses a download whose digest does not match the pinned executable', async () => {
    const cacheRoot = workspace('kicad-cache-mismatch-')
    const target = kicadOpenPocPath(cacheRoot)
    const download = vi.fn(async (_url: string, destination: string) => { writeFileSync(destination, 'unexpected bytes') })
    const warn = vi.fn()
    expect(await ensureKicadOpenPoc({ cacheRoot, download, warn, pin: KICAD_STAND_IN_PIN })).toBeUndefined()
    expect(download).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SHA-256'))
    expect(() => statSync(target)).toThrow()
  })

  it('reports an unreachable download as unavailable instead of throwing', async () => {
    const cacheRoot = workspace('kicad-cache-offline-')
    const warn = vi.fn()
    expect(await ensureKicadOpenPoc({
      cacheRoot,
      download: async () => { throw new Error('getaddrinfo ENOTFOUND github.com') },
      warn,
    })).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('kicad-open-poc is unavailable'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('getaddrinfo ENOTFOUND'))
  })

  it('can seed the cache from a local build via the pinned digest', async () => {
    const cacheRoot = workspace('kicad-cache-local-')
    const source = join(workspace('kicad-local-build-'), 'kicad-open-poc.exe')
    writeFileSync(source, KICAD_STAND_IN_BYTES)
    vi.stubEnv('DSH_DESKTOP_KICAD_OPEN_POC_SOURCE', source)
    try {
      const target = kicadOpenPocPath(cacheRoot)
      const destination = join(workspace('kicad-download-'), 'downloaded.exe')
      await downloadKicadOpenPoc(KICAD_OPEN_POC_URL, destination)
      expect(fileDigest(destination)).toBe(KICAD_STAND_IN_PIN.sha256)
      expect(await ensureKicadOpenPoc({ cacheRoot, warn: vi.fn(), pin: KICAD_STAND_IN_PIN })).toBe(target)
      expect(fileDigest(target)).toBe(KICAD_STAND_IN_PIN.sha256)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('stages only a digest-verified executable', () => {
    const source = join(workspace('kicad-stage-source-'), 'kicad-open-poc.exe')
    writeFileSync(source, KICAD_STAND_IN_BYTES)
    const destination = resetDirectory(workspace('kicad-stage-destination-'))
    expect(stageKicadOpenPoc({ executable: source, destination, sha256: KICAD_STAND_IN_PIN.sha256 })).toBe(true)
    expect(isStagedExecutable(join(destination, 'kicad-open-poc.exe'))).toBe(true)
    expect(fileDigest(join(destination, 'kicad-open-poc.exe'))).toBe(KICAD_STAND_IN_PIN.sha256)

    const rejected = resetDirectory(workspace('kicad-stage-rejected-'))
    expect(stageKicadOpenPoc({ executable: source, destination: rejected, sha256: '0'.repeat(64) })).toBe(false)
    expect(() => statSync(join(rejected, 'kicad-open-poc.exe'))).toThrow()
  })
})

describe('staging the whole payload', () => {
  it('stages Xiaoqiu, 7za, aria2, gltfpack and kicad-open-poc with a manifest that describes all five', async () => {
    const buildRoot = workspace('payload-')
    const { directory, manifest } = await stageNativeTools({
      buildRoot,
      xiaoqiuSource: xiaoqiuSource('0.7.29'),
      cacheRoot: workspace('payload-cache-'),
      ensureArchive: async () => join(workspace('payload-archive-'), 'gltfpack-windows.zip'),
      stageGltfpack: async ({ destination }) => {
        writeFileSync(join(destination, 'gltfpack.exe'), fakeExecutable('gltfpack'))
        return true
      },
      ensureSevenZip: async () => join(workspace('payload-7z-'), '7z2606-extra.7z'),
      stageSevenZip: async ({ destination }) => {
        writeFileSync(join(destination, '7za.exe'), fakeExecutable('7za'))
        return true
      },
      ensureAria2: async () => join(workspace('payload-aria2-'), 'aria2-1.37.0-win-64bit-build1.zip'),
      stageAria2: async ({ destination }) => {
        writeFileSync(join(destination, 'aria2c.exe'), fakeExecutable('aria2'))
        return true
      },
      ensureKicadOpenPoc: async () => join(workspace('payload-kicad-'), 'kicad-open-poc.exe'),
      stageKicadOpenPoc: ({ destination }) => {
        writeFileSync(join(destination, 'kicad-open-poc.exe'), fakeExecutable('kicad'))
        return true
      },
    })
    expect(directory).toBe(nativeToolsTargetDirectory(buildRoot))
    expect(manifest.tools.xiaoqiu).toEqual({ available: true, executable: 'Xiaoqiu.exe', version: '0.7.29' })
    expect(manifest.tools['7za']).toEqual({
      available: true,
      executable: '7za.exe',
      version: '26.06',
      source: SEVENZIP_URL,
      sha256: SEVENZIP_SHA256,
    })
    expect(manifest.tools.aria2).toEqual({
      available: true,
      executable: 'aria2c.exe',
      version: '1.37.0',
      source: ARIA2_URL,
      sha256: ARIA2_SHA256,
    })
    expect(manifest.tools.gltfpack).toEqual({
      available: true,
      executable: 'gltfpack.exe',
      version: '1.3',
      source: GLTFPACK_URL,
      sha256: GLTFPACK_SHA256,
    })
    expect(manifest.tools.kicadOpenPoc).toEqual({
      available: true,
      executable: 'kicad-open-poc.exe',
      version: '0.2.0',
      source: KICAD_OPEN_POC_URL,
      sha256: KICAD_OPEN_POC_SHA256,
    })
    const written = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as typeof manifest
    expect(written).toEqual(manifest)
    expect(isStagedExecutable(join(directory, 'Xiaoqiu.exe'))).toBe(true)
    expect(isStagedExecutable(join(directory, '7za.exe'))).toBe(true)
    expect(isStagedExecutable(join(directory, 'aria2c.exe'))).toBe(true)
    expect(isStagedExecutable(join(directory, 'gltfpack.exe'))).toBe(true)
    expect(isStagedExecutable(join(directory, 'kicad-open-poc.exe'))).toBe(true)
  })

  it('omits gltfpack from the manifest and the directory when it cannot be acquired', async () => {
    const buildRoot = workspace('payload-optional-')
    // A previous build left a binary behind; recreating the directory must drop it.
    const previous = resetDirectory(nativeToolsTargetDirectory(buildRoot))
    writeFileSync(join(previous, 'gltfpack.exe'), fakeExecutable('stale'))
    const warn = vi.fn()
    const { directory, manifest } = await stageNativeTools({
      buildRoot,
      xiaoqiuSource: xiaoqiuSource(),
      cacheRoot: workspace('payload-cache2-'),
      warn,
      ensureArchive: async ({ warn: report }) => { report('native tools: gltfpack is unavailable (offline)'); return undefined },
      ensureSevenZip: async () => join(workspace('payload-7z2-'), '7z2606-extra.7z'),
      stageSevenZip: async ({ destination }) => {
        writeFileSync(join(destination, '7za.exe'), fakeExecutable('7za'))
        return true
      },
      ensureAria2: async () => join(workspace('payload-aria2-2-'), 'aria2-1.37.0-win-64bit-build1.zip'),
      stageAria2: async ({ destination }) => {
        writeFileSync(join(destination, 'aria2c.exe'), fakeExecutable('aria2'))
        return true
      },
      ensureKicadOpenPoc: async () => undefined,
    })
    expect(manifest.tools.gltfpack).toBeUndefined()
    expect(() => statSync(join(directory, 'gltfpack.exe'))).toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gltfpack is unavailable'))
    expect(isStagedExecutable(join(directory, 'Xiaoqiu.exe'))).toBe(true)
  })

  it('omits kicad-open-poc from the manifest and directory when it cannot be acquired', async () => {
    const buildRoot = workspace('payload-kicad-optional-')
    const previous = resetDirectory(nativeToolsTargetDirectory(buildRoot))
    writeFileSync(join(previous, 'kicad-open-poc.exe'), fakeExecutable('stale'))
    const warn = vi.fn()
    const { directory, manifest } = await stageNativeTools({
      buildRoot,
      xiaoqiuSource: xiaoqiuSource(),
      cacheRoot: workspace('payload-kicad-cache-'),
      warn,
      ensureArchive: async () => undefined,
      ensureSevenZip: async () => join(workspace('payload-7z-k-'), '7z2606-extra.7z'),
      stageSevenZip: async ({ destination }) => {
        writeFileSync(join(destination, '7za.exe'), fakeExecutable('7za'))
        return true
      },
      ensureAria2: async () => join(workspace('payload-aria2-k-'), 'aria2-1.37.0-win-64bit-build1.zip'),
      stageAria2: async ({ destination }) => {
        writeFileSync(join(destination, 'aria2c.exe'), fakeExecutable('aria2'))
        return true
      },
      ensureKicadOpenPoc: async ({ warn: report }) => {
        report('native tools: kicad-open-poc is unavailable (offline)')
        return undefined
      },
    })
    expect(manifest.tools.kicadOpenPoc).toBeUndefined()
    expect(() => statSync(join(directory, 'kicad-open-poc.exe'))).toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('kicad-open-poc is unavailable'))
    expect(isStagedExecutable(join(directory, 'Xiaoqiu.exe'))).toBe(true)
    expect(isStagedExecutable(join(directory, '7za.exe'))).toBe(true)
    expect(isStagedExecutable(join(directory, 'aria2c.exe'))).toBe(true)
  })

  it('omits gltfpack when the archive carries no executable', async () => {
    const buildRoot = workspace('payload-empty-archive-')
    const warn = vi.fn()
    const { directory, manifest } = await stageNativeTools({
      buildRoot,
      xiaoqiuSource: xiaoqiuSource(),
      cacheRoot: workspace('payload-cache3-'),
      warn,
      ensureArchive: async () => join(workspace('payload-archive2-'), 'gltfpack-windows.zip'),
      stageGltfpack: async () => false,
      ensureSevenZip: async () => join(workspace('payload-7z3-'), '7z2606-extra.7z'),
      stageSevenZip: async ({ destination }) => {
        writeFileSync(join(destination, '7za.exe'), fakeExecutable('7za'))
        return true
      },
      ensureAria2: async () => join(workspace('payload-aria2-3-'), 'aria2-1.37.0-win-64bit-build1.zip'),
      stageAria2: async ({ destination }) => {
        writeFileSync(join(destination, 'aria2c.exe'), fakeExecutable('aria2'))
        return true
      },
      ensureKicadOpenPoc: async () => undefined,
    })
    expect(manifest.tools.gltfpack).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('contained no usable executable'))
    expect(() => statSync(join(directory, 'gltfpack.exe'))).toThrow()
  })

  it('fails the payload when the 7-Zip archive cannot be acquired', async () => {
    const buildRoot = workspace('payload-7z-missing-')
    await expect(stageNativeTools({
      buildRoot,
      xiaoqiuSource: xiaoqiuSource(),
      cacheRoot: workspace('payload-cache5-'),
      ensureSevenZip: async () => undefined,
    })).rejects.toThrow(/7za\.exe cannot be staged/u)
  })

  it('fails the payload when the aria2 archive cannot be acquired', async () => {
    const buildRoot = workspace('payload-aria2-missing-')
    await expect(stageNativeTools({
      buildRoot,
      xiaoqiuSource: xiaoqiuSource(),
      cacheRoot: workspace('payload-cache6-'),
      ensureSevenZip: async () => join(workspace('payload-7z6-'), '7z2606-extra.7z'),
      stageSevenZip: async ({ destination }) => {
        writeFileSync(join(destination, '7za.exe'), fakeExecutable('7za'))
        return true
      },
      ensureAria2: async () => undefined,
    })).rejects.toThrow(/aria2c\.exe cannot be staged/u)
  })

  it('fails the payload when the required tool cannot be staged', async () => {
    const buildRoot = workspace('payload-required-')
    await expect(stageNativeTools({
      buildRoot,
      xiaoqiuSource: workspace('xq-absent-'),
      cacheRoot: workspace('payload-cache4-'),
      ensureArchive: async () => undefined,
    })).rejects.toThrow(/no Xiaoqiu build/u)
    // The half-staged directory is not left behind as if it were a payload.
    expect(() => statSync(join(nativeToolsTargetDirectory(buildRoot), 'manifest.json'))).toThrow()
  })
})

describe('payload validation', () => {
  const manifest = {
    platform: 'win32',
    architecture: 'x64',
    tools: {
      xiaoqiu: { available: true as const, executable: 'Xiaoqiu.exe', version: '0.7.29' },
      '7za': { available: true as const, executable: '7za.exe', version: '26.06' },
      aria2: { available: true as const, executable: 'aria2c.exe', version: '1.37.0' },
    },
  }

  it('accepts a directory that matches its manifest', () => {
    const directory = resetDirectory(workspace('validate-'))
    writeFileSync(join(directory, 'Xiaoqiu.exe'), fakeExecutable())
    writeFileSync(join(directory, '7za.exe'), fakeExecutable('7za'))
    writeFileSync(join(directory, 'aria2c.exe'), fakeExecutable('aria2'))
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
    expect(() => { validateStagedNativeTools(directory, manifest) }).not.toThrow()
  })

  it('rejects a missing required executable', () => {
    const directory = resetDirectory(workspace('validate-missing-'))
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
    expect(() => { validateStagedNativeTools(directory, manifest) }).toThrow(/missing or unusable/u)
  })

  it('rejects a downloader the manifest promises but the directory lacks', () => {
    const directory = resetDirectory(workspace('validate-no-aria2-'))
    writeFileSync(join(directory, 'Xiaoqiu.exe'), fakeExecutable())
    writeFileSync(join(directory, '7za.exe'), fakeExecutable('7za'))
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
    expect(() => { validateStagedNativeTools(directory, manifest) }).toThrow(/advertises aria2 but aria2c\.exe is unusable/u)
    // A staged downloader with no manifest entry is just as wrong, the other way.
    writeFileSync(join(directory, 'aria2c.exe'), fakeExecutable('aria2'))
    const withoutAria2 = { ...manifest, tools: { xiaoqiu: manifest.tools.xiaoqiu, '7za': manifest.tools['7za'] } }
    expect(() => { validateStagedNativeTools(directory, withoutAria2) }).toThrow(/aria2c\.exe is staged but not in the manifest/u)
  })

  it('rejects a manifest that advertises an unusable gltfpack', () => {
    const directory = resetDirectory(workspace('validate-advertised-'))
    writeFileSync(join(directory, 'Xiaoqiu.exe'), fakeExecutable())
    writeFileSync(join(directory, '7za.exe'), fakeExecutable('7za'))
    writeFileSync(join(directory, 'aria2c.exe'), fakeExecutable('aria2'))
    writeFileSync(join(directory, 'manifest.json'), '{}')
    const withGltfpack = { ...manifest, tools: { ...manifest.tools, gltfpack: { available: true as const, executable: 'gltfpack.exe', version: '1.3' } } }
    expect(() => { validateStagedNativeTools(directory, withGltfpack) }).toThrow(/advertises gltfpack/u)
  })

  it('rejects an executable the manifest does not mention', () => {
    const directory = resetDirectory(workspace('validate-unlisted-'))
    writeFileSync(join(directory, 'Xiaoqiu.exe'), fakeExecutable())
    writeFileSync(join(directory, '7za.exe'), fakeExecutable('7za'))
    writeFileSync(join(directory, 'aria2c.exe'), fakeExecutable('aria2'))
    writeFileSync(join(directory, 'gltfpack.exe'), fakeExecutable('gltfpack'))
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
    expect(() => { validateStagedNativeTools(directory, manifest) }).toThrow(/not in the manifest/u)
  })

  it('validates kicad-open-poc only when the manifest advertises it', () => {
    const directory = resetDirectory(workspace('validate-kicad-'))
    writeFileSync(join(directory, 'Xiaoqiu.exe'), fakeExecutable())
    writeFileSync(join(directory, '7za.exe'), fakeExecutable('7za'))
    writeFileSync(join(directory, 'aria2c.exe'), fakeExecutable('aria2'))
    writeFileSync(join(directory, 'manifest.json'), '{}')
    const withKicad = {
      ...manifest,
      tools: {
        ...manifest.tools,
        kicadOpenPoc: { available: true as const, executable: 'kicad-open-poc.exe', version: '0.2.0' },
      },
    }
    expect(() => { validateStagedNativeTools(directory, withKicad) })
      .toThrow(/advertises kicadOpenPoc but its executable is unusable/u)
    writeFileSync(join(directory, 'kicad-open-poc.exe'), fakeExecutable('kicad'))
    expect(() => { validateStagedNativeTools(directory, manifest) })
      .toThrow(/kicad-open-poc\.exe is staged but not in the manifest/u)
    expect(() => { validateStagedNativeTools(directory, withKicad) }).not.toThrow()
  })
})

describe('non-Windows packaging targets', () => {
  it('skips native-tool staging and downloads for macOS targets', async () => {
    const { prepareNativeToolsForTarget } = await import('../scripts/prepare-native-tools.ts')
    const messages: string[] = []
    const cacheRoot = workspace('non-windows-cache-')
    const environment = { ...process.env, DSH_DESKTOP_NATIVE_TOOLS_CACHE_DIR: cacheRoot }
    expect(await prepareNativeToolsForTarget('mac-arm64', environment, (message) => { messages.push(message) })).toBeUndefined()
    expect(await prepareNativeToolsForTarget('mac-x64', environment, (message) => { messages.push(message) })).toBeUndefined()
    expect(messages).toEqual([
      'desktop native tools: mac-arm64 has no native tools; nothing to stage',
      'desktop native tools: mac-x64 has no native tools; nothing to stage',
    ])
    expect(readdirSync(cacheRoot)).toEqual([])
  })
})
