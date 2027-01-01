!ifndef BUILD_UNINSTALLER
  !macro customInit
    Push $R0
    Push $R1
    Push $R2
    Push $R3

    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} $R0 == ""
      ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" "InstallLocation"
    ${EndIf}

    ReadRegStr $R1 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"

    ${If} $R0 != ""
    ${AndIf} ${FileExists} "$R0\${APP_EXECUTABLE_FILENAME}"
      !insertmacro GetDParameter $R2
      ${If} $R2 == ""
        StrCpy $INSTDIR "$R0"

        ${IfNot} ${Silent}
        ${AndIfNot} ${isUpdated}
          ${If} $R1 != ""
            StrCpy $R3 " (v$R1)"
          ${Else}
            StrCpy $R3 ""
          ${EndIf}

          ${If} $LANGUAGE == 1049
            MessageBox MB_YESNOCANCEL|MB_ICONQUESTION \
              "Найдена установленная версия ${PRODUCT_NAME}$R3 в папке:$\r$\n$R0$\r$\n$\r$\nОбновить поверх в ту же папку? Ваши библиотеки (Vault) и настройки сохранятся.$\r$\n$\r$\n• «Да» — обновить поверх в найденную папку$\r$\n• «Нет» — выбрать другую папку на следующем шаге$\r$\n• «Отмена» — выйти из установки" \
              /SD IDYES IDYES photocrow_keep_dir IDNO photocrow_choose_dir
          ${Else}
            MessageBox MB_YESNOCANCEL|MB_ICONQUESTION \
              "An existing ${PRODUCT_NAME}$R3 installation was found in:$\r$\n$R0$\r$\n$\r$\nUpdate in place in the same folder? Your libraries (Vaults) and settings will be preserved.$\r$\n$\r$\n• Yes — update in place in the detected folder$\r$\n• No — choose another folder on the next step$\r$\n• Cancel — exit setup" \
              /SD IDYES IDYES photocrow_keep_dir IDNO photocrow_choose_dir
          ${EndIf}

          Pop $R3
          Pop $R2
          Pop $R1
          Pop $R0
          !insertmacro quitSuccess

          photocrow_keep_dir:
          photocrow_choose_dir:
        ${EndIf}
      ${EndIf}
    ${EndIf}

    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  !macroend
!endif
