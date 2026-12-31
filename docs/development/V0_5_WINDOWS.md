# Windows 0.5 qualification in one pass

> **Runbook of `v0.5.0`.** Versions and hashes below belong to that release.

Use [Remaining Open Gates](V0_5_QUALIFICATION.md#remaining-open-gates-v050) as the evidence record.
Run blocks in order from a clean checkout at the repo root in **PowerShell 7.4+** on x64 Windows.
Use disposable Windows accounts or snapshots throughout. Upgrading and uninstalling
affect shortcuts and registration outside the Electron profile. Keep raw captures,
paths, certificate details, transcripts and logs private. Record SHA, package
version, OS, driver, Toolkit, cuDNN, artifact hashes, timings, results and skips.

This runbook is for `release/0.5.0`, which ships Python 3.13 and llama.cpp
b13023. On `release/0.5.1` use Python 3.14 and the llama.cpp archive and SHA-256
in `src/ai-addon/catalog/summary-runtime-artifacts.js` instead; the wheel loop reads the current lock.

## 1. Prepare once on the RTX 4070

Bring Node 24, Python 3.13, Rust MSVC x64, VS C++ tools, Windows SDK with
SignTool and WACK, Process Monitor, headphones, a physical mic, and consented
English and non-English European speech with known phrases. Have a disposable
v0.4.1 snapshot ready for step 5. Start with driver only if possible, then add
CUDA 13.5 Toolkit and cuDNN 9 for CUDA 13 for Store testing. Record any already
installed components. Keep the CPU VM clean.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
git switch release/0.5.0
git pull --ff-only
git status -sb
git rev-parse HEAD
node -v
nvidia-smi
$q = Join-Path $env:TEMP "ava-qa-$([guid]::NewGuid())"
New-Item -ItemType Directory $q | Out-Null
npm ci
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-windows.txt -r requirements-dev.txt -c requirements-windows-build.txt
npm run test:all *> "$q/tests.log"
npm run build:dir *> "$q/dir.log"
node scripts/verify-windows-python-trim.js
node scripts/verify-windows-python-trim.js --prepared
$manifest = 'build/resources/resource-manifest.json'
$before = (Get-FileHash $manifest).Hash
npm run prepare-build *> "$q/repeat.log"
if ((Get-FileHash $manifest).Hash -ne $before) { throw 'Manifest changed' }
npm run build *> "$q/nsis.log"
Select-String -Path "$q/dir.log","$q/repeat.log","$q/nsis.log" -Pattern 'trim|prun|removed|bytes'
$r = 'dist/win-unpacked/resources'
node scripts/verify-windows-python-trim.js
node scripts/verify-parakeet-base-runtime.js --platform win32 --arch x64 --resources $r
node scripts/verify-speakrs-packaging.js --packaged
$exe = Get-Item "dist/AvaNevis-Setup-$(node -p 'require("./package.json").version').exe"
(Get-ChildItem dist/win-unpacked -File -Force -Recurse | Measure-Object Length -Sum).Sum
$exe.Length
Get-FileHash $exe.FullName
```

Check first-stage removals by category and bytes, zero repeat removals, successful
afterPack trim and retired-Whisper guards. A reused prepared tree may already be
trimmed. Prepare cleans dist, so finish all prepares before retaining artifacts.
On a signed build run `./scripts/verify-windows-installer.ps1 -SignaturesOnly`.
Reserve the unrestricted verifier for disposable Actions runners.

## 2. Probe packaged Python before installing

```powershell
$probe = @'
import os, sys, importlib.util as u
assert sys.version_info[:3] >= (3,13,18)
os.environ['ORT_RUNNING_UNIT_TESTS']='0'
import transcription
assert os.environ['ORT_RUNNING_UNIT_TESTS']=='1'
import onnxruntime, sqlite3, ssl, ctypes, numpy, soxr, pyaudiowpatch
assert onnxruntime.__version__=='1.32.0'
assert all(u.find_spec(n) is None for n in ('faster_whisper','ctranslate2','mlx_whisper','torch'))
print(sys.version, onnxruntime.__version__)
'@
$env:AVANEVIS_PACKAGED = '1'
$env:ORT_DISABLE_TELEMETRY = '1'
& "$r/python/python.exe" -B -s -v -c $probe 2> "$q/import.log"
Select-String "$q/import.log" -Pattern 'stale|bad magic|matches .*\.py$|code object from .*\.pyc' |
  Group-Object { $_.Matches[0].Value.Split(' ')[0] } | Select-Object Name,Count
Remove-Item Env:AVANEVIS_PACKAGED,Env:ORT_DISABLE_TELEMETRY
```

Record stale vs loaded bytecode and startup time. Defer bytecode changes to
0.5.1 unless startup regresses. Launch dist/win-unpacked/AvaNevis.exe once,
start WASAPI, stop, run CPU int8 on the clip and quit fully before NSIS.

## 3. Build Store from the same prepared resources

Download b13023 CUDA 13.5 and the 11 non-NVIDIA cp313 x64 wheels into
scratch storage. Verify each archive before extraction. For existing verified
trees, set the two directory variables and start at the MSIX build command.

```powershell
$zip = "$q/llama.zip"
Invoke-WebRequest 'https://github.com/ggml-org/llama.cpp/releases/download/b13023/llama-b13023-bin-win-cuda-13.5-x64.zip' -OutFile $zip
if ((Get-FileHash $zip).Hash -ne 'ecf64a108432d582b4a448455a3e26db29e05a31391337c9b7c094dfa00f48cf') { throw 'Wrong b13023 archive' }
Expand-Archive $zip "$q/full"
$env:AVANEVIS_MSIX_LLAMA_CPP_DIR = "$q/llama"
New-Item -ItemType Directory "$q/llama" | Out-Null
$keep = 'llama-cli.exe','llama-server.exe','llama-cli-impl.dll','llama-server-impl.dll',
  'llama-common.dll','llama.dll','mtmd.dll','libomp.dll','ggml*.dll','LICENSE-LLVM-OpenMP'
Get-ChildItem "$q/full/*" -File -Include $keep | Copy-Item -Destination "$q/llama"
if (@(Get-ChildItem "$q/llama").Count -ne 27) { throw 'Check llama staging' }
$lock = Get-Content build/parakeet/windows-cuda.lock.json -Raw | ConvertFrom-Json
$env:AVANEVIS_MSIX_PARAKEET_DIR = "$q/parakeet"
foreach ($w in $lock.wheels | Where-Object packageName -NotLike 'nvidia-*') {
  $file = Join-Path $q $w.fileName
  Invoke-WebRequest $w.url -OutFile $file
  if ((Get-FileHash $file).Hash -ne $w.sha256) { throw $w.fileName }
  py -3.13 -m zipfile -e $file $env:AVANEVIS_MSIX_PARAKEET_DIR
}
npm run build:msix -- --test-identity --skip-prepare-build --llama-cpp-dir $env:AVANEVIS_MSIX_LLAMA_CPP_DIR --parakeet-dir $env:AVANEVIS_MSIX_PARAKEET_DIR *> "$q/store.log"
Select-String "$q/store.log" -Pattern 'parakeetTrim' -Context 0,10
npm run verify:msix -- --unpacked dist/msix/win-unpacked
$packages = @(Get-ChildItem dist/msix -File -Filter *.msix)
if ($packages.Count -ne 1) { throw 'Expected one MSIX' }
$msix = $packages[0].FullName
npm run verify:msix -- --msix $msix --allow-test-identity
$packages[0].Length
Get-FileHash $msix
```

Require CUDA major 13, trimmed Parakeet, Store marker, valid assets and Speakrs,
zero pip and NVIDIA payloads. Compare unsigned NSIS and MSIX with
[§1.3 A](V0_5_BUNDLE_AUDIT.md) (272,188,943 and 891,271,536 bytes).
Record unpacked bytes separately. Retain the unsigned artifact for comparison.

## 4. Install NSIS and exercise the RTX 4070

Run `Start-Process -Wait -FilePath $exe.FullName` in the disposable account.
For **each installed edition**, begin Process Monitor before first launch.
Include the app process tree and Python, Speakrs and llama children. Retain
network, process, image load and filesystem events. Correlate DNS/TLS destinations
with a packet capture. Idle for **at least 300 seconds** without setup or clicks,
then stop and label the trace. Direct allows only GitHub updater traffic.
Store allows none. Reject dictionary traffic including redirector.gvt1.com.
Compare mismatched words in History and Chat for unwanted spellcheck underlines.
Check **Support AvaNevis** visible on direct and absent on Store.

1. **Mic and UI.** With no saved selection, set a non-first Windows default
   mic and verify the dropdown, including same-name MME/WASAPI and no output.
   A saved explicit choice must survive restart. Run Test mic continuously for
   15 s, check live level, no layout shift and physical voice quality. Check GPU
   layout, one-model copy, waveform and narrow wrap, outlined 144 px mute
   buttons, compact History Speakers, Import progress through completion and
   cancellation, installed-first catalog and collapsed memory restrictions.
2. **WASAPI.** Use distinct speech markers and loopback playback through
   headphones. Start playback before mic capture. Mute each, both, rapidly
   alternate, reload while muted, then unmute. Require slash icons, zero levels,
   continuous timing, synchronized playback and no muted phrases in transcripts.
   During capture inspect copies of the disposable .capture PCM tracks for zero
   samples inside muted intervals, excluding fades. Check deferred audio before
   the first mic callback with the deterministic test below if timing cannot be
   forced. Test desktop-only twice. No callbacks must fail with
   `DESKTOP_ONLY_NO_AUDIO_MESSAGE` and no recording. Playback with committed
   muted frames must save silence. Check discard leaves no History/queue item.
3. **Parakeet v3.** Import tests/fixtures/speakrs-two-speaker-16k.wav and both
   language clips. Check initial consent and cancellation, retry CPU int8
   (670.6 MB), then set up CUDA 13 fp32. Cancel during verification if possible,
   retry and Repair. Verify lock df6b1976… (18 wheels), parallel hashing finishes
   without locked files, and DLL loads come from managed cu13 before host copies.
   Check real Silero VAD and model loads under onnx-asr 0.12.0 / ORT 1.32.0
   with tuned SessionOptions and CUDA EP options. Confirm GPU use, no fallback,
   sensible speech, auto language, aligned .captions.json and empty silence.
4. **Speakrs.** Cancel mid-job, retry without a false failure banner, inspect
   segments, rename speakers and relaunch. Check names and transcript persist.
5. **Summaries & Chat.** On 12 GB expand restricted models. Qwen4-35B-A3B must
   report `needs_more_memory` before any download. Set up and Repair Qwen3.5 9B
   on CUDA 13.5 b13023. Generate a CLI summary, then a cited recording answer,
   follow-up and general Chat. Verify citations, Copy answer, and at ≤900 px
   the drawer scrim, inert background and Escape. Inspect server arguments
   `--no-warmup --flash-attn auto --cache-ram 1024` and local request
   `cache_prompt: true` without retaining content. Confirm one model process
   at a time and release on switch and quit.
6. **NTFS.** With the app idle, confirm the disposable userData directory
   through Settings. Seed a real directory and a control file below. Use
   Settings to clear temporary caches. Verify bytes freed, control retained,
   installed models intact, and a second clear harmless.

```powershell
.\.venv\Scripts\python.exe -m pytest -q tests/python/test_recorder_mute_gate.py -k windows
$data = Read-Host 'Disposable userData directory'
$seed = Join-Path $data "ai-addons/qa-$([guid]::NewGuid())"
$partial = Join-Path $seed 'probe.download.hf-download'
New-Item -ItemType Directory -Force $partial | Out-Null
[IO.File]::WriteAllBytes("$partial/chunk", [byte[]]::new(4096))
Set-Content "$seed/keep.txt" 'keep'
Read-Host 'Clear temporary caches in Settings, then press Enter'
if ((Test-Path $partial) -or !(Test-Path "$seed/keep.txt")) { throw 'Cleanup failed' }
Read-Host 'Quit AvaNevis fully, then press Enter'
# Keep --output-dir short on Windows (<= 40 chars) so cuDNN 9 sub-library DLLs
# stay below Win32 MAX_PATH (260 chars). AvaNevis refuses longer ones, also when LongPathsEnabled is on.
node scripts/benchmarks/v0_5_performance_baseline.js --suite all --modes cpu,cuda --trials 3 --output-dir "$env:TEMP/ava-rtx"
```

Quit the app before benchmarking. The benchmark stages models in disposable
profiles and can download them again. Compare with the [baseline](V0_5_PERFORMANCE_BASELINE.md).

## 5. Upgrade and remove direct

Restore the v0.4.1 snapshot or use a separate disposable account with v0.4.1
installed. Use synthetic fixtures only. In **one profile** combine a Whisper
recording, transcript and named speakers, shared HF Whisper cache, old managed
Windows CUDA 12, Pyannote manifest/dependencies/hub/xet/locks/dummy token,
Parakeet v2 and old CUDA generation, and legacy Summaries & Chat. Record audio
and transcript hashes with Get-FileHash. Exercise b9173 and b12631 from separate
copies of this snapshot. Install the candidate over the old app without uninstalling.
Record the actual version even if the pre-bump installer still says 0.4.1.

- Restart twice. Check recording, names, transcript and hashes unchanged, Pyannote
  reset to unconfigured Speakrs, obsolete app-owned trees cleaned, shared HF
  cache untouched until explicit removal. Check v2 detection and explicit cleanup.
  Verify installed legacy models still work until Repair, Repair selects b13023,
  and fresh models require CUDA 13. Check update preserves shortcuts.
- Trigger a notification. Inspect the following **before and after** Settings →
  Apps → Uninstall. Confirm both shortcuts and toast registration were exercised
  and are gone on real uninstall. Check both Programs roots for all-users installs.

```powershell
foreach ($folder in 'Programs','CommonPrograms') {
  Get-ChildItem ([Environment]::GetFolderPath($folder)) -Recurse -Filter 'AvaNevis*.lnk' |
    Select-Object Name
}
Test-Path 'HKCU:\Software\Classes\CLSID\{A7E2C4F1-9B83-4D2E-8F61-1C0A9E5B7D33}'
```

Expect AvaNevis.lnk and AvaNevis Audio Recorder & Transcriber.lnk before removal.

## 6. Signed Store sideload, then clean VM

Use a trusted lab signing certificate matching CN=AvaNevisLocalTest on test
machines only. Keep keys outside the checkout. Sign a copy with the Windows SDK.

```powershell
$signed = Join-Path $q 'local-test.msix'
Copy-Item $msix $signed
signtool sign /fd SHA256 /sha1 $env:TEST_CERT_THUMBPRINT $signed
signtool verify /pa /v $signed
npm run verify:msix -- --msix $signed --allow-test-identity
Get-FileHash $signed
Add-AppxPackage -Path $signed
```

Launch from Start. Repeat step 4 idle capture first. Check Store-managed updates,
no runtime code downloads, model-only consent, cold-cache preflight, CPU int8
and driver-only Speakrs. Without Toolkit, GPU transcription and Summaries & Chat
must explain prerequisites. With CUDA 13.5 alone check b13023 inference.
Add cuDNN 9 for CUDA 13, restart and repeat GPU transcription, Summary and Chat.
Check DLL origins against system Toolkit/cuDNN and bundled runtimes.

On a fresh **Windows 11 x64 CPU-only VM** with no developer tools, CUDA or cached
models, install the same trusted signed copy. Trace first launch, idle, decline
then accept the CPU model download, import, transcribe, play, search, restart,
export and uninstall. Verify no GPU-only setup or unexpected writes/downloads.
Repeat direct on a restored snapshot. After the clean audit, provision Node and
repo dependencies on a clone of the VM and copy the matching dist/win-unpacked
tree. Run the CPU baseline from the repo root. Remove the test package on both hosts. Run the final benchmark line only on the VM clone.

```powershell
Get-AppxPackage -Name AvaNevis.LocalTest | Remove-AppxPackage
if (Get-AppxPackage -Name AvaNevis.LocalTest) { throw 'Still installed' }
node scripts/benchmarks/v0_5_performance_baseline.js --suite all --modes cpu --trials 3 --output-dir "$env:TEMP/ava-cpu-$([guid]::NewGuid())"
```

Confirm no stale Start entries or running processes. Repeat launch, mic, loopback,
CPU import and uninstall on Windows 10 x64. Keep unsupported or absent hardware
rows open.

## 7. Separate release gates

- Repeat Store build with [Partner Center identity](../store/microsoft-identity.md)
  and omit both test switches. Verify unpacked and exact submission archive.
  Complete WACK and [MS-1–3 and MS-7–8](../store/RUNBOOK.md), including listing,
  certification and submission approval. Never submit the test package.
- At release cut verify the bumped SHA in push CI and manual ci.yml with
  qualify_installers=true, then build-release.yml and signed Windows artifacts.
  Check NSIS install/uninstall, Python trim, both base-runtime hashes, ETW positive
  control, zero guarded events, VAD parity and empty silence. Verify latest.yml
  filenames and SHA-512 before publication. Record signing separately.
