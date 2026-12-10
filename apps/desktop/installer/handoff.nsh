; Installer → application handoff for the Hardware Environment selection.
;
; The installer owns intent only (docs/tasks/more-robust-way.md §1): it records
; the components the user left checked in a small versioned file under the
; product home, and launches DSH with --hardware-toolchain-setup. Provisioning,
; progress, cancellation and validation belong to the application.
;
; The file is read by @huaqiu/hardware-artifacts (`toolchain/setup-request.ts`):
;   { "version": 1, "source": "installer", "components": ["kicad", ...] }
; Both sides keep the version and the path in sync; a change to either is a
; contract change, not a cosmetic edit.

!ifndef HARNESS_INSTALLER_HANDOFF
!define HARNESS_INSTALLER_HANDOFF

; Selection the writer serialises, decoupled from the dialog so the writer can
; be compiled and run on its own ("1" checked, "" unchecked).
Var InstallerHandoffKicad
Var InstallerHandoffSolidcraft
; Failure text of the last write. Owned here rather than reusing $InstallerError
; (declared in path.nsh, which pages.nsh includes after this file): the writer
; must compile on its own, without depending on include order. The dialog maps
; this into $InstallerError where it asks for the message.
Var InstallerHandoffError

; Product home the application resolves first: $DSH_HOME, else ~/.huaqiu-eda
; (@deepseek-ai/dsh-home-paths `applyProductHome`).
!define INSTALLER_HANDOFF_HOME_FALLBACK "$PROFILE\.huaqiu-eda"
!define INSTALLER_HANDOFF_FILE "toolchain-setup-request.json"

; Write the request. Sets $InstallerHandoffError when the file cannot be created.
Function InstallerWriteSetupRequest
    StrCpy $InstallerHandoffError ""
    ReadEnvStr $0 "DSH_HOME"
    ${If} $0 == ""
        StrCpy $0 "${INSTALLER_HANDOFF_HOME_FALLBACK}"
    ${EndIf}
    ; Canonicalise before joining: the file name is appended with a backslash, and
    ; a directory the user configured with forward slashes would otherwise become
    ; a mixed-separator path NSIS cannot open. GetFullPathName also resolves a
    ; relative override to the absolute form the application will use.
    System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r1, p 0) i.r2'
    ${If} $2 > 0
        StrCpy $0 $1
    ${EndIf}
    CreateDirectory "$0"
    FileOpen $1 "$0\${INSTALLER_HANDOFF_FILE}" w
    ${If} $1 == ""
        StrCpy $InstallerHandoffError "$(INSTALLER_SETUP_WRITE_FAILED)"
        Return
    ${EndIf}
    StrCpy $2 ""
    ${If} $InstallerHandoffKicad == "1"
        StrCpy $2 '"kicad"'
    ${EndIf}
    ${If} $InstallerHandoffSolidcraft == "1"
        ${If} $2 == ""
            StrCpy $2 '"solidcraft"'
        ${Else}
            StrCpy $2 '$2, "solidcraft"'
        ${EndIf}
    ${EndIf}
    ; UTF-16LE, explicitly: plain FileWrite would encode the string in the
    ; installer's code page, which turns any future non-ASCII value into mojibake.
    ; This build emits no byte-order mark, so the result is mark-less UTF-16LE —
    ; which the reader detects from the zero high bytes and also accepts with a
    ; BOM, as UTF-8 and as BOM-prefixed UTF-8 (toolchain/setup-request.test.ts).
    FileWriteUTF16LE $1 '{"version": 1, "source": "installer", "components": [$2]}'
    FileClose $1
FunctionEnd

!endif
