; Custom NSIS installer script for AvaNevis
; Adds progress messages during installation

; Progress messages for better UX during install
!macro customInstall
  DetailPrint "Extracting AI components..."
  DetailPrint "This may take 5-10 minutes on older hardware."
  DetailPrint "Please be patient while files are being extracted."
  ; After an upgrade the desktop shortcut can keep the previous version's icon.
  ; The stock refresh runs too soon after the shortcut is written, so repeat it.
  Sleep 1500
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

; Initialize on launch
!macro customInit
  ; Nothing special needed on init
!macroend

; Electron's Windows notification support keeps its own Start Menu shortcut,
; named after the exe ProductName ("AvaNevis.lnk"), carrying the AUMID and
; toast activator CLSID, and registers that CLSID under HKCU. The installer's
; shortcut uses the descriptive nsis.shortcutName, so the stock uninstaller
; would leave both behind. Remove them on a real uninstall only: during an
; update the app recreates them on next launch anyway.
; Keep this CLSID in sync with AVANEVIS_TOAST_ACTIVATOR_CLSID in src/main.js.
!define AVANEVIS_TOAST_ACTIVATOR_CLSID "{A7E2C4F1-9B83-4D2E-8F61-1C0A9E5B7D33}"

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Electron writes to the per-user Programs folder even for all-users installs.
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endif}
    WinShell::UninstShortcut "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
    Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
    DeleteRegKey HKCU "Software\Classes\CLSID\${AVANEVIS_TOAST_ACTIVATOR_CLSID}"
  ${endIf}
!macroend
