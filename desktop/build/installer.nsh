; Removing Crewly (not an upgrade): end the background service and delete the
; unpacked runtime. The user's data in %USERPROFILE%\.crewly is kept.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    IfFileExists "$LOCALAPPDATA\Crewly\rt\node\node.exe" 0 crewly_rt_done
      nsExec::Exec '"$LOCALAPPDATA\Crewly\rt\node\node.exe" "$LOCALAPPDATA\Crewly\rt\npm\node_modules\crewly\dist\cli\cli\src\index.js" service uninstall'
      nsExec::Exec '"$LOCALAPPDATA\Crewly\rt\node\node.exe" "$LOCALAPPDATA\Crewly\rt\npm\node_modules\crewly\dist\cli\cli\src\index.js" stop'
      Sleep 3000
    crewly_rt_done:
    RMDir /r "$LOCALAPPDATA\Crewly\rt"
  ${endIf}
!macroend
