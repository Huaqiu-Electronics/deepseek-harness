/** Document-start bridge that runs the host-approved Browser guest customization in the page's main world. */
import { ipcRenderer, webFrame } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

function withinSameOriginFrame(): boolean {
  if (process.isMainFrame) return true
  try {
    return location.origin !== 'null' && window.top !== null && window.top.location.origin === location.origin
  } catch {
    // A cross-origin ancestor cannot be read and is never customized.
    return false
  }
}

if (withinSameOriginFrame()) {
  const source: unknown = ipcRenderer.sendSync(DESKTOP_IPC.browserCustomizationSource)
  if (typeof source === 'string' && source.length > 0) {
    void webFrame.executeJavaScript(source).catch((error: unknown) => {
      // Host and path only: the query string can carry an order token.
      console.warn('desktop browser customization failed', `${location.hostname}${location.pathname}`, error)
    })
  }
}
