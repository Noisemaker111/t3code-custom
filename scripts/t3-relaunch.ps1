# Move the open T3 onto the newest installed release with
# restart-custom-t3.ps1 (health check, automatic rollback). Run it outside T3's process
# tree (the hub starts it as a scheduled task), because closing T3 ends every process T3
# started. -ResumeRelease finishes t3_release.py's checks once the new backend answers.
param([switch]$ResumeRelease)
$ErrorActionPreference = 'Continue'
$logDir = Join-Path $HOME '.t3\restart'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 't3-relaunch.log'
function Log($message) { "$(Get-Date -Format o) $message" | Add-Content -LiteralPath $log }

Log 'relaunch begin'
# Closing T3 ends the agents recording a game, so a running game postpones the relaunch.
$game = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -like 'ShooterGame*' -or
    ($_.Name -match '^javaw?\.exe$' -and $_.CommandLine -match 'minecraft|fabric|forge|quilt|paper|nogui|knot')
} | Select-Object -First 1
if ($game) { Log "ERROR postponed: $($game.Name) ($($game.ProcessId)) is running"; exit 4 }

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'restart-custom-t3.ps1') 2>&1 |
    ForEach-Object { Log "restart: $_" }
$code = $LASTEXITCODE
if ($code) { Log "ERROR restart exit $code; the release that ran before is kept"; exit $code }

if ($ResumeRelease) {
    Push-Location (Split-Path $PSScriptRoot)
    $out = & python -B scripts/t3_release.py --resume 2>&1
    $code = $LASTEXITCODE
    Pop-Location
    $out | ForEach-Object { Log "release: $_" }
    Log "release resume exit $code"
}
Log 'relaunch end'
exit $code
