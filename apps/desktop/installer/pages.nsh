; Native welcome and finish pages for the electron-builder installer.
!ifndef HARNESS_INSTALLER_UI
!define HARNESS_INSTALLER_UI
!define WM_NOTIFY_OUTER_NEXT 0x408

Var InstallerDialog
Var InstallerPhase
Var InstallerDpi
Var InstallerSize
Var InstallerImage
Var InstallerButton
Var InstallerStatus
Var InstallerFont
Var InstallerSmallFont
Var InstallerChoose
Var InstallerEdit
Var InstallerEditFrame
Var InstallerBrowse
Var InstallerLaunch
Var InstallerExpanded
Var InstallerMinimizeButton
Var InstallerCloseButton
; Hardware Environment section on the completion page (see InstallerHardwareSync).
Var InstallerHardwareTitle
Var InstallerKicad
Var InstallerSolidcraft
; Completion-page explanation ("DSH will open in setup"). Its own control, not the
; welcome page's path status: the two have different alignment and heights, and
; sharing one label is how the status text used to end up over the action row.
Var InstallerSetupNote
!include "${__FILEDIR__}\path.nsh"
!include "${__FILEDIR__}\drawing.nsh"

; All layout values are 96-DPI logical pixels.
!macro InstallerPlace HWND X Y W H
    System::Call 'kernel32::MulDiv(i ${X}, i $InstallerDpi, i 96) i.r0'
    System::Call 'kernel32::MulDiv(i ${Y}, i $InstallerDpi, i 96) i.r1'
    System::Call 'kernel32::MulDiv(i ${W}, i $InstallerDpi, i 96) i.r2'
    System::Call 'kernel32::MulDiv(i ${H}, i $InstallerDpi, i 96) i.r3'
    System::Call 'user32::MoveWindow(p ${HWND}, i r0, i r1, i r2, i r3, i 1)'
!macroend

