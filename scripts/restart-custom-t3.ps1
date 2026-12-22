# Moves the running desktop T3 onto an installed release (install-custom-t3.ps1),
# swapping live Ettin first. Quitting T3 ends every turn inside it, the caller's
# too, so -Detach relaunches this script through WMI: same session, outside T3's
# job object, default priority. Any failure after a change rolls everything back.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-custom-t3.ps1 -Detach
#   ... -DryRun -Detach [-SimulateFailure health]   every check, no quit, launcher work on a copy
# Agent shells cannot see the desktop's windows, so a dry run without -Detach reports 0 to close.
[CmdletBinding()]
param(
    [ValidatePattern('^\d{8}-\d{6}$')][string] $Release,
    [ValidatePattern('^\d{8}-\d{6}$')][string] $Previous,
    [switch] $DryRun,
    [switch] $Detach,
    [switch] $SkipEttin,
    [switch] $Rollback,
    [string] $Reason = '',
    [switch] $NoFetch,
    [ValidateSet('', 'ettin', 'quit', 'start', 'health')][string] $SimulateFailure = '',
    [ValidateRange(30, 900)][int] $HealthTimeoutSec = 240,
    [ValidateRange(1, 65535)][int] $Port = 3773,
    [string] $LogPath,
    [string] $EttinHelper,
    [string] $RepoRoot
)

$ErrorActionPreference = 'Stop'
if (!$EttinHelper) { $EttinHelper = Join-Path $PSScriptRoot 'restart-custom-t3-ettin.ps1' }
if (!$RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$root = Join-Path $env:LOCALAPPDATA 'CustomT3'
$releases = Join-Path $root 'releases'
$logDir = Join-Path $root 'restart-logs'
$t3Repo = $RepoRoot
$liveGuard = if ($env:LIVE_GUARD_SCRIPT) { $env:LIVE_GUARD_SCRIPT } else { Join-Path $env:USERPROFILE 'Projects\tokens-and-context\tools\live-guard.ts' }
$t3GuardChecked = $null
$launcher = Join-Path ([Environment]::GetFolderPath('Desktop')) 'T3 Code.exe'
$ettin = Join-Path $env:USERPROFILE 'Projects\ettin'
$ettinSwap = Join-Path $ettin 'tools\swap-daemon.ps1'
$ettinCandidate = Join-Path $ettin '.tmp\bin\ettin-serve.exe'
$ettinState = $null
$ettinExe = $null
$ettinNewExe = $null
$ettinSwapped = $false
$ettinPort = 47842
$ettinShadowPort = 47898
$ettinTask = 'Ettin Context Hints'

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if (!$LogPath) { $LogPath = Join-Path $logDir "restart-$stamp.log" }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogPath) | Out-Null
# One shared-mode handle for the whole run: a reader tailing the log can never fail a write.
$logFile = [IO.FileStream]::new($LogPath, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]'ReadWrite, Delete')
$logWriter = [IO.StreamWriter]::new($logFile, [Text.UTF8Encoding]::new($false))
$logWriter.AutoFlush = $true

function Log([string] $Step, [string] $Message) {
    $line = '{0} [{1}] {2}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'), $Step, $Message
    $logWriter.WriteLine($line)
    Write-Host $line
}
# A detached run has no console, so anything that escapes must land in the log.
trap { Log 'error' "unhandled: $_ at $($_.InvocationInfo.PositionMessage)"; Log 'result' 'crashed'; exit 3 }

