// addon.cc -- N-API surface of the Win32 host.
//
// Design rules that this file follows:
//   * Every HWND crosses the JS boundary as a hexadecimal string, never as a
//     JS number.
//   * Every Win32 call that can fail is checked and GetLastError() is captured
//     immediately, so the failure surfaces with a real diagnostic instead of a
//     silent no-op.
//   * No JavaScript callback is ever stored inside a window procedure.
//   * Nothing here blocks: all functions are direct Win32 calls that complete
//     on the calling (Electron main) thread.

#include <node_api.h>

#include <cmath>
#include <string>

#include "host-window.h"
#include "win32-utils.h"

namespace {

// ---------------------------------------------------------------------------
// Small N-API helpers
// ---------------------------------------------------------------------------

napi_value Undefined(napi_env env) {
  napi_value value = nullptr;
  napi_get_undefined(env, &value);
  return value;
}

napi_value Throw(napi_env env, const std::string& message) {
  napi_throw_error(env, nullptr, message.c_str());
  return nullptr;
}

napi_value MakeObject(napi_env env) {
  napi_value object = nullptr;
  napi_create_object(env, &object);
  return object;
}

void SetString(napi_env env, napi_value object, const char* key,
               const std::string& value) {
  napi_value str = nullptr;
  napi_create_string_utf8(env, value.c_str(), value.size(), &str);
  napi_set_named_property(env, object, key, str);
}

void SetBool(napi_env env, napi_value object, const char* key, bool value) {
  napi_value v = nullptr;
  napi_get_boolean(env, value, &v);
  napi_set_named_property(env, object, key, v);
}

void SetInt(napi_env env, napi_value object, const char* key, int32_t value) {
  napi_value v = nullptr;
  napi_create_int32(env, value, &v);
  napi_set_named_property(env, object, key, v);
}

void SetDouble(napi_env env, napi_value object, const char* key, double value) {
  napi_value v = nullptr;
  napi_create_double(env, value, &v);
  napi_set_named_property(env, object, key, v);
}

void SetNull(napi_env env, napi_value object, const char* key) {
  napi_value v = nullptr;
  napi_get_null(env, &v);
  napi_set_named_property(env, object, key, v);
}

bool GetString(napi_env env, napi_value value, std::string* out) {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) {
    return false;
  }
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) {
    return false;
  }
  std::string buffer(length, '\0');
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, &buffer[0], length + 1, &copied) !=
      napi_ok) {
    return false;
  }
  buffer.resize(copied);
  *out = buffer;
  return true;
}

bool GetNamed(napi_env env, napi_value object, const char* key,
              napi_value* out) {
  bool has = false;
  if (napi_has_named_property(env, object, key, &has) != napi_ok || !has) {
    return false;
  }
  return napi_get_named_property(env, object, key, out) == napi_ok;
}

bool GetNumberProp(napi_env env, napi_value object, const char* key,
                   double* out) {
  napi_value value = nullptr;
  if (!GetNamed(env, object, key, &value)) {
    return false;
  }
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) {
    return false;
  }
  return napi_get_value_double(env, value, out) == napi_ok;
}

bool GetBoolProp(napi_env env, napi_value object, const char* key, bool* out) {
  napi_value value = nullptr;
  if (!GetNamed(env, object, key, &value)) {
    return false;
  }
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_boolean) {
    return false;
  }
  return napi_get_value_bool(env, value, out) == napi_ok;
}

bool ParseHwndArg(napi_env env, napi_value value, HWND* out,
                  std::string* error) {
  std::string text;
  if (!GetString(env, value, &text)) {
    *error = "expected HWND as a hexadecimal string";
    return false;
  }
  HWND hwnd = nullptr;
  if (!w32::ParseHwnd(w32::FromUtf8(text), &hwnd)) {
    *error = "invalid HWND literal '" + text + "' (expected e.g. \"0x1A2B3C\")";
    return false;
  }
  *out = hwnd;
  return true;
}

// Bounds arrive in CSS pixels plus the renderer device pixel ratio. The native
// layer is the single place that converts them into the physical pixel space of
// the Win32 child window.
struct CssBounds {
  double x = 0;
  double y = 0;
  double width = 0;
  double height = 0;
  double devicePixelRatio = 0;
  bool hasDevicePixelRatio = false;
};

