; The Electron profile this product owns leaves with the application; the Harness home and data shared with the official build are never touched.
!include FileFunc.nsh
Var UnTarget
Var UnHome

; The helper refuses unsafe roots, the installation and the Harness home, and never descends into reparse points;
; a locked file leaves residue and never fails the uninstall. customCheckAppRunning extracts window-frame.dll first.
Function un.RemoveData
  System::Call '$PLUGINSDIR\window-frame.dll::UninstallRemoveData(w "$UnTarget", w "$INSTDIR", w "$UnHome") ?c'
FunctionEnd

Function un.CleanData
  ${If} ${isUpdated}
    Return
  ${EndIf}
  ; The installer runs an older uninstaller with /KEEP_APP_DATA when replacing it from another directory.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/KEEP_APP_DATA" $R1
  ${IfNot} ${Errors}
    Return
  ${EndIf}
  ; Only a DSH_HOME published as a Windows environment variable is visible here.
  ReadEnvStr $UnHome DSH_HOME
  ClearErrors
  ; Only the Electron profile this product owns. Electron derives the default profile
  ; from the package name, and the official DeepSeek Harness ships the same package name,
  ; so the package-name-derived directory is *its* data on a shared machine and never ours.
  ; The product-scoped directory comes from `src/electron-identity.ts`.
  StrCpy $UnTarget "$APPDATA\@huaqiu\dsh-desktop"
  Call un.RemoveData
  System::Call '$PLUGINSDIR\window-frame.dll::UninstallRemoveEmptyParents(w "$UnTarget", w "$APPDATA") ?c'
  ; The updater download cache is $LOCALAPPDATA\<package-derived name>-updater, so the official
  ; build downloads into the same directory; it is left in place rather than deleted for this product.
FunctionEnd
