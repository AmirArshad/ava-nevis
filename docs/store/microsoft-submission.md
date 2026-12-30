# Microsoft Store submission worksheet — draft

This is draft copy based on the repository. Use it in Partner Center after completing the [MS-8 Windows package audit](RUNBOOK.md#task-ms-8-pre-submission-clean-vm-audit--post-launch-store-badge) and checking each claim against the exact MSIX. See the [Microsoft Partner Center checklist](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/create-app-submission).

## 1. Pricing and availability

- **Price:** Free.
- **Markets, visibility, availability dates and distribution:** Choose in Partner Center for the intended release; do not assume selections in this draft. Confirm that all selected markets and listing languages are supported by the release.

## 2. Properties

- **Category:** Productivity. Select the closest available subcategory if Partner Center requires one.
- **Privacy policy:** `https://avanevis.com/privacy.html`. Verify the live page and submission preview.
- **Support information and other required properties:** Enter and verify the product's current public support details in Partner Center. Review package capabilities and disclosures against the exact artifact.

## 3. Age ratings

Complete the current Partner Center questionnaire from the actual application and its distributed content. Do not enter an inferred rating. Source-level inputs to evaluate: this is a local audio recording, import, transcription, and optional AI summary/chat tool; users can supply their own audio, video and text. The repository describes no app account or cloud processing. Inspect the exact package and questionnaire for interactive features, user-generated content, external links, purchases, and any other requested characteristics before answering. The rating authority determines the resulting ratings.

## 4. Packages

- Upload the exact verified **x64 MSIX** intended for release. The current build script targets x64 and sets minimum Windows version **10.0.19041.0** (Windows 10 build 19041); Windows 11 is also a target. Check the generated manifest, architecture and actual compatibility on Windows.
- Match the package identity, publisher and display name to Partner Center; use the mapping in [microsoft-identity.md](microsoft-identity.md). Confirm the four-part package version ends in `.0`, visual assets, capabilities, signing, package size and upload validation for the actual file.
- Record an artifact digest with the MS-8 evidence so the package audited is the package uploaded. Resolve any audit or upload failures before submission.

### Target version & qualification status (updated 2026-12-16)

**Target submission version: `v0.5.1` or later.** The submission is decoupled from the `v0.5.1` Direct release and follows from its published tag, or from `v0.5.2` (`v0.5.0` ships as the Direct release; Microsoft Store MSIX submission is retargeted to `v0.5.1` so Store users receive the guided FTUE onboarding wizard, Chat empty state, global download indicator, and Record banner priority). Re-confirm the Electron pin and reviewer walkthrough against the exact `v0.5.1` MSIX before upload.

Earlier `v0.5.0` pre-cut evidence (2026-12-13): Gate A2 approved `v0.5.0` on Electron `46.0.0-beta.3`. The [pre-cut artifact hashes and audit](../development/V0_5_QUALIFICATION.md#windows-qualification-follow-up-2026-12-13) cover test identity `0.4.1.0` only. The signed x64 archive passed structural verification (5,359 entries, 45 visual assets). Windows rejected the test certificate chain and WACK required elevation. No certification report exists. Keep MS-5, MS-6 and MS-8 open pending `v0.5.1` package build, system cuDNN 9, trusted AppX launch and uninstall, clean CPU-only testing and elevated WACK. Supply all three Partner Center identity variables locally and verify the final `v0.5.1` submission archive without either test switch.

The [2026-12-14 Sandbox retest](../development/V0_5_QUALIFICATION.md#store-cpu-sandbox-retest-2026-12-14) verified trusted test-package installation, CPU transcription, playback, search after reindexing, populated ZIP64 export and clean removal. Repeat on the final identity and retain the outstanding network, GPU and WACK checks.

## 5. Store listings

The following is **planned wording**, subject to exact-artifact and listing-preview verification. Verify length limits, screenshots, supported formats and all disclosures before use.

**Short description**

Record or import audio and video, and transcribe it locally. Optional NVIDIA GPU acceleration requires compatible NVIDIA software.

**Long description**

Record microphone or desktop audio, or import a file, and transcribe it on your Windows 10 or 11 x64 PC. AvaNevis imports WAV, MP3, Opus and M4A audio, and the first audio track of MP4, MOV, M4V, MKV, WebM and AVI videos. Choose the languages you record in, and AvaNevis picks the model for each one. Parakeet v3 and TinyASR transcribe on the CPU, in 69 languages together. Parakeet v3 also detects the language by itself, across 25 European languages. Optional GPU features require a compatible NVIDIA GPU and driver. Speakrs uses the driver directly. Summaries & Chat requires a matching CUDA 13 Toolkit. Parakeet GPU also requires cuDNN 9 for CUDA 13. Check per-feature readiness in Settings.

Transcription requires an initial model download and enough available storage and memory.

Keep recordings and transcripts together in Library, search them, and copy or save transcripts. A recording you delete stays in Recently Deleted for 30 days, where you can restore it or delete it permanently. Optional speaker identification, summaries and Chat add more ways to work with recordings. AI models are downloaded when set up; processing takes place on your device.

Uninstalling AvaNevis deletes your recordings and transcripts. To keep them, export them first in Settings > Storage & Data.

**Other listing fields:** Supply verified screenshots from the exact package, language, product features, release notes and contact links. Do not use screenshots or feature claims from another distribution without checking Store parity.

## 6. Submission options

Preview the listing with the verified package attached. Choose the publishing hold and notification recipients for the release. Declare the restricted `runFullTrust` capability for the desktop app and describe the bundled recording, media conversion, and local AI subprocesses it supports. Use the final manifest to verify all capability disclosures, including microphone access. [Microsoft submission options](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/manage-submission-options)

## Candidate notes for certification — verify before use

The Store package is designed to bundle its executable runtimes. Certification notes should describe the observed network and file activity on the final package, including the model file types and what starts each download. Disclose the user-installed NVIDIA driver and, where required by the feature, CUDA Toolkit and cuDNN 9. Check the code-loading and external dependency disclosures against Microsoft's policies. [Microsoft Store Policies 10.2.2 and 10.2.4](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies)

Startup downloads no model files until the user agrees. First-launch setup (`v0.5.6`) asks for the languages, then offers the model downloads with their sizes shown, and **Set up later** downloads nothing. The same downloads are in **Settings → Transcription**. Verify that setup downloads only model data and that all executable runtimes it uses are bundled in the exact `v0.5.1` MSIX.

**Candidate reviewer walkthrough (confirm each screen on the exact package):**

1. On a clean Windows 10/11 x64 machine or VM with no NVIDIA GPU, install and launch the submitted MSIX. Have internet access, adequate storage, and a short, clear speech audio file available.
2. Confirm first-launch setup opens without a model download. Choose English, check the sizes shown on the next step, start the download and wait for it to finish. Continue through the remaining steps without setting up add-ons, then select **Finish**. In a separate fresh profile, select **Set up later** and confirm no download starts, then open **Settings → Transcription**, select **Download** for a language and dismiss the question. Record the prompts, size and timing.
3. Open **Import audio or video…** in the navigation rail, or **Import** in Library, and select the sample file. Leave the language at **Auto-detect**. Leave the optional recording tag unset.
4. Select **Import and transcribe**. Wait for processing, then select **Open recording** and open **Transcript**. Confirm recognizable sample speech appears and the imported audio plays. Confirm the original file is unchanged. To remove the sample, delete it in Library, then choose **Delete now** in **Recently Deleted**.
5. Confirm CPU execution and that no GPU setup is needed; record the actual screens and results. If this flow fails or differs, fix the package or update these instructions before providing them to reviewers.

## Evidence still required

- Run the [MS-8 clean-VM audit](RUNBOOK.md#task-ms-8-pre-submission-clean-vm-audit--post-launch-store-badge) on the precise release MSIX: install, import/record, CPU transcription, optional GPU paths, model setup, network/filesystem activity, manifest, uninstall and privacy preview. Include a GPU machine with the applicable driver, Toolkit and cuDNN combinations. (Local `--test-identity` MSIX packaging and RTX 4070 driver `621.47` + CUDA `13.5` Store runtime checks are recorded in [V0_5_QUALIFICATION.md](../development/V0_5_QUALIFICATION.md); these earlier checks do not qualify the final MSIX. The clean CPU-only VM and final CUDA 13 plus cuDNN 9 checks remain open.)
- On a disposable Windows system with a made-up library, check what happens to the recordings:
  1. **Repair** in Windows Settings keeps them, and also restores a package file that was removed or changed. Microsoft documents that Repair keeps the data, and does not say which files it restores.
  2. An update through the Store keeps them.
  3. **Uninstall** removes them, as the listing and the app say.
- Verify first-run model availability, prompts and file types; no-code-download and no-GitHub-updater assertions; app behavior with no GPU; and each backend's actual compatibility. The GPU distinctions above follow the intended MS-5 design and require artifact verification, not a claim that every system will work.
- Run applicable Windows certification checks, including WACK if required, and resolve findings. A passing local check does not mean Microsoft has certified or accepted the submission.
