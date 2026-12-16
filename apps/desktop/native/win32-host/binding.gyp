{
  "targets": [
    {
      "target_name": "win32_host",
      "sources": [
        "native/addon.cc",
        "native/host-window.cc"
      ],
      "include_dirs": [
        "native"
      ],
      "defines": [
        "NAPI_VERSION=8",
        "WIN32_LEAN_AND_MEAN",
        "NOMINMAX",
        "UNICODE",
        "_UNICODE"
      ],
      "cflags_cc": [
        "-std=c++17"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": [
            "/std:c++17",
            "/permissive-",
            "/W4"
          ],
          "ExceptionHandling": 1,
          "WarningLevel": 3,
          "DisableSpecificWarnings": [
            "4100",
            "4127",
            "4201"
          ]
        }
      }
    }
  ]
}
