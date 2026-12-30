import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({
  create: vi.fn(),
  resize: vi.fn(),
  registerChild: vi.fn(),
  unregisterChild: vi.fn(),
  findChild: vi.fn(),
  setVisible: vi.fn(),
  raise: vi.fn(),
  setZOrderSuspended: vi.fn(),
  hitTest: vi.fn(),
  getInfo: vi.fn(),
  destroy: vi.fn(),
  verify: vi.fn(),
  shutdown: vi.fn(),
}))
vi.mock('../src/win32-host.ts', () => ({
  win32HostAvailable: () => true,
  win32Host: () => native,
  handleToHex: () => '0x9999',
}))

class FakeChild extends EventEmitter {
  pid = 4242
  exitCode: number | null = null
  killed = false
  stdout = new PassThrough()
  stderr = new PassThrough()
  stdin = new PassThrough()

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      const command = JSON.parse(String(chunk).trim()) as { type: string }
      if (command.type === 'attach') {
        this.stdout.write(`${JSON.stringify({ type: 'attached', hwnd: '0x2222' })}\n`)
      } else if (command.type === 'quit') {
        this.exitCode = 0
        this.emit('exit', 0, null)
      }
    })
  }
}

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))

import { DesktopDfmHost } from '../src/dfm-host.ts'

const HOST = '0x1111'
const DFM_BOUNDS = { x: 696, y: 0, width: 1169, height: 1000, devicePixelRatio: 1 }
// A centered settings panel that overlaps the DFM area, just like the reported screenshot.
const SETTINGS_RECT = { x: 533, y: 100, width: 900, height: 800 }
const GUARD_TICKS = 220 // z-order guard runs every 150ms

beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'win32', resourcesPath: '' })
  const child = new FakeChild()
  spawn.mockImplementation(() => {
    queueMicrotask(() => child.stdout.write(`${JSON.stringify({ type: 'ready', hwnd: '0x2222' })}\n`))
    return child
  })
  native.create.mockReturnValue({
    hostHwnd: HOST, dpi: 96, scaleFactor: 1, dprMatchesHost: true, devicePixelRatio: 1,
    bounds: DFM_BOUNDS, clientSize: { width: 1169, height: 1000 }, visible: false, childHwnd: null,
  })
  native.resize.mockReturnValue({ hostHwnd: HOST })
  native.registerChild.mockReturnValue({ hostHwnd: HOST })
  native.setVisible.mockReturnValue({ hostHwnd: HOST, visible: false })
  native.raise.mockReturnValue({ hostHwnd: HOST, raised: true, above: '0x0' })
  native.setZOrderSuspended.mockReturnValue({ hostHwnd: HOST, suspended: false, zOrderChanged: true })
  native.hitTest.mockReturnValue({ hwnd: '0x2222', className: 'Qt5QWindowIcon', isHost: false, isChild: true, childHwnd: '0x2222' })
  native.verify.mockReturnValue({ hostHwnd: HOST, childHwnd: '0x2222', hostAlive: true, childAlive: true, parentHwnd: HOST, isChildOfHost: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function startHost(): Promise<DesktopDfmHost> {
  const host = new DesktopDfmHost({
    window: () => ({ isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8) }) as never,
    resolveExecutable: () => ({ executablePath: process.execPath, workingDirectory: process.cwd() }),
  })
  await host.start({ token: null, userId: null, gerberPath: 'C:/tmp/gerber', bounds: DFM_BOUNDS })
  host.setVisible(true)
  native.raise.mockClear()
  native.setZOrderSuspended.mockClear()
  return host
}

it('hides the host while a DOM overlay overlaps the DFM area and restores it on close', async () => {
  const host = await startHost()
  host.setOverlayRects([SETTINGS_RECT])

  expect(native.setZOrderSuspended).toHaveBeenCalledWith(HOST, true)
  await new Promise(resolve => setTimeout(resolve, GUARD_TICKS))
  // The 150ms z-order guard must not raise the host above the dialog.
  expect(native.raise).not.toHaveBeenCalled()

  host.setOverlayRects([])
  expect(native.setZOrderSuspended).toHaveBeenLastCalledWith(HOST, false)
  await new Promise(resolve => setTimeout(resolve, GUARD_TICKS))
  expect(native.raise).toHaveBeenCalled()

  await host.stop()
})

it('ignores overlays outside the DFM bounds and while the host is hidden', async () => {
  const host = await startHost()
  host.setOverlayRects([{ x: 0, y: 0, width: 200, height: 200 }])
  expect(native.setZOrderSuspended).not.toHaveBeenCalled()

  host.setOverlayRects([SETTINGS_RECT])
  expect(native.setZOrderSuspended).toHaveBeenCalledExactlyOnceWith(HOST, true)

  host.setVisible(false)
  expect(native.setZOrderSuspended).toHaveBeenLastCalledWith(HOST, false)
  await new Promise(resolve => setTimeout(resolve, GUARD_TICKS))
  expect(native.raise).not.toHaveBeenCalled()

  await host.stop()
})

it('applies an already-active overlay when the DFM host becomes visible', async () => {
  const host = await startHost()
  host.setVisible(false)
  native.setZOrderSuspended.mockClear()
  host.setOverlayRects([SETTINGS_RECT])
  expect(native.setZOrderSuspended).not.toHaveBeenCalled()

  host.setVisible(true)
  expect(native.setZOrderSuspended).toHaveBeenCalledExactlyOnceWith(HOST, true)
  await host.stop()
})
