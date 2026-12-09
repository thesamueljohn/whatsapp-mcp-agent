# Registers a per-user logon task that runs scripts/run-local.ps1 (no admin needed). Pass -Remove to uninstall.
param([switch]$Remove)
$name = "WhatsApp Agent"
if ($Remove) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; exit }
$script = Join-Path $PSScriptRoot "run-local.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description "WhatsApp Agent server + ngrok tunnel" -Force | Out-Null
Write-Host "Installed task '$name'"