bool ReadBounds(napi_env env, napi_value value, CssBounds* out,
                std::string* error) {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_object) {
    *error = "bounds must be an object {x, y, width, height, devicePixelRatio}";
    return false;
  }

  if (!GetNumberProp(env, value, "x", &out->x) ||
      !GetNumberProp(env, value, "y", &out->y) ||
      !GetNumberProp(env, value, "width", &out->width) ||
      !GetNumberProp(env, value, "height", &out->height)) {
    *error = "bounds must contain finite numeric x, y, width and height";
    return false;
  }

  if (!std::isfinite(out->x) || !std::isfinite(out->y) ||
      !std::isfinite(out->width) || !std::isfinite(out->height)) {
    *error = "bounds contain a non-finite number";
    return false;
  }
  if (out->width <= 0 || out->height <= 0 || out->width > 20000 ||
      out->height > 20000) {
    *error = "bounds width/height out of range";
    return false;
  }
  if (std::fabs(out->x) > 50000 || std::fabs(out->y) > 50000) {
    *error = "bounds origin out of range";
    return false;
  }

  double dpr = 0;
  if (GetNumberProp(env, value, "devicePixelRatio", &dpr) && std::isfinite(dpr) &&
      dpr > 0) {
    out->devicePixelRatio = dpr;
    out->hasDevicePixelRatio = true;
  }
  return true;
}

host::RectPx ToPhysical(const CssBounds& css, UINT dpi, double* usedScale,
                        bool* dprMismatch) {
  const double hostScale = static_cast<double>(dpi) / 96.0;
  // CSS pixels are defined by the renderer's devicePixelRatio, and that is what the
  // browser actually laid the page out with. The host window's own DPI is only a
  // fallback: they normally agree, but Chromium can report a different ratio (forced
  // DSF, a window dragged between differently scaled monitors, page zoom). Sizing the
  // native child from the host DPI in that case leaves it too small and the embedded
  // UI is silently clipped.
  const double scale =
      css.hasDevicePixelRatio ? css.devicePixelRatio : hostScale;
  if (usedScale != nullptr) {
    *usedScale = scale;
  }
  if (dprMismatch != nullptr) {
    *dprMismatch = css.hasDevicePixelRatio &&
                   std::fabs(css.devicePixelRatio - hostScale) > 0.01;
  }

  host::RectPx rect;
  rect.x = static_cast<int>(std::lround(css.x * scale));
  rect.y = static_cast<int>(std::lround(css.y * scale));
  rect.width = static_cast<int>(std::lround(css.width * scale));
  rect.height = static_cast<int>(std::lround(css.height * scale));
  if (rect.width < 1) rect.width = 1;
  if (rect.height < 1) rect.height = 1;
  return rect;
}

napi_value BuildHostInfo(napi_env env, const host::HostWindow* host,
                         double usedScale, bool dprMismatch,
                         const CssBounds& css) {
  napi_value info = MakeObject(env);
  SetString(env, info, "hostHwnd", w32::FormatHwnd(host->hwnd));
  SetInt(env, info, "dpi", static_cast<int32_t>(host->dpi));
  SetDouble(env, info, "scaleFactor", static_cast<double>(host->dpi) / 96.0);
  SetDouble(env, info, "usedScaleFactor", usedScale);
  SetBool(env, info, "dprMatchesHost", !dprMismatch);
  SetDouble(env, info, "devicePixelRatio",
            css.hasDevicePixelRatio ? css.devicePixelRatio : 0.0);
  SetString(env, info, "awareness", w32::DescribeAwareness(host->hwnd));

  napi_value bounds = MakeObject(env);
  SetInt(env, bounds, "x", host->bounds.x);
  SetInt(env, bounds, "y", host->bounds.y);
  SetInt(env, bounds, "width", host->bounds.width);
  SetInt(env, bounds, "height", host->bounds.height);
  napi_set_named_property(env, info, "bounds", bounds);

  if (host->child != nullptr && ::IsWindow(host->child)) {
    SetString(env, info, "childHwnd", w32::FormatHwnd(host->child));
    SetString(env, info, "childAwareness", w32::DescribeAwareness(host->child));
    SetInt(env, info, "childDpi",
           static_cast<int32_t>(w32::WindowDpi(host->child)));
    RECT client = {};
    ::GetClientRect(host->child, &client);
    napi_value clientSize = MakeObject(env);
    SetInt(env, clientSize, "width", client.right - client.left);
    SetInt(env, clientSize, "height", client.bottom - client.top);
    napi_set_named_property(env, info, "childClientSize", clientSize);
  } else {
    SetNull(env, info, "childHwnd");
  }

  RECT client = {};
  ::GetClientRect(host->hwnd, &client);
  napi_value clientSize = MakeObject(env);
  SetInt(env, clientSize, "width", client.right - client.left);
  SetInt(env, clientSize, "height", client.bottom - client.top);
  napi_set_named_property(env, info, "clientSize", clientSize);
  SetBool(env, info, "visible", ::IsWindowVisible(host->hwnd) != FALSE);
  SetBool(env, info, "zOrderSuspended", host->zOrderSuspended);
  return info;
}

