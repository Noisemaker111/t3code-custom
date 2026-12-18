# Select an immutable Electron distribution by its complete installed file inventory.
function Get-T3RuntimeDigest([string]$Directory) {
    $root = Get-Item -LiteralPath $Directory -Force
    if ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked runtime: $Directory" }
    $entries = foreach ($item in Get-ChildItem -LiteralPath $root.FullName -Force -Recurse) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked runtime member: $item" }
        if (!$item.PSIsContainer -and $item.Extension -ne '.map') {
            $relative = $item.FullName.Substring($root.FullName.Length + 1)
            $relative + ':' + (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
        }
    }
    if (!(Test-Path -LiteralPath "$Directory\electron.exe" -PathType Leaf)) { throw "Incomplete runtime: $Directory" }
    [string[]]$entries = @($entries)
    [Array]::Sort($entries, [StringComparer]::Ordinal)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($entries -join "`n"))).Replace('-','') }
    finally { $sha.Dispose() }
}

function Resolve-T3Runtime([string]$Source, [string]$HomeDir, [string[]]$Approved) {
    $digest = Get-T3RuntimeDigest $Source
    $cache = Join-Path $HomeDir 'runtimes'
    $dest = Join-Path $cache $digest
    if (Test-Path -LiteralPath $dest) {
        if ((Get-T3RuntimeDigest $dest) -ne $digest) { throw "Runtime changed on disk: $dest" }
        return $dest
    }
    # Only reuse existing managed, approved paths. Never overwrite an approved executable.
    foreach ($release in Get-ChildItem -LiteralPath "$HomeDir\releases" -Directory | Sort-Object Name -Descending) {
        if ($release.Name -notmatch '^\d{8}-\d{6}$' -or ($release.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        $old = Join-Path $release.FullName 'runtime'
        if ($Approved -notcontains "$old\electron.exe" -or !(Test-Path -LiteralPath "$old\electron.exe")) { continue }
        if ((Get-T3RuntimeDigest $old) -eq $digest) { return $old }
    }
    New-Item -ItemType Directory -Force -Path $cache | Out-Null
    $stage = Join-Path $cache ([guid]::NewGuid().ToString())
    try {
        robocopy $Source $stage /E /XJ /R:1 /W:1 /XF *.map /NFL /NDL /NJH /NJS | Out-Null
        if ($LASTEXITCODE -ge 8 -or (Get-T3RuntimeDigest $stage) -ne $digest) { throw 'Runtime staging failed' }
        [IO.Directory]::Move($stage,$dest)
    } finally {
        if ((Test-Path -LiteralPath $stage) -and (Split-Path (Resolve-Path -LiteralPath $stage).Path) -eq $cache) {
            Remove-Item -LiteralPath $stage -Recurse -Force
        }
    }
    return $dest
}
