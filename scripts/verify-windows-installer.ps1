# Verify packaged/installed Windows NSIS artifacts.
# Use -SignaturesOnly to verify Authenticode signatures on dist/ without installing,
# or run without switches on a disposable GitHub Actions runner to test full install/uninstall.
param(
    [switch]$SignaturesOnly
)

$ErrorActionPreference = 'Stop'

function Assert-AuthenticodeSigned {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath
    )
    if (-not (Test-Path $FilePath)) {
        throw "Missing file for Authenticode verification: $FilePath"
    }
    $sig = Get-AuthenticodeSignature -FilePath $FilePath
    if ($sig.Status -ne 'Valid') {
        throw "Invalid Authenticode signature on ${FilePath}: Status=$($sig.Status) Message=$($sig.StatusMessage)"
    }
    if (-not $sig.SignerCertificate) {
        throw "Missing SignerCertificate on $FilePath"
    }
    if (-not $sig.TimeStamperCertificate) {
        throw "Missing RFC 3161 TimeStamperCertificate on $FilePath"
    }
    Write-Host "Authenticode OK: $FilePath (Subject=$($sig.SignerCertificate.Subject))"
}

$version = node -p "require('./package.json').version"
if ($LASTEXITCODE -ne 0) { throw 'Could not read package version' }
$installer = Join-Path (Get-Location) "dist/AvaNevis-Setup-$version.exe"
if (-not (Test-Path $installer)) { throw "Missing NSIS installer: $installer" }
$installerBlockmap = Join-Path (Get-Location) "dist/AvaNevis-Setup-$version.exe.blockmap"
if (-not (Test-Path $installerBlockmap)) { throw "Missing NSIS differential blockmap: $installerBlockmap" }
$latestYml = Join-Path (Get-Location) 'dist/latest.yml'
if (-not (Test-Path $latestYml)) { throw "Missing Windows updater metadata: $latestYml" }
node scripts/verify-windows-update-metadata.js
if ($LASTEXITCODE -ne 0) { throw 'latest.yml does not match the installer' }

$unpackedExe = Join-Path (Get-Location) 'dist/win-unpacked/AvaNevis.exe'
$unpackedSpeakrs = Join-Path (Get-Location) 'dist/win-unpacked/resources/bin/speakrs-cli.exe'
$unpackedTinyAsr = Join-Path (Get-Location) 'dist/win-unpacked/resources/bin/tinyasr-cli.exe'
$appUpdateYml = Join-Path (Get-Location) 'dist/win-unpacked/resources/app-update.yml'
if (-not (Test-Path $appUpdateYml)) { throw "Missing packaged app-update.yml: $appUpdateYml" }

# H-8: Verify bundled Parakeet base runtime in dist/win-unpacked against its lockfile.
node scripts/verify-parakeet-base-runtime.js --platform win32 --arch x64 --resources (Join-Path (Get-Location) 'dist/win-unpacked/resources')
if ($LASTEXITCODE -ne 0) { throw 'Unpacked Parakeet base runtime verification failed' }
$requireSignedRaw = [string]$env:AVANEVIS_REQUIRE_SIGNED_RELEASE
$requireSigned = $requireSignedRaw -eq '1' -or $requireSignedRaw.ToLowerInvariant() -eq 'true'

if ($SignaturesOnly -or $requireSigned) {
    Assert-AuthenticodeSigned -FilePath $installer
    Assert-AuthenticodeSigned -FilePath $unpackedExe
    Assert-AuthenticodeSigned -FilePath $unpackedSpeakrs
    Assert-AuthenticodeSigned -FilePath $unpackedTinyAsr
    $appUpdateContent = Get-Content -Path $appUpdateYml -Raw
    if ($appUpdateContent -notmatch '(?m)^publisherName:') {
        throw "Signed Windows build must record publisherName in $appUpdateYml for electron-updater signature verification"
    }
    if ($SignaturesOnly) {
        Write-Host 'Windows Authenticode signature checks passed'
        exit 0
    }
}

if ($env:CI -ne 'true' -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $env:RUNNER_TEMP) {
    throw 'Installer qualification requires a disposable GitHub Actions runner'
}
Write-Host "Windows installer Authenticode status: $((Get-AuthenticodeSignature -FilePath $installer).Status)"

