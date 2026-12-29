Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
settingsArg = ""
If WScript.Arguments.Named.Exists("settings") Then settingsArg = " --settings"
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\CashWatch-Tray.ps1""" & settingsArg, 0, False
