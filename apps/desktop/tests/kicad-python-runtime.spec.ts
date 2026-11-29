/** Desktop-owned KiCad Python runtime: resolution, validation, and environment injection. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyKiCadPythonRuntime,
  describeKiCadPythonRuntime,
  describeProbe,
  KICAD_PYTHON_ENV,
  KICAD_PYTHON_MANIFEST,
  KICAD_PYTHON_RUNTIME_ENV,
  KICAD_PYTHON_SITE_ENV,
  kiCadPythonProbeEnvironment,
  loadKiCadPythonRuntime,
  parseKiCadPythonPayloadManifest,
  readKiCadPythonPayload,
  resolveKiCadPythonPayload,
  validateKiCadPython,
  type KiCadPythonRuntime,
} from '../src/kicad-python-runtime.ts'

const roots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-kicad-python-'))
  roots.push(root)
  return root
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kicadPython: '0.9.2',
    python: '3.12.14',
    executable: 'dependencies/python/python.exe',
    sitePackages: 'dependencies/python-kicad/site-packages',
    packages: { 'kicad-python': '0.9.2', pynng: '0.9.0' },
    ...overrides,
  }
}

const healthyProbe = {
  python: '3.12.14',
  kicadPython: '0.9.2',
  apiVersion: '10.0.8-0-ge432beac26',
  imports: { kipy: true, 'google.protobuf': true, pynng: true, zstandard: true, jsonschema: true },
  errors: {},
}

const payload = resolveKiCadPythonPayload('C:\\resources\\runtime\\primary-runtime',
  parseKiCadPythonPayloadManifest(manifest())!)

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('payload manifest', () => {
  it('accepts the build-written manifest', () => {
    expect(parseKiCadPythonPayloadManifest(manifest())).toEqual({
      kicadPython: '0.9.2',
      python: '3.12.14',
      executable: 'dependencies/python/python.exe',
      sitePackages: 'dependencies/python-kicad/site-packages',
      packages: { 'kicad-python': '0.9.2', pynng: '0.9.0' },
    })
  })

  it('rejects malformed or partial manifests instead of trusting them', () => {
    for (const broken of [
      undefined,
      null,
      [],
      manifest({ kicadPython: 'latest' }),
      manifest({ executable: '' }),
      manifest({ sitePackages: '' }),
      manifest({ packages: {} }),
      manifest({ packages: { kicad: 1 } }),
      manifest({ python: 312 }),
    ]) {
      expect(parseKiCadPythonPayloadManifest(broken)).toBeUndefined()
    }
  })

  it('resolves both paths inside the payload root', () => {
    expect(payload.executablePath.endsWith(join('dependencies', 'python', 'python.exe'))).toBe(true)
    expect(payload.sitePackages.endsWith(join('dependencies', 'python-kicad', 'site-packages'))).toBe(true)
    expect(payload.expectedVersion).toBe('0.9.2')
  })

  it('reports a payload without a manifest as absent rather than failing', async () => {
    expect(await readKiCadPythonPayload(scratch())).toBeUndefined()
    expect((await loadKiCadPythonRuntime(scratch(), process.env)).available).toBe(false)
  })

  it('reports a missing primary runtime directory without throwing', async () => {
    const runtime = await loadKiCadPythonRuntime(undefined, process.env)
    expect(runtime.available).toBe(false)
    expect(runtime.failure).toContain('primary runtime')
  })
})

describe('probe interpretation', () => {
  it('marks a fully importable pinned payload available', () => {
    const runtime = describeProbe(payload, healthyProbe)
    expect(runtime.available).toBe(true)
    expect(runtime.source).toBe('bundled')
    expect(runtime.capabilities.ipcClient).toBe(true)
    expect(runtime.kicadPythonVersion).toBe('0.9.2')
    expect(runtime.apiVersion).toBe('10.0.8-0-ge432beac26')
  })

  it('names the module that failed to import', () => {
    const runtime = describeProbe(payload, {
      ...healthyProbe,
      imports: { ...healthyProbe.imports, pynng: false },
      errors: { pynng: 'ImportError: DLL load failed while importing _nng' },
    })
    expect(runtime.available).toBe(false)
    expect(runtime.capabilities.ipcClient).toBe(false)
    expect(runtime.failure).toContain('pynng')
    expect(runtime.failure).toContain('DLL load failed')
  })

  it('rejects a version drift from the lock', () => {
    const runtime = describeProbe(payload, { ...healthyProbe, kicadPython: '0.9.3' })
    expect(runtime.available).toBe(false)
    expect(runtime.failure).toContain('expected 0.9.2')
  })

  it('rejects a payload that cannot report its own version', () => {
    const runtime = describeProbe(payload, { ...healthyProbe, kicadPython: undefined })
    expect(runtime.available).toBe(false)
  })
})

describe('validation', () => {
  it('degrades when the interpreter the manifest names does not exist', async () => {
    const root = scratch()
    writeFileSync(join(root, KICAD_PYTHON_MANIFEST), JSON.stringify(manifest()))
    const runtime = await loadKiCadPythonRuntime(root, process.env)
    expect(runtime.available).toBe(false)
    expect(runtime.failure).toContain('not readable')
  })

  it('degrades when the isolated site-packages directory is missing', async () => {
    const root = scratch()
    mkdirSync(join(root, 'dependencies', 'python'), { recursive: true })
    writeFileSync(join(root, 'dependencies', 'python', 'python.exe'), '')
    writeFileSync(join(root, KICAD_PYTHON_MANIFEST), JSON.stringify(manifest()))
    const runtime = await loadKiCadPythonRuntime(root, process.env)
    expect(runtime.available).toBe(false)
    expect(runtime.failure).toContain('site-packages')
  })

  it('reports an interpreter that cannot run the probe', async () => {
    const root = scratch()
    mkdirSync(join(root, 'dependencies', 'python-kicad', 'site-packages'), { recursive: true })
    mkdirSync(join(root, 'dependencies', 'python'), { recursive: true })
    // An empty file is not executable, so the probe must fail without throwing.
    writeFileSync(join(root, 'dependencies', 'python', 'python.exe'), '')
    writeFileSync(join(root, KICAD_PYTHON_MANIFEST), JSON.stringify(manifest()))
    const runtime = await loadKiCadPythonRuntime(root, process.env)
    expect(runtime.available).toBe(false)
    expect(runtime.failure).toContain('probe failed')
  })

  it('treats a missing manifest as an unavailable capability, never an exception', async () => {
    const root = scratch()
    await expect(readKiCadPythonPayload(root)).resolves.toBeUndefined()
    const runtime = await validateKiCadPython({
      executablePath: join(root, 'missing.exe'),
      sitePackages: root,
      expectedVersion: '0.9.2',
      manifest: parseKiCadPythonPayloadManifest(manifest())!,
    }, { environment: process.env })
    expect(runtime.available).toBe(false)
  })
})

describe('probe environment', () => {
  it('keeps the isolated directory first and never mutates the input', () => {
    const base = { PATH: 'C:\\Windows', PYTHONPATH: 'C:\\inherited' }
    const environment = kiCadPythonProbeEnvironment(base, 'C:\\payload\\site-packages')
    expect(environment.PYTHONPATH).toBe(`C:\\payload\\site-packages${process.platform === 'win32' ? ';' : ':'}C:\\inherited`)
    expect(environment.PYTHONNOUSERSITE).toBe('1')
    expect(base).toEqual({ PATH: 'C:\\Windows', PYTHONPATH: 'C:\\inherited' })
  })

  it('sets no KiCad IPC socket or token', () => {
    const environment = kiCadPythonProbeEnvironment({}, 'C:\\payload\\site-packages')
    expect(environment.KICAD_API_SOCKET).toBeUndefined()
    expect(environment.KICAD_API_TOKEN).toBeUndefined()
  })
})

describe('environment injection', () => {
  const ready: KiCadPythonRuntime = {
    available: true,
    source: 'bundled',
    executablePath: 'C:\\Program Files\\DSH\\resources\\runtime\\primary-runtime\\dependencies\\python\\python.exe',
    sitePackages: 'C:\\Program Files\\DSH\\resources\\runtime\\primary-runtime\\dependencies\\python-kicad\\site-packages',
    pythonVersion: '3.12.14',
    kicadPythonVersion: '0.9.2',
    apiVersion: '10.0.8-0-ge432beac26',
    capabilities: { ipcClient: true },
  }

  it('injects the validated interpreter and the read-only capability', () => {
    const environment = applyKiCadPythonRuntime(ready, { PATH: 'C:\\Windows' })
    expect(environment[KICAD_PYTHON_ENV]).toBe(ready.executablePath)
    expect(environment[KICAD_PYTHON_SITE_ENV]).toBe(ready.sitePackages)
    expect(environment.PATH).toBe('C:\\Windows')
    expect(JSON.parse(String(environment[KICAD_PYTHON_RUNTIME_ENV]))).toEqual({
      available: true,
      source: 'bundled',
      executablePath: ready.executablePath,
      sitePackages: ready.sitePackages,
      version: '3.12.14',
      kicadPythonVersion: '0.9.2',
      apiVersion: '10.0.8-0-ge432beac26',
      capabilities: { ipcClient: true },
    })
  })

  it('never overrides an explicitly supplied interpreter', () => {
    const base = { [KICAD_PYTHON_ENV]: 'C:\\Python311\\python.exe' }
    expect(applyKiCadPythonRuntime(ready, base)).toBe(base)
  })

  it('treats a blank inherited value as absent', () => {
    const environment = applyKiCadPythonRuntime(ready, { [KICAD_PYTHON_ENV]: '  ' })
    expect(environment[KICAD_PYTHON_ENV]).toBe(ready.executablePath)
  })

  it('injects nothing when the capability is unavailable', () => {
    const base = { PATH: 'C:\\Windows' }
    const unavailable: KiCadPythonRuntime = { available: false, source: 'unavailable', capabilities: { ipcClient: false }, failure: 'no payload' }
    expect(applyKiCadPythonRuntime(unavailable, base)).toBe(base)
  })

  it('carries no IPC socket or token into the child environment', () => {
    const environment = applyKiCadPythonRuntime(ready, {})
    expect(environment.KICAD_API_SOCKET).toBeUndefined()
    expect(environment.KICAD_API_TOKEN).toBeUndefined()
  })
})

describe('log summary', () => {
  it('names the versions and the interpreter when ready', () => {
    const summary = describeKiCadPythonRuntime({
      available: true,
      source: 'bundled',
      executablePath: 'C:\\runtime\\python.exe',
      pythonVersion: '3.12.14',
      kicadPythonVersion: '0.9.2',
      apiVersion: '10.0.8-0-ge432beac26',
      capabilities: { ipcClient: true },
    })
    expect(summary).toContain('kicad-python 0.9.2')
    expect(summary).toContain('KiCad API 10.0.8-0-ge432beac26')
    expect(summary).toContain('Python 3.12.14')
  })

  it('reports the actual failure when unavailable', () => {
    expect(describeKiCadPythonRuntime({
      available: false, source: 'unavailable', capabilities: { ipcClient: false }, failure: 'no kicad-python.json',
    })).toBe('desktop KiCad Python runtime unavailable: no kicad-python.json')
  })
})