Function InstallerCreate
    nsDialogs::Create 1018
    Pop $InstallerDialog
    ${If} $InstallerDialog == error
        Abort
    ${EndIf}
    !insertmacro InstallerPlace $InstallerDialog 0 0 ${INSTALLER_WINDOW_SIZE} ${INSTALLER_WINDOW_SIZE}
    !insertmacro InstallerControlColors $HWNDPARENT
    !insertmacro InstallerControlColors $InstallerDialog
    !insertmacro InstallerPixelFont $InstallerFont ${INSTALLER_BUTTON_FONT_SIZE} 500
    !insertmacro InstallerPixelFont $InstallerSmallFont ${INSTALLER_STATUS_FONT_SIZE} 400
    System::Call '*(i 1, p 0, i 0, i 0) p.r0'
    System::Call 'gdiplus::GdiplusStartup(*p .r1, p r0, p 0) i.r2'
    StrCpy $InstallerGdiToken $1
    System::Free $0
    ${If} $2 != 0
        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
        SetErrorLevel 2
        Quit
    ${EndIf}

    ${NSD_CreateLabel} 0 0 0 0 ""
    Pop $4
    !insertmacro InstallerPlace $4 0 0 504 48
    ${NSD_AddStyle} $4 ${SS_NOTIFY}
    ${NSD_OnClick} $4 InstallerDrag
    !insertmacro InstallerControlColors $4
    ${NSD_CreateButton} 0 0 0 0 "−"
    Pop $4
    StrCpy $InstallerMinimizeButton $4
    !insertmacro InstallerPlace $4 504 8 40 32
    ${NSD_OnClick} $4 InstallerMinimize
    ${NSD_OnNotify} $4 InstallerPaintButton
    ${NSD_CreateButton} 0 0 0 0 "×"
    Pop $4
    StrCpy $InstallerCloseButton $4
    !insertmacro InstallerPlace $4 548 8 40 32
    ${NSD_OnClick} $4 InstallerClose
    ${NSD_OnNotify} $4 InstallerPaintButton

    ; The brand mark introduces the application, so it belongs to the welcome page.
    ; The completion page is a short confirmation of the hardware selection and
    ; starts straight with the Hardware Environment block instead of a logo.
    ${If} $InstallerPhase != "success"
        ${NSD_CreateBitmap} 0 0 0 0 ""
        Pop $4
        !insertmacro InstallerPlace $4 0 ${INSTALLER_BRAND_Y} ${INSTALLER_WINDOW_SIZE} ${INSTALLER_BRAND_HEIGHT}
        StrCpy $5 "brand"
        ${If} $InstallerTheme == "dark"
            StrCpy $5 "brand-dark"
        ${EndIf}
        ${If} $InstallerDpi <= 96
            ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\$5.bmp" $InstallerImage
        ${Else}
            ${NSD_SetStretchedImage} $4 "$PLUGINSDIR\$5-2x.bmp" $InstallerImage
        ${EndIf}
    ${Else}
        ; The welcome page already freed its image; leave nothing stale to free.
        StrCpy $InstallerImage ""
    ${EndIf}

    ${NSD_CreateLabel} 0 0 0 0 ""
    Pop $InstallerStatus
    !insertmacro InstallerPlace $InstallerStatus 48 ${INSTALLER_STATUS_Y} 504 ${INSTALLER_STATUS_HEIGHT}
    ${NSD_AddStyle} $InstallerStatus ${SS_CENTER}|${SS_CENTERIMAGE}
    SendMessage $InstallerStatus ${WM_SETFONT} $InstallerSmallFont 1
    !insertmacro InstallerControlColors $InstallerStatus

    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_CHOOSE_PATH)"
    Pop $InstallerChoose
    !insertmacro InstallerPlace $InstallerChoose 232 438 136 28
    ${NSD_OnClick} $InstallerChoose InstallerExpandPath
    ${NSD_OnNotify} $InstallerChoose InstallerPaintButton
    ${NSD_CreateBitmap} 0 0 0 0 ""
    Pop $InstallerEditFrame
    !insertmacro InstallerPlace $InstallerEditFrame 64 434 384 34
    Call InstallerDrawEditFrame
    ${NSD_CreateText} 0 0 0 0 "$InstallerPath"
    Pop $InstallerEdit
    System::Call 'user32::GetWindowLongW(p $InstallerEdit, i -16) i.r0'
    IntOp $0 $0 & 0xFF7FFFFF
    System::Call 'user32::SetWindowLongW(p $InstallerEdit, i -16, i r0)'
    System::Call 'user32::GetWindowLongW(p $InstallerEdit, i -20) i.r0'
    IntOp $0 $0 & 0xFFFFFDFF
    System::Call 'user32::SetWindowLongW(p $InstallerEdit, i -20, i r0)'
    SendMessage $InstallerEdit ${WM_SETFONT} $InstallerSmallFont 1
    ; A borderless single-line edit sits inside a separate padded frame.
    System::Call 'user32::GetDC(p $InstallerEdit) p.r4'
    System::Call 'gdi32::SelectObject(p r4, p $InstallerSmallFont) p.r5'
    System::Alloc 60
    Pop $6
    System::Call 'gdi32::GetTextMetricsW(p r4, p r6)'
    System::Call '*$6(i .r7)'
    System::Free $6
    System::Call 'gdi32::SelectObject(p r4, p r5)'
    System::Call 'user32::ReleaseDC(p $InstallerEdit, p r4)'
    System::Call 'kernel32::MulDiv(i 76, i $InstallerDpi, i 96) i.r0'
    System::Call 'kernel32::MulDiv(i 434, i $InstallerDpi, i 96) i.r1'
    System::Call 'kernel32::MulDiv(i 360, i $InstallerDpi, i 96) i.r2'
    System::Call 'kernel32::MulDiv(i 34, i $InstallerDpi, i 96) i.r3'
    IntOp $3 $3 - $7
    IntOp $3 $3 / 2
    IntOp $1 $1 + $3
    System::Call 'user32::MoveWindow(p $InstallerEdit, i r0, i r1, i r2, i r7, i 1)'
    System::Call 'user32::SetWindowPos(p $InstallerEdit, p 0, i 0, i 0, i 0, i 0, i 0x33)'
    SendMessage $InstallerEdit ${EM_SETLIMITTEXT} 180 0
    !insertmacro InstallerControlColors $InstallerEdit
    ${NSD_OnChange} $InstallerEdit InstallerPathChanged
    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_BROWSE)"
    Pop $InstallerBrowse
    !insertmacro InstallerPlace $InstallerBrowse 456 434 80 34
    ${NSD_OnClick} $InstallerBrowse InstallerBrowsePath
    ${NSD_OnNotify} $InstallerBrowse InstallerPaintButton
    ${NSD_CreateCheckbox} 0 0 0 0 "$(INSTALLER_LAUNCH)"
    Pop $InstallerLaunch
    SendMessage $InstallerLaunch ${WM_SETFONT} $InstallerSmallFont 1
    System::Call 'user32::GetDC(p $InstallerLaunch) p.r4'
    System::Call 'gdi32::SelectObject(p r4, p $InstallerSmallFont) p.r5'
    StrLen $0 "$(INSTALLER_LAUNCH)"
    System::Alloc 8
    Pop $6
    System::Call 'gdi32::GetTextExtentPoint32W(p r4, w "$(INSTALLER_LAUNCH)", i r0, p r6)'
    System::Call '*$6(i .r7)'
    System::Free $6
    System::Call 'gdi32::SelectObject(p r4, p r5)'
    System::Call 'user32::ReleaseDC(p $InstallerLaunch, p r4)'
    System::Call 'kernel32::MulDiv(i 42, i $InstallerDpi, i 96) i.r2'
    IntOp $2 $2 + $7
    IntOp $0 $InstallerSize - $2
    IntOp $0 $0 / 2
    System::Call 'kernel32::MulDiv(i 438, i $InstallerDpi, i 96) i.r1'
    System::Call 'kernel32::MulDiv(i 32, i $InstallerDpi, i 96) i.r3'
    System::Call 'user32::MoveWindow(p $InstallerLaunch, i r0, i r1, i r2, i r3, i 1)'
    !insertmacro InstallerControlColors $InstallerLaunch
    ${NSD_OnNotify} $InstallerLaunch InstallerPaintCheckbox
    ${NSD_Check} $InstallerLaunch

    ; Hardware Environment: the components to hand to the application after a
    ; successful installation. The installer never provisions a toolchain — it
    ; records the selection in a versioned request and launches DSH with
    ; --hardware-toolchain-setup (docs/tasks/more-robust-way.md §1/§3).
    ;
    ; No logo and no paragraph before the options: the heading and the two rows
    ; are the whole decision, and each row already says what it installs. The
    ; explanation of what Finish will do sits above the action row instead.
    ${NSD_CreateLabel} 0 0 0 0 "$(INSTALLER_HARDWARE_TITLE)"
    Pop $InstallerHardwareTitle
    !insertmacro InstallerPlace $InstallerHardwareTitle 64 52 472 22
    SendMessage $InstallerHardwareTitle ${WM_SETFONT} $InstallerFont 1
    !insertmacro InstallerControlColors $InstallerHardwareTitle

    ${NSD_CreateCheckbox} 0 0 0 0 "$(INSTALLER_HARDWARE_KICAD)"
    Pop $InstallerKicad
    !insertmacro InstallerPlace $InstallerKicad 64 88 472 22
    SendMessage $InstallerKicad ${WM_SETFONT} $InstallerSmallFont 1
    !insertmacro InstallerControlColors $InstallerKicad
    ${NSD_OnNotify} $InstallerKicad InstallerPaintCheckbox
    ${NSD_OnClick} $InstallerKicad InstallerHardwareClick
    ${NSD_Check} $InstallerKicad

    ${NSD_CreateCheckbox} 0 0 0 0 "$(INSTALLER_HARDWARE_SOLIDCRAFT)"
    Pop $InstallerSolidcraft
    !insertmacro InstallerPlace $InstallerSolidcraft 64 112 472 22
    SendMessage $InstallerSolidcraft ${WM_SETFONT} $InstallerSmallFont 1
    !insertmacro InstallerControlColors $InstallerSolidcraft
    ${NSD_OnNotify} $InstallerSolidcraft InstallerPaintCheckbox
    ${NSD_OnClick} $InstallerSolidcraft InstallerHardwareClick
    ${NSD_Check} $InstallerSolidcraft

    ; The completion page's own explanation: a static label wraps word by word, so
    ; it is left aligned with no SS_CENTERIMAGE (which would clip the second line
    ; to one centred row). It never shares a control with the path status.
    ${NSD_CreateLabel} 0 0 0 0 ""
    Pop $InstallerSetupNote
    !insertmacro InstallerPlace $InstallerSetupNote 64 378 472 56
    SendMessage $InstallerSetupNote ${WM_SETFONT} $InstallerSmallFont 1
    !insertmacro InstallerControlColors $InstallerSetupNote

    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_INSTALL)"
    Pop $InstallerButton
    !insertmacro InstallerPlace $InstallerButton ${INSTALLER_BUTTON_X} ${INSTALLER_BUTTON_Y} ${INSTALLER_BUTTON_WIDTH} ${INSTALLER_BUTTON_HEIGHT}
    SendMessage $InstallerButton ${WM_SETFONT} $InstallerFont 1
    ${NSD_OnClick} $InstallerButton InstallerStart
    ${NSD_OnNotify} $InstallerButton InstallerPaintButton
    Call InstallerRender
    System::Call 'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.Ready", p 1)'
    ShowWindow $InstallerDialog 5
    ShowWindow $HWNDPARENT 5
    ${If} $InstallerPhase == "welcome"
        System::Call '$PLUGINSDIR\window-frame.dll::InstallerPresentWelcome(p $HWNDPARENT) i.r0 ?c'
    ${EndIf}
    nsDialogs::Show
    ${NSD_KillTimer} InstallerValidateEditedPath
    ${NSD_FreeImage} $InstallerImage
    ${NSD_FreeImage} $InstallerEditFrameBitmap
    System::Call 'gdiplus::GdiplusShutdown(p $InstallerGdiToken)'
    System::Call 'gdi32::DeleteObject(p $InstallerFont)'
    System::Call 'gdi32::DeleteObject(p $InstallerSmallFont)'
