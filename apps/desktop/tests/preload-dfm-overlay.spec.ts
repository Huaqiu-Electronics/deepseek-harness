// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { installDfmOverlaySync } from '../src/preload-dfm-overlay.ts'

const electron = vi.hoisted(() => ({ ipcRenderer: { send: vi.fn() } }))
vi.mock('electron', () => electron)

const RECTS = new WeakMap<Element, { x: number; y: number; width: number; height: number }>()

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    setTimeout(() => { callback(Date.now()) }, 0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => { clearTimeout(handle) })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const rect = RECTS.get(this) ?? { x: 0, y: 0, width: 0, height: 0 }
    return {
      ...rect,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
      toJSON: () => ({}),
    }
  })
})
afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('reports visible modal geometry and clears it when the dialog closes', async () => {
  const dispose = installDfmOverlaySync()
  expect(electron.ipcRenderer.send).not.toHaveBeenCalled()

  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  RECTS.set(dialog, { x: 533, y: 100, width: 900, height: 800 })
  document.body.append(dialog)
  await vi.advanceTimersByTimeAsync(0)

  expect(electron.ipcRenderer.send).toHaveBeenCalledWith(DESKTOP_IPC.dfmOverlay, [
    { x: 533, y: 100, width: 900, height: 800 },
  ])
  // No duplicate notification when an unrelated attribute mutates elsewhere.
  document.body.append(document.createElement('span'))
  await vi.advanceTimersByTimeAsync(0)
  expect(electron.ipcRenderer.send).toHaveBeenCalledTimes(1)

  dialog.remove()
  await vi.advanceTimersByTimeAsync(0)
  expect(electron.ipcRenderer.send).toHaveBeenLastCalledWith(DESKTOP_IPC.dfmOverlay, [])
  dispose()
})

it('ignores hidden tooltips and decorative masks while tracking menus', async () => {
  const mask = document.createElement('div')
  mask.setAttribute('aria-hidden', 'true')
  RECTS.set(mask, { x: 0, y: 0, width: 1920, height: 1047 })
  const tooltip = document.createElement('span')
  tooltip.setAttribute('role', 'tooltip')
  tooltip.style.visibility = 'hidden'
  RECTS.set(tooltip, { x: 700, y: 200, width: 120, height: 30 })
  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  RECTS.set(menu, { x: 740, y: 300, width: 200, height: 160 })
  document.body.append(mask, tooltip, menu)

  const dispose = installDfmOverlaySync()
  await vi.advanceTimersByTimeAsync(0)
  expect(electron.ipcRenderer.send).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.dfmOverlay, [
    { x: 740, y: 300, width: 200, height: 160 },
  ])
  dispose()
})