// ---------------------------------------------------------------------------
// Exported functions
// ---------------------------------------------------------------------------

// create(parentHwnd: string, bounds: Rect) -> NativeHostInfo
napi_value Create(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 2) {
    return Throw(env, "create(parentHwnd, bounds) requires 2 arguments");
  }

  host::PruneDeadHosts();

  HWND parent = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &parent, &error)) {
    return Throw(env, "create: " + error);
  }
  if (!::IsWindow(parent)) {
    return Throw(env, "create: parent HWND " + w32::FormatHwnd(parent) +
                          " is not a valid window");
  }
  if (w32::WindowClassName(parent) == "Win32HostDemo.NativeHostWindow") {
    return Throw(env, "create: refusing to nest a host window inside another host");
  }

  CssBounds css;
  if (!ReadBounds(env, argv[1], &css, &error)) {
    return Throw(env, "create: " + error);
  }

  const UINT dpi = w32::WindowDpi(parent);
  double usedScale = 1.0;
  bool dprMismatch = false;
  const host::RectPx rect = ToPhysical(css, dpi, &usedScale, &dprMismatch);

  host::HostWindow* hostWindow = host::CreateHost(parent, rect, &error);
  if (hostWindow == nullptr) {
    return Throw(env, "create: " + error);
  }
  return BuildHostInfo(env, hostWindow, usedScale, dprMismatch, css);
}

// resize(hostHwnd: string, bounds: Rect) -> NativeHostInfo
napi_value Resize(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 2) {
    return Throw(env, "resize(hostHwnd, bounds) requires 2 arguments");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "resize: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "resize: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  CssBounds css;
  if (!ReadBounds(env, argv[1], &css, &error)) {
    return Throw(env, "resize: " + error);
  }

  const UINT dpi = w32::WindowDpi(hostHwnd);
  hostWindow->dpi = dpi;
  double usedScale = 1.0;
  bool dprMismatch = false;
  const host::RectPx rect = ToPhysical(css, dpi, &usedScale, &dprMismatch);
  host::ResizeHost(hostWindow, rect);
  return BuildHostInfo(env, hostWindow, usedScale, dprMismatch, css);
}

// registerChild(hostHwnd: string, childHwnd: string) -> NativeHostInfo
napi_value RegisterChild(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 2) {
    return Throw(env, "registerChild(hostHwnd, childHwnd) requires 2 arguments");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  HWND childHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "registerChild: host " + error);
  }
  if (!ParseHwndArg(env, argv[1], &childHwnd, &error)) {
    return Throw(env, "registerChild: child " + error);
  }

  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "registerChild: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }
  if (!host::RegisterChild(hostWindow, childHwnd, &error)) {
    return Throw(env, "registerChild: " + error);
  }

  const UINT dpi = w32::WindowDpi(hostHwnd);
  CssBounds css;
  css.hasDevicePixelRatio = false;
  return BuildHostInfo(env, hostWindow, static_cast<double>(dpi) / 96.0, false,
                       css);
}