FunctionEnd

Function InstallerRender
    ShowWindow $InstallerChoose 0
    ShowWindow $InstallerEdit 0
    ShowWindow $InstallerEditFrame 0
    ShowWindow $InstallerBrowse 0
    ShowWindow $InstallerLaunch 0
    ShowWindow $InstallerStatus 0
    ShowWindow $InstallerHardwareTitle 0
    ShowWindow $InstallerKicad 0
    ShowWindow $InstallerSolidcraft 0
    ShowWindow $InstallerSetupNote 0
    ${If} $InstallerPhase == "success"
        ${NSD_SetText} $InstallerButton "$(INSTALLER_FINISH)"
        ShowWindow $InstallerHardwareTitle 5
        ShowWindow $InstallerKicad 5
        ShowWindow $InstallerSolidcraft 5
        ; Exactly one of the launch checkbox and the explanation is visible; the
        ; selection decides which. Neither the path status nor the path controls
        ; belong to the completion page.
        Call InstallerHardwareSync
    ${Else}
        ${NSD_SetText} $InstallerButton "$(INSTALLER_INSTALL)"
        ${If} $InstallerExpanded == 1
            ShowWindow $InstallerEditFrame 5
            ShowWindow $InstallerEdit 5
            ShowWindow $InstallerBrowse 5
        ${Else}
            ShowWindow $InstallerChoose 5
        ${EndIf}
    ${EndIf}
