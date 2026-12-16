// win32-utils.h -- small, dependency-free helpers shared by the native host addon.
//
// Everything here is header-only on purpose: the addon is meant to stay small and
// auditable. No MFC, no ATL, no third-party windowing library.

#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>

#include <cstdio>
#include <cstdlib>
#include <string>

namespace w32 {

// ---------------------------------------------------------------------------
// UTF conversions
// ---------------------------------------------------------------------------

inline std::string ToUtf8(const std::wstring& text) {
  if (text.empty()) {
    return std::string();
  }
  const int size = ::WideCharToMultiByte(CP_UTF8, 0, text.c_str(),
                                         static_cast<int>(text.size()), nullptr,
                                         0, nullptr, nullptr);
  if (size <= 0) {
    return std::string();
  }
  std::string out(static_cast<size_t>(size), '\0');
  ::WideCharToMultiByte(CP_UTF8, 0, text.c_str(), static_cast<int>(text.size()),
                        &out[0], size, nullptr, nullptr);
  return out;
}

inline std::wstring FromUtf8(const std::string& text) {
  if (text.empty()) {
    return std::wstring();
  }
  const int size = ::MultiByteToWideChar(CP_UTF8, 0, text.c_str(),
                                          static_cast<int>(text.size()), nullptr, 0);
  if (size <= 0) {
    return std::wstring();
  }
  std::wstring out(static_cast<size_t>(size), L'\0');
  ::MultiByteToWideChar(CP_UTF8, 0, text.c_str(), static_cast<int>(text.size()),
                        &out[0], size);
  return out;
}

// ---------------------------------------------------------------------------
// HWND <-> hex string
//
// HWND values cross the JS boundary and the process boundary strictly as
// hexadecimal strings. A 64-bit handle is never narrowed into a JS number.
// ---------------------------------------------------------------------------

inline bool ParseHwnd(const std::wstring& text, HWND* out) {
  if (out == nullptr) {
    return false;
  }
  *out = nullptr;

  size_t index = 0;
  while (index < text.size() && iswspace(text[index])) {
    ++index;
  }
  if (index + 2 < text.size() && text[index] == L'0' &&
      (text[index + 1] == L'x' || text[index + 1] == L'X')) {
    index += 2;
  }
  if (index >= text.size()) {
    return false;
  }

  wchar_t* end = nullptr;
  errno = 0;
  const unsigned long long value = wcstoull(text.c_str() + index, &end, 16);
  if (errno != 0 || end == text.c_str() + index) {
    return false;
  }
  while (end != nullptr && *end != L'\0' && iswspace(*end)) {
    ++end;
  }
  if (end == nullptr || *end != L'\0') {
    return false;
  }
  if (value == 0) {
    return false;
  }
  *out = reinterpret_cast<HWND>(static_cast<ULONG_PTR>(value));
  return true;
}

inline std::string FormatHwnd(HWND hwnd) {
  if (hwnd == nullptr) {
    return std::string("0x0");
  }
  char buffer[32] = {0};
  std::snprintf(buffer, sizeof(buffer), "0x%llX",
                static_cast<unsigned long long>(
                    reinterpret_cast<ULONG_PTR>(hwnd)));
  return std::string(buffer);
}

inline std::wstring FormatHwndWide(HWND hwnd) {
  return FromUtf8(FormatHwnd(hwnd));
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

inline std::string GetLastErrorText(DWORD code) {
  if (code == ERROR_SUCCESS) {
    return std::string("no error");
  }
  LPWSTR buffer = nullptr;
  const DWORD length = ::FormatMessageW(
      FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
          FORMAT_MESSAGE_IGNORE_INSERTS,
      nullptr, code, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
      reinterpret_cast<LPWSTR>(&buffer), 0, nullptr);

  std::string text;
  if (length != 0 && buffer != nullptr) {
    std::wstring wide(buffer, length);
    while (!wide.empty() &&
           (wide.back() == L'\r' || wide.back() == L'\n' ||
            wide.back() == L' ')) {
      wide.pop_back();
    }
    text = ToUtf8(wide);
  }
  if (buffer != nullptr) {
    ::LocalFree(buffer);
  }
  if (text.empty()) {
    text = "unknown error";
  }
  char prefix[32] = {0};
  std::snprintf(prefix, sizeof(prefix), " (Win32 error %lu)", code);
  return text + prefix;
}

// Formats "<call> failed: <system message>" so every failure surfaced to
// JavaScript is diagnosable without attaching a debugger.
inline std::string DescribeFailure(const char* call, DWORD code) {
  return std::string(call) + " failed: " + GetLastErrorText(code);
}

// ---------------------------------------------------------------------------
// DPI helpers
// ---------------------------------------------------------------------------

inline UINT WindowDpi(HWND hwnd) {
  if (hwnd != nullptr) {
    const UINT dpi = ::GetDpiForWindow(hwnd);  // Win10 1607+
    if (dpi != 0) {
      return dpi;
    }
    HDC dc = ::GetDC(hwnd);
    if (dc != nullptr) {
      const int dpi_x = ::GetDeviceCaps(dc, LOGPIXELSX);
      ::ReleaseDC(hwnd, dc);
      if (dpi_x > 0) {
        return static_cast<UINT>(dpi_x);
      }
    }
  }
  HDC screen = ::GetDC(nullptr);
  UINT fallback = 96;
  if (screen != nullptr) {
    const int dpi_x = ::GetDeviceCaps(screen, LOGPIXELSX);
    if (dpi_x > 0) {
      fallback = static_cast<UINT>(dpi_x);
    }
    ::ReleaseDC(nullptr, screen);
  }
  return fallback;
}

inline const char* AwarenessName(DPI_AWARENESS awareness) {
  switch (awareness) {
    case DPI_AWARENESS_UNAWARE:
      return "unaware";
    case DPI_AWARENESS_SYSTEM_AWARE:
      return "system-aware";
    case DPI_AWARENESS_PER_MONITOR_AWARE:
      return "per-monitor-aware";
    default:
      return "unknown";
  }
}

// Reports the *effective* runtime DPI context of a window. This is deliberately
// read back from Windows instead of trusting a manifest: cross-process
// reparenting can silently change a child process' awareness mode.
inline std::string DescribeAwareness(HWND hwnd) {
  if (hwnd == nullptr || !::IsWindow(hwnd)) {
    return "no-window";
  }
  const DPI_AWARENESS_CONTEXT context = ::GetWindowDpiAwarenessContext(hwnd);
  if (context == nullptr) {
    return "unknown";
  }
  const DPI_AWARENESS awareness = ::GetAwarenessFromDpiAwarenessContext(context);
  std::string name = AwarenessName(awareness);
  if (awareness == DPI_AWARENESS_PER_MONITOR_AWARE) {
    if (::AreDpiAwarenessContextsEqual(context, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      name = "per-monitor-v2";
    }
  }
  return name;
}

inline std::string WindowClassName(HWND hwnd) {
  wchar_t buffer[256] = {0};
  const int length = ::GetClassNameW(hwnd, buffer, 256);
  if (length <= 0) {
    return std::string();
  }
  return ToUtf8(std::wstring(buffer, static_cast<size_t>(length)));
}

inline std::string WindowTitle(HWND hwnd) {
  const int length = ::GetWindowTextLengthW(hwnd);
  if (length <= 0) {
    return std::string();
  }
  std::wstring buffer(static_cast<size_t>(length) + 1, L'\0');
  const int copied = ::GetWindowTextW(hwnd, &buffer[0], length + 1);
  if (copied <= 0) {
    return std::string();
  }
  return ToUtf8(buffer.substr(0, static_cast<size_t>(copied)));
}

inline DWORD WindowProcessId(HWND hwnd) {
  DWORD pid = 0;
  ::GetWindowThreadProcessId(hwnd, &pid);
  return pid;
}

}  // namespace w32