// unregisterChild(hostHwnd: string) -> NativeHostInfo
napi_value UnregisterChild(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "unregisterChild(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "unregisterChild: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "unregisterChild: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  host::UnregisterChild(hostWindow);
  CssBounds css;
  css.hasDevicePixelRatio = false;
  return BuildHostInfo(env, hostWindow,
                       static_cast<double>(hostWindow->dpi) / 96.0, false, css);
}

// findChild(hostHwnd: string) -> { hwnd: string } | null
// Discovers the embedded Qt window by class name; the fallback for programs that
// cannot send an `attached` event over stdin.
napi_value FindChild(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "findChild(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "findChild: " + error);
  }
  if (host::Find(hostHwnd) == nullptr) {
    return Throw(env, "findChild: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  const HWND child = host::FindEmbeddedChild(hostHwnd);
  if (child == nullptr) {
    napi_value nullValue = nullptr;
    napi_get_null(env, &nullValue);
    return nullValue;
  }

  napi_value result = MakeObject(env);
  SetString(env, result, "hwnd", w32::FormatHwnd(child));
  return result;
}

// setVisible(hostHwnd: string, visible: boolean) -> { hostHwnd, visible }
napi_value SetVisible(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 2) {
    return Throw(env, "setVisible(hostHwnd, visible) requires 2 arguments");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "setVisible: " + error);
  }
  bool visible = false;
  if (napi_get_value_bool(env, argv[1], &visible) != napi_ok) {
    return Throw(env, "setVisible: visible must be a boolean");
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "setVisible: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  host::SetVisible(hostWindow, visible);

  napi_value result = MakeObject(env);
  SetString(env, result, "hostHwnd", w32::FormatHwnd(hostWindow->hwnd));
  SetBool(env, result, "visible", ::IsWindowVisible(hostWindow->hwnd) != FALSE);
  return result;
}

// focus(hostHwnd: string) -> { focused: boolean, target: string }
napi_value Focus(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "focus(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "focus: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "focus: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  const bool ok = host::FocusHost(hostWindow, &error);
  napi_value result = MakeObject(env);
  SetBool(env, result, "focused", ok);
  SetString(env, result, "focusHwnd", w32::FormatHwnd(::GetFocus()));
  if (!ok) {
    SetString(env, result, "message", error);
  }
  return result;
}

// raise(hostHwnd: string) -> { hostHwnd, raised: boolean, above: string }
napi_value Raise(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "raise(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "raise: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "raise: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  const bool raised = host::RaiseToTop(hostWindow);
  napi_value result = MakeObject(env);
  SetString(env, result, "hostHwnd", w32::FormatHwnd(hostWindow->hwnd));
  SetBool(env, result, "raised", raised);
  // Reported so the caller can tell "already on top" from "reordered".
  SetString(env, result, "above",
            w32::FormatHwnd(::GetWindow(hostWindow->hwnd, GW_HWNDPREV)));
  return result;
}

// setZOrderSuspended(hostHwnd: string, suspended: boolean) ->
//   { hostHwnd, suspended, zOrderChanged }
napi_value SetZOrderSuspended(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 2) {
    return Throw(env, "setZOrderSuspended(hostHwnd, suspended) requires 2 arguments");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "setZOrderSuspended: " + error);
  }
  bool suspended = false;
  if (napi_get_value_bool(env, argv[1], &suspended) != napi_ok) {
    return Throw(env, "setZOrderSuspended: suspended must be a boolean");
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "setZOrderSuspended: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  const bool zOrderChanged = suspended
                                 ? host::SuspendHostZOrder(hostWindow)
                                 : host::RestoreHostZOrder(hostWindow);
  napi_value result = MakeObject(env);
  SetString(env, result, "hostHwnd", w32::FormatHwnd(hostWindow->hwnd));
  SetBool(env, result, "suspended", hostWindow->zOrderSuspended);
  SetBool(env, result, "zOrderChanged", zOrderChanged);
  return result;
}