FunctionEnd

Function InstallerStart
    Pop $0
    SendMessage $HWNDPARENT ${WM_NOTIFY_OUTER_NEXT} 1 0
FunctionEnd

; Page leave callbacks also run when Enter activates NSIS's hidden default button.
Function InstallerWelcomeLeave
    ${NSD_GetText} $InstallerEdit $InstallerPath
    Call InstallerPreflight
    ${If} $InstallerError != ""
        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError"
        Abort
    ${EndIf}
FunctionEnd

Function InstallerFinishLeave
    ; A selected component turns the completion page into a handoff: DSH is
    ; installed first, then opened directly in the toolchain setup page. With
    ; nothing selected the completion page behaves exactly as before.
    ${NSD_GetState} $InstallerKicad $2
    ${NSD_GetState} $InstallerSolidcraft $3
    ${If} $2 == ${BST_CHECKED}
    ${OrIf} $3 == ${BST_CHECKED}
        Call InstallerHandoffToSetup
        ${If} $InstallerError != ""
            ; The request is still on disk: launching DSH by hand later answers it.
            ShowWindow $HWNDPARENT 5
            MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError"
            Abort
        ${EndIf}
        Return
    ${EndIf}

    ${NSD_GetState} $InstallerLaunch $0
    HideWindow
    ${If} $0 == ${BST_CHECKED}
        StrCpy $0 ""
        ${If} ${isUpdated}
            StrCpy $0 "--updated"
        ${EndIf}
        ClearErrors
        ${If} ${UAC_IsAdmin}
            ; An explicitly elevated installer must still launch through the user's shell.
            ${StdUtils.ExecShellAsUser} $1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "$0"
            ${If} $1 != "ok"
            ${AndIf} $1 != "fallback"
                SetErrors
            ${EndIf}
        ${Else}
            ; Per-user installation can create the process without Explorer/shortcut dispatch.
            Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $0'
        ${EndIf}
        ${If} ${Errors}
            ShowWindow $HWNDPARENT 5
            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)"
            Abort
        ${EndIf}
    ${EndIf}