if ($Detach) {
    # Run a copy so a checkout update during the restart cannot change the script.
    $copy = [IO.Path]::ChangeExtension($LogPath, '.ps1')
    Copy-Item -LiteralPath $PSCommandPath -Destination $copy
    $helperCopy = [IO.Path]::ChangeExtension($LogPath, '.ettin.ps1')
    Copy-Item -LiteralPath $EttinHelper -Destination $helperCopy
    $PSBoundParameters['EttinHelper'] = $helperCopy
    $PSBoundParameters['RepoRoot'] = $RepoRoot
    $forward = foreach ($entry in $PSBoundParameters.GetEnumerator()) {
        if ($entry.Key -in 'Detach', 'LogPath') { continue }
        if ($entry.Value -is [switch]) { if ($entry.Value) { "-$($entry.Key)" } }
        else { "-$($entry.Key) `"$($entry.Value)`"" }
    }
    $command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$copy`" -LogPath `"$LogPath`" $($forward -join ' ')"
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16] 0 }
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $command; ProcessStartupInformation = $startup
    }
    if ($created.ReturnValue -ne 0) { throw "WMI could not start the restart (code $($created.ReturnValue))." }
    Log 'detach' "pid $($created.ProcessId): $command"
    Write-Output "Restart running as PID $($created.ProcessId). Log: $LogPath"
    return
}

. $EttinHelper
$ettinState = Get-EttinUpgradeState $env:LOCALAPPDATA

Add-Type -Namespace T3Restart -Name Win -MemberDefinition @'
public delegate bool Visit(System.IntPtr h, System.IntPtr data);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool EnumWindows(Visit visit, System.IntPtr data);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(System.IntPtr h, out int pid);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern int GetWindowTextLength(System.IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder name, int size);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint msg, System.IntPtr w, System.IntPtr l);
public static System.Collections.Generic.List<System.IntPtr> AppWindows(int pid) {
    var found = new System.Collections.Generic.List<System.IntPtr>();
    EnumWindows((h, data) => {
        int owner;
        GetWindowThreadProcessId(h, out owner);
        if (owner != pid || GetWindowTextLength(h) == 0) return true;
        var name = new System.Text.StringBuilder(80);
        GetClassName(h, name, name.Capacity);
        if (name.ToString() == "Chrome_WidgetWin_1") found.Add(h);
        return true;
    }, System.IntPtr.Zero);
    return found;
}
'@

function Get-ReleaseDir([string] $Name) { Join-Path $releases $Name }
function Get-Hash([string] $Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Get-Proc([int] $ProcessId) { Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" }

function Test-Main($Proc) {
    $Proc -and $Proc.Name -eq 'electron.exe' -and $Proc.CommandLine -match 'dist-electron[\\/]main\.cjs' -and
        $Proc.CommandLine -notmatch '--type=' -and
        $Proc.ExecutablePath.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)
}

# The live app is found by ownership, never by name: the port's listener is
# the server, and its supervisor's parent is the Electron main process.
function Get-LiveT3 {
    $listen = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
    if ($listen.Count -eq 0) { return $null }
    $server = Get-Proc $listen[0].OwningProcess
    $main = $null
    $cursor = $server
    for ($depth = 0; $depth -lt 3 -and $cursor; $depth++) {
        $cursor = Get-Proc $cursor.ParentProcessId
        if (Test-Main $cursor) { $main = $cursor; break }
    }
    $name = if ($server.CommandLine -match 'releases\\(\d{8}-\d{6})\\apps\\server\\dist\\bin\.mjs') { $Matches[1] }
    [pscustomobject] @{ Server = $server; Main = $main; Release = $name }
}

function Assert-Release([string] $Name) {
    $dir = Get-ReleaseDir $Name
    foreach ($file in 'Custom T3.exe', 'runtime.txt', 'apps\desktop\dist-electron\main.cjs',
        'apps\server\dist\bin.mjs', 'apps\server\dist\client\index.html') {
        if (!(Test-Path -LiteralPath (Join-Path $dir $file) -PathType Leaf)) { throw "Release $Name is missing $file." }
    }
    $runtime = (Get-Content -LiteralPath (Join-Path $dir 'runtime.txt') -Raw).Trim()
    if (!(Test-Path -LiteralPath (Join-Path $runtime 'electron.exe') -PathType Leaf)) { throw "Release $Name runtime is missing: $runtime" }
    $revision = Join-Path $dir 'revision.txt'
    $rev = if (Test-Path -LiteralPath $revision) { (Get-Content -LiteralPath $revision -Raw).Trim() } else { 'unrecorded' }
    Log 'preflight' "release $Name intact (revision $rev, runtime $runtime)"
}

function Get-ListenerExe([int] $ListenPort) {
    $listen = @(Get-NetTCPConnection -State Listen -LocalPort $ListenPort -ErrorAction SilentlyContinue)
    if ($listen.Count -eq 0) { return $null }
    (Get-Proc $listen[0].OwningProcess).ExecutablePath
}

function Invoke-Preflight {
    if (!$script:Release) {
        $hash = Get-Hash $launcher
        $match = Get-ChildItem -LiteralPath $releases -Directory | Where-Object {
            $exe = Join-Path $_.FullName 'Custom T3.exe'
            (Test-Path -LiteralPath $exe) -and (Get-Hash $exe) -eq $hash
        } | Sort-Object Name | Select-Object -Last 1
        if (!$match) { throw "Pass -Release: $launcher matches no installed release." }
        $script:Release = $match.Name
        Log 'preflight' "release $Release chosen: the desktop launcher already opens it"
    }
    $live = Get-LiveT3
    if ($live) {
        Log 'preflight' "live T3: server pid $($live.Server.ProcessId) on release $($live.Release), main pid $($live.Main.ProcessId)"
        if (!$live.Main) { throw "Port $Port's server has no recognizable Electron main process." }
        if (!$script:Previous) { $script:Previous = $live.Release }
    } else {
        Log 'preflight' "no T3 server listens on port $Port"
    }
    if (!$script:Previous) { throw 'Pass -Previous: no running release to roll back to.' }
    if ($Previous -eq $Release) { throw "T3 already runs release $Release." }
    Assert-Release $Release
    Assert-Release $Previous
    $newRevFile = Join-Path (Get-ReleaseDir $Release) 'revision.txt'
    $prevRevFile = Join-Path (Get-ReleaseDir $Previous) 'revision.txt'
    $newSrcFile = Join-Path (Get-ReleaseDir $Release) 'source.txt'
    if ((Test-Path -LiteralPath $newSrcFile) -and !(Test-Path -LiteralPath (Join-Path $t3Repo '.git'))) {
        $t3Repo = (Get-Content -LiteralPath $newSrcFile -Raw).Trim()
    }
    $newRev = if (Test-Path -LiteralPath $newRevFile) { (Get-Content -LiteralPath $newRevFile -Raw).Trim() } else { '' }
    $prevRev = if (Test-Path -LiteralPath $prevRevFile) { (Get-Content -LiteralPath $prevRevFile -Raw).Trim() } else { '' }
    if (!$newRev) { throw "Release $Release has no revision.txt; refusing to switch live T3 onto an unstamped build." }
    if (!(Get-Command bun -ErrorAction SilentlyContinue)) { throw 'bun is not on PATH; live-guard needs it.' }
    $guardArgs = @($liveGuard, 'check', '--repo', $t3Repo, '--target', 't3code-custom/desktop', '--commit', $newRev, '--json')
    if ($prevRev) { $guardArgs += @('--live-sha', $prevRev) }
    if ($NoFetch) { $guardArgs += '--no-fetch' }
    if ($Rollback) { $guardArgs += '--rollback'; if ($Reason) { $guardArgs += @('--reason', $Reason) } }
    $guardOut = & bun @guardArgs 2>&1 | Out-String
    $guardCode = $LASTEXITCODE
    $script:t3GuardChecked = try { $guardOut | ConvertFrom-Json } catch { $null }
    if ($guardCode -ne 0 -or !$t3GuardChecked -or $t3GuardChecked.ok -ne $true) {
        $msg = if ($t3GuardChecked -and $t3GuardChecked.errors) { $t3GuardChecked.errors -join '; ' } else { $guardOut.Trim() }
        throw $msg
    }
    Log 'preflight' "live-guard ok: $($t3GuardChecked.action) $($t3GuardChecked.candidate.Substring(0, 9)) (live $(if ($t3GuardChecked.live) { $t3GuardChecked.live.Substring(0, 9) } else { 'none' }))"
    Log 'preflight' "launcher $launcher sha256 $(Get-Hash $launcher)"
    if (!(Get-Command watch-run -ErrorAction SilentlyContinue)) { throw 'watch-run is not on PATH.' }

    if ($SkipEttin) { Log 'preflight' 'Ettin swap skipped (-SkipEttin)'; return }
    if (!(Get-Command bun -ErrorAction SilentlyContinue)) { throw 'bun is not on PATH; the Ettin swap needs it.' }
    foreach ($path in $ettinSwap, $ettinCandidate) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Ettin file missing: $path" }
    }
    if (Test-Path -LiteralPath $ettinState) { throw "Ettin has an unresolved upgrade: $ettinState" }
    $script:ettinAction = (Get-ScheduledTask -TaskName $ettinTask).Actions[0]
    $script:ettinExe = Get-EttinTaskExe $ettinAction.Arguments
    if ((Get-ListenerExe $ettinPort) -ne $ettinExe) { throw "Port $ettinPort is not served by $ettinExe, the binary task '$ettinTask' starts." }
    if (Get-ListenerExe $ettinShadowPort) { throw "Ettin shadow port $ettinShadowPort is in use." }
    $script:ettinOldHash = Get-Hash $ettinExe
    $script:ettinNewHash = Get-Hash $ettinCandidate
    switch (Get-EttinSwapPlan $ettinExe $ettinCandidate) {
        'installed' { Log 'preflight' "Ettin candidate is already installed at $ettinExe; no swap needed"; $script:SkipEttin = $true; return }
        'older' { Log 'preflight' "Ettin candidate $ettinCandidate is older than the live $ettinExe; not swapped"; $script:SkipEttin = $true; return }
    }
    Log 'preflight' "Ettin live $ettinExe sha256 $ettinOldHash, candidate sha256 $ettinNewHash"
}

function Invoke-EttinSwap {
    if ($SkipEttin) { return }
    if ($DryRun) { Log 'ettin' 'dry run: would run swap-daemon -Mode upgrade (shadow boot, probe, swap, restore on failure)'; return }
    $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ettinSwap -Mode upgrade 2>&1
    $code = $LASTEXITCODE
    foreach ($line in $output) { Log 'ettin' "$line" }
    if ($code -ne 0) { throw "Ettin swap failed (exit $code); swap-daemon restores its previous install itself." }
    $script:ettinNewExe = Get-EttinTaskExe (Get-ScheduledTask -TaskName $ettinTask).Actions[0].Arguments
    $script:ettinSwapped = $true
    if ((Get-ListenerExe $ettinPort) -ne $ettinNewExe -or (Get-Hash $ettinNewExe) -ne $ettinNewHash) {
        throw "Ettin reports success but port $ettinPort is not served by the candidate at $ettinNewExe."
    }
    Log 'ettin' "swapped to $ettinNewExe; previous install kept at $(Split-Path -Parent $ettinExe)"
}

function Restore-Ettin {
    if (!$ettinSwapped) { Log 'rollback' 'Ettin was not swapped by this run; nothing to restore'; return }
    if (!(Test-Path -LiteralPath $ettinState)) {
        New-EttinRollbackRecord $ettinAction $ettinExe (Split-Path -Parent $ettinNewExe) | ConvertTo-Json |
            Set-Content -LiteralPath $ettinState -Encoding UTF8
    }
    $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ettinSwap -Mode rollback-upgrade 2>&1
    $code = $LASTEXITCODE
    foreach ($line in $output) { Log 'rollback' "ettin: $line" }
    if ($code -ne 0 -or (Get-ListenerExe $ettinPort) -ne $ettinExe) { throw "Ettin restore failed (exit $code)." }
    Log 'rollback' 'Ettin previous binary restored and serving'
}

function Wait-Exit([int] $ProcessId, [int] $Seconds) {
    & watch-run wait --quiet --pid $ProcessId --exit --stall 0 --max "${Seconds}s" | Out-Null
    $LASTEXITCODE -eq 0
}

function Stop-T3([string] $Step) {
    $live = Get-LiveT3
    $main = if ($live -and $live.Main) { $live.Main } elseif ($script:launchedMain) { Get-Proc $script:launchedMain } else { $null }
    if (!$main) { Log $Step 'no T3 main process to quit'; return }
    $server = if ($live) { $live.Server } else { $null }
    $windows = [T3Restart.Win]::AppWindows([int] $main.ProcessId)
    if ($DryRun) {
        Log $Step "dry run: would close $($windows.Count) window(s) of main pid $($main.ProcessId), then wait for it and server pid $($server.ProcessId) to exit"
        return
    }
    # Closing every window quits on Windows; the backend gets its SIGTERM grace.
    Log $Step "closing $($windows.Count) window(s) of main pid $($main.ProcessId)"
    foreach ($window in $windows) { [void] [T3Restart.Win]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
    if (!(Wait-Exit $main.ProcessId 60)) {
        Log $Step "main pid $($main.ProcessId) still running after 60 s; terminating it"
        Stop-Process -Id $main.ProcessId -Force -ErrorAction SilentlyContinue
        if (!(Wait-Exit $main.ProcessId 10)) { throw "Main pid $($main.ProcessId) would not exit." }
    }
    if ($server -and !(Wait-Exit $server.ProcessId 20)) {
        Log $Step "server pid $($server.ProcessId) outlived main; terminating it"
        Stop-Process -Id $server.ProcessId -Force -ErrorAction SilentlyContinue
        if (!(Wait-Exit $server.ProcessId 10)) { throw "Server pid $($server.ProcessId) would not exit." }
    }
    if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) {
        throw "Port $Port is still held after T3 quit."
    }
    Log $Step "T3 quit; port $Port free"
}

function Set-Launcher([string] $Name, [string] $Step) {
    $source = Join-Path (Get-ReleaseDir $Name) 'Custom T3.exe'
    $target = if ($DryRun) { $script:dryLauncher } else { $launcher }
    if ((Get-Hash $target) -ne (Get-Hash $source)) { Copy-Item -LiteralPath $source -Destination $target -Force }
    if ((Get-Hash $target) -ne (Get-Hash $source)) { throw "Launcher copy did not verify for release $Name." }
    Log $Step "launcher $target opens release $Name (sha256 $(Get-Hash $target))"
}

function Start-T3([string] $Name, [string] $Step) {
    Set-Launcher $Name $Step
    $script:launchedMain = $null
    if ($DryRun) { Log $Step "dry run: would start $launcher"; return }
    $script:launcherProcess = Start-Process -FilePath $launcher -PassThru
    Log $Step "started launcher pid $($launcherProcess.Id)"
}

function Wait-Healthy([string] $Name, [string] $Step, [bool] $ExpectNewEttin) {
    $expect = if ($DryRun) { $script:liveRelease } else { $Name }
    $url = "http://127.0.0.1:$Port/.well-known/t3/environment"
    Log $Step "waiting up to $HealthTimeoutSec s for $url"
    & watch-run wait --quiet --http $url --stall 0 --max "${HealthTimeoutSec}s" | Out-Null
    $waited = $LASTEXITCODE
    if ($script:launcherProcess) {
        $script:launchedMain = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($launcherProcess.Id) AND Name = 'electron.exe'" |
            Where-Object { Test-Main $_ } | Select-Object -First 1 -ExpandProperty ProcessId
        Log $Step "launcher started main pid $(if ($launchedMain) { $launchedMain } else { 'none' })"
    }
    if ($waited -ne 0) { throw "$url did not answer within $HealthTimeoutSec s (watch-run exit $waited)." }
    $status = try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri $url).StatusCode } catch { "error: $_" }
    $live = Get-LiveT3
    $serving = if ($live) { $live.Release } else { 'none' }
    $health = try { Invoke-RestMethod -TimeoutSec 5 -Uri "http://127.0.0.1:$ettinPort/health" } catch { $null }
    $nextMove = $health -and $health.ok -eq $true -and $health.nextMoveLoaded -eq $true
    $binary = if ($SkipEttin -or $DryRun) { 'unchanged' } else {
        $want = if ($ExpectNewEttin -and $ettinSwapped) { $ettinNewHash } else { $ettinOldHash }
        $serving = Get-ListenerExe $ettinPort
        if ($serving -and (Get-Hash $serving) -eq $want) { 'expected' } else { 'unexpected' }
    }
    Log $Step "environment=$status server-release=$serving (want $expect) server-pid=$($live.Server.ProcessId) ettin-nextMoveLoaded=$nextMove ettin-binary=$binary"
    if ($status -ne 200) { throw "Environment endpoint returned $status." }
    if ($serving -ne $expect) { throw "Server runs release $serving, not $expect." }
    if (!$nextMove) { throw 'Ettin /health does not report nextMoveLoaded:true.' }
    if ($binary -eq 'unexpected') { throw 'Ettin serves an unexpected binary.' }
    Log $Step "healthy on release $expect"
}

function Assert-NoSimulatedFailure([string] $Step) {
    if ($SimulateFailure -eq $Step) { throw "simulated failure at step '$Step'" }
}

$gate = [Threading.Mutex]::new($false, 'Local\T3CodeCustomRestart')
$locked = $false
$result = 'failed'
try {
    try { $locked = $gate.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another T3 restart is running.' }
    if ($SimulateFailure -and !$DryRun) { throw '-SimulateFailure only runs with -DryRun.' }
    Log 'start' "restart pid $PID dry-run=$DryRun simulate=$(if ($SimulateFailure) { $SimulateFailure } else { 'none' }) log=$LogPath"
    Invoke-Preflight
    $script:liveRelease = $Previous
    if ($DryRun) {
        $script:dryLauncher = [IO.Path]::ChangeExtension($LogPath, '.launcher.exe')
        Copy-Item -LiteralPath $launcher -Destination $dryLauncher
        Log 'preflight' "dry run: launcher changes go to $dryLauncher"
    }
    Log 'plan' "T3 $Previous -> $Release; Ettin $(if ($SkipEttin) { 'unchanged' } else { 'upgrade' })"
} catch {
    Log 'abort' "$_ (nothing was changed)"
    Log 'result' 'aborted'
    if ($locked) { $gate.ReleaseMutex() }
    exit 2
}

try {
    try {
        Invoke-EttinSwap
        Assert-NoSimulatedFailure 'ettin'
        Stop-T3 'quit'
        Assert-NoSimulatedFailure 'quit'
        Start-T3 $Release 'start'
        Assert-NoSimulatedFailure 'start'
        Wait-Healthy $Release 'health' $true
        Assert-NoSimulatedFailure 'health'
        if (!$DryRun -and $t3GuardChecked -and $t3GuardChecked.candidate) {
            $recArgs = @($liveGuard, 'record', '--repo', $t3Repo, '--target', 't3code-custom/desktop', '--commit', $t3GuardChecked.candidate, '--action', $(if ($Rollback) { 'rollback' } else { 'deploy' }))
            if ($t3GuardChecked.live) { $recArgs += @('--prev', $t3GuardChecked.live) }
            if ($Reason) { $recArgs += @('--reason', $Reason) }
            & bun @recArgs | Out-Null
        }
        $result = 'ok'
    } catch {
        Log 'failure' "$_"
        Log 'rollback' "rolling back to T3 $Previous"
        try {
            Stop-T3 'rollback'
            Restore-Ettin
            $script:launcherProcess = $null
            Start-T3 $Previous 'rollback'
            Wait-Healthy $Previous 'rollback-health' $false
            if (!$DryRun -and $t3GuardChecked -and $t3GuardChecked.live) {
                & bun $liveGuard record --repo $t3Repo --target t3code-custom/desktop --commit $t3GuardChecked.live --prev $t3GuardChecked.candidate --action auto-rollback --reason "restart failed: $_" | Out-Null
            }
            $result = 'rolled-back'
        } catch {
            Log 'rollback' "ROLLBACK FAILED: $_"
            Log 'rollback' "manual: copy $(Join-Path (Get-ReleaseDir $Previous) 'Custom T3.exe') over $launcher and start it; Ettin: $(if ($ettinSwapped) { "run $ettinSwap -Mode rollback-upgrade (previous install $ettinExe)" } else { 'not swapped' })"
            $result = 'rollback-failed'
        }
    }
} finally {
    Log 'result' $result
    if ($locked) { $gate.ReleaseMutex() }
    $gate.Dispose()
}
exit $(if ($result -eq 'ok') { 0 } else { 1 })
