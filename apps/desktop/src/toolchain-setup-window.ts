/**
 * The dedicated toolchain setup window (`docs/tasks/dedicated-window.md` §4, option A).
 *
 * The installer hands off to the *application*, and the application opens this
 * one window: a second `BrowserWindow` in the existing process, loading the
 * existing frontend at a URL the client plugin recognises, backed by the existing
 * Host. No second application, no second runtime, and no second source of truth
 * for installation state — the window is another view of the same controller.
 *
 * Two behaviours matter and are decided here, not in the renderer:
 *   - **One window.** `open()` focuses the window it already has; a repeated
 *     handoff (an installer run twice) never stacks two installation surfaces.
 *   - **Closing is not quitting.** The window is independent: closing it leaves
 *     the application, the Host and any running download untouched, which is what
 *     §5 asks for. Only the explicit "Cancel installation" button cancels.
 */

/** Command-line flag the installer passes when it handed a selection to the app. */
export const TOOLCHAIN_SETUP_ARG = '--hardware-toolchain-setup'

/** Query flag the client plugin keys its dedicated presentation on. */
export const TOOLCHAIN_SETUP_QUERY = 'hardware-toolchain-setup=1'

/** The parts of a `BrowserWindow` this module uses, so a test can supply its own. */
export interface SetupWindowLike {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  close(): void
  loadURL(url: string): Promise<void>
  on(event: 'closed', listener: () => void): unknown
  once(event: 'ready-to-show', listener: () => void): unknown
  readonly webContents: { readonly id: number }
}

/**
 * Owns the lifecycle of the single setup window.
 *
 * Construction is lazy on every level: the window is created on the first
 * `open()`, so an ordinary launch pays nothing, and a closed window is simply
 * absent rather than an empty shell.
 */
export class DesktopToolchainSetupWindow {
  private window: SetupWindowLike | undefined
  private pending: Promise<void> | undefined

  /**
   * @param options.create - builds the window with the shell's own normal options.
   * @param options.applicationUrl - the workspace URL; the query flag is appended.
   */
  constructor(private readonly options: {
    readonly create: () => SetupWindowLike
    readonly applicationUrl: string
  }) {}

  /** URL the window loads: the same frontend, tagged for the setup presentation. */
  get url(): string {
    const url = new URL(this.options.applicationUrl)
    url.search = TOOLCHAIN_SETUP_QUERY
    return url.href
  }

  /** Is this window still on screen? */
  isOpen(): boolean {
    return this.window !== undefined && !this.window.isDestroyed()
  }

  /** Does this web contents belong to the setup window? */
  owns(webContentsId: number): boolean {
    return this.isOpen() && this.window?.webContents.id === webContentsId
  }

  /** The window, when one exists — for parenting a dialog or reading its state. */
  current(): SetupWindowLike | undefined {
    return this.isOpen() ? this.window : undefined
  }

  /**
   * Show the setup window, creating it the first time.
   *
   * Serialised through `pending`: a launch flag and a second-instance event can
   * both arrive during the first load, and two `loadURL` calls on one window
   * would race.
   * @returns once the window is visible, or immediately when one already was.
   */
  async open(): Promise<void> {
    if (this.isOpen()) {
      this.reveal()
      return
    }
    if (this.pending !== undefined) return this.pending
    this.pending = (async () => {
      const window = this.options.create()
      this.window = window
      window.on('closed', () => { if (this.window === window) this.window = undefined })
      window.once('ready-to-show', () => {
        if (!window.isDestroyed()) window.show()
      })
      try {
        await window.loadURL(this.url)
        if (!window.isDestroyed()) window.show()
      } catch (error) {
        // A failed load leaves an empty window behind, which is worse than none:
        // the installer's request stays on disk and the next launch retries it.
        if (!window.isDestroyed()) window.close()
        if (this.window === window) this.window = undefined
        throw error
      }
    })().finally(() => { this.pending = undefined })
    return this.pending
  }

  /** Bring an existing setup window forward, without creating one. */
  reveal(): void {
    const window = this.current()
    if (window === undefined) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  /**
   * Close the window (the user's own exit), leaving the application running.
   *
   * The renderer asks for this through IPC; nothing here touches a job.
   */
  close(): void {
    const window = this.current()
    if (window === undefined) return
    this.window = undefined
    if (!window.isDestroyed()) window.close()
  }

  /** Drop the reference during shutdown, without asking the renderer anything. */
  dispose(): void {
    this.window = undefined
    this.pending = undefined
  }
}
