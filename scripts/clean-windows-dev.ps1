<#
.SYNOPSIS
  Remove Windows clutter left by AvaNevis development and qualification runs.

.DESCRIPTION
  Windows records one taskbar "Other system tray icons" entry per distinct
  executable path. Launching dev Electron, dist\win-unpacked and extracted
  release candidates from different folders leaves a pile of stale AvaNevis /
  electron entries. Test runs and candidate extractions can also leave
  avanevis-* folders in %TEMP%.

  By default this only reports what it would remove. Pass -Apply to remove.

  Never touched: installed AvaNevis apps (per-user, per-machine or MSIX),
  their shortcuts, and app data/recordings under %APPDATA%.

.PARAMETER Apply
  Actually remove the listed items.

.PARAMETER MinTempAgeMinutes
  Skip %TEMP% folders modified more recently than this (default 60), so a
  test run or qualification in progress is left alone.

.EXAMPLE
  npm run clean:windows-dev
  npm run clean:windows-dev -- -Apply
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [int]$MinTempAgeMinutes = 60
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
  Write-Host 'clean-windows-dev: Windows only; nothing to do.'
  exit 0
}

$mode = if ($Apply) { 'Removing' } else { 'Would remove (dry run; pass -Apply)' }

# --- Installed AvaNevis executables to keep -------------------------------
$repoRoot = Split-Path -Path $PSScriptRoot -Parent
$repoDevElectron = Join-Path $repoRoot 'node_modules\electron\dist\electron.exe'

$knownFolderPrefixes = @{
  '{6D809377-6AF0-444B-8957-A3773F02200E}' = $env:ProgramFiles
  '{905E63B6-C1BF-494E-B29C-65B732D3D21A}' = $env:ProgramFiles
  '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}' = ${env:ProgramFiles(x86)}
  '{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}' = $env:LOCALAPPDATA
}

function Expand-KnownFolderPath([string]$rawPath) {
  if (-not $rawPath) { return '' }
  if ($rawPath -match '^(\{[0-9A-Fa-f-]+\})\\(.*)$') {
    $guid = $Matches[1].ToUpperInvariant()
    $rest = $Matches[2]
    $base = $knownFolderPrefixes[$guid]
    if ($base) {
      return (Join-Path $base $rest)
    }
  }
  return $rawPath
}

$keep = New-Object System.Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase)
foreach ($candidate in @(
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\AvaNevis\AvaNevis.exe' }),
    $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'AvaNevis\AvaNevis.exe' })
  )) {
  if ($candidate) { [void]$keep.Add($candidate) }
}

$uninstallRoots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($root in $uninstallRoots) {
  Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if ("$($p.DisplayName)" -like 'AvaNevis*' -and $p.UninstallString) {
      $exe = ($p.UninstallString -replace '^"([^"]+)".*$', '$1')
      $parent = if ($exe -and $exe -match '[\\/]') { Split-Path $exe -Parent } else { '' }
      if ($parent) {
        [void]$keep.Add((Join-Path $parent 'AvaNevis.exe'))
      }
    }
  }
}

function Test-KeepPath([string]$exePath) {
  $expanded = Expand-KnownFolderPath $exePath
  if ($keep.Contains($exePath) -or ($expanded -and $keep.Contains($expanded))) { return $true }
  # MSIX installs live under WindowsApps (stored as a known-folder GUID path).
  if ($exePath -match '\\WindowsApps\\' -or $expanded -match '\\WindowsApps\\') { return $true }
  return $false
}

