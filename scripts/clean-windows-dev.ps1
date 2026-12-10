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
$keep = New-Object System.Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase)
foreach ($candidate in @(
    (Join-Path $env:LOCALAPPDATA 'Programs\AvaNevis\AvaNevis.exe'),
    (Join-Path $env:ProgramFiles 'AvaNevis\AvaNevis.exe')
  )) { [void]$keep.Add($candidate) }

$uninstallRoots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($root in $uninstallRoots) {
  Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if ("$($p.DisplayName)" -like 'AvaNevis*' -and $p.UninstallString) {
      $exe = ($p.UninstallString -replace '^"([^"]+)".*$', '$1')
      [void]$keep.Add((Join-Path (Split-Path $exe -Parent) 'AvaNevis.exe'))
    }
  }
}

function Test-KeepPath([string]$exePath) {
  if ($keep.Contains($exePath)) { return $true }
  # MSIX installs live under WindowsApps (stored as a known-folder GUID path).
  if ($exePath -match '\\WindowsApps\\') { return $true }
  return $false
}

# --- Stale tray icon entries ----------------------------------------------
$trayRoot = 'HKCU:\Control Panel\NotifyIconSettings'
$trayRemoved = 0
Get-ChildItem $trayRoot -ErrorAction SilentlyContinue | ForEach-Object {
  $exePath = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).ExecutablePath
  if (-not $exePath) { return }
  $leaf = Split-Path $exePath -Leaf
  $isAvaNevis = $leaf -in @('AvaNevis.exe', 'Meeting Transcriber.exe')
  $isDevElectron = $exePath -match '\\node_modules\\electron\\dist\\electron\.exe$'
  if (-not ($isAvaNevis -or $isDevElectron)) { return }
  if (Test-KeepPath $exePath) { return }

  Write-Host "$mode tray entry: $exePath"
  if ($Apply) { Remove-Item $_.PSPath -Recurse -Force }
  $trayRemoved++
}

# --- Leftover temp folders --------------------------------------------------
$cutoff = (Get-Date).AddMinutes(-$MinTempAgeMinutes)
$tempRemoved = 0
$tempBytes = 0
$skippedRecent = 0
Get-ChildItem $env:TEMP -Directory -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like 'avanevis*' } |
  ForEach-Object {
    $dir = $_
    if ($dir.LastWriteTime -gt $cutoff) { $skippedRecent++; return }
    $tempBytes += (Get-ChildItem $dir.FullName -Recurse -File -Force -ErrorAction SilentlyContinue |
      Measure-Object Length -Sum).Sum
    if ($Apply) {
      try { Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction Stop }
      catch { Write-Warning "Could not remove $($dir.FullName): $($_.Exception.Message)"; return }
    }
    $tempRemoved++
  }

Write-Host ''
Write-Host ("Tray entries: {0}" -f $trayRemoved)
Write-Host ("Temp folders: {0} ({1:N2} GB); skipped {2} modified in the last {3} min" -f `
    $tempRemoved, ($tempBytes / 1GB), $skippedRecent, $MinTempAgeMinutes)
Write-Host ("Kept installs: {0}" -f (($keep | Where-Object { Test-Path $_ }) -join ', '))
if ($Apply -and $trayRemoved -gt 0) {
  Write-Host 'Taskbar settings may list removed entries until Explorer restarts or you sign out.'
}
