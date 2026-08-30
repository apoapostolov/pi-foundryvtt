# Local-only helper so WSL/Pi can launch Chrome CDP without powershell.exe interop.
# Listens on 127.0.0.1:9332 (loopback, no URL ACL).
#   GET  /health  -> {ok, service}
#   GET  /status  -> {ok, cdp, browser}
#   GET|POST /launch -> run launch-chrome-cdp-logon.ps1, poll :9333
$ErrorActionPreference = 'Continue'
$port = 9332
$launchPs1 = 'C:\Users\Public\launch-chrome-cdp-logon.ps1'

function Test-AlreadyUp {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', $port)
    $c.Close()
    return $true
  } catch { return $false }
}

if (Test-AlreadyUp) {
  Write-Output "foundry-cdp-agent already listening on :$port"
  exit 0
}

function Test-Cdp {
  try {
    $v = Invoke-RestMethod -Uri 'http://127.0.0.1:9333/json/version' -TimeoutSec 2
    return @{ up = $true; browser = [string]$v.Browser }
  } catch {
    return @{ up = $false; browser = $null }
  }
}

function Send-Json($stream, $code, $reason, $obj) {
  $json = ($obj | ConvertTo-Json -Compress -Depth 5)
  $body = [Text.Encoding]::UTF8.GetBytes($json)
  $hdr = "HTTP/1.1 $code $reason`r`nContent-Type: application/json; charset=utf-8`r`nContent-Length: $($body.Length)`r`nConnection: close`r`n`r`n"
  $h = [Text.Encoding]::ASCII.GetBytes($hdr)
  $stream.Write($h, 0, $h.Length)
  $stream.Write($body, 0, $body.Length)
}

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
$listener.Start()
Write-Output "foundry-cdp-agent listening on 127.0.0.1:$port"

while ($true) {
  $client = $null
  $stream = $null
  try {
    $client = $listener.AcceptTcpClient()
    $stream = $client.GetStream()
    $stream.ReadTimeout = 3000
    $buf = New-Object byte[] 4096
    $n = $stream.Read($buf, 0, $buf.Length)
    if ($n -le 0) { continue }
    $text = [Text.Encoding]::ASCII.GetString($buf, 0, $n)
    $reqLine = (($text -split "`r`n")[0])
    $parts = $reqLine -split ' '
    $method = $parts[0]
    $path = ([string]$parts[1]).Split('?')[0].TrimEnd('/').ToLowerInvariant()
    if (-not $path) { $path = '/' }

    if ($path -eq '/health') {
      Send-Json $stream 200 'OK' @{ ok = $true; service = 'foundry-cdp-agent' }
    } elseif ($path -eq '/status') {
      $cdp = Test-Cdp
      Send-Json $stream 200 'OK' @{ ok = $true; cdp = [bool]$cdp.up; browser = $cdp.browser }
    } elseif ($path -eq '/launch' -and ($method -eq 'GET' -or $method -eq 'POST')) {
      $cdp = Test-Cdp
      if ($cdp.up) {
        Send-Json $stream 200 'OK' @{ ok = $true; launched = $false; already = $true; browser = $cdp.browser }
      } else {
        Start-Process -FilePath 'powershell.exe' -ArgumentList @(
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $launchPs1
        ) -WindowStyle Hidden -Wait | Out-Null
        $ok = $false
        $browser = $null
        for ($i = 0; $i -lt 20; $i++) {
          Start-Sleep -Seconds 1
          $cdp = Test-Cdp
          if ($cdp.up) { $ok = $true; $browser = $cdp.browser; break }
        }
        Send-Json $stream $(if ($ok) { 200 } else { 504 }) $(if ($ok) { 'OK' } else { 'Timeout' }) @{
          ok = $ok
          launched = $true
          already = $false
          browser = $browser
        }
      }
    } else {
      Send-Json $stream 404 'Not Found' @{ ok = $false; error = 'not found' }
    }
  } catch {
    if ($stream) {
      try { Send-Json $stream 500 'Error' @{ ok = $false; error = "$_" } } catch {}
    }
  } finally {
    if ($stream) { $stream.Close() }
    if ($client) { $client.Close() }
  }
}
