// host-window.cc -- Win32 implementation of the workspace host window.

#include "host-window.h"

#include <cwchar>
#include <unordered_map>
#include <vector>

namespace host {
namespace {

const wchar_t kHostClassName[] = L"Win32HostDemo.NativeHostWindow";
const wchar_t kHostWindowTitle[] = L"Native Workspace Host";

bool g_class_registered = false;
HMODULE g_module = nullptr;
HBRUSH g_background_brush = nullptr;

// The registry owns the HostWindow objects. std::unordered_map keeps element
// addresses stable, so raw HostWindow* handed to JS-facing functions stay valid
// until the entry is erased.
std::unordered_map<HWND, HostWindow*> g_hosts;

HMODULE ModuleHandle() {
  if (g_module == nullptr) {
    ::GetModuleHandleExW(
        GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
            GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
        reinterpret_cast<LPCWSTR>(&ModuleHandle), &g_module);
  }
  return g_module;
}

void PaintBackground(HWND hwnd) {
  PAINTSTRUCT ps;
  HDC dc = ::BeginPaint(hwnd, &ps);
  if (dc != nullptr) {
    RECT rect;
    ::GetClientRect(hwnd, &rect);
    HBRUSH brush = g_background_brush != nullptr
                       ? g_background_brush
                       : reinterpret_cast<HBRUSH>(::GetStockObject(DKGRAY_BRUSH));
    ::FillRect(dc, &rect, brush);
    ::EndPaint(hwnd, &ps);
  }
}

LRESULT CALLBACK HostWndProc(HWND hwnd, UINT message, WPARAM wparam,
                             LPARAM lparam) {
  HostWindow* self =
      reinterpret_cast<HostWindow*>(::GetWindowLongPtrW(hwnd, GWLP_USERDATA));

  switch (message) {
    case WM_NCCREATE: {
      CREATESTRUCTW* create = reinterpret_cast<CREATESTRUCTW*>(lparam);
      ::SetWindowLongPtrW(hwnd, GWLP_USERDATA,
                          reinterpret_cast<LONG_PTR>(create->lpCreateParams));
      return TRUE;
    }
    case WM_SIZE: {
      if (self != nullptr) {
        self->dpi = w32::WindowDpi(hwnd);
        SyncChild(self);
      }
      return 0;
    }
    case WM_DPICHANGED: {
      if (self != nullptr) {
        self->dpi = static_cast<UINT>(LOWORD(wparam));
        SyncChild(self);
      }
      return 0;
    }
    case WM_SETFOCUS: {
      // Keyboard focus must land in the embedded application whenever the host
      // itself is focused by the shell, unless a DOM overlay owns the foreground.
      if (self != nullptr && !self->zOrderSuspended && self->child != nullptr &&
          ::IsWindow(self->child)) {
        RaiseToTop(self);
        ::SetFocus(self->child);
      }
      return 0;
    }
    case WM_MOUSEACTIVATE: {
      if (self != nullptr && !self->zOrderSuspended && self->child != nullptr &&
          ::IsWindow(self->child)) {
        RaiseToTop(self);
        ::SetFocus(self->child);
      }
      return MA_ACTIVATE;
    }
    case WM_ERASEBKGND: {
      return 1;  // painted in WM_PAINT to avoid flicker
    }
    case WM_PAINT: {
      PaintBackground(hwnd);
      return 0;
    }
    case WM_NCDESTROY: {
      // Mark dead; the registry is pruned on the next API call so we never free
      // memory from inside a window procedure.
      if (self != nullptr) {
        self->hwnd = nullptr;
        self->child = nullptr;
        ::SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
      }
      return 0;
    }
    default:
      break;
  }
  return ::DefWindowProcW(hwnd, message, wparam, lparam);
}

}  // namespace

bool EnsureWindowClassRegistered(std::string* error) {
  if (g_class_registered) {
    return true;
  }

  if (g_background_brush == nullptr) {
    g_background_brush = ::CreateSolidBrush(RGB(0x17, 0x19, 0x1D));
  }

  WNDCLASSEXW wc = {};
  wc.cbSize = sizeof(wc);
  wc.style = CS_HREDRAW | CS_VREDRAW;
  wc.lpfnWndProc = HostWndProc;
  wc.hInstance = ModuleHandle();
  wc.hCursor = ::LoadCursorW(nullptr, IDC_ARROW);
  wc.hbrBackground = nullptr;  // painted manually
  wc.lpszClassName = kHostClassName;

  ::SetLastError(ERROR_SUCCESS);
  if (::RegisterClassExW(&wc) == 0) {
    const DWORD code = ::GetLastError();
    if (code != ERROR_CLASS_ALREADY_EXISTS) {
      if (error != nullptr) {
        *error = w32::DescribeFailure("RegisterClassExW", code);
      }
      return false;
    }
  }
  g_class_registered = true;
  return true;
}

HostWindow* CreateHost(HWND parent, const RectPx& bounds, std::string* error) {
  if (parent == nullptr || !::IsWindow(parent)) {
    if (error != nullptr) {
      *error = "CreateHost rejected an invalid parent HWND";
    }
    return nullptr;
  }
  if (!EnsureWindowClassRegistered(error)) {
    return nullptr;
  }

  HostWindow* self = new HostWindow();
  self->dpi = w32::WindowDpi(parent);
  self->bounds = bounds;
  self->hasBounds = true;

  ::SetLastError(ERROR_SUCCESS);
  HWND hwnd = ::CreateWindowExW(
      0, kHostClassName, kHostWindowTitle,
      WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | WS_VISIBLE, bounds.x,
      bounds.y, bounds.width, bounds.height, parent, nullptr, ModuleHandle(),
      self);

  if (hwnd == nullptr) {
    const DWORD code = ::GetLastError();
    if (error != nullptr) {
      *error = w32::DescribeFailure("CreateWindowExW(host)", code);
    }
    delete self;
    return nullptr;
  }

  self->hwnd = hwnd;
  g_hosts[hwnd] = self;
  // The parent already owns a web-content child window at this point; the host is
  // created last, so it starts on top. Keep it explicit anyway -- the guard in
  // Electron re-asserts this at runtime.
  RaiseToTop(self);
  return self;
}

HostWindow* Find(HWND hostHwnd) {
  if (hostHwnd == nullptr) {
    return nullptr;
  }
  auto it = g_hosts.find(hostHwnd);
  if (it == g_hosts.end()) {
    return nullptr;
  }
  HostWindow* self = it->second;
  if (self == nullptr || self->hwnd == nullptr || !::IsWindow(self->hwnd)) {
    // Destroyed by the OS (parent window closed) without an explicit destroy().
    g_hosts.erase(it);
    delete self;
    return nullptr;
  }
  return self;
}

void ResizeHost(HostWindow* host, const RectPx& bounds) {
  if (host == nullptr || host->hwnd == nullptr) {
    return;
  }
  if (host->hasBounds && host->bounds.x == bounds.x &&
      host->bounds.y == bounds.y && host->bounds.width == bounds.width &&
      host->bounds.height == bounds.height) {
    return;  // Nothing changed; skip the native call entirely.
  }

  host->bounds = bounds;
  host->hasBounds = true;

  ::SetWindowPos(host->hwnd, nullptr, bounds.x, bounds.y, bounds.width,
                 bounds.height, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
  RaiseToTop(host);
  // WM_SIZE normally arrives synchronously from SetWindowPos, but mirror
  // explicitly so the child is correct even if the message was skipped.
  SyncChild(host);
}

bool RegisterChild(HostWindow* host, HWND child, std::string* error) {
  if (host == nullptr || host->hwnd == nullptr || !::IsWindow(host->hwnd)) {
    if (error != nullptr) {
      *error = "RegisterChild: host window is not valid";
    }
    return false;
  }
  if (child == nullptr || !::IsWindow(child)) {
    if (error != nullptr) {
      *error = "RegisterChild: child HWND is not a valid window";
    }
    return false;
  }
  HWND actual_parent = ::GetParent(child);
  if (actual_parent != host->hwnd) {
    if (error != nullptr) {
      *error = "RegisterChild: GetParent(child) is " +
               w32::FormatHwnd(actual_parent) + ", expected host " +
               w32::FormatHwnd(host->hwnd);
    }
    return false;
  }

  host->child = child;
  host->childWidth = 0;
  host->childHeight = 0;
  RaiseToTop(host);
  SyncChild(host);
  return true;
}

void UnregisterChild(HostWindow* host) {
  if (host == nullptr) {
    return;
  }
  host->child = nullptr;
  host->childWidth = 0;
  host->childHeight = 0;
}

void SetVisible(HostWindow* host, bool visible) {
  if (host == nullptr || host->hwnd == nullptr) {
    return;
  }
  host->desiredVisible = visible;
  if (host->zOrderSuspended) {
    // A DOM overlay owns the foreground: remember the DFM tab's intent, but do
    // not show the host until RestoreHostZOrder runs.
    if (!visible) ::ShowWindow(host->hwnd, SW_HIDE);
    return;
  }
  if (::IsWindowVisible(host->hwnd) == (visible ? TRUE : FALSE)) {
    return;
  }
  ::ShowWindow(host->hwnd, visible ? SW_SHOWNOACTIVATE : SW_HIDE);
  if (visible) {
    // Coming back from SW_HIDE, Chromium usually re-created its content window in
    // the meantime, so the host has to be put back on top before it is seen.
    RaiseToTop(host);
    // Pixels are discarded while the host is hidden; force the whole surface
    // (including the embedded child) to repaint instead of showing the brush.
    ::RedrawWindow(host->hwnd, nullptr, nullptr,
                   RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
  }
}

bool RaiseToTop(HostWindow* host) {
  if (host == nullptr || host->hwnd == nullptr || !::IsWindow(host->hwnd)) {
    return false;
  }
  // While suspended, a DOM overlay in Chromium's web-content window owns the
  // foreground; raising here would hide it again (and steal its clicks).
  if (host->zOrderSuspended) {
    return false;
  }
  // GW_HWNDPREV == nullptr means "no sibling above": nothing to do, and asking
  // Windows to re-order an already topmost child would only add flicker.
  if (::GetWindow(host->hwnd, GW_HWNDPREV) == nullptr) {
    return true;
  }
  const bool raised =
      ::SetWindowPos(host->hwnd, HWND_TOP, 0, 0, 0, 0,
                     SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE |
                         SWP_NOOWNERZORDER) != FALSE;
  if (raised) {
    // Covering discards the pixels of everything underneath. Re-ordering alone
    // only makes the host repaint its background, which leaves the embedded child
    // black until something else invalidates it. Invalidate the whole surface
    // synchronously so the uncovered frame is correct immediately.
    ::RedrawWindow(host->hwnd, nullptr, nullptr,
                   RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
  }
  return raised;
}

bool SuspendHostZOrder(HostWindow* host) {
  if (host == nullptr || host->hwnd == nullptr || !::IsWindow(host->hwnd)) {
    return false;
  }
  if (host->zOrderSuspended) {
    return true;
  }
  // Set before SetWindowPos: lowering can synchronously dispatch WM_SIZE /
  // WM_SETFOCUS, which must not immediately raise the host back up.
  host->zOrderSuspended = true;
  const bool lowered =
      ::SetWindowPos(host->hwnd, HWND_BOTTOM, 0, 0, 0, 0,
                     SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE |
                         SWP_NOOWNERZORDER) != FALSE;
  // Chromium composites the DOM onto the parent HWND. A WS_CHILD paints above
  // its parent's client area no matter where it sits in the sibling z-order, so
  // hiding the host is the only way to expose the dialog and its hits.
  ::ShowWindow(host->hwnd, SW_HIDE);
  return lowered;
}

bool RestoreHostZOrder(HostWindow* host) {
  if (host == nullptr || host->hwnd == nullptr || !::IsWindow(host->hwnd)) {
    return false;
  }
  host->zOrderSuspended = false;
  if (!host->desiredVisible) return true;
  ::ShowWindow(host->hwnd, SW_SHOWNOACTIVATE);
  const bool raised = RaiseToTop(host);
  // Hiding discards the embedded child's pixels; force a synchronous repaint
  // even when RaiseToTop short-circuits because the host is already on top.
  ::RedrawWindow(host->hwnd, nullptr, nullptr,
                 RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
  return raised;
}

HWND WindowAtClientCentre(HostWindow* host, std::string* className) {
  if (host == nullptr || host->hwnd == nullptr || !::IsWindow(host->hwnd)) {
    return nullptr;
  }
  RECT client = {};
  ::GetClientRect(host->hwnd, &client);
  POINT point = {};
  point.x = (client.right - client.left) / 2;
  point.y = (client.bottom - client.top) / 2;
  if (!::ClientToScreen(host->hwnd, &point)) {
    return nullptr;
  }
  HWND hit = ::WindowFromPoint(point);
  if (className != nullptr && hit != nullptr) {
    *className = w32::WindowClassName(hit);
  }
  return hit;
}

bool FocusHost(HostWindow* host, std::string* error) {
  if (host == nullptr || host->hwnd == nullptr || !::IsWindow(host->hwnd)) {
    if (error != nullptr) {
      *error = "FocusHost: host window is not valid";
    }
    return false;
  }
  // Focus has to be placed into a window the user can actually click, and the
  // click would land on whatever is topmost in the workspace rectangle.
  RaiseToTop(host);
  HWND target = host->hwnd;
  if (host->child != nullptr && ::IsWindow(host->child) &&
      ::GetParent(host->child) == host->hwnd) {
    target = host->child;
  }

  // The caller (Electron main) must have already activated the top-level
  // BrowserWindow; SetFocus is the correct primitive for a child window.
  ::SetFocus(target);
  if (::GetFocus() != target) {
    if (error != nullptr) {
      *error = "FocusHost: SetFocus did not take effect (window may be inactive)";
    }
    return false;
  }
  return true;
}

void DestroyHost(HostWindow* host) {
  if (host == nullptr) {
    return;
  }
  HWND hwnd = host->hwnd;
  host->hwnd = nullptr;
  host->child = nullptr;

  auto it = g_hosts.find(hwnd);
  if (it != g_hosts.end()) {
    g_hosts.erase(it);
  }

  if (hwnd != nullptr && ::IsWindow(hwnd)) {
    ::SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
    ::DestroyWindow(hwnd);
  }
  delete host;
}

void DestroyAllHosts() {
  std::vector<HostWindow*> snapshot;
  snapshot.reserve(g_hosts.size());
  for (auto& entry : g_hosts) {
    snapshot.push_back(entry.second);
  }
  for (HostWindow* host : snapshot) {
    DestroyHost(host);
  }
  g_hosts.clear();
}

std::size_t HostCount() { return g_hosts.size(); }

void PruneDeadHosts() {
  std::vector<HWND> dead;
  for (auto& entry : g_hosts) {
    if (entry.second == nullptr || entry.second->hwnd == nullptr ||
        !::IsWindow(entry.second->hwnd)) {
      dead.push_back(entry.first);
    }
  }
  for (HWND hwnd : dead) {
    auto it = g_hosts.find(hwnd);
    if (it != g_hosts.end()) {
      delete it->second;
      g_hosts.erase(it);
    }
  }
}

bool SyncChild(HostWindow* host) {
  if (host == nullptr || host->hwnd == nullptr || host->child == nullptr) {
    return false;
  }
  if (!::IsWindow(host->child)) {
    host->child = nullptr;
    return false;
  }
  if (::GetParent(host->child) != host->hwnd) {
    // Something reparented the child behind our back; stop managing it.
    host->child = nullptr;
    return false;
  }

  RECT client = {};
  ::GetClientRect(host->hwnd, &client);
  const int width = client.right - client.left;
  const int height = client.bottom - client.top;
  if (width <= 0 || height <= 0) {
    return false;
  }
  if (width == host->childWidth && height == host->childHeight) {
    return true;
  }

  host->childWidth = width;
  host->childHeight = height;
  ::SetWindowPos(host->child, nullptr, 0, 0, width, height,
                 SWP_NOZORDER | SWP_NOACTIVATE);
  // A reparented app only repaints the pixels it is told about. After a resize
  // the whole child has to be invalidated synchronously, otherwise the app keeps
  // showing the old frame (or nothing at all) until something else touches it.
  ::RedrawWindow(host->child, nullptr, nullptr,
                 RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
  return true;
}

HWND FindEmbeddedChild(HWND hostHwnd) {
  if (hostHwnd == nullptr || !::IsWindow(hostHwnd)) {
    return nullptr;
  }
  struct Search {
    HWND host = nullptr;
    HWND found = nullptr;
  } search;
  search.host = hostHwnd;
  ::EnumChildWindows(
      hostHwnd,
      [](HWND candidate, LPARAM param) -> BOOL {
        Search* state = reinterpret_cast<Search*>(param);
        if (::GetParent(candidate) != state->host ||
            !::IsWindowVisible(candidate)) {
          return TRUE;
        }
        wchar_t className[128] = {};
        ::GetClassNameW(candidate, className, 128);
        if (std::wcsncmp(className, L"Qt5", 3) == 0) {
          state->found = candidate;
          return FALSE;
        }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&search));
  return search.found;
}

}  // namespace host
