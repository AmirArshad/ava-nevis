# 🔧 Troubleshooting Guide

Common issues and solutions for AvaNevis.

---

## macOS Issues

### ❌ "AvaNevis is damaged and can't be opened"

**Symptom:** When trying to open the app, macOS shows an error saying the app is damaged and suggests moving it to the Bin.

**Cause:** This applies to earlier ad-hoc signed releases (`v0.4.1` and older) or local builds compiled without Developer ID signing credentials. Official notarized `v0.5.0+` releases pass Gatekeeper directly. On ad-hoc signed builds, macOS **Gatekeeper** displays a misleading "damaged" warning because the app is not notarized by Apple.

**Solution 1: Right-Click Method (Recommended)**
1. **Don't** double-click the app
2. **Right-click** (or Ctrl+click) on "AvaNevis.app" in Applications
3. Select **"Open"** from the context menu
4. Click **"Open"** in the confirmation dialog
5. The app will now launch
6. Future launches work normally (just double-click)

**Solution 2: Terminal Method**
```bash
# Remove the quarantine flag
xattr -d com.apple.quarantine /Applications/AvaNevis.app

# Or for the DMG file before installing:
xattr -d com.apple.quarantine ~/Downloads/AvaNevis-Setup-*.dmg
```

**Solution 3: System Settings (macOS Ventura+)**
1. Try to open the app (you'll see the "damaged" error)
2. Go to **System Settings** → **Privacy & Security**
3. Scroll down to the "Security" section
4. You should see a message about AvaNevis being blocked
5. Click **"Open Anyway"**

**Why This Happens (ad-hoc / local builds):**
- macOS requires apps to be **code-signed** with a Developer ID certificate and **notarized** by Apple to launch without a Gatekeeper override
- Official `v0.5.0+` GitHub Releases are Developer ID–signed and notarized; local builds (`npm run build:mac` without credentials) and earlier releases (`v0.4.1` and older) use ad-hoc signing
- On ad-hoc signed builds, the "damaged" message is misleading — it means the build is not notarized

**Is This Safe?**
- Yes! You can verify the source code on GitHub
- The app is built by GitHub Actions (public build logs)
- No telemetry or tracking - 100% local processing
- See [SECURITY_AUDIT.md](../completed/audits/SECURITY_AUDIT.md) for the November 2025 audit and [CODE_REVIEW_REMEDIATION_2026-05.md](../completed/CODE_REVIEW_REMEDIATION_2026-05.md) for May 2026 hardening

---

### ⚠️ "AvaNevis wants to access your microphone"

**Symptom:** macOS shows a permission request for microphone access.

**Solution:** Click **"OK"** to grant permission. This is required for the app to record audio.

**If you accidentally denied permission:**
1. Go to **System Settings** → **Privacy & Security** → **Microphone** (NOT "Recording"!)
2. Find "AvaNevis" in the list
3. Toggle it **ON**
4. Restart the app

**If AvaNevis doesn't appear in the list:**
1. **Important:** Apps only appear after requesting permission
2. Launch the app
3. The app should show a popup: **"AvaNevis would like to access the microphone"**
4. Click **"OK"** to grant permission
5. If no popup appears:
   - The permission may have been denied previously
   - Try to start a recording (this triggers the permission request again)
   - Check Console.app for errors (search for "AvaNevis")

**Why doesn't it appear?**
- macOS only shows apps in permission lists **after** they request access
- If the app crashes before requesting, it won't appear
- If you see "No microphone devices found", the app couldn't request permission

---

### ⚠️ macOS Desktop Audio Permission

**Symptom:** Desktop audio capture doesn't work, the desktop meter stays flat, or you see warnings about System Audio Recording or Screen Recording permission.

**Cause:** AvaNevis prefers a CoreAudio process tap on macOS 14.2+ and falls back to ScreenCaptureKit when needed. Current macOS versions may require a System Audio Recording permission for the CoreAudio tap, while the fallback may require Screen Recording permission. AvaNevis does not save screen video.

**Solution:**
1. Go to **System Settings** → **Privacy & Security**
2. Check for **System Audio Recording** or the audio-related permission entry macOS shows for AvaNevis and toggle it **ON**
3. If desktop audio is still missing, also check **Screen Recording** and toggle AvaNevis **ON** for fallback capture
4. Restart the app

**If AvaNevis is not listed:**
1. Start a short recording while system audio is playing
2. Stop the recording and check whether macOS shows a permission prompt
3. Reopen System Settings → Privacy & Security and check again

**Note:** Screen Recording is only used by the ScreenCaptureKit fallback. No screenshots or screen recordings are saved.

---

### ⚠️ Screen Recording Permission (ScreenCaptureKit Fallback)

**Symptom:** Logs mention ScreenCaptureKit or Screen Recording permission.

**Cause:** The CoreAudio process-tap path was unavailable or failed, so AvaNevis used the ScreenCaptureKit fallback.

**Solution:**
1. Go to **System Settings** → **Privacy & Security** → **Screen Recording**
2. Find "AvaNevis" in the list
3. Toggle it **ON**
4. Restart the app

**Note:** This permission is only used to capture desktop audio via ScreenCaptureKit. No screenshots or screen recordings are saved.

---

### ⚠️ Packaged macOS build does not run on Intel Mac

**Symptom:** The released macOS app does not launch on an Intel Mac.

**Cause:** Packaged macOS builds are Apple Silicon only (`arm64`).

**What to do:**
Use the packaged app on an Apple Silicon Mac running macOS 15 or later.

### Parakeet is unavailable on Apple Silicon

Open **Settings → Transcription** and use **Download model** or **Repair**, according to the status shown. The packaged app uses its read-only MLX runtime and stores downloaded weights in app data. If the bundled runtime is missing or damaged, reinstall the app from a trusted installer.

### Slow Or Cancelled Summaries & Chat Model Download

**Symptom:** Setting up a model in **Settings → AI Add-ons → Summaries & Chat** is slow while downloading, or **Cancel setup** appears to wait briefly.

**Cause:** Local summary/Chat models range from ~2.6 GB (**Bonsai 2 9B**) up to ~23.4 GB (**Qwen4-35B-A3B**) plus platform `llama.cpp` runtime archives. AvaNevis uses the bundled Python `huggingface_hub` HTTP downloader with native Xet acceleration disabled (`HF_HUB_DISABLE_XET=1`) for Hugging Face-hosted models, so download speed depends on your connection, disk speed, and Hugging Face availability.

**Expected behavior:** No Hugging Face token is required for public Summaries & Chat models or Speakrs speaker identification. **Cancel setup** stops the download subprocess, waits briefly for cleanup, and removes partial files while preserving any older ready models and runtimes.

**What to do:** If cancellation takes a few seconds, wait for cleanup to finish. If a partial download or incomplete removal remains after relaunch, use **Remove model** (or **Retry removal**) on that model card in **Settings → AI Add-ons → Summaries & Chat**, then start **Download** again on a stable connection.

---

### Model Memory & Switching In Summaries & Chat

**Symptom:** A model card shows **Needs more memory**, **Tight fit**, **Unload loaded model?**, **Chat only on this device**, or switching models pauses briefly before answering.

**Cause:** AvaNevis keeps one local Summaries & Chat model loaded in memory at a time across Chat and summary generation. Before loading, validating, or downloading another model that needs graphics memory, it can prompt **Unload & Continue** and waits for the previous model process to exit and release memory. Some models may also be Chat-only on some platforms.

**What to do:**
- Click **Unload & Continue** when prompted, or click **Unload** in the Chat header (or **Free memory** on the model card in Settings) to release memory right away.
- Choose a smaller **Compact** or **Balanced** model (such as **Bonsai 2 9B** or **Qwen3.5 9B**) if your GPU or unified memory is tight.
- If a model is **Chat only on this device**, pick another installed model (such as **Qwen3.5 9B**) in **Prepare summary** to generate summaries.

---

### Chat Says No Matching Excerpts Or Insufficient Evidence

**Symptom:** A question in **Chat** returns a notice about no matching excerpts, insufficient evidence, or citation verification failing.

**Cause:** Grounded Chat answers only from retrieved transcripts and summaries inside the active scope (selected recordings, date range, or recording tags) and verifies every factual claim against retrieved `[Ek]` passages before showing an answer.

**What to do:**
- Click **Search all recordings** or **Reset filters** on the notice if a date, tag, or single-recording filter excluded the recording you meant.
- Click **Ask without recordings** (or choose **No recordings (General chat)** / **Clear recording context** in the scope menu) if you want a general local AI answer without searching recordings or adding citations.
- Confirm the recording has finished transcribing in **History** (untranscribed audio is not indexed).
- Click **Retry** if citation verification failed, or try naming a specific topic, speaker, or date from the recording.
- From v0.5.4, when only the last part of an answer has no source, Chat shows the rest with the note "Part of this answer was left out because it was not found in your recordings." An answer with such a part in the middle is still refused.

---

### Speaker identification setup is missing or fails

Open **Settings → AI Add-ons** and check the Speakrs status. Update the NVIDIA driver if the app reports a driver requirement, or use **Check setup** or **Repair** when available. Speakrs uses its pinned model pack with NVIDIA drivers on Windows/Linux or CoreML on Apple Silicon. It uses token-free setup.

## Windows Issues

### 🛡️ Windows SmartScreen Warning

**Symptom:** Windows shows "Windows protected your PC" warning when installing.

**Cause:** The installer isn't signed with an Extended Validation (EV) certificate.

**Solution:**
1. Click **"More info"**
2. Click **"Run anyway"**
3. Continue with installation

**Why This Happens:**
- EV code signing certificates cost $300-500/year
- This is an open-source project without commercial funding
- Windows SmartScreen blocks unsigned installers by default

---

### 🎤 No Audio Devices Found

**Symptom:** Microphone or desktop audio dropdowns are empty.

**Solution:**
1. Ensure your audio devices are connected and enabled
2. Go to Windows **Settings** → **System** → **Sound**
3. Verify your devices appear there
4. Restart the app
5. Click "Refresh Devices" button

**For WASAPI loopback (desktop audio):**
- Requires Windows 10 or later
- Loopback devices appear as "Speakers (Loopback)" or similar
- If missing, try updating audio drivers

---

### ⏳ Recording start ignored or "busy"

**Symptom:** You tap Start but nothing happens, or a second start while stopping does nothing.

**Cause:** AvaNevis allows only one recorder workflow at a time. If a recorder is still starting, recording, or finishing stop/post-processing, a new `start-recording` returns `RECORDER_BUSY`.

**What to do:** Wait for stop to finish (including the post-recording mix step). If the UI looks stuck, quit and relaunch; open **Recorder & Transcriber Log** at the foot of Home for recorder errors.

---

### 🎤 Recording failed with no microphone audio

**Symptom:** Stop completes but there is no recording file; you see a failure about empty or missing microphone capture.

**Cause:** The recorder detected no usable mic audio and returned structured `success: false` on stdout (no bogus output path).

**What to do:** Confirm the correct mic in Settings, speak during the test, check OS microphone permission, then record again.

---

### 💥 App Crashes on Recording Start

**Symptom:** App crashes immediately when starting a recording.

**Possible Causes:**
1. **Antivirus blocking Python process** - Add exception for AvaNevis
2. **Missing audio drivers** - Update audio drivers from manufacturer
3. **Conflicting audio software** - Close other recording apps (OBS, Audacity, etc.)

**Solution:**
1. Check Windows Event Viewer for error details
2. Run app from Command Prompt to see Python errors:
   ```cmd
   cd "C:\Program Files\AvaNevis"
   "AvaNevis.exe"
   ```
3. Report issue on GitHub with error logs

---

## General Issues

### Start asks about transcription before recording

From v0.5.1, Start shows a prompt when the transcription model isn't ready. Choose **Record audio only** to record now, then select **Transcribe** in History after setup. The other button opens **Settings → Transcription** without recording.

### A download stays in the top bar

From v0.5.1, the **Downloads** indicator shows setup progress on every tab. Select it to cancel a download or open its settings. A failed download stays listed until you select **Dismiss** or try again.

### Parakeet needs repair after updating to v0.5.1

This is expected on Windows and Linux, on CPU or GPU, because v0.5.1 uses a newer Parakeet model. Select **Repair** in **Settings → Transcription**. If you use both CPU and GPU, repair each one separately. See [GPU setup](SETUP_GPU.md#repair-or-switch-adapters) for download sizes. Existing transcripts are kept. Until then you can choose **Record audio only** and transcribe later.

### Local AI features need repair after updating to v0.5.5

This is expected in the direct versions for Parakeet on an NVIDIA card, for Qwen3-ASR, and for Summaries & Chat. Select **Repair** once for each one you use, in **Settings**. Parakeet on the CPU or on Apple Silicon needs nothing, because its runtime comes with the app. Models, recordings and existing results are kept. See [GPU setup](SETUP_GPU.md#repair-or-switch-adapters).

### Model download fails

Open **Settings → Transcription** and check the error. Confirm you have the available disk space shown in setup and a working connection, then retry the download or use **Repair**. Previously saved recordings remain in History. See [GPU setup](SETUP_GPU.md) for accelerator errors.

### 🔇 No Desktop Audio in Recording

**Symptom:** Recording only captures microphone, not desktop audio.

**Windows:**
- Ensure you selected a **loopback device** (not regular output)
- Device should say "Loopback" or "WASAPI" in the name
- Check Windows audio is playing during recording

**macOS:**
- On macOS 14.2+, grant **System Audio Recording** or the audio-related permission macOS shows for AvaNevis
- If logs mention ScreenCaptureKit fallback, also grant **Screen Recording** permission
- System Settings → Privacy & Security → System Audio Recording / Screen Recording
- Restart the app
- If the desktop meter moves but the transcript misses desktop speech, update to the latest build. AvaNevis now normalizes CoreAudio multi-buffer channels and repairs one-sided stereo before MLX transcription.
- If desktop audio is still missing on Bluetooth, USB, or headphones, reproduce it on the current macOS version and hardware before assuming the output device is unsupported.

---

### Transcript is garbled or empty (Parakeet v3 on the processor)

**Symptom:** A transcript made with `v0.5.1` to `v0.5.3` on Windows or Linux holds a few wrong words, or nothing, although the audio is fine.

**Cause:** On x64 processors without the VNNI instruction set, Parakeet v3 on the processor could calculate wrongly without an error. Macs and transcription on an NVIDIA graphics card are not affected. `v0.5.4` tests the processor before each transcription and calculates exactly where that is needed, which is slower there. This was checked in an emulation, not yet on such a computer.

**What to do:** Update to `v0.5.4` or later. The old transcript stays as it is, because a finished recording cannot be transcribed a second time. Import its audio as a new recording:

1. Open **Settings → Storage & Data → Open data folder**, then the `recordings` folder. A recording is usually a file named `meeting_<date>_<time>.opus`. Copy the file to a folder you can find again, such as Downloads.
2. Open **History** and select **Import**. Choose the copy, then select **Import and transcribe**.
3. The new recording appears at the top of History with today's date, named after the file. The date, title, tags, speaker names and summary of the old recording are not copied. Keep the old recording if you need its date or its original audio.

---

### Transcription is slow

Long recordings can take time on CPU. Follow progress in Recent recordings on Home while you continue using the app. On Windows and Linux, compatible NVIDIA hardware can use the optional Parakeet GPU adapter. Apple Silicon uses Metal. See [GPU setup](SETUP_GPU.md).

### 📁 Where Are My Recordings Saved?

**Windows:**
```
C:\Users\<YourUsername>\AppData\Roaming\AvaNevis\recordings\
```

**macOS:**
```
~/Library/Application Support/AvaNevis/recordings/
```

**Linux:**
```
~/.config/avanevis/recordings/
```

The Microsoft Store version keeps its data in a private folder that Windows deletes when AvaNevis is uninstalled. See [Repair or uninstall the Microsoft Store version](#repair-or-uninstall-the-microsoft-store-version).

Open **Settings → Storage & Data → Open data folder** in AvaNevis to jump straight to your data directory, or open the `recordings/` path manually in File Explorer, Finder, or your file manager.

The app does not currently expose a per-recording `Show in Folder` action in the history list.

---

### Repair Or Uninstall The Microsoft Store Version

> **Uninstalling the Microsoft Store version deletes every recording, transcript, summary and chat.** So does **Reset** in Windows Settings.

**If a part of AvaNevis is missing or damaged:**
1. In Windows **Settings**, open **Apps → Installed apps** (**Apps & features** in Windows 10) **→ AvaNevis → Advanced options** and select **Repair**. [Repair keeps your app data](https://learn.microsoft.com/en-us/windows/msix/desktop/managing-your-msix-reset-and-repair).
2. If that does not help, check the Microsoft Store for AvaNevis updates.
3. If the problem continues, email `support@avanevis.com` before you uninstall.

**Before you uninstall:** open **Settings → Storage & Data → Export data as ZIP…** in AvaNevis and save the file outside the AvaNevis folder. The ZIP holds the recordings, transcripts, summaries and chats as files that other programs can open. AvaNevis cannot read the ZIP back in yet; that is planned for `v0.6.1`.

The direct Windows, macOS and Linux versions keep the data folder when you uninstall them.

---

### 🗑️ How to Completely Uninstall

These steps also delete your recordings. Export what you want to keep first.

In `v0.5.0+`, downloaded Parakeet v3 models, optional CUDA 13 runtimes, Speakrs packs, and Summaries & Chat models all live under the app's data folder (`ai-addons/`). Deleting the data folder removes them cleanly.

**Windows (installer from the website):**
1. Uninstall via Settings → Apps → AvaNevis
2. Delete data folder: `%APPDATA%\AvaNevis`
3. *(Legacy pre-`v0.5.0` Whisper cache, if present)*: `%USERPROFILE%\.cache\huggingface`

**Windows (Microsoft Store):** Uninstall AvaNevis. Windows deletes its data folder with it.

**macOS:**
1. Drag app to Trash from Applications
2. Delete data folder: `~/Library/Application Support/AvaNevis`
3. *(Legacy pre-`v0.5.0` caches, if present)*: `~/Library/Caches/avanevis` (and `~/.cache/huggingface` if you previously ran a non-MLX dev setup)

---

## Linux Issues

Linux Core Beta is **Omarchy-first**. Other distros are experimental betas. See [LINUX_EXPERIMENTAL.md](LINUX_EXPERIMENTAL.md) for the matrix and [linux-experimental-beta-checklist.md](../../tests/manual/linux-experimental-beta-checklist.md) for friend-test rows. The 60-minute soak was cancelled. Ubuntu desktop recording/`safeStorage` smoke is still open.

### ❌ Could not list audio devices / Pulse-compatible server

**Symptom:** Preflight or Settings device list fails with a message about `pipewire-pulse` (or PulseAudio) and the user audio session.

**Cause:** AvaNevis captures through a Pulse-compatible server in the logged-in session. `pipewire-pulse` may be missing, or the user service may not be running.

**Solution:**
1. Install `pipewire-pulse` (or PulseAudio) for your distro.
2. Start the user session audio service, or sign out and back in.
3. Confirm `pactl info` works and `pactl list sources short` shows a microphone plus a `*.monitor` source.
4. Refresh devices or restart AvaNevis.

Do not expect a ScreenCast / screen-sharing prompt. Desktop audio is the sink monitor, not a portal.

### ⚠️ AppImage will not start (`fuse: device not found` / `fusermount`)

**Cause:** The static AppImage runtime still needs kernel `/dev/fuse` and typically `fuse3`. It does **not** need host `fuse2` / `libfuse.so.2`.

**Solution:** Install `fuse3` and ensure `/dev/fuse` is present. Fallback only: `./AvaNevis-Setup-<version>.AppImage --appimage-extract-and-run`. Do not treat that flag as the shipped default.

On Ubuntu, AppArmor may block unprivileged user namespaces. The pinned AppRun then relaunches with `--no-sandbox`. That is expected; do not disable AppArmor for this beta.

### ⚠️ No tray icon / closing the window “loses” the app

**Cause:** Electron uses StatusNotifierItem. Stock GNOME and some compositors have no SNI host. AvaNevis detects a failed tray construction and switches the close dialog to **Keep AvaNevis Minimized**.

**Solution:** Keep the window **minimized** so the taskbar entry stays. Installing an AppIndicator extension is optional and is not a support requirement.

**If a tray item exists but shows no image:** that is a bug, not a compositor quirk — report it. AvaNevis ships dedicated Linux tray PNGs (`iconTrayLinux.png` idle, `iconTrayLinuxRecording.png` while recording); the Windows `.ico` cannot be decoded by Electron on Linux and produces an empty image that still constructs a Tray. Include the main-process log line `Tray image could not be decoded` if present.

### ⚠️ `safeStorage` / keyring unavailable

**Cause:** Chromium needs a Secret Service (GNOME Keyring, KWallet, or equivalent). Hyprland/Sway/Niri do not imply one. KDE uses `kwallet6`; other named desktops request `gnome-libsecret`.

**Solution:** Start the desktop’s keyring. Core Beta has no Linux Hugging Face token flow; this matters for generic encryption availability and later add-ons.

### ⚠️ Fedora: permission denied / odd launch failures

Keep SELinux enforcing. Collect AVC / `ausearch` evidence. Never run `setenforce 0`.

### ⚠️ SteamOS / Steam Deck

Use **Desktop Mode** and the AppImage from home storage. Do not disable the read-only root or install with pacman. Gaming Mode is out of scope.

### 🗑️ Uninstall (Linux)

- pacman: `sudo pacman -R avanevis` (not `-s`)
- deb: `sudo apt remove avanevis`
- AppImage: delete the `.AppImage` file
- User data: `~/.config/avanevis`

---

## Still Having Issues?

1. **Check Existing Issues:** [GitHub Issues](https://github.com/AmirArshad/ava-nevis/issues)
2. **Enable Debug Mode:**
   - Windows: Run from Command Prompt
   - macOS: Run from Terminal with `open -a "AvaNevis"`
   - Linux: run the AppImage or `/opt/AvaNevis/avanevis` from a terminal and copy the sanitized `Linux environment diagnostics:` line
   - Check Console.app (macOS) or Event Viewer (Windows) for errors
3. **Report a Bug:** [Create New Issue](https://github.com/AmirArshad/ava-nevis/issues/new)
   - Include OS version
   - Include error messages
   - Include steps to reproduce

---

## Contact

- **GitHub Issues:** https://github.com/AmirArshad/ava-nevis/issues
- **Documentation:** https://github.com/AmirArshad/ava-nevis/tree/master/docs

---

**Last Updated:** December 2026
