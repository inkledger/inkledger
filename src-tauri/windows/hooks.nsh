; NSIS installer hooks (tauri.conf.json bundle.windows.nsis.installerHooks).
;
; The Claude Code plugin starts the app from the IKL_APP_BIN environment variable on Windows
; (docs/native.md, "Coding agents"). The installer sets it as a user variable (HKCU\Environment)
; to the installed app, and the uninstaller removes it, so nobody has to set it by hand.
;
; - A value the user set to another path is kept (a portable or custom setup), on install and
;   on uninstall alike; only a missing value or one already naming this install is written or removed.
; - Updates keep it: the uninstaller leaves it alone in update mode, and the new install writes it again.
;   An update into a different folder (rare: the installer offers the previous one) leaves it naming the
;   old folder, taken for a user override: set it again by hand, or uninstall and install.
; - Always HKCU: with the default install mode (currentUser) that is the installing user. A per-machine
;   install would set it only for the account that ran the elevated installer; other users set it by hand.
; - Programs already running (Claude Code, terminals) keep their old environment: restart them.

!include LogicLib.nsh
!include WinMessages.nsh

!macro IKL_BROADCAST_ENV
  ; Lets Explorer and newly started programs see the change without signing out.
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  Push $1
  ReadRegStr $0 HKCU "Environment" "IKL_APP_BIN"
  ExpandEnvStrings $1 $0
  ${If} $0 == ""
  ${OrIf} $1 == "$INSTDIR\${MAINBINARYNAME}.exe"
    WriteRegExpandStr HKCU "Environment" "IKL_APP_BIN" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro IKL_BROADCAST_ENV
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Push $0
    Push $1
    ReadRegStr $0 HKCU "Environment" "IKL_APP_BIN"
    ExpandEnvStrings $1 $0
    ${If} $0 != ""
    ${AndIf} $1 == "$INSTDIR\${MAINBINARYNAME}.exe"
      DeleteRegValue HKCU "Environment" "IKL_APP_BIN"
      !insertmacro IKL_BROADCAST_ENV
    ${EndIf}
    Pop $1
    Pop $0
  ${EndIf}
!macroend
