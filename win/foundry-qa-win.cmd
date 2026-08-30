@echo off
REM Run foundry-qa on Win11 node so CDP is Windows loopback, not WSL's.
if not "%FVTT_QA_SCRIPT%"=="" (
  "C:\Program Files\nodejs\node.exe" "%FVTT_QA_SCRIPT%" %*
  exit /b %ERRORLEVEL%
)
"C:\Program Files\nodejs\node.exe" "%~dp0..\scripts\foundry-qa.mjs" %*
