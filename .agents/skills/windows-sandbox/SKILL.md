---
name: windows-sandbox
description: Run AvaNevis Direct NSIS, Microsoft Store MSIX or CPU benchmark qualification in disposable Windows Sandbox guests. Use for clean Windows install, notification cleanup and package isolation testing.
---

# Windows Sandbox qualification

Read [Windows qualification](../../../docs/development/V0_5_WINDOWS.md) for the current acceptance gates. Use a fresh guest per channel and another for performance. Keep work on the host limited to staging, inspection and authorized builds. Never install the candidate on the host. Ask before enabling Windows features, changing certificate trust or discarding a guest containing user work. Guest trust permission applies only to the named guest.

## Start a clean lab

From PowerShell 7 at the repository root, check `Get-Command wsb.exe` and `wsb list --raw`. If Sandbox is absent, explain how to select Windows Sandbox in Windows Features and restart if prompted. Check local `wsb --help` before assuming CLI support. This host may allow only one instance. On a single-instance error preserve the current guest and its results.

Use [New-SandboxLab.ps1](scripts/New-SandboxLab.ps1) to create an empty, short, unique lab outside Git. Networking is enabled for explicit model setup. The guest can reach the local network. Use trusted artifacts only. The launcher disables microphone and clipboard sharing.

```powershell
$tools = '.agents/skills/windows-sandbox/scripts'
$lab = & "$tools/New-SandboxLab.ps1"
Copy-Item tests/fixtures/speakrs-two-speaker-16k.wav "$lab/Input"
# Copy only the selected installer and, for sideload, its public certificate.
$config = Get-Content "$lab/CPU.wsb" -Raw
$id = (wsb start --config $config --raw | ConvertFrom-Json).Id
if (!$id) { throw 'No new guest ID' }
wsb connect --id $id
```

Wait for a fresh `Results/ready.json` or inspect `Results/error.txt`. A startup console may never be visible. When opening the WSB by hand, identify the new ID from `wsb list --raw`. Confirm the report lab matches `Input/lab.id`. Use exact XML casing `<vGPU>Disable</vGPU>`. A misspelling exposed a working GPU even with no CUDA path. Require no hardware display, NVIDIA driver or CUDA path for CPU testing. Verify the app agrees. Check for preinstalled CRT DLLs and tools. CLR-specific DLLs alone do not satisfy VC runtime imports.

## Drive the guest

[Invoke-SandboxCheck.ps1](scripts/Invoke-SandboxCheck.ps1) checks the lab ID inside the selected guest before running Windows PowerShell as the existing login. It checks the guest exit code separately from the host CLI exit. Use self-contained script blocks. Host variables and functions do not transfer. Check native exit codes explicitly.

```powershell
& "$tools/Invoke-SandboxCheck.ps1" -Id $id -Root $lab -ScriptBlock {
    Get-ChildItem C:\AvaInput -File | Select-Object Name,Length
    Get-Process AvaNevis -ErrorAction SilentlyContinue | Measure-Object | Select-Object Count
}
```

Stage larger trusted helpers under read-only `Input`. Guest `C:\AvaResults` maps to writable `Results`. Never execute guest output on the host. Keep raw logs, paths, network traces, IDs, transcripts and screenshots private. Use fresh filenames per command. Share sanitized counts, hashes, measurements and limits only.

- Clear `ELECTRON_RUN_AS_NODE` before launching Electron. Redirect long-lived child stdout and stderr to separate guest files. A closed command pipe caused an EPIPE dialog that stalled automation. Confirm no previous instance is holding the profile before a debugging relaunch.
- Capture cold launch and idle traffic before debugging. Use a positive control and attribute events to the process tree. Endpoint polling alone can miss connections. For renderer checks use guest loopback only. Verify the target and use the real app APIs. For native dialogs inspect UI Automation names and handles each time. If Invoke fails, click the current element center inside the guest. For Save As, focus the filename edit and type the full writable path. Setting text alone can leave the original read-only destination active.
- **Direct.** Hash the installer, check a pristine profile and both Programs roots, install interactively and launch. Trigger a notification before checking the short link and toast CLSID. First launch alone may create only the descriptive shortcut. A renderer Notification with a show event can exercise registration. Distinguish this from a live reminder. Quit fully, use Settings → Apps and wait for completion. Check both links, CLSID, executable, uninstall entry and processes before and after. Report retained user data separately.
- **Store.** Match the signer and artifact hash. With explicit permission import only the matching public certificate into guest LocalMachine TrustedPeople. Keep private keys outside the lab. Use Add-AppxPackage and AppsFolder activation. Verify virtualized data, Store-managed updates and hidden Support. For native import errors compare the isolated launcher and packaged interpreter in package context using Invoke-CommandInDesktopPackage. A cache copy outside WindowsApps can fail to load packaged extensions. Verify the in-package no-site launcher. Remove only the test package and check registration, profile, Start entries and processes.
- **Both.** Decline then accept model-only setup. Verify CPU int8 completion on the fixture, playback position, a transcript hit before reindexing, restart and populated ZIP64 integrity. Record any manual reindex. Check actual network and write evidence separately.
- **Benchmark.** Provision portable Node and matching dependencies only in the separate guest. Copy the harness, fixture, source dependencies and matching Direct unpacked tree to a short guest-local root. Run `node scripts/benchmarks/v0_5_performance_baseline.js --suite all --modes cpu --trials 3 --output-dir C:\run` outside the output directory. Allow the explicit disposable-profile model download. Verify exit zero and three cold plus three CPU trials. Preserve the report before closing. Report VM medians and ranges separately from physical hardware.

Copy private evidence to ignored logs. Check host profile and installation fingerprints against the preflight snapshot. Stop only the disposable guest you own or have permission to discard, by exact ID. Closing it destroys guest-local files. A successful Sandbox run leaves GPU, physical audio, production signing and WACK as separate gates.
