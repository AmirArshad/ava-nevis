; Custom NSIS installer script for AvaNevis
; Adds progress messages during installation

; Explorer remembers the icon of a shortcut by its icon path. An update removes
; the installed files before it adds the new ones, so a shortcut whose icon is
; inside the app folder can be remembered as a blank page, and the same path never
; loads again. Each install therefore writes the icon under a new name and points
; the shortcuts that exist, and that start this install, at it.
;
; The edit runs in 64-bit PowerShell. A 32-bit process such as this installer reads
; "Program Files" in a pinned shortcut as "Program Files (x86)" and saves that. The
; shell loads and saves the whole shortcut, so target, arguments, AUMID and toast
; CLSID stay. An icon that the user chose (outside the app folder) also stays. A
; failure leaves the shortcut as it was. Values arrive in environment variables.
!define AVANEVIS_SHORTCUT_ICON_SCRIPT "$$shell = [Activator]::CreateInstance([Type]::GetTypeFromProgID('Shell.Application')); \
foreach ($$entry in $$env:AVANEVIS_SHORTCUTS.Split('|')) { \
  $$dir = [IO.Path]::GetDirectoryName($$entry); \
  if (-not [IO.Directory]::Exists($$dir)) { continue }; \
  foreach ($$file in [IO.Directory]::GetFiles($$dir, [IO.Path]::GetFileName($$entry))) { \
    try { \
      $$link = $$shell.NameSpace($$dir).ParseName([IO.Path]::GetFileName($$file)).GetLink; \
      if ($$link.Path -ne ($$env:AVANEVIS_INSTALL_DIR + '\AvaNevis.exe')) { continue }; \
      $$icon = ''; \
      [void]$$link.GetIconLocation([ref]$$icon); \
      $$icon = [Environment]::ExpandEnvironmentVariables($$icon); \
      if ($$icon -and -not $$icon.StartsWith($$env:AVANEVIS_INSTALL_DIR + '\', 'OrdinalIgnoreCase')) { continue }; \
      $$link.SetIconLocation($$env:AVANEVIS_SHORTCUT_ICON, 0); \
      $$link.Save() \
    } catch { } \
  } \
}"

; SHCNE_UPDATEITEM with SHCNF_PATHW: the shell reads this shortcut again.
!macro avanevisNotifyShortcut LINK
  ${if} ${FileExists} "${LINK}"
    System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x5, w "${LINK}", p 0)'
  ${endIf}
!macroend

; Inserted by the template after its variables and includes.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ; $R8: shortcuts, separated by "|"; the last part of each may hold a wildcard.
    ; $R9: the icon file.
    Function avanevisUpdateShortcutIcons
      Push $0
      System::Call 'kernel32::SetEnvironmentVariable(t "AVANEVIS_SHORTCUTS", t R8)'
      System::Call 'kernel32::SetEnvironmentVariable(t "AVANEVIS_SHORTCUT_ICON", t R9)'
      System::Call 'kernel32::SetEnvironmentVariable(t "AVANEVIS_INSTALL_DIR", t "$INSTDIR")'
      nsExec::Exec /TIMEOUT=60000 `"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "${AVANEVIS_SHORTCUT_ICON_SCRIPT}"`
      Pop $0
      Pop $0
    FunctionEnd

    ; Runs as the user who started the installer, also when setup was elevated with
    ; another account: pins and Electron's own Start menu entry are per user.
    Function avanevisUpdateUserShortcutIcons
      Push $0
      Push $1
      Push $R8
      SetShellVarContext current
      StrCpy $R8 "$SMPROGRAMS\${PRODUCT_NAME}.lnk|$QUICKLAUNCH\User Pinned\TaskBar\*.lnk"
      Call avanevisUpdateShortcutIcons
      !insertmacro avanevisNotifyShortcut "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
      FindFirst $0 $1 "$QUICKLAUNCH\User Pinned\TaskBar\*.lnk"
      ${doWhile} $1 != ""
        !insertmacro avanevisNotifyShortcut "$QUICKLAUNCH\User Pinned\TaskBar\$1"
        FindNext $0 $1
      ${loop}
      FindClose $0
      ${if} $installMode == "all"
        SetShellVarContext all
      ${endIf}
      Pop $R8
      Pop $1
      Pop $0
    FunctionEnd
  !endif
!macroend

; Runs after the files and the installer's own shortcuts are in place, and before
; the app starts.
!macro customInstall
  Push $0
  Push $R8
  Push $R9
  System::Call 'ole32::CoCreateGuid(g .r0)'
  StrCpy $R9 "$INSTDIR\resources\shortcut-icon-$0.ico"
  ClearErrors
  File "/oname=$R9" "${BUILD_RESOURCES_DIR}\icon.ico"
  ${ifNot} ${Errors}
    StrCpy $R8 "$newDesktopLink|$newStartMenuLink"
    Call avanevisUpdateShortcutIcons
    !insertmacro avanevisNotifyShortcut "$newDesktopLink"
    !insertmacro avanevisNotifyShortcut "$newStartMenuLink"
    !insertmacro UAC_AsUser_Call Function avanevisUpdateUserShortcutIcons ${UAC_SYNCREGISTERS}|${UAC_SYNCINSTDIR}
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${endIf}
  ClearErrors
  Pop $R9
  Pop $R8
  Pop $0

  ; Progress messages for better UX during install
  DetailPrint "Extracting AI components..."
  DetailPrint "This may take 5-10 minutes on older hardware."
  DetailPrint "Please be patient while files are being extracted."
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