// hitTest(hostHwnd: string) -> { hwnd, className, isChild, isHost, * }
napi_value HitTest(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "hitTest(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "hitTest: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "hitTest: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  std::string className;
  HWND hit = host::WindowAtClientCentre(hostWindow, &className);
  napi_value result = MakeObject(env);
  SetString(env, result, "hwnd", w32::FormatHwnd(hit));
  SetString(env, result, "className", className);
  SetBool(env, result, "isHost", hit != nullptr && hit == hostWindow->hwnd);
  SetBool(env, result, "isChild", hit != nullptr && hit == hostWindow->child);
  SetString(env, result, "childHwnd", w32::FormatHwnd(hostWindow->child));
  return result;
}

// getInfo(hostHwnd: string) -> NativeHostInfo
napi_value GetInfo(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "getInfo(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "getInfo: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow == nullptr) {
    return Throw(env, "getInfo: unknown or destroyed host " +
                          w32::FormatHwnd(hostHwnd));
  }

  CssBounds css;
  css.hasDevicePixelRatio = false;
  return BuildHostInfo(env, hostWindow,
                       static_cast<double>(hostWindow->dpi) / 96.0, false, css);
}

// destroy(hostHwnd: string) -> boolean
napi_value Destroy(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "destroy(hostHwnd) requires 1 argument");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "destroy: " + error);
  }
  host::HostWindow* hostWindow = host::Find(hostHwnd);
  if (hostWindow != nullptr) {
    host::DestroyHost(hostWindow);
  }
  napi_value result = nullptr;
  napi_get_boolean(env, true, &result);
  return result;
}

// verify(hostHwnd: string, childHwnd: string) -> relationship snapshot
napi_value Verify(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 2) {
    return Throw(env, "verify(hostHwnd, childHwnd) requires 2 arguments");
  }

  host::PruneDeadHosts();

  HWND hostHwnd = nullptr;
  HWND childHwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hostHwnd, &error)) {
    return Throw(env, "verify: host " + error);
  }
  if (!ParseHwndArg(env, argv[1], &childHwnd, &error)) {
    return Throw(env, "verify: child " + error);
  }

  const bool hostAlive = ::IsWindow(hostHwnd) != FALSE;
  const bool childAlive = ::IsWindow(childHwnd) != FALSE;
  HWND parent = childAlive ? ::GetParent(childHwnd) : nullptr;

  napi_value result = MakeObject(env);
  SetString(env, result, "hostHwnd", w32::FormatHwnd(hostHwnd));
  SetString(env, result, "childHwnd", w32::FormatHwnd(childHwnd));
  SetBool(env, result, "hostAlive", hostAlive);
  SetBool(env, result, "childAlive", childAlive);
  SetString(env, result, "parentHwnd", w32::FormatHwnd(parent));
  SetBool(env, result, "isChildOfHost", childAlive && parent == hostHwnd);
  SetBool(env, result, "isTopLevel", childAlive && parent == nullptr);
  if (childAlive) {
    RECT rect = {};
    ::GetWindowRect(childHwnd, &rect);
    napi_value geometry = MakeObject(env);
    SetInt(env, geometry, "x", rect.left);
    SetInt(env, geometry, "y", rect.top);
    SetInt(env, geometry, "width", rect.right - rect.left);
    SetInt(env, geometry, "height", rect.bottom - rect.top);
    napi_set_named_property(env, result, "windowRect", geometry);
    SetString(env, result, "awareness", w32::DescribeAwareness(childHwnd));
    SetInt(env, result, "dpi", static_cast<int32_t>(w32::WindowDpi(childHwnd)));
    SetString(env, result, "className", w32::WindowClassName(childHwnd));
    SetBool(env, result, "visible", ::IsWindowVisible(childHwnd) != FALSE);
  }
  return result;
}

