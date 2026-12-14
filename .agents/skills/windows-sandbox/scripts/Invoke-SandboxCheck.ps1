# ScriptBlock is serialized here and runs only inside the named Windows Sandbox.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][guid]$Id,
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][scriptblock]$ScriptBlock
)
$ErrorActionPreference = 'Stop'
$nonce = [guid](Get-Content -LiteralPath (Join-Path $Root 'Input\lab.id') -Raw).Trim()
$result = 'check-' + [guid]::NewGuid().ToString('N') + '.txt'
$body = @"
`$ErrorActionPreference = 'Stop'
if ((Get-Content -LiteralPath C:\AvaInput\lab.id) -ne '$nonce') { throw 'Wrong guest lab' }
`$env:ELECTRON_RUN_AS_NODE = `$null
`$env:RUSTUP_TOOLCHAIN = '1.100.1-x86_64-pc-windows-msvc'
try {
    & {
$ScriptBlock
    } *>&1 | Out-File C:\AvaResults\$result -Encoding utf8 -Width 4096
} catch {
    `$_.Exception.Message | Out-File C:\AvaResults\$result -Append -Encoding utf8
    exit 1
}
"@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
if ($encoded.Length -gt 30000) { throw 'Put larger scripts in the read-only Input folder.' }
$status = & wsb.exe exec --id $Id -r ExistingLogin -c "powershell.exe -NoProfile -WindowStyle Hidden -EncodedCommand $encoded" --raw
$exitCode = $LASTEXITCODE
$path = Join-Path $Root "Results\$result"
if (Test-Path -LiteralPath $path) { Get-Content -LiteralPath $path }
if ($exitCode -ne 0 -or ($status | ConvertFrom-Json).ExitCode -ne 0 -or !(Test-Path -LiteralPath $path)) {
    throw 'Sandbox command failed or produced no report. Check guest identity and command output.'
}
