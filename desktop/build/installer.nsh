; Removing Crewly (not an upgrade): end the background service, end whatever
; still runs out of the unpacked runtime (an agent's shell, a tool the app
; installed), then delete the runtime, the app's log and its browser cache.
; The user's data in %USERPROFILE%\.crewly is kept.
;
; A file that a live process holds open cannot be deleted, and RMDir skips it
; without an error, so the processes are ended first and the delete is retried.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    IfFileExists "$LOCALAPPDATA\Crewly\rt\node\node.exe" 0 crewly_rt_stopped
      nsExec::Exec '"$LOCALAPPDATA\Crewly\rt\node\node.exe" "$LOCALAPPDATA\Crewly\rt\npm\node_modules\crewly\dist\cli\cli\src\index.js" service uninstall'
      nsExec::Exec '"$LOCALAPPDATA\Crewly\rt\node\node.exe" "$LOCALAPPDATA\Crewly\rt\npm\node_modules\crewly\dist\cli\cli\src\index.js" stop'
      Sleep 3000
    crewly_rt_stopped:
    StrCpy $R0 0
    crewly_rm_again:
      ; Win32_Process reports the program path of 64-bit processes to this 32-bit uninstaller; Get-Process does not.
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$rt = $$env:LOCALAPPDATA + '\Crewly\rt\'; Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$rt, 'OrdinalIgnoreCase') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
      Pop $R1
      RMDir /r "$LOCALAPPDATA\Crewly"
      IfFileExists "$LOCALAPPDATA\Crewly\*.*" 0 crewly_rm_done
      IntOp $R0 $R0 + 1
      IntCmp $R0 8 crewly_rm_done
      Sleep 1500
      Goto crewly_rm_again
    crewly_rm_done:
    ; The window's own cache and settings (Electron userData); nothing the user made lives here.
    RMDir /r "$APPDATA\crewly"
  ${endIf}
!macroend

; Runs after the install folder was emptied. A process that Crewly started may
; still have that folder as its working directory for a moment, which makes
; Windows refuse to remove it; try again until it lets go.
!macro customUnInstallSection
  Section "un.CrewlyInstallFolder"
    ${ifNot} ${isUpdated}
      SetOutPath $TEMP
      StrCpy $R0 0
      crewly_dir_again:
        RMDir "$INSTDIR"
        IfFileExists "$INSTDIR\*.*" 0 crewly_dir_done
        IntOp $R0 $R0 + 1
        IntCmp $R0 10 crewly_dir_done
        Sleep 1000
        Goto crewly_dir_again
      crewly_dir_done:
    ${endIf}
  SectionEnd
!macroend
