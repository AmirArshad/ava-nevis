# App Store Distribution Guide

This directory tracks operational prerequisites, packaging metadata templates, and submission checklists for publishing AvaNevis on desktop app stores. For the full engineering design, dependency assessment, and phase sequencing, see the [v0.5.0 Release, Upgrade, and App Store Distribution Plan](../superpowers/plans/2026-12-05-v0.5.0-release-and-store-plan.md).

## Target Rollout Order

1. **Microsoft Store (Windows `MSIX`)** — Target: January 2027. Free individual registration (`https://storedeveloper.microsoft.com`), Microsoft-managed signing (resolves SmartScreen warnings without an Authenticode certificate), fastest certification turnaround.
2. **Linux — AUR (`avanevis-bin`) & Flathub (`Flatpak`)** — Claim `avanevis-bin` first via [AUR Package Guide](../guides/AUR_PACKAGE_GUIDE.md), then complete the offline reproducible Flatpak manifest under domain-verified `com.avanevis.AvaNevis`.
3. **Apple — Developer ID Notarized DMG, then Mac App Store (`MAS`) Prototype** — Enrol in the Apple Developer Program, activate the existing Developer ID + notarization pipeline first, and run a time-boxed App Sandbox prototype before committing to App Store Connect submission.

## Shared Store Prerequisites

- [x] Public privacy policy (`https://avanevis.com/privacy`).
- [x] Public website and support pages (`https://avanevis.com`).
- [x] High-resolution 1024px app icon and application screenshots.
- [ ] Working product support mailbox (`support@avanevis.com`) configured without breaking `avanevis.com` web hosting (verify MX/SPF/DKIM/DMARC and Microsoft verification mail delivery).
- [ ] Frozen store listing copy (short description, long description, category `Productivity`, keywords, age rating responses, and clear upfront hardware/GPU disclosures).
- [ ] Pyannote removed across all platforms (`v0.5.0`, Speakrs-only speaker identification).
- [ ] Store runtime compliance (`distributionMode = 'store'`): zero runtime code/binary/wheel downloads (only pure model-weight data files downloaded on explicit user action) and store-managed updates (external GitHub updater disabled).

## Store-Specific Files & Checklists

- **Step-by-Step Execution Runbook:** [RUNBOOK.md](RUNBOOK.md) — complete reviewed task specifications (`W1-1`–`W1-3`, `MS-1`–`MS-8`, `LNX-0`–`LNX-6`, `MAC-1`–`MAC-6`).
- **Distribution Parity Matrix:** [DISTRIBUTION_PARITY_MATRIX.md](DISTRIBUTION_PARITY_MATRIX.md) — factual feature, policy, update, and qualification status across all six direct and store channels.
- **Microsoft Store Identity Template:** [microsoft-identity.md](microsoft-identity.md) — field mapping and environment variable placeholders for Partner Center MSIX values.
- **Microsoft Store Submission Draft:** [microsoft-submission.md](microsoft-submission.md) — Partner Center fields, listing copy, and certification notes pending Windows package qualification.
- **Linux AUR:** [AUR Package Guide](../guides/AUR_PACKAGE_GUIDE.md) and [AUR Packaging & Automation](../initiatives/AUR_PACKAGING_AND_AUTOMATION.md).
- **Flathub Verification:** Post-merge domain verification token deploys to `https://avanevis.com/.well-known/org.flathub.VerifiedApps.txt`.
- **macOS Signing & Notarization:** Existing scripts and contract rules live in [Packaging Contract](../development/contracts/packaging.md) (`scripts/check-mac-signing-identity.js`, `build/mac-sign.js`, `scripts/notarize-macos-dmg.sh`, `scripts/verify-macos-packaged-app.sh`, `scripts/verify-macos-installer.sh`).

## Pre-Submission Policy Reminders

- **No-Nerf Store Parity:** Do not cut core capabilities to fit a store policy. Bundle trimmed non-NVIDIA executable runtimes (`llama.cpp` without `cudart`, Parakeet Python modules without NVIDIA CUDA wheels) inside store packages while keeping multi-GB model weights as runtime data downloads and NVIDIA CUDA/cuDNN as user-installed system components. On macOS, treat the App Sandbox MAS prototype (`MAC-3`) as a strict No-Nerf Go/No-Go gate — if Apple's sandbox forces cutting core features, distribute exclusively via Developer ID notarized DMG (`MAC-2`).
- **Microsoft Store Policy 10.2.2 & Apple Guideline 2.5.2:** Store packages must not download or execute executable code (`pip`, PyPI `.whl` extensions, `llama.cpp` binaries, or CUDA `.dll`/`.dylib`/`.so` archives) after install. Pure model weights (`.gguf`, `.safetensors`, `.onnx`, `.mlmodelc`, Whisper weights, Speakrs packs) are data files.
- **Certification VM Testing (Microsoft Store):** Keep core recording and bundled CPU Whisper (`int8`) working without an NVIDIA GPU or CUDA Toolkit so certification reviewers on non-GPU VMs can test the application end-to-end while GPU acceleration and Summaries & Chat detect user-installed NVIDIA components cleanly.
- **Store Updates:** Disable both `electron-updater` in-app updates and external GitHub release download prompts in store builds.
- **No Unverified Claims:** Verify every listing claim and certification note directly against the exact built store package before submission.
