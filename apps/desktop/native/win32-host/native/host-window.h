// host-window.h -- owns the Win32 child window that acts as the on-screen
// "workspace" for the embedded native application.
//
// The host window is intentionally dumb: it is a plain WS_CHILD window that
// keeps track of one embedded child HWND, mirrors its own client size onto that
// child, and paints a neutral background when no child is registered.

#pragma once

#include "win32-utils.h"

#include <cstddef>
#include <string>

namespace host {

struct RectPx {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
};

struct HostWindow {
  HWND hwnd = nullptr;
  HWND child = nullptr;
  UINT dpi = 96;
  RectPx bounds{};
  bool hasBounds = false;
  // Last size we pushed into the child, used to avoid redundant SetWindowPos
  // calls (WM_SIZE fires a lot while dragging a window edge).
  int childWidth = 0;
  int childHeight = 0;
  // True while a DOM overlay (settings dialog, menu, tooltip) must paint above
  // the embedded application. Suppresses every automatic RaiseToTop path and
  // hides the host HWND, because a WS_CHILD always paints over its parent's
  // client area (where Chromium composites the DOM) regardless of z-order.
  bool zOrderSuspended = false;
  // Visibility requested by the DFM tab; applied on restore after suspension.
  bool desiredVisible = true;
};

// Registers the dedicated window class exactly once. Returns false and fills
// `error` when Win32 refuses the registration.
bool EnsureWindowClassRegistered(std::string* error);

// Creates the host window as a WS_CHILD of `parent`.
HostWindow* CreateHost(HWND parent, const RectPx& bounds, std::string* error);

// Looks up a live host. Returns nullptr for unknown or destroyed handles.
HostWindow* Find(HWND hostHwnd);

// Moves/resizes the host (physical pixels, relative to `parent`'s client area)
// and mirrors the new client size onto the registered child.
void ResizeHost(HostWindow* host, const RectPx& bounds);

// Registers the embedded child and immediately fits it to the host client area.
bool RegisterChild(HostWindow* host, HWND child, std::string* error);

// Finds the embedded application's window: the first visible direct child of the
// host whose class name starts with "Qt5". Used when the child cannot announce
// itself (third-party Qt programs without a control channel). Returns nullptr
// when nothing is embedded yet.
HWND FindEmbeddedChild(HWND hostHwnd);

// Forgets the child. The child window itself is *not* touched: reparenting it
// back to the desktop is the Qt process' responsibility.
void UnregisterChild(HostWindow* host);

void SetVisible(HostWindow* host, bool visible);

// Puts the host on top of its sibling z-order. No-op while z-order is suspended
// so a DOM overlay can paint and receive clicks above the embedded application.
//
// Chromium creates its web-content window (Chrome_RenderWidgetHostHWND) *after*
// the host and re-creates it on activation, navigation and tab changes, which
// leaves it above the workspace. That costs us twice: the content window paints
// its page over the embedded application, and -- because hit testing follows the
// z-order -- every mouse event aimed at the workspace is delivered to the web
// content instead of the native child. Re-asserting the z-order fixes both.
bool RaiseToTop(HostWindow* host);

// Hides the host window and suspends automatic raising until RestoreHostZOrder
// is called. Used while a DOM overlay covers the embedded area: Chromium paints
// the DOM onto the parent HWND's client area, and a WS_CHILD window always
// paints above its parent regardless of sibling z-order, so lowering alone
// cannot make a dialog visible or clickable.
bool SuspendHostZOrder(HostWindow* host);

// Clears the suspension, restores the requested visibility and re-asserts the
// host above the web-content window.
bool RestoreHostZOrder(HostWindow* host);

// The window under the centre of the host client area, resolved exactly the way
// Windows resolves a click. Used to prove that input aimed at the workspace
// really lands on the embedded application.
HWND WindowAtClientCentre(HostWindow* host, std::string* className);

// Moves keyboard focus into the embedded application when possible.
bool FocusHost(HostWindow* host, std::string* error);

// Destroys the host window (and with it any registered child parenting).
void DestroyHost(HostWindow* host);

// Destroys every host window still alive. Used on addon teardown / app quit.
void DestroyAllHosts();

std::size_t HostCount();

// Drops registry entries whose HWND was destroyed behind our back (for example
// when the Electron window was closed without calling destroy()).
void PruneDeadHosts();

// Resizes the child to the host client rect when it is still our child.
bool SyncChild(HostWindow* host);

}  // namespace host
