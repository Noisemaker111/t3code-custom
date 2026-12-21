# Run after a completed custom build. Never overwrite a running release.
param([ValidatePattern('^\d{8}-\d{6}$')][string]$ReuseServerRelease)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
# An older supervisor loses Electron's bootstrap and control descriptors.
$native = Join-Path $HOME 'Projects\compute\tools\native.mjs'
if ((Test-Path -LiteralPath $native) -and !$env:T3_COMPUTE_GUARD_EXE -and $env:T3_COMPUTE_GUARD -ne '0') {
    & node $native build win-supervise | Out-Host
    if ($LASTEXITCODE) { throw 'Could not prepare the Compute supervisor' }
}
$release = Join-Path $env:LOCALAPPDATA ("CustomT3\releases\" + (Get-Date -Format yyyyMMdd-HHmmss))
$desktop = [Environment]::GetFolderPath('Desktop')
New-Item -ItemType Directory -Path $release | Out-Null
[IO.File]::WriteAllText("$release\source.txt",$repo)
function Copy-T3Build($from,$to,$options=@(),$sourceRoot=$repo) {
    robocopy "$sourceRoot\$from" "$release\$to" @options /E /XJ /R:1 /W:1 /XF *.map /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copy failed for $from" }
}
. "$PSScriptRoot\custom-t3-runtime.ps1"
$approved = @(Get-NetFirewallApplicationFilter | Where-Object Program -Like "$env:LOCALAPPDATA\CustomT3\releases\*\runtime\electron.exe" | ForEach-Object {
    $filter = $_
    if ($filter | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Action -eq 'Allow' -and $_.Direction -eq 'Inbound' }) { $filter.Program }
})
$runtime = Resolve-T3Runtime "$repo\apps\desktop\node_modules\electron\dist" "$env:LOCALAPPDATA\CustomT3" $approved
# Retain every referenced runtime directory when pruning old app snapshots.
[IO.File]::WriteAllText("$release\runtime.txt",$runtime)
Copy-T3Build apps\desktop\dist-electron apps\desktop\dist-electron
if ($ReuseServerRelease) {
    $base = Join-Path $env:LOCALAPPDATA "CustomT3\releases\$ReuseServerRelease"
    if ((Get-Content -LiteralPath "$base\source.txt" -Raw).Trim() -ne $repo) { throw 'Server snapshot belongs to a different checkout' }
    Copy-T3Build apps\server\dist apps\server\dist -sourceRoot $base
} else {
    Copy-T3Build apps\server\dist apps\server\dist
    $revision = git -C $repo rev-parse HEAD
    if ($LASTEXITCODE) { throw 'Cannot identify source revision' }
    [IO.File]::WriteAllText("$release\revision.txt",$revision)
}
foreach ($dir in @('.','apps\desktop','apps\server')) {
    $packageRoot = if ($ReuseServerRelease -and $dir -eq 'apps\server') { $base } else { $repo }
    Copy-Item "$packageRoot\$dir\package.json" "$release\$dir"
    New-Item -ItemType Junction -Path "$release\$dir\node_modules" -Target "$repo\$dir\node_modules" | Out-Null
}
Copy-T3Build apps\desktop\resources apps\desktop\resources
Copy-Item -LiteralPath "$repo\assets\prod\t3-black-windows.ico" -Destination "$release\apps\desktop\resources\icon.ico"
Copy-T3Build apps\server\resources apps\server\resources -sourceRoot $(if ($ReuseServerRelease) { $base } else { $repo })
foreach ($file in @('apps\desktop\dist-electron\main.cjs','apps\server\dist\bin.mjs','apps\server\dist\client\index.html')) {
    if (!(Test-Path "$release\$file")) { throw "Missing $file" }
}
$customT3Root = Join-Path $env:LOCALAPPDATA 'CustomT3'
$liveClient = Join-Path $customT3Root 'live-client'
$livePrev = Join-Path $customT3Root 'live-client-prev'
$clientSource = "$release\apps\server\dist\client"
if (Test-Path -LiteralPath $liveClient) {
    $liveItem = Get-Item -LiteralPath $liveClient -Force
    if ($liveItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "live-client must be a real directory, not a symlink or junction: $liveClient"
    }
    if (Test-Path -LiteralPath "$liveClient\index.html") {
        robocopy $liveClient $livePrev /MIR /R:1 /W:1 /XF *.map /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "Failed to back up previous live-client to $livePrev" }
    }
} else {
    New-Item -ItemType Directory -Path $liveClient | Out-Null
}
# Copy new assets and .vite/manifest.json before swapping index.html and release.json so open tabs never 404.
robocopy $clientSource $liveClient /E /XJ /R:1 /W:1 /XF index.html release.json *.map /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Failed to stage live-client assets" }
function Replace-LiveClientFile($name) {
    $src = Join-Path $clientSource $name
    if (!(Test-Path -LiteralPath $src)) { return }
    $dst = Join-Path $liveClient $name
    $tmp = Join-Path $liveClient (".tmp-" + $name + "-" + [guid]::NewGuid().ToString("N"))
    Copy-Item -LiteralPath $src -Destination $tmp -Force
    if (Test-Path -LiteralPath $dst) {
        [IO.File]::Replace($tmp, $dst, $null)
    } else {
        Move-Item -LiteralPath $tmp -Destination $dst -Force
    }
}
Replace-LiveClientFile 'index.html'
Replace-LiveClientFile 'release.json'
# Prune files removed from the new build; open tabs fall back to live-client-prev for old hashed chunks.
$expectedFiles = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
Get-ChildItem -LiteralPath $clientSource -Recurse -File | Where-Object { $_.Extension -ne '.map' } | ForEach-Object {
    [void]$expectedFiles.Add($_.FullName.Substring($clientSource.Length).TrimStart('\'))
}
Get-ChildItem -LiteralPath $liveClient -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($liveClient.Length).TrimStart('\')
    if (!$expectedFiles.Contains($rel)) {
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }
}
if ((Get-FileHash -LiteralPath "$liveClient\index.html").Hash -ne (Get-FileHash -LiteralPath "$clientSource\index.html").Hash) {
    throw 'live-client index.html verification failed'
}
if ((Test-Path -LiteralPath "$clientSource\release.json") -and
    ((Get-FileHash -LiteralPath "$liveClient\release.json").Hash -ne (Get-FileHash -LiteralPath "$clientSource\release.json").Hash)) {
    throw 'live-client release.json verification failed'
}
(Get-Content "$PSScriptRoot\CustomT3.cs" -Raw).Replace('SNAPSHOT_ROOT',$release).Replace('RUNTIME_ROOT',$runtime) | Set-Content "$release\launcher.cs" -Encoding utf8
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /r:System.Management.dll "/win32icon:$repo\assets\prod\t3-black-windows.ico" /r:System.Web.Extensions.dll "/out:$release\Custom T3.exe" "$release\launcher.cs"
if ($LASTEXITCODE) { throw 'Launcher compilation failed' }
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\T3 Code.lnk")
$legacy = "$desktop\Custom T3.exe"
$previous = $shortcut.TargetPath
if ($previous -and $previous -ne $legacy -and !$previous.StartsWith("$env:LOCALAPPDATA\CustomT3\releases\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "T3 Code shortcut belongs to a different installation: $previous"
}
$target = "$desktop\T3 Code.exe"
if (Test-Path -LiteralPath $target) {
    $hash = (Get-FileHash -LiteralPath $target).Hash
    $owned = Get-ChildItem "$env:LOCALAPPDATA\CustomT3\releases\*\Custom T3.exe" -File |
        Where-Object { (Get-FileHash -LiteralPath $_.FullName).Hash -eq $hash } |
        Select-Object -First 1
    if (!$owned) { throw "Unrecognized desktop executable: $target" }
}
Copy-Item -LiteralPath "$release\Custom T3.exe" -Destination $target -Force
if ((Get-FileHash $target).Hash -ne (Get-FileHash "$release\Custom T3.exe").Hash) {
    throw 'Desktop launcher verification failed'
}
if ($previous -and (Test-Path -LiteralPath "$desktop\T3 Code.lnk")) {
    Move-Item -LiteralPath "$desktop\T3 Code.lnk" -Destination "$release\previous-shortcut.lnk"
}
if ($previous -eq $legacy -and (Test-Path -LiteralPath $legacy)) {
    Move-Item -LiteralPath $legacy -Destination "$release\previous-launcher.exe"
}
Write-Output $release
