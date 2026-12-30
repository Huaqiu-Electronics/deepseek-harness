/**
 * Typed wrapper around the `win32_host` Node-API addon (`native/win32-host`).
 *
 * The addon owns one Win32 concept — a child window placed inside the Electron
 * BrowserWindow's client area and the native application window registered under
 * it. It is loaded lazily and only on Windows: every other platform never touches
 * the `.node` file.
 */

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface NativeRect {
  x: number
  y: number
  width: number
  height: number
}

/** Bounds as measured by the renderer, in CSS pixels. */
export interface NativeBounds extends NativeRect {
  devicePixelRatio: number
}

export interface NativeHostInfo {
  hostHwnd: string
  dpi: number
  scaleFactor: number
  dprMatchesHost: boolean
  devicePixelRatio: number
  bounds: NativeRect
  clientSize: { width: number; height: number }
  visible: boolean
  zOrderSuspended?: boolean
  childHwnd: string | null
  childClientSize?: { width: number; height: number }
}

export interface VerifyResult {
  hostHwnd: string
  childHwnd: string
  hostAlive: boolean
  childAlive: boolean
  parentHwnd: string
  isChildOfHost: boolean
}

export interface RaiseResult {
  hostHwnd: string
  raised: boolean
  above: string
}

export interface ZOrderSuspensionResult {
  hostHwnd: string
  suspended: boolean
  zOrderChanged: boolean
}

export interface HitTestResult {
  hwnd: string
  className: string
  isHost: boolean
  isChild: boolean
  childHwnd: string
}

export interface Win32HostApi {
  readonly addonPath: string
  create(parentHwnd: string, bounds: NativeBounds): NativeHostInfo
  resize(hostHwnd: string, bounds: NativeBounds): NativeHostInfo
  registerChild(hostHwnd: string, childHwnd: string): NativeHostInfo
  unregisterChild(hostHwnd: string): NativeHostInfo
  findChild(hostHwnd: string): { hwnd: string } | null
  setVisible(hostHwnd: string, visible: boolean): { hostHwnd: string; visible: boolean }
  raise(hostHwnd: string): RaiseResult
  /** Hide the host (or restore it) while a DOM overlay is active; a WS_CHILD paints above its parent's DOM regardless of z-order. */
  setZOrderSuspended(hostHwnd: string, suspended: boolean): ZOrderSuspensionResult
  hitTest(hostHwnd: string): HitTestResult
  getInfo(hostHwnd: string): NativeHostInfo
  destroy(hostHwnd: string): void
  verify(hostHwnd: string, childHwnd: string): VerifyResult
  shutdown(): { destroyed: number }
}

const HEX_HWND = /^0x[0-9A-Fa-f]{1,16}$/

interface RawAddon {
  create(parentHwnd: string, bounds: Record<string, number>): NativeHostInfo
  resize(hostHwnd: string, bounds: Record<string, number>): NativeHostInfo
  registerChild(hostHwnd: string, childHwnd: string): NativeHostInfo
  unregisterChild(hostHwnd: string): NativeHostInfo
  findChild(hostHwnd: string): { hwnd: string } | null
  setVisible(hostHwnd: string, visible: boolean): { hostHwnd: string; visible: boolean }
  raise(hostHwnd: string): RaiseResult
  /** Hide the host (or restore it) while a DOM overlay is active; a WS_CHILD paints above its parent's DOM regardless of z-order. */
  setZOrderSuspended(hostHwnd: string, suspended: boolean): ZOrderSuspensionResult
  hitTest(hostHwnd: string): HitTestResult
  getInfo(hostHwnd: string): NativeHostInfo
  destroy(hostHwnd: string): boolean
  verify(hostHwnd: string, childHwnd: string): VerifyResult
  shutdown(): { destroyed: number }
}

