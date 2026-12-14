# Create a fresh host lab. No launch, installation, feature or trust changes.
[CmdletBinding()]
param([string]$Root = ('C:\Temp\ava-' + [guid]::NewGuid().ToString('N').Substring(0,8)))
$ErrorActionPreference = 'Stop'
if ($Root -notmatch '^[a-zA-Z]:\\[a-zA-Z0-9_-]+(?:\\[a-zA-Z0-9_-]+)*$' -or $Root.Length -gt 40) {
    throw 'Use a new short absolute Windows directory (up to 40 characters).'
}
if (Test-Path -LiteralPath $Root) { throw 'Choose a new lab directory.' }
New-Item -ItemType Directory -Path $Root | Out-Null
New-Item -ItemType Directory -Path "$Root\Input","$Root\Results" | Out-Null
$nonce = [guid]::NewGuid().ToString()
Set-Content "$Root\Input\lab.id" $nonce -Encoding ascii
$probe = @'
$ErrorActionPreference = 'Stop'
try {
    $os = Get-CimInstance Win32_OperatingSystem
    [ordered]@{
        lab = [IO.File]::ReadAllText('C:\AvaInput\lab.id').Trim()
        timeUtc = [datetime]::UtcNow.ToString('o')
        os = $os.Caption
        build = $os.BuildNumber
        arch = $os.OSArchitecture
        hardwareDisplay = [bool](Get-CimInstance Win32_VideoController | Where-Object Name -NotMatch '^Microsoft (Remote Display|Basic Display|Basic Render)')
        cuda = [bool]$env:CUDA_PATH
        nvidia = Test-Path "$env:windir\System32\nvcuda.dll"
        crt = @('msvcp140.dll','vcruntime140.dll' | Where-Object {Test-Path "$env:windir\System32`$_"})
        node = [bool](Get-Command node.exe -ErrorAction SilentlyContinue)
        appx = [bool](Get-Command Add-AppxPackage -ErrorAction SilentlyContinue)
    } | ConvertTo-Json | Set-Content C:\AvaResults\ready.json -Encoding utf8
} catch { $_.Exception.Message | Set-Content C:\AvaResults\error.txt; exit 1 }
'@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probe))
@"
<Configuration>
  <vGPU>Disable</vGPU>
  <MemoryInMB>8192</MemoryInMB>
  <Networking>Enable</Networking>
  <AudioInput>Disable</AudioInput>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$Root\Input</HostFolder><SandboxFolder>C:\AvaInput</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$Root\Results</HostFolder><SandboxFolder>C:\AvaResults</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -EncodedCommand $encoded</Command></LogonCommand>
</Configuration>
"@ | Set-Content "$Root\CPU.wsb" -Encoding ascii
Write-Output $Root