FunctionEnd

; Keep the completion page honest about what Finish will do: a selection is a
; request to open DSH in setup, so the launch checkbox steps aside rather than
; pretending it can be turned off, and the explanation takes its place. The two
; live in different bands of the page (438 and 378), so a half-updated page can
; never show them on top of each other.
Function InstallerHardwareClick
    Pop $0
    Call InstallerHardwareSync
FunctionEnd

Function InstallerHardwareSync
    ${If} $InstallerPhase != "success"
        Return
    ${EndIf}
    ; Called from paint and click handlers, so the caller's registers survive.
    Push $0
    Push $1
    ${NSD_GetState} $InstallerKicad $0
    ${NSD_GetState} $InstallerSolidcraft $1
    ${If} $0 == ${BST_CHECKED}
    ${OrIf} $1 == ${BST_CHECKED}
        ShowWindow $InstallerLaunch 0
        ${NSD_SetText} $InstallerSetupNote "$(INSTALLER_HARDWARE_WILL_LAUNCH)"
        ShowWindow $InstallerSetupNote 5
    ${Else}
        ShowWindow $InstallerSetupNote 0
        ${NSD_SetText} $InstallerSetupNote ""
        ShowWindow $InstallerLaunch 5
    ${EndIf}
    Pop $1
    Pop $0
FunctionEnd