// describe(hwnd: string) -> diagnostics for any window handle
napi_value Describe(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc < 1) {
    return Throw(env, "describe(hwnd) requires 1 argument");
  }

  HWND hwnd = nullptr;
  std::string error;
  if (!ParseHwndArg(env, argv[0], &hwnd, &error)) {
    return Throw(env, "describe: " + error);
  }

  napi_value result = MakeObject(env);
  SetString(env, result, "hwnd", w32::FormatHwnd(hwnd));
  const bool alive = ::IsWindow(hwnd) != FALSE;
  SetBool(env, result, "alive", alive);
  if (!alive) {
    return result;
  }

  SetString(env, result, "className", w32::WindowClassName(hwnd));
  SetString(env, result, "title", w32::WindowTitle(hwnd));
  SetString(env, result, "parentHwnd", w32::FormatHwnd(::GetParent(hwnd)));
  SetString(env, result, "ownerHwnd", w32::FormatHwnd(::GetWindow(hwnd, GW_OWNER)));
  SetInt(env, result, "pid", static_cast<int32_t>(w32::WindowProcessId(hwnd)));
  SetBool(env, result, "visible", ::IsWindowVisible(hwnd) != FALSE);
  SetBool(env, result, "enabled", ::IsWindowEnabled(hwnd) != FALSE);
  SetString(env, result, "awareness", w32::DescribeAwareness(hwnd));
  SetInt(env, result, "dpi", static_cast<int32_t>(w32::WindowDpi(hwnd)));

  char style[32] = {0};
  std::snprintf(style, sizeof(style), "0x%08lX",
                static_cast<unsigned long>(::GetWindowLongPtrW(hwnd, GWL_STYLE)));
  SetString(env, result, "style", style);
  char exstyle[32] = {0};
  std::snprintf(exstyle, sizeof(exstyle), "0x%08lX",
                static_cast<unsigned long>(::GetWindowLongPtrW(hwnd, GWL_EXSTYLE)));
  SetString(env, result, "exStyle", exstyle);

  RECT rect = {};
  ::GetWindowRect(hwnd, &rect);
  napi_value windowRect = MakeObject(env);
  SetInt(env, windowRect, "x", rect.left);
  SetInt(env, windowRect, "y", rect.top);
  SetInt(env, windowRect, "width", rect.right - rect.left);
  SetInt(env, windowRect, "height", rect.bottom - rect.top);
  napi_set_named_property(env, result, "windowRect", windowRect);

  RECT client = {};
  ::GetClientRect(hwnd, &client);
  napi_value clientRect = MakeObject(env);
  SetInt(env, clientRect, "x", client.left);
  SetInt(env, clientRect, "y", client.top);
  SetInt(env, clientRect, "width", client.right - client.left);
  SetInt(env, clientRect, "height", client.bottom - client.top);
  napi_set_named_property(env, result, "clientRect", clientRect);

  return result;
}

// shutdown() -> { destroyed: number }
napi_value Shutdown(napi_env env, napi_callback_info info) {
  const std::size_t before = host::HostCount();
  host::DestroyAllHosts();
  napi_value result = MakeObject(env);
  SetInt(env, result, "destroyed", static_cast<int32_t>(before));
  return result;
}

// hostCount() -> number
napi_value HostCountFn(napi_env env, napi_callback_info info) {
  host::PruneDeadHosts();
  napi_value result = nullptr;
  napi_create_int32(env, static_cast<int32_t>(host::HostCount()), &result);
  return result;
}

// getLastError() -> number (diagnostics only; call immediately after a failure)
napi_value GetLastErrorFn(napi_env env, napi_callback_info info) {
  napi_value result = nullptr;
  napi_create_int32(env, static_cast<int32_t>(::GetLastError()), &result);
  return result;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor descriptors[] = {
      {"create", nullptr, Create, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"resize", nullptr, Resize, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registerChild", nullptr, RegisterChild, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"unregisterChild", nullptr, UnregisterChild, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"findChild", nullptr, FindChild, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"setVisible", nullptr, SetVisible, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"focus", nullptr, Focus, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"raise", nullptr, Raise, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setZOrderSuspended", nullptr, SetZOrderSuspended, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"hitTest", nullptr, HitTest, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"getInfo", nullptr, GetInfo, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"destroy", nullptr, Destroy, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"verify", nullptr, Verify, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"describe", nullptr, Describe, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"shutdown", nullptr, Shutdown, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"hostCount", nullptr, HostCountFn, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"getLastError", nullptr, GetLastErrorFn, nullptr, nullptr, nullptr,
       napi_default, nullptr},
  };

  napi_define_properties(env, exports,
                         sizeof(descriptors) / sizeof(descriptors[0]),
                         descriptors);
  return exports;
}

}  // namespace

NAPI_MODULE_INIT() { return Init(env, exports); }
