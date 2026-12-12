Option Explicit

Dim fso, shell, scriptDir, projectDir, distro, linuxPath, rest, slashPos
Dim wslScript, wslCmd, exitCode, url, edgePath, edgeCandidates, candidate

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)

distro = "Ubuntu-24.04"
linuxPath = "/home/macha/workspace/compose-tutor-studio"

If Left(LCase(projectDir), 16) = "\\wsl.localhost\" Then
  rest = Mid(projectDir, 17)
  slashPos = InStr(rest, "\")
  If slashPos > 1 Then
    distro = Left(rest, slashPos - 1)
    linuxPath = "/" & Replace(Mid(rest, slashPos + 1), "\", "/")
  End If
ElseIf Left(LCase(projectDir), 7) = "\\wsl$\" Then
  rest = Mid(projectDir, 8)
  slashPos = InStr(rest, "\")
  If slashPos > 1 Then
    distro = Left(rest, slashPos - 1)
    linuxPath = "/" & Replace(Mid(rest, slashPos + 1), "\", "/")
  End If
End If

url = "http://127.0.0.1:15173/"
wslScript = linuxPath & "/scripts/launch-studio.sh"
wslCmd = "wsl.exe -d " & distro & " -- /usr/bin/env bash """ & wslScript & """ --server-only"

exitCode = shell.Run(wslCmd, 0, True)
If exitCode <> 0 Then
  MsgBox "Compose Tutor Studio failed to start (exit code " & exitCode & ")." & vbCrLf & _
         "Log: \\wsl.localhost\" & distro & "\tmp\compose-tutor-studio-launcher\launcher.log", _
         vbCritical, "Compose Tutor Studio"
  WScript.Quit exitCode
End If

edgePath = ""
edgeCandidates = Array( _
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", _
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe" _
)
For Each candidate In edgeCandidates
  If fso.FileExists(candidate) Then
    edgePath = candidate
    Exit For
  End If
Next

If edgePath <> "" Then
  shell.Run """" & edgePath & """ --app=""" & url & """", 1, False
Else
  shell.Run url, 1, False
End If