; Install, then hand the application the request: the installer does not wait
; for provisioning, and never shows another completion page once DSH is started.
Function InstallerHandoffToSetup
    StrCpy $InstallerError ""
    StrCpy $InstallerHandoffError ""
    ${NSD_GetState} $InstallerKicad $2
    ${NSD_GetState} $InstallerSolidcraft $3
    ${If} $2 == ${BST_CHECKED}
        StrCpy $InstallerHandoffKicad "1"
    ${Else}
        StrCpy $InstallerHandoffKicad ""
    ${EndIf}
    ${If} $3 == ${BST_CHECKED}
        StrCpy $InstallerHandoffSolidcraft "1"
    ${Else}
        StrCpy $InstallerHandoffSolidcraft ""
    ${EndIf}
    Call InstallerWriteSetupRequest
    ${If} $InstallerHandoffError != ""
        StrCpy $InstallerError $InstallerHandoffError
        Return
    ${EndIf}
    StrCpy $0 "--hardware-toolchain-setup"
    ${If} ${isUpdated}
        StrCpy $0 "$0 --updated"
    ${EndIf}
    ClearErrors
    ${If} ${UAC_IsAdmin}
        ${StdUtils.ExecShellAsUser} $1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "$0"
        ${If} $1 != "ok"
        ${AndIf} $1 != "fallback"
            SetErrors
        ${EndIf}
    ${Else}
        Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $0'
    ${EndIf}
    ${If} ${Errors}
        StrCpy $InstallerError "$(INSTALLER_SETUP_LAUNCH_FAILED)"
        Return
    ${EndIf}
    HideWindow
FunctionEnd

Function InstallerExpandPath
    Pop $0
    StrCpy $InstallerExpanded 1
    Call InstallerRender
    SendMessage $InstallerEdit ${EM_SETSEL} 0 0
    System::Call 'user32::SetFocus(p $InstallerEdit)'
FunctionEnd

Function InstallerPathChanged
    Pop $0
    ${NSD_CreateTimer} InstallerValidateEditedPath 450
FunctionEnd

Function InstallerValidateEditedPath
    ${NSD_KillTimer} InstallerValidateEditedPath
    ${If} $InstallerPhase != "welcome"
        Return
    ${EndIf}
    ${NSD_GetText} $InstallerEdit $InstallerPath
    Call InstallerValidatePath
    ${NSD_SetText} $InstallerStatus "$InstallerError"
    !insertmacro InstallerPlace $InstallerStatus 48 542 504 42
    ShowWindow $InstallerStatus 5
FunctionEnd

Function InstallerBrowsePath
    Pop $0
    nsDialogs::SelectFolderDialog "$(INSTALLER_CHOOSE_PATH)" "$InstallerPath"
    Pop $0
    ${If} $0 != "error"
        ${NSD_SetText} $InstallerEdit "$0"
        Call InstallerValidateEditedPath
    ${EndIf}
FunctionEnd

Function InstallerDrag
    Pop $0
    System::Call 'user32::ReleaseCapture()'
    SendMessage $HWNDPARENT ${WM_NCLBUTTONDOWN} 2 0
FunctionEnd

