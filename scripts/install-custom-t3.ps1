# Run after a completed custom build. Never overwrite a running release.
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$release = Join-Path $env:LOCALAPPDATA ("CustomT3\releases\" + (Get-Date -Format yyyyMMdd-HHmmss))
$desktop = [Environment]::GetFolderPath('Desktop')
New-Item -ItemType Directory -Path $release | Out-Null
[IO.File]::WriteAllText("$release\source.txt",$repo)
function Copy-T3Build($from,$to) {
    robocopy "$repo\$from" "$release\$to" /E /XJ /R:1 /W:1 /XF *.map /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copy failed for $from" }
}
Copy-T3Build apps\desktop\node_modules\electron\dist runtime
Copy-T3Build apps\desktop\dist-electron apps\desktop\dist-electron
Copy-T3Build apps\server\dist apps\server\dist
Copy-T3Build apps\web\dist apps\server\dist\client
foreach ($dir in @('.','apps\desktop','apps\server')) {
    Copy-Item "$repo\$dir\package.json" "$release\$dir"
    New-Item -ItemType Junction -Path "$release\$dir\node_modules" -Target "$repo\$dir\node_modules" | Out-Null
}
foreach ($dir in @('apps\desktop\resources','apps\server\resources')) { Copy-T3Build $dir $dir }
foreach ($file in @('runtime\electron.exe','apps\desktop\dist-electron\main.cjs','apps\server\dist\bin.mjs','apps\server\dist\client\index.html')) {
    if (!(Test-Path "$release\$file")) { throw "Missing $file" }
}
(Get-Content "$PSScriptRoot\CustomT3.cs" -Raw).Replace('SNAPSHOT_ROOT',$release) | Set-Content "$release\launcher.cs" -Encoding utf8
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /r:System.Web.Extensions.dll "/out:$release\Custom T3.exe" "$release\launcher.cs"
if ($LASTEXITCODE) { throw 'Launcher compilation failed' }
Copy-Item "$release\Custom T3.exe" "$desktop\Custom T3.exe" -Force
Write-Output $release
