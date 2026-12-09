Option Explicit
' QQ Agent launch entry (versioned install layout).
'
' Why VBS: double-clicking a shortcut must not flash a console window. wscript runs
' runtime\electron\QQ Agent.exe in node mode (ELECTRON_RUN_AS_NODE=1) with window
' style 0 (hidden). All logic lives in launcher\launcher.mjs; this file is only a
' wrapper: build the command line, capture the exit code, report the failure.
'
' DISCIPLINE: keep this file ASCII-only + LF. wscript interprets VBS with the system
' code page, so non-ASCII text here is the easiest place to get mojibake. Every
' user-facing Chinese message comes from the .mjs side.
'
' DISCIPLINE: the command line must be wrapped by ONE outer pair of quotes:
'   cmd /c ""<exe>" "<script>" --install-root "<root>" > "<log>" 2>&1"
' cmd /c drops the first and last quote when the line starts with a quote. Drop
' that trailing quote and cmd pairs it with the log path's closing quote instead,
' silently truncating the whole command line: wscript then reports exit 1 and no
' log file is ever created. That cost an hour once.
Dim fso, ws, root, nodeExe, scriptFile, logDir, logFile, cmd, rc, Q
Set fso = CreateObject("Scripting.FileSystemObject")
Set ws = CreateObject("WScript.Shell")
Q = Chr(34)

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodeExe = root & "\runtime\electron\QQ Agent.exe"
scriptFile = root & "\launcher\launcher.mjs"

If Not fso.FolderExists(root & "\versions") Then
  MsgBox "Install folder is incomplete (missing versions)." & vbCrLf & "Please reinstall QQ Agent.", 16, "QQ Agent"
  WScript.Quit 2
End If
If Not fso.FileExists(nodeExe) Then
  MsgBox "Shared runtime is missing:" & vbCrLf & nodeExe & vbCrLf & "Please reinstall QQ Agent.", 16, "QQ Agent"
  WScript.Quit 2
End If
If Not fso.FileExists(scriptFile) Then
  MsgBox "Launcher is missing:" & vbCrLf & scriptFile & vbCrLf & "Please reinstall QQ Agent.", 16, "QQ Agent"
  WScript.Quit 2
End If

logDir = root & "\data"
If Not fso.FolderExists(logDir) Then
  On Error Resume Next
  fso.CreateFolder logDir
  On Error Goto 0
End If
logFile = logDir & "\launcher-output.log"

' Make the electron binary behave as plain node for launcher.mjs. launcher.mjs
' deletes ELECTRON_RUN_AS_NODE when it spawns the real app (otherwise no window).
On Error Resume Next
ws.Environment("PROCESS")("ELECTRON_RUN_AS_NODE") = "1"
On Error Goto 0

cmd = "cmd /c " & Q & Q & nodeExe & Q & " " & Q & scriptFile & Q & " --install-root " & Q & root & Q & " > " & Q & logFile & Q & " 2>&1" & Q
ws.CurrentDirectory = root
rc = ws.Run(cmd, 0, True)

If rc = 0 Then
  WScript.Quit 0
ElseIf rc = 3 Then
  ' Already running: the running instance owns the window.
  WScript.Quit 0
ElseIf rc = 2 Then
  MsgBox "Install folder or version pointer is unusable." & vbCrLf & "Please reinstall QQ Agent." & vbCrLf & vbCrLf & "Log: " & logDir & "\launcher-launch.log", 16, "QQ Agent"
  WScript.Quit 2
ElseIf rc = 4 Then
  MsgBox "QQ Agent failed to start." & vbCrLf & "If a previous version exists it has been tried automatically." & vbCrLf & vbCrLf & "Log: " & logDir & "\launcher-launch.log", 16, "QQ Agent"
  WScript.Quit 4
Else
  MsgBox "QQ Agent did not become healthy (exit " & rc & ")." & vbCrLf & vbCrLf & "Log: " & logDir & "\launcher-launch.log", 48, "QQ Agent"
  WScript.Quit rc
End If