; NM_CUSTOMDRAW keeps native button focus, keyboard input and accessible text.
; This NMCUSTOMDRAW layout is for the x86 NSIS stub, including on x64 Windows.
Function InstallerPaintButton
    Pop $R0
    Pop $R1
    Pop $R2
    ${If} $R1 != -12
        Return
    ${EndIf}
    System::Call '*$R2(p, p, i, i .R3, p .R4, i .R5, i .R6, i .R7, i .R8, p, i .R9)'
    ${If} $R3 != 1
        Return
    ${EndIf}
    System::Call 'gdi32::SaveDC(p R4)'
    System::Alloc 16
    Pop $R2
    System::Call 'user32::GetClientRect(p R0, p R2)'
    System::Call 'gdi32::CreateSolidBrush(i $InstallerBgColorref) p.R3'
    System::Call 'user32::FillRect(p R4, p R2, p R3)'
    System::Call 'gdi32::DeleteObject(p R3)'
    StrCpy $R3 $InstallerBgArgb
    ${If} $R0 == $InstallerButton
        StrCpy $R3 $InstallerPrimary
        IntOp $R1 $R9 & 64
        ${If} $R1 != 0
            StrCpy $R3 $InstallerPrimaryHover
        ${EndIf}
        IntOp $R1 $R9 & 1
        ${If} $R1 != 0
            StrCpy $R3 $InstallerPrimaryPressed
        ${EndIf}
    ${Else}
        IntOp $R1 $R9 & 65
        ${If} $R1 != 0
            StrCpy $R3 $InstallerControlHover
        ${EndIf}
        ${If} $R0 == $InstallerMinimizeButton
        ${OrIf} $R0 == $InstallerCloseButton
            IntOp $R1 $R9 & 1
            ${If} $R1 != 0
                StrCpy $R3 $InstallerControlPressed
            ${EndIf}
        ${EndIf}
    ${EndIf}
    System::Call 'gdiplus::GdipCreateSolidFill(i R3, *p .R1)'
    System::Call 'gdiplus::GdipCreateFromHDC(p R4, *p .R5)'
    System::Call 'gdiplus::GdipSetSmoothingMode(p R5, i 4)'
    System::Call 'gdiplus::GdipSetPixelOffsetMode(p R5, i 4)'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_BUTTON_DIAMETER}, i $InstallerDpi, i 96) i.R3'
    ${If} $R0 == $InstallerBrowse
        System::Call 'kernel32::MulDiv(i 12, i $InstallerDpi, i 96) i.R3'
    ${EndIf}
    !insertmacro InstallerRoundPath $R6 $R7 $R8 $R3
    System::Call 'gdiplus::GdipFillPath(p R5, p R1, p R6)'
    ${If} $R0 == $InstallerBrowse
        System::Call 'gdiplus::GdipCreatePen1(i $InstallerBorder, i 0x40000000, i 2, *p .r2)'
        System::Call 'gdiplus::GdipDrawPath(p R5, p r2, p R6)'
        System::Call 'gdiplus::GdipDeletePen(p r2)'
    ${EndIf}
    System::Call 'gdiplus::GdipDeletePath(p R6)'
    System::Call 'gdiplus::GdipDeleteGraphics(p R5)'
    System::Call 'gdiplus::GdipDeleteBrush(p R1)'
    System::Call 'gdi32::SetBkMode(p R4, i 1)'
    ${If} $R0 == $InstallerButton
        System::Call 'gdi32::SetTextColor(p R4, i $InstallerButtonText)'
    ${Else}
        System::Call 'gdi32::SetTextColor(p R4, i $InstallerTextColorref)'
    ${EndIf}
    System::Call 'gdi32::SelectObject(p R4, p $InstallerFont)'
    ${If} $R0 == $InstallerChoose
    ${OrIf} $R0 == $InstallerBrowse
        System::Call 'gdi32::SelectObject(p R4, p $InstallerSmallFont)'
    ${EndIf}
    ${NSD_GetText} $R0 $R3
    System::Call 'user32::DrawTextW(p R4, w R3, i -1, p R2, i 0x25)'
    IntOp $R9 $R9 & 16
    ${If} $R9 != 0
        System::Call 'user32::InflateRect(p R2, i -4, i -4)'
        System::Call 'user32::DrawFocusRect(p R4, p R2)'
    ${EndIf}
    System::Call 'gdi32::RestoreDC(p R4, i -1)'
    System::Free $R2
    ${NSD_Return} 4
FunctionEnd

Function InstallerMinimize
    Pop $0
    ShowWindow $HWNDPARENT 6
FunctionEnd

Function InstallerClose
    Pop $0
    System::Call 'user32::PostMessageW(p $HWNDPARENT, i ${WM_CLOSE}, p 0, p 0)'
FunctionEnd
!endif
