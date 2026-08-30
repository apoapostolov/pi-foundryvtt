' Foundry CDP agent - hidden loopback helper on 127.0.0.1:9332
' Replaces FoundryCdpAgent.bat; window mode 0 = no console at logon.
' Wait=False so Startup does not keep a cmd window for the listener loop.
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""C:\Users\Public\foundry-cdp-agent.ps1""", 0, False
