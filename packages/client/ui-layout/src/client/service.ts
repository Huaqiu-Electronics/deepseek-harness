/**
 * LayoutController: the cross-plugin panel-action face behind ctx.layout.
 * Panel geometry and main-panel selection live in the root layout store;
 * the current-session selection lives with the runtime sessions service, and
 * the per-session active view dissolved into ui-conversation's session store
 * (its only consumer). What remains here is the contract other plugins'
 * apply worlds reach for panel transitions (main-panel selection and sidebar toggle,
 * right-panel show/hide from ui-sidebar-right) — writes stay inside the
 * store's declared action set, shared with the root registration.
 */
import type { BoundActions, HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { createLayoutStore, LayoutEdge, LayoutInsets, LayoutReservation } from './stores.ts'
export type { LayoutEdge, LayoutInsets, LayoutReservation } from './stores.ts'

/** Identity shared by a sidebar panel entry and its main-slot occupant. */
export type MainPanelId = Branded<'MainPanelId'>

/** Root-scoped navigation state exposed to panel-aware components. */
export interface PanelInfo {
  /** Selected global panel; null displays the current Conversation. */
  readonly activePanelId: MainPanelId | null
}

/** The layout store's bound action set (framework-baked, draft params peeled). */
export type PanelActions = BoundActions<ReturnType<typeof createLayoutStore>>

/** Live store slices the reservation observables project without rebuilding snapshots. */
export interface LayoutReservationSource {
  getSnapshot(): { reservations: readonly LayoutReservation[]; insets: LayoutInsets }
  subscribe(listener: () => void): () => void
}

/** Panel navigation and geometry actions exposed through ctx.layout. */
export interface ILayout {
  /** Selected central panel from the same root store used by `usePanelInfo`. */
  readonly panelInfo: HostObservable<PanelInfo>
  /** Active runtime reservations, stable between changes. */
  readonly reservations: HostObservable<readonly LayoutReservation[]>
  /** Aggregated space the frame leaves free, stable between changes. */
  readonly insets: HostObservable<LayoutInsets>
  /**
   * Reserve frame space for a plugin surface until the returned disposer runs.
   * Hold the disposer in the caller's `ctx.effect`, so plugin unload releases it.
   * Re-registering the same owner and edge replaces the earlier size.
   * @throws TypeError for an invalid owner or edge, RangeError for an invalid size.
   */
  reserve(reservation: LayoutReservation): () => void
  /**
   * Select a global central panel without changing the current Session.
   * @param panelId - registered main key, or null to show the Conversation.
   * @throws if the selected main key is not registered; preserves the current selection.
   */
  selectPanel(panelId: MainPanelId | null): void
  /**
   * Start an asynchronous navigation, superseding any earlier pending navigation.
   * @returns a signal aborted by the next navigation or layout disposal; check it before committing UI state.
   */
  beginNavigation(): AbortSignal
  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void
  /**
   * Report the right panel's presentation without changing its expanded state.
   * @param track - whether the normal panel width reserves a grid track,
   *   including beneath a fullscreen overlay.
   * @param fullscreen - whether the panel covers the frame and hides its outer
   *   resize handle; independent of the underlying grid track.
   */
  openRightbar(track: boolean, fullscreen: boolean): void
  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void
}

const EDGES: readonly LayoutEdge[] = ['left', 'right', 'top', 'bottom']
const MAX_RESERVATION = 10_000
const NO_RESERVATIONS: readonly LayoutReservation[] = []
const NO_INSETS: LayoutInsets = { left: 0, right: 0, top: 0, bottom: 0 }
const EMPTY_SOURCE: LayoutReservationSource = {
  getSnapshot: () => ({ reservations: NO_RESERVATIONS, insets: NO_INSETS }),
  subscribe: () => () => {},
}

/** Cross-plugin panel-action face (ctx.layout). */
export class LayoutController implements ILayout {
  private navigation = new AbortController()
  private readonly tokens = new Map<string, number>()
  private nextToken = 0
  readonly reservations: HostObservable<readonly LayoutReservation[]>
  readonly insets: HostObservable<LayoutInsets>

  /**
   * @param panels - actions of the instance shared with the root entry.
   * @param hasMainPanel - checks the live main-slot registry for a panel id.
   * @param panelInfo - root store's shared central-panel selection source.
   * @param source - root store's reservation projections; omitted in tests that
   *   only exercise panel actions.
   */
  constructor(
    private readonly panels: PanelActions,
    private readonly hasMainPanel: (id: MainPanelId) => boolean,
    readonly panelInfo: HostObservable<PanelInfo>,
    source: LayoutReservationSource = EMPTY_SOURCE,
  ) {
    this.reservations = {
      getSnapshot: () => source.getSnapshot().reservations,
      subscribe: listener => source.subscribe(listener),
    }
    this.insets = {
      getSnapshot: () => source.getSnapshot().insets,
      subscribe: listener => source.subscribe(listener),
    }
  }

  /** Select a global panel or return to the Conversation. */
  selectPanel(panelId: MainPanelId | null): void {
    if (panelId !== null && !this.hasMainPanel(panelId)) {
      throw new Error(`layout.selectPanel: main panel "${panelId}" is not registered`)
    }
    this.navigation.abort()
    this.panels.selectPanel(panelId)
  }

  /** @returns the new pending navigation's cancellation signal. */
  beginNavigation(): AbortSignal {
    this.navigation.abort()
    this.navigation = new AbortController()
    return this.navigation.signal
  }

  /** Invalidate pending navigations and release every held reservation on unload. */
  dispose(): void {
    this.navigation.abort()
    for (const [key, token] of this.tokens) this.panels.removeReservation(key, token)
    this.tokens.clear()
  }

  /** Reserve frame space for the caller's lifetime. */
  reserve(reservation: LayoutReservation): () => void {
    if (reservation === null || typeof reservation !== 'object') {
      throw new TypeError('layout.reserve: reservation must be an object')
    }
    if (typeof reservation.owner !== 'string' || reservation.owner.trim() === '') {
      throw new TypeError('layout.reserve: owner must be a non-empty string')
    }
    if (!EDGES.includes(reservation.edge)) {
      throw new TypeError(`layout.reserve: unknown edge "${String(reservation.edge)}"`)
    }
    if (!Number.isFinite(reservation.size) || reservation.size < 0 || reservation.size > MAX_RESERVATION) {
      throw new RangeError(`layout.reserve: size must be between 0 and ${MAX_RESERVATION}px`)
    }
    const key = `${reservation.edge}:${reservation.owner}`
    const token = ++this.nextToken
    this.tokens.set(key, token)
    this.panels.setReservation(key, { ...reservation, token })
    let released = false
    return () => {
      if (released) return
      released = true
      // A newer registration by the same owner may have replaced this one.
      if (this.tokens.get(key) === token) {
        this.tokens.delete(key)
        this.panels.removeReservation(key, token)
      }
    }
  }

  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void {
    this.panels.toggleSidebar()
  }

  /** Report the right panel's track and fullscreen presentation. */
  openRightbar(track: boolean, fullscreen: boolean): void {
    this.panels.openRightbar(track, fullscreen)
  }

  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void {
    this.panels.closeRightbar()
  }
}