$installDir = Join-Path $env:RUNNER_TEMP ('avanevis-install-' + [guid]::NewGuid().ToString('N'))
$uninstaller = Join-Path $installDir 'Uninstall AvaNevis.exe'
try {
    # NSIS /D must be the final argument and is passed without quotes.
    $process = Start-Process -FilePath $installer -ArgumentList @('/S', '/allusers', "/D=$installDir") -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "NSIS install failed: $($process.ExitCode)" }
    $exe = Join-Path $installDir 'AvaNevis.exe'
    if (-not (Test-Path $exe)) { throw 'Installed executable missing' }
    if ($requireSigned) {
        Assert-AuthenticodeSigned -FilePath $exe
        Assert-AuthenticodeSigned -FilePath (Join-Path $installDir 'resources/bin/speakrs-cli.exe')
        Assert-AuthenticodeSigned -FilePath (Join-Path $installDir 'resources/bin/tinyasr-cli.exe')
    }
    foreach ($relative in @('resources/app.asar', 'resources/python/python.exe', 'resources/python/python314._pth',
                           'resources/python/DLLs/_ctypes.pyd', 'resources/ffmpeg/ffmpeg.exe',
                           'resources/bin/speakrs-cli.exe', 'resources/bin/speakrs-two-speaker-16k.wav',
                           'resources/bin/tinyasr-cli.exe', 'resources/bin/tinyasr-integrity.json')) {
        $file = Get-Item (Join-Path $installDir $relative)
        if ($file.Length -le 0) { throw "Installed resource empty: $relative" }
        $builtHash = (Get-FileHash (Join-Path 'dist/win-unpacked' $relative) -Algorithm SHA256).Hash
        if ((Get-FileHash $file.FullName -Algorithm SHA256).Hash -ne $builtHash) {
            throw "Installed resource differs from qualified unpacked build: $relative"
        }
    }
    # Windows build-time trims (build/windows-python-trim.js) and H-3 retired
    # Whisper packages; Test-Path ignores case.
    foreach ($relative in @('resources/python/python314.pdb', 'resources/python/DLLs/_ctypes.pdb',
                           'resources/python/tcl', 'resources/python/include', 'resources/python/libs',
                           'resources/python/DLLs/_tkinter.pyd', 'resources/python/Lib/tkinter',
                           'resources/python/Lib/venv', 'resources/python/Lib/site-packages/setuptools',
                           'resources/python/Lib/site-packages/faster_whisper',
                           'resources/python/Lib/site-packages/ctranslate2',
                           'resources/python/Lib/site-packages/ctranslate2.libs',
                           'resources/python/Lib/site-packages/mlx_whisper',
                           'resources/python/Lib/site-packages/torch')) {
        if (Test-Path (Join-Path $installDir $relative)) { throw "Installed Python still ships a pruned or retired path: $relative" }
    }
    $sitePackagesDir = Join-Path $installDir 'resources/python/Lib/site-packages'
    foreach ($retiredMeta in @('faster_whisper-*', 'ctranslate2-*', 'mlx_whisper-*', 'torch-*')) {
        $matches = Get-ChildItem -Path $sitePackagesDir -Filter $retiredMeta -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like '*.dist-info' -or $_.Name -like '*.egg-info' }
        if ($matches) { throw "Installed Python still ships retired package metadata: $($matches[0].Name)" }
    }
    $env:AVANEVIS_PACKAGED = '1'
    $env:PYTHONNOUSERSITE = '1'
    $env:PYTHONDONTWRITEBYTECODE = '1'
    $env:ORT_DISABLE_TELEMETRY = '1'
    & (Join-Path $installDir 'resources/python/python.exe') -c "import os, sys; assert sys.version_info[:3] >= (3, 14, 11), sys.version; os.environ['ORT_RUNNING_UNIT_TESTS']='0'; import transcription; assert os.environ['ORT_RUNNING_UNIT_TESTS']=='1'; import onnxruntime, importlib.util as u; assert onnxruntime.__version__=='1.32.0'; assert all(u.find_spec(n) is None for n in ('faster_whisper', 'ctranslate2', 'mlx_whisper', 'torch')), 'retired Whisper/torch package bundled'; print(sys.version.split()[0], onnxruntime.__version__)"
    if ($LASTEXITCODE -ne 0) { throw 'Installed Python runtime imports failed' }
    & (Join-Path $installDir 'resources/ffmpeg/ffmpeg.exe') -version
    if ($LASTEXITCODE -ne 0) { throw 'Installed FFmpeg failed' }
    # H-8: Verify installed Parakeet base runtime layout, no symlinks, and lockfile digests.
    node scripts/verify-parakeet-base-runtime.js --platform win32 --arch x64 --resources (Join-Path $installDir 'resources')
    if ($LASTEXITCODE -ne 0) { throw 'Installed Parakeet base runtime verification failed' }
    # Every file of the app, and every backend module with the installed Python. Writes no bytecode.
    node scripts/verify-packaged-app-code.js --resources (Join-Path $installDir 'resources')
    if ($LASTEXITCODE -ne 0) { throw 'Installed app code verification failed' }
    Write-Host 'Windows NSIS installed payload verified'
} finally {
    if (Test-Path $uninstaller) {
        $process = Start-Process -FilePath $uninstaller -ArgumentList @('/S', "_?=$installDir") -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "NSIS uninstall failed: $($process.ExitCode)" }
        if (Test-Path (Join-Path $installDir 'AvaNevis.exe')) { throw 'Uninstall left the installed executable behind' }
        Write-Host 'Windows NSIS uninstall verified'
    } elseif (Test-Path $installDir) {
        throw 'Install left files without an uninstaller'
    }
}
