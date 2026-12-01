/** Windows caption menu labels and native popup anchors, isolated from the Web client. */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { resolveDesktopLocale } from './locale.ts'
import { runPlaceOrderHandler } from './preload-place-order.ts'

/**
 * Mount the Windows caption menubar without moving focus out of the active editor.
 * @returns Language refresh and document teardown operations.
 */
export function installWindowsMenu(): { update(): void; dispose(): void } {
  const host = document.createElement('div')
  host.dataset.windowsMenu = ''
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = `
    :host { position: fixed; top: 0; left: var(--dsh-windows-menu-start, 48px); z-index: 1100;
      height: var(--dsh-windows-titlebar-height); display: flex; align-items: center;
      font-family: var(--dsw-font-family); -webkit-app-region: no-drag; }
    [role=menubar] { display: flex; gap: 2px; }
    button { height: 28px; padding: 0 10px; border: 0; border-radius: 6px;
      background: transparent; color: var(--dsw-alias-label-secondary);
      font: inherit; font-size: 14px; cursor: default; }
    button:hover, button[aria-expanded=true] { background: var(--dsw-alias-interactive-bg-hover);
      color: var(--dsw-alias-label-primary); }
    button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
    :host-context(html[data-input-modality='pointer']) button:focus-visible { outline-color: transparent; }
    [data-menu-notice] { position: fixed; top: calc(var(--dsh-windows-titlebar-height) + 4px);
      left: var(--dsh-windows-menu-start, 48px); max-width: 320px; padding: 6px 10px; border-radius: 6px;
      background: var(--dsw-alias-bg-base, #26262a); color: var(--dsw-alias-label-primary);
      font-size: 12.5px; line-height: 1.4; border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14));
      box-shadow: 0 8px 24px rgba(0,0,0,.35); }
    [data-menu-notice][hidden] { display: none; }
  `
  const bar = document.createElement('div')
  bar.setAttribute('role', 'menubar')
  let restoreEditor = (): void => {}
  const rememberEditor = (event: FocusEvent): void => {
    const target = event.composedPath()[0]
    if (!(target instanceof HTMLElement) || target === host || shadow.contains(target)) return
    if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)
      && !target.matches('[contenteditable="true"]')) return
    const selection = document.getSelection()
    const ranges = selection === null ? [] : Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    const input = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : undefined
    const start = input?.selectionStart
    const end = input?.selectionEnd
    const direction = input?.selectionDirection
    restoreEditor = () => {
      if (!target.isConnected) return
      target.focus({ preventScroll: true })
      if (input !== undefined && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined)
      else if (selection !== null && ranges.length > 0) {
        selection.removeAllRanges()
        for (const range of ranges) selection.addRange(range)
      }
    }
  }
  document.addEventListener('focusout', rememberEditor, true)
  const buttons: HTMLButtonElement[] = []
  const createButton = (name: string): HTMLButtonElement => {
    const index = buttons.length
    const button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('role', 'menuitem')
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.tabIndex = index === 0 ? 0 : -1
    button.addEventListener('pointerdown', (event) => { event.preventDefault() })
    button.addEventListener('mousedown', (event) => { event.preventDefault() })
    const open = async (): Promise<void> => {
      if (button.getAttribute('aria-expanded') === 'true') return
      const rect = button.getBoundingClientRect()
      button.setAttribute('aria-expanded', 'true')
      if (document.activeElement === host) restoreEditor()
      try { await ipcRenderer.invoke(DESKTOP_IPC.windowsMenu, name, rect.left, rect.bottom) }
      catch (error) { console.error('Desktop caption menu failed', error) }
      finally { button.setAttribute('aria-expanded', 'false') }
    }
    button.addEventListener('click', () => { void open() })
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        const step = event.key === 'ArrowLeft' ? -1 : 1
        const next = buttons[(buttons.indexOf(button) + step + buttons.length) % buttons.length]
        if (next === undefined) return
        button.tabIndex = -1
        next.tabIndex = 0
        next.focus()
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        void open()
      }
    })
    bar.append(button)
    buttons.push(button)
    return button
  }
  const applicationButton = createButton('application')
  const editButton = createButton('edit')

  // A caption menu entry that runs one plugin workflow. It is not a menu popup:
  // pressing it is the whole command, and the shell contributes no project
  // discovery, packaging or upload logic of its own.
  let messages = resolveDesktopLocale(document.documentElement.lang).messages
  const notice = document.createElement('div')
  notice.setAttribute('data-menu-notice', '')
  notice.setAttribute('role', 'status')
  notice.hidden = true
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  const showNotice = (text: string): void => {
    notice.textContent = text
    notice.hidden = false
    if (noticeTimer !== undefined) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => { notice.hidden = true }, 4000)
  }
  const orderButton = document.createElement('button')
  orderButton.type = 'button'
  orderButton.setAttribute('role', 'menuitem')
  orderButton.setAttribute('data-order', '')
  orderButton.tabIndex = -1
  orderButton.addEventListener('pointerdown', (event) => { event.preventDefault() })
  orderButton.addEventListener('mousedown', (event) => { event.preventDefault() })
  const runOrder = (): void => {
    // The plugin registers through `dshDesktop.registerPlaceOrder`; a page-set
    // global would not survive `contextIsolation`. No registration means no
    // plugin, which the notice says plainly.
    try {
      if (!runPlaceOrderHandler()) showNotice(messages.placeOrderUnavailable)
    } catch (error) {
      console.error('Desktop place order menu failed', error)
      showNotice(messages.placeOrderFailed)
    }
  }
  orderButton.addEventListener('click', runOrder)
  orderButton.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const step = event.key === 'ArrowLeft' ? -1 : 1
      const next = buttons[(buttons.indexOf(orderButton) + step + buttons.length) % buttons.length]
      if (next === undefined) return
      orderButton.tabIndex = -1
      next.tabIndex = 0
      next.focus()
    } else if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === ' ') {
      event.preventDefault()
      runOrder()
    }
  })
  bar.append(orderButton)
  buttons.push(orderButton)
  shadow.append(style, bar, notice)
  const mount = (): void => {
    // AppFrame owns this seat; boot readiness alone precedes the rendered application.
    if (document.querySelector('[data-shell-overlay]') === null) return
    document.body.append(host)
    observer.disconnect()
  }
  const observer = new MutationObserver(mount)
  observer.observe(document.body, { childList: true, subtree: true })
  mount()
  const update = (): void => {
    messages = resolveDesktopLocale(document.documentElement.lang).messages
    bar.setAttribute('aria-label', messages.menuBar)
    applicationButton.textContent = messages.application
    editButton.textContent = messages.edit
    orderButton.textContent = messages.order
    orderButton.setAttribute('aria-label', messages.order)
    orderButton.title = messages.order
  }
  update()
  return {
    update,
    dispose: () => {
      observer.disconnect()
      document.removeEventListener('focusout', rememberEditor, true)
      if (noticeTimer !== undefined) clearTimeout(noticeTimer)
      host.remove()
    },
  }
}
