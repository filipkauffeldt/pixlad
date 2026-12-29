!macro addToOpenWith EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "Pixlad.jpeg" ""
!macroend

!macro removeFromOpenWith EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "Pixlad.jpeg"
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\Pixlad.jpeg" "" "JPEG image"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Pixlad.jpeg\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Pixlad.jpeg\shell\open\command" "" '"$appExe" "%1"'
  !insertmacro addToOpenWith "jpg"
  !insertmacro addToOpenWith "jpeg"
  !insertmacro addToOpenWith "jpe"
  !insertmacro addToOpenWith "jfif"
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)"
!macroend

!macro customUnInstall
  !insertmacro removeFromOpenWith "jpg"
  !insertmacro removeFromOpenWith "jpeg"
  !insertmacro removeFromOpenWith "jpe"
  !insertmacro removeFromOpenWith "jfif"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Pixlad.jpeg"
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)"
!macroend
