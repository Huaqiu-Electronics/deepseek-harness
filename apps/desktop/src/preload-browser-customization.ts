/** Document-start bridge that runs the host-approved customization in the page's main world. */
import { ipcRenderer, webFrame } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'

// Only web documents can match a bundle. Application documents use dsh-app:// and
// Browser guests start on about:blank, so neither pays for a synchronous request.
function isWebDocument(): boolean {
  return location.protocol === 'https:' || location.protocol === 'http:'
}

if (isWebDocument()) {
  const source: unknown = ipcRenderer.sendSync(DESKTOP_IPC.browserCustomizationSource)
  if (typeof source === 'string' && source.length > 0) {
    void webFrame.executeJavaScript(source).catch((error: unknown) => {
      // Host and path only: the query string can carry an order token.
      console.warn('desktop browser customization failed', `${location.hostname}${location.pathname}`, error)
    })
  }
}
