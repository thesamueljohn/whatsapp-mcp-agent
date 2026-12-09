# Keeps the WhatsApp Agent server and its ngrok tunnel running; restarts either if it exits.
# Registered as a logon task by scripts/install-autostart.ps1.
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force "$root\logs" | Out-Null
$domain = ([uri](Select-String -Path "$root\.env" -Pattern '^PUBLIC_BASE_URL=(.+)$').Matches[0].Groups[1].Value.Trim()).Host
$node = (Get-Command node).Source
$ngrok = (Get-Command ngrok).Source

function Start-Hidden($exe, $argList, $log) {
  Start-Process -FilePath $exe -ArgumentList $argList -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput "$root\logs\$log.out.log" -RedirectStandardError "$root\logs\$log.err.log" -PassThru
}

$server = $null; $tunnel = $null
while ($true) {
  if (-not $server -or $server.HasExited) { $server = Start-Hidden $node @("--env-file=.env", "dist/index.js") "server" }
  if (-not $tunnel -or $tunnel.HasExited) { $tunnel = Start-Hidden $ngrok @("http", "--url=$domain", "3000") "ngrok" }
  Start-Sleep -Seconds 15
}
