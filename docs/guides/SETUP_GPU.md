# GPU setup

TinyASR runs on the processor on every computer and needs nothing from this page. Parakeet v3 uses CPU `int8` by default on Windows x64 and Linux x86_64, and MLX/Metal on supported Apple Silicon Macs. Download the model in first-launch setup or **Settings → Transcription** before using transcription. Speaker identification and Summaries & Chat each have their own hardware check and setup under **Settings → AI Add-ons**.

> First-launch setup and the CUDA 13 upgrade card require v0.5.1 or later. In v0.5.0, use **Settings → Transcription** and **Repair** on each feature.

## Windows and Linux NVIDIA requirements

| Feature | Direct download | Microsoft Store |
|---|---|---|
| Parakeet GPU | Turing or newer and a CUDA 13-capable NVIDIA driver. Set up the pinned CUDA 13 runtime and model in **Settings → Transcription**. | Compatible GPU and driver, system CUDA 13 Toolkit and cuDNN 9 for CUDA 13. The package supplies the Python runtime and the app downloads model and VAD weights with consent. |
| Qwen3-ASR on the NVIDIA card | Turing or newer and a CUDA 13-capable NVIDIA driver. App setup downloads its own runtime and the model. Without such a card it can run on the processor. | Not available. |
| Speakrs speaker identification | Compatible NVIDIA GPU and driver. Speakrs uses the driver directly with its downloaded model pack. | Same driver-only path. |
| Summaries & Chat | Turing or newer and a CUDA 13-capable NVIDIA driver. App setup downloads the pinned `llama.cpp` CUDA 13.5 runtime and model. | Compatible GPU and driver, plus a system CUDA 13 Toolkit matching the bundled `llama.cpp` CUDA 13.5 runtime. App setup downloads model weights. |

On Linux, Speakrs requires Turing or newer and driver **525.60.13** or newer. The Linux CUDA 13 gate checks for Turing or newer and driver **580.65.06** or newer. Windows checks driver **580.00** or newer for CUDA 13 and **527.41** or newer for Speakrs. Use the per-feature status in **Settings → GPU Acceleration** to see what your system currently supports.

For Windows Store builds, install missing components from the NVIDIA links in Settings and select **Re-check graphics software (CUDA)**. Core recording and Parakeet CPU transcription remain available on a CPU-only host. See the [store parity matrix](../store/DISTRIBUTION_PARITY_MATRIX.md) for the remaining Store qualification checks.

## Upgrade from CUDA 12

If an older install still uses CUDA 12, **Settings → AI Add-ons** shows **Upgrade from CUDA 12 to CUDA 13** on Windows and Linux. It lists what will be removed and downloaded before you start. **Cancel after current step** stops the upgrade safely, and **Retry upgrade to CUDA 13** continues it later. Models that are not upgraded yet keep their files, but from v0.5.3 they start no summary or Chat answer until they are repaired. You can also use **Repair** on each feature, then **Uninstall GPU libraries** in **Settings → GPU Acceleration** to remove a leftover CUDA 12 runtime on Linux. Microsoft Store builds show guidance only, because CUDA is installed separately.

## Repair or switch adapters

After updating from v0.5.0 to v0.5.1, Parakeet needs **Repair** once on Windows and Linux, on CPU or GPU, because the model changed. The CPU download is about 670 MB. The GPU download also replaces the runtime and is about 3.9 GB on Windows or 4.1 GB on Linux. If you use both, repair each one separately. Until then you can choose **Record audio only** and transcribe later. Apple Silicon needs nothing, and existing transcripts are kept. Summaries & Chat needs **Repair** too, to move to the newer `llama.cpp` runtime.

After updating a direct version to v0.5.5, Parakeet on an NVIDIA card, Qwen3-ASR, and Summaries & Chat each need **Repair** once if you had set them up, because their runtimes are newer. Your models, recordings, transcripts and summaries are kept. Parakeet on the CPU or on Apple Silicon needs nothing, because its runtime comes with the app. The Microsoft Store version brings all its runtimes with the app.

Updating from v0.5.5 to v0.5.6 needs no Repair. From v0.5.6 the window **Update your models** opens after an update when a part needs a Repair, and one button repairs all of them.

In **Settings → Transcription**, use **Repair** if the installed Parakeet setup is damaged, or **Remove** to reclaim its downloaded files. If a GPU job fails, open the recording on the Record page or in Library to check the error. An explicit GPU request fails closed. To use CPU on Windows or Linux, select the CPU adapter for new work and use its model setup if prompted.

On Apple Silicon, Parakeet and Qwen3-ASR use Metal, Speakrs uses CoreML, and Summaries & Chat uses the Metal build of `llama.cpp`. Get each model through the feature's setup.

[Linux support tiers](LINUX_EXPERIMENTAL.md) · [Transcription guide](TRANSCRIPTION_GUIDE.md) · [Troubleshooting](TROUBLESHOOTING.md)