function Test-IsReparsePoint([System.IO.FileSystemInfo]$item) {
  return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Get-SafeDirectoryBytes([string]$rootPath) {
  [int64]$sum = 0
  $stack = New-Object System.Collections.Generic.Stack[System.IO.DirectoryInfo]
  $stack.Push([System.IO.DirectoryInfo]::new($rootPath))
  while ($stack.Count -gt 0) {
    $current = $stack.Pop()
    if (Test-IsReparsePoint $current) { continue }
    try {
      foreach ($file in $current.EnumerateFiles()) {
        if (-not (Test-IsReparsePoint $file)) {
          $sum += $file.Length
        }
      }
      foreach ($sub in $current.EnumerateDirectories()) {
        if (-not (Test-IsReparsePoint $sub)) {
          $stack.Push($sub)
        }
      }
    } catch {
      # Ignore unreadable entries when computing dry-run/report byte totals.
    }
  }
  return $sum
}

function Remove-DirectorySafely([string]$rootPath) {
  # Avoid PowerShell 5.1 Remove-Item -Recurse, which traverses NTFS junctions
  # and directory symlinks and can delete files inside their targets.
  $rootInfo = [System.IO.DirectoryInfo]::new($rootPath)
  if (Test-IsReparsePoint $rootInfo) {
    throw "Refusing to remove reparse point: $rootPath"
  }
  $visit = New-Object System.Collections.Generic.Stack[System.IO.DirectoryInfo]
  $dirsToDelete = New-Object System.Collections.Generic.Stack[System.IO.DirectoryInfo]
  $visit.Push($rootInfo)
  while ($visit.Count -gt 0) {
    $current = $visit.Pop()
    $dirsToDelete.Push($current)
    foreach ($file in $current.EnumerateFiles()) {
      if (($file.Attributes -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
        $file.Attributes = $file.Attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly)
      }
      [System.IO.File]::Delete($file.FullName)
    }
    foreach ($sub in $current.EnumerateDirectories()) {
      if (Test-IsReparsePoint $sub) {
        # Unlink the junction/symlink itself without touching its target.
        [System.IO.Directory]::Delete($sub.FullName, $false)
      } else {
        $visit.Push($sub)
      }
    }
  }
  while ($dirsToDelete.Count -gt 0) {
    $dir = $dirsToDelete.Pop()
    if (($dir.Attributes -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
      $dir.Attributes = $dir.Attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly)
    }
    [System.IO.Directory]::Delete($dir.FullName, $false)
  }
}

# --- Stale tray icon entries ----------------------------------------------
$trayRoot = 'HKCU:\Control Panel\NotifyIconSettings'
$trayRemoved = 0
Get-ChildItem $trayRoot -ErrorAction SilentlyContinue | ForEach-Object {
  $exePath = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).ExecutablePath
  if (-not $exePath) { return }
  $expandedPath = Expand-KnownFolderPath $exePath
  $leaf = Split-Path $expandedPath -Leaf
  $isAvaNevis = $leaf -in @('AvaNevis.exe', 'Meeting Transcriber.exe')
  $isDevElectron = [string]::Equals($expandedPath, $repoDevElectron, [StringComparison]::OrdinalIgnoreCase)
  if (-not ($isAvaNevis -or $isDevElectron)) { return }
  if (Test-KeepPath $exePath) { return }

  Write-Host "$mode tray entry: $exePath"
  if ($Apply) {
    try { Remove-Item $_.PSPath -Recurse -Force -ErrorAction Stop }
    catch { Write-Warning "Could not remove tray entry $($exePath): $($_.Exception.Message)"; return }
  }
  $trayRemoved++
}

# --- Leftover temp folders --------------------------------------------------
$cutoff = (Get-Date).AddMinutes(-$MinTempAgeMinutes)
$tempRemoved = 0
[int64]$tempBytes = 0
$skippedRecent = 0
if ($env:TEMP -and (Test-Path -LiteralPath $env:TEMP -PathType Container)) {
  Get-ChildItem -LiteralPath $env:TEMP -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like 'avanevis-*' -and -not (Test-IsReparsePoint $_) } |
    ForEach-Object {
      $dir = $_
      if ($dir.LastWriteTime -gt $cutoff) { $skippedRecent++; return }
      $tempBytes += Get-SafeDirectoryBytes $dir.FullName
      if ($Apply) {
        try { Remove-DirectorySafely $dir.FullName }
        catch { Write-Warning "Could not remove $($dir.FullName): $($_.Exception.Message)"; return }
      }
      $tempRemoved++
    }
}

Write-Host ''
Write-Host ("Tray entries: {0}" -f $trayRemoved)
Write-Host ("Temp folders: {0} ({1:N2} GB); skipped {2} modified in the last {3} min" -f `
    $tempRemoved, ($tempBytes / 1GB), $skippedRecent, $MinTempAgeMinutes)
Write-Host ("Kept installs: {0}" -f (($keep | Where-Object { Test-Path $_ }) -join ', '))
if ($Apply -and $trayRemoved -gt 0) {
  Write-Host 'Taskbar settings may list removed entries until Explorer restarts or you sign out.'
}
