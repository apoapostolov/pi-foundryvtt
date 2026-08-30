# Launch Chrome with a dedicated CDP profile. Idempotent.
$ErrorActionPreference = 'Stop'
$port = if ($env:FVTT_CDP_PORT) { $env:FVTT_CDP_PORT } else { '9333' }
$chrome = if ($env:FVTT_CHROME_EXE) { $env:FVTT_CHROME_EXE } else { 'C:\Program Files\Google\Chrome Dev\Application\chrome.exe' }
$profile = if ($env:FVTT_CHROME_PROFILE) { $env:FVTT_CHROME_PROFILE } else { Join-Path $env:LOCALAPPDATA 'Google\Chrome Dev CDP\User Data' }

try {
  $null = Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 2
  Write-Output 'CDP already up'
  exit 0
} catch { }

if (-not (Test-Path $chrome)) {
  Write-Error "Chrome not found: $chrome"
  exit 1
}

Start-Process -FilePath $chrome -ArgumentList @(
  "--remote-debugging-port=$port",
  "--user-data-dir=`"$profile`"",
  '--profile-directory=Default',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-session-crashed-bubble',
  'about:blank'
)
Write-Output "CDP Chrome launched on :$port"
