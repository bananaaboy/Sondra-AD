; Verknüpfungen zeigen auf das Logo als eigene Datei neben der App. Ihr Name ändert sich mit dem Bild, darum holt
; Windows es neu, statt das alte aus seinem Speicher zu zeigen (scripts/logo-ico.mjs, desktop/shortcuts.mjs).
!include "${BUILD_RESOURCES_DIR}\logo.nsh"

; Nur vorhandene Verknüpfungen: Wer eine gelöscht hat, bekommt sie durch ein Update nicht wieder.
!macro sondraLogoLink LINK
  ${If} ${FileExists} "${LINK}"
    CreateShortCut "${LINK}" "$appExe" "" "$INSTDIR\${SONDRA_LOGO}" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
  ${EndIf}
!macroend

!macro preInit
  !ifdef APP_ARM64
  !ifndef APP_64
  !ifndef BUILD_UNINSTALLER
    SetRegView 64
    ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 == ""
      WriteRegExpandStr HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation "$PROGRAMFILES64\${APP_FILENAME}"
    ${EndIf}
  !endif
  !endif
  !endif
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon" "$INSTDIR\${SONDRA_LOGO}"
  !insertmacro sondraLogoLink "$newDesktopLink"
  !insertmacro sondraLogoLink "$newStartMenuLink"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SondraAD"
!macroend
