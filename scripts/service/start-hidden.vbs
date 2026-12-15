' Launch the check-in server with no visible window (called by Windows Task Scheduler).
'
' Usage: wscript.exe start-hidden.vbs [port]
' Running node directly from a scheduled task flashes a console window, so this
' launcher starts it with window style 0 and appends stdout/stderr to logs/service.log.
' NOTE: keep this file ASCII-only; classic WSH does not read UTF-8 without BOM reliably.
Option Explicit

Dim fso, shell, scriptDir, projectRoot, port, logsDir, cmd

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

' This file lives in <project root>\scripts\service\
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectRoot = fso.GetParentFolderName(fso.GetParentFolderName(scriptDir))

port = "3000"
If WScript.Arguments.Count > 0 Then port = Trim(WScript.Arguments(0))
If port = "" Then port = "3000"

logsDir = fso.BuildPath(projectRoot, "logs")
If Not fso.FolderExists(logsDir) Then fso.CreateFolder logsDir

cmd = "cmd /c set PORT=" & port & "&& cd /d """ & projectRoot & """ && node server.js >> """ & logsDir & "\service.log"" 2>&1"

' 0 = hidden window, False = do not wait for the process to exit
shell.Run cmd, 0, False