/** Locations searched for `win32_host.node`, in order. */
export function win32HostAddonCandidates(): string[] {
  const candidates: string[] = []
  if (process.env.DSH_WIN32_HOST_ADDON !== undefined && process.env.DSH_WIN32_HOST_ADDON !== '') {
    candidates.push(process.env.DSH_WIN32_HOST_ADDON)
  }
  // Packaged: extraResources places the addon beside app.asar under resources/native.
  if (process.resourcesPath !== undefined && process.resourcesPath !== '') {
    candidates.push(join(process.resourcesPath, 'native', 'win32-host', 'win32_host.node'))
  }
  // Repository / development layout: src/ and lib/ are both one level under apps/desktop.
  try {
    candidates.push(fileURLToPath(new URL('../native/win32-host/build/Release/win32_host.node', import.meta.url)))
  } catch {
    // import.meta.url is unavailable in a CJS evaluation context; the other candidates still apply.
  }
  return candidates
}

/** Absolute path of the built addon, or undefined when it has not been built for this checkout. */
export function resolveWin32HostAddon(): string | undefined {
  if (process.platform !== 'win32') return undefined
  return win32HostAddonCandidates().find(candidate => existsSync(candidate))
}

let cached: Win32HostApi | undefined

export function loadWin32Host(addonPath: string): Win32HostApi {
  const native = createRequire(import.meta.url)(addonPath) as RawAddon
  const assertHwnd = (value: string, label: string): string => {
    if (typeof value !== 'string' || !HEX_HWND.test(value)) throw new TypeError(`${label} is not an HWND: ${String(value)}`)
    return value
  }
  return {
    addonPath,
    create: (parentHwnd, bounds) => native.create(assertHwnd(parentHwnd, 'parentHwnd'), { ...bounds }),
    resize: (hostHwnd, bounds) => native.resize(assertHwnd(hostHwnd, 'hostHwnd'), { ...bounds }),
    registerChild: (hostHwnd, childHwnd) => native.registerChild(assertHwnd(hostHwnd, 'hostHwnd'), assertHwnd(childHwnd, 'childHwnd')),
    unregisterChild: hostHwnd => native.unregisterChild(assertHwnd(hostHwnd, 'hostHwnd')),
    findChild: hostHwnd => native.findChild(assertHwnd(hostHwnd, 'hostHwnd')),
    setVisible: (hostHwnd, visible) => native.setVisible(assertHwnd(hostHwnd, 'hostHwnd'), visible),
    raise: hostHwnd => native.raise(assertHwnd(hostHwnd, 'hostHwnd')),
    setZOrderSuspended: (hostHwnd, suspended) => native.setZOrderSuspended(assertHwnd(hostHwnd, 'hostHwnd'), suspended),
    hitTest: hostHwnd => native.hitTest(assertHwnd(hostHwnd, 'hostHwnd')),
    getInfo: hostHwnd => native.getInfo(assertHwnd(hostHwnd, 'hostHwnd')),
    destroy: (hostHwnd) => { native.destroy(assertHwnd(hostHwnd, 'hostHwnd')) },
    verify: (hostHwnd, childHwnd) => native.verify(assertHwnd(hostHwnd, 'hostHwnd'), assertHwnd(childHwnd, 'childHwnd')),
    shutdown: () => native.shutdown(),
  }
}

/** Loads the addon once; throws a readable error when the platform or the build output is missing. */
export function win32Host(): Win32HostApi {
  if (cached !== undefined) return cached
  if (process.platform !== 'win32') throw new Error(`native window embedding is not available on ${process.platform}`)
  const addonPath = resolveWin32HostAddon()
  if (addonPath === undefined) {
    throw new Error(`win32_host.node was not found; looked in:\n  ${win32HostAddonCandidates().join('\n  ')}`)
  }
  cached = loadWin32Host(addonPath)
  return cached
}

/** Whether this DSH desktop instance can embed a native window (Windows with the addon built). */
export function win32HostAvailable(): boolean {
  if (process.platform !== 'win32') return false
  try {
    win32Host()
    return true
  } catch {
    return false
  }
}

/** BrowserWindow.getNativeWindowHandle() returns raw pointer bytes; the addon speaks hex strings. */
export function handleToHex(buffer: Buffer): string {
  if (buffer.length >= 8) return `0x${buffer.readBigUInt64LE(0).toString(16).toUpperCase()}`
  return `0x${buffer.readUInt32LE(0).toString(16).toUpperCase()}`
}
