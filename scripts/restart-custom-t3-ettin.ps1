# Where live Ettin runs, for restart-custom-t3.ps1. Ettin's tools/swap-daemon.ps1
# upgrades into %LOCALAPPDATA%\Ettin\installs\<stamp>-<sha> and repoints the
# scheduled task, so the task's arguments name the live binary, not a fixed path.

function Get-EttinTaskExe([string] $Arguments) {
    if ($Arguments -notmatch '^\s*--headless\s+"?([^"]*?ettin-serve\.exe)"?(\s|$)') {
        throw "Unexpected Ettin task arguments: $Arguments"
    }
    $Matches[1]
}

# swap-daemon's rollback-upgrade reads this record and deletes it after a successful upgrade.
function Get-EttinUpgradeState([string] $LocalAppData) {
    Join-Path $LocalAppData 'Ettin\installs\previous-upgrade.json'
}

# 'upgrade', or why not: 'installed' (same binary) or 'older' (the candidate predates the live build).
# Install copies keep the build's write time, so the times compare builds.
function Get-EttinSwapPlan([string] $LiveExe, [string] $Candidate) {
    if ((Get-FileHash -LiteralPath $LiveExe).Hash -eq (Get-FileHash -LiteralPath $Candidate).Hash) { return 'installed' }
    if ((Get-Item -LiteralPath $Candidate).LastWriteTimeUtc -le (Get-Item -LiteralPath $LiveExe).LastWriteTimeUtc) { return 'older' }
    'upgrade'
}

function New-EttinRollbackRecord($Action, [string] $PreviousExe, [string] $Install) {
    [pscustomobject] @{
        execute = $Action.Execute; arguments = $Action.Arguments; workingDirectory = $Action.WorkingDirectory
        exe = $PreviousExe; install = $Install
    }
}
