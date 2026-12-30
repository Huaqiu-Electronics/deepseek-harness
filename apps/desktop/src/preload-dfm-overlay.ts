/**
 * Reports visible DOM overlays to the main process so the embedded Win32 HQDFM
 * window can yield while a modal/menu/tooltip covers the DFM area.
 *
 * The host HWND is deliberately placed above Chromium's web-content window so
 * HQDFM receives paint and mouse input inside its rectangle. CSS z-index cannot
 * cross HWND boundaries, so a dialog portalled to document.body would otherwise
 * be hidden behind HQDFM. Sending overlay rectangles lets the main process
 * lower the host only while an overlay actually overlaps the DFM bounds.
 */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

/** Overlays painted in Chromium's web-content window that must appear above HQDFM. */
const OVERLAY_SELECTOR = '[role="dialog"][aria-modal="true"], [role="menu"], [role="tooltip"], [data-shortcut-modal]'
const OBSERVED_ATTRIBUTES = ['role', 'aria-modal', 'aria-hidden', 'data-shortcut-modal', 'style', 'hidden']

interface OverlayRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function visibleOverlayRects(): OverlayRect[] {
  const rects: OverlayRect[] = []
  for (const element of document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)) {
    if (element.closest('[hidden], [inert]') !== null) continue
    if (element.getAttribute('aria-hidden') === 'true') continue
    const style = getComputedStyle(element)
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    rects.push({
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    })
  }
  return rects
}

/** Starts observing DOM overlay changes; returns a disposer for teardown. */
export function installDfmOverlaySync(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  let last = ''
  let frame: number | undefined
  const flush = (): void => {
    frame = undefined
    const rects = visibleOverlayRects()
    const serialized = JSON.stringify(rects)
    if (serialized === last) return
    last = serialized
    ipcRenderer.send(DESKTOP_IPC.dfmOverlay, rects)
  }
  const schedule = (): void => {
    if (frame !== undefined) return
    frame = requestAnimationFrame(flush)
  }
  const observer = new MutationObserver(schedule)
  const observe = (): void => {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    })
    schedule()
  }
  const root = document.documentElement as HTMLElement | null
  if (root !== null) observe()
  else document.addEventListener('DOMContentLoaded', observe, { once: true })
  window.addEventListener('resize', schedule)
  window.addEventListener('scroll', schedule, true)
  return () => {
    observer.disconnect()
    document.removeEventListener('DOMContentLoaded', observe)
    window.removeEventListener('resize', schedule)
    window.removeEventListener('scroll', schedule, true)
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
