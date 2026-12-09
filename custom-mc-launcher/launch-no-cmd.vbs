Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
curDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = curDir
WshShell.Run "cmd /c npm start", 0, False
