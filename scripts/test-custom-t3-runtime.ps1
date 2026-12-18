# Noninteractive installer checks. Fake executable bytes are never launched.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\custom-t3-runtime.ps1"
$root = Join-Path ([IO.Path]::GetTempPath()) ("t3-runtime-" + [guid]::NewGuid())
try {
    $old = "$root\releases\20260101-123456\runtime"
    $src = "$root\dist"
    foreach ($dir in @($old,$src)) {
        New-Item -ItemType Directory "$dir\resources" -Force | Out-Null
        Set-Content "$dir\electron.exe" 'fake'
        Set-Content "$dir\resources\data" 'original'
    }
    $approved = @("$old\electron.exe")
    if ((Resolve-T3Runtime $src $root $approved) -ne $old) { throw 'Approved runtime was not reused' }
    Set-Content "$src\resources\data" 'upgrade'
    $new = Resolve-T3Runtime $src $root $approved
    if ($new -eq $old -or (Get-Content "$old\resources\data") -ne 'original') { throw 'Upgrade touched old runtime' }
    if ((Resolve-T3Runtime $src $root @()) -ne $new) { throw 'Cache missed' }
    Set-Content "$new\extra.dll" 'untrusted'
    $blocked = $false
    try { Resolve-T3Runtime $src $root @() } catch { $blocked = $_.Exception.Message.StartsWith('Runtime changed') }
    if (!$blocked) { throw 'Tampering missed' }
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /r:System.Management.dll /r:System.Web.Extensions.dll "/out:$root\launcher.exe" "$PSScriptRoot\CustomT3.cs"
    if ($LASTEXITCODE) { throw 'Launcher compile failed' }
    Write-Output 'Runtime reuse, upgrade isolation, tamper rejection and launcher compile passed'
} finally {
    if ((Resolve-Path -LiteralPath $root).Path -eq $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
