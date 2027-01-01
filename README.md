<h1><img src="build/icons/128x128.png" alt="AvaNevis logo" width="34" height="34" align="absmiddle" /> AvaNevis</h1>

AvaNevis is a free, open-source audio recorder and transcription app for Windows, macOS, and Linux (Core Beta). Record meetings and interviews from your microphone and computer audio, or import an existing audio or video file. Transcription runs on your device, with no account or audio uploads required.

**[Visit the AvaNevis website](https://avanevis.com/)** · [Download the latest release on GitHub](https://github.com/AmirArshad/ava-nevis/releases/latest)

![AvaNevis Library with a sample recording and transcript](docs/assets/history-screen.png)

*Library shown with sample recordings and a synthetic transcript.*

## Why AvaNevis exists

A transcript should be easy to make and useful long after the call ends. AvaNevis brings recording, transcription, and playback into one app, while keeping the audio and transcript on your computer. It can capture both sides of a call through your microphone and desktop audio, then take you back to the exact moment something was said.

- **Meetings and calls** — Capture the discussion and jump back to a decision or action item later.
- **Interviews and lectures** — Search for a quote or explanation and hear it in context.
- **Podcasts, voice notes, and videos** — Import WAV, MP3, Opus, or M4A audio, or extract the audio track from MP4, MOV, M4V, MKV, WebM, or AVI videos, and export a transcript or timed subtitles.

## What you can do

- **Record long sessions** — Audio is written to disk as you record. Interrupted sessions can be recovered after relaunch.
- **Transcribe on your device in 70 languages** — Choose the languages you record in, and AvaNevis picks the model for each one: **Parakeet v3** for English and 15 other European languages, **TinyASR** for Persian, Arabic, Hindi, Japanese, Korean, Turkish and many more, and **Qwen3-ASR** for Chinese, Cantonese and Filipino. You can choose another model for each language. Text that runs from right to left is shown that way.
- **Transcribe a recording again** — Make a new transcript in another language or with another model. The old one stays until the new one is ready.
- **Find the moment you need** — Tag recordings, search transcripts without an AI add-on, and click a timestamp to jump to the audio.
- **Export in open formats** — Save transcripts as Markdown, plain text, or JSON, or export SRT and VTT subtitles.
- **Add local AI when you want it** — Identify and rename speakers, generate summaries in the language of the recording or one you choose, and ask Chat questions about recordings with verified citations that link back to the transcript.

## Install

Choose an installer on the [AvaNevis download page](https://avanevis.com/#download). The latest release is **v0.5.6** (see its [release notes](docs/releases/v0.5.6.md)); previous public releases include **v0.5.5** ([release notes](docs/releases/v0.5.5.md)), **v0.5.4** ([release notes](docs/releases/v0.5.4.md)), **v0.5.3** ([release notes](docs/releases/v0.5.3.md)), **v0.5.2** ([release notes](docs/releases/v0.5.2.md)), **v0.5.1** ([release notes](docs/releases/v0.5.1.md)), **v0.5.0** ([release notes](docs/releases/v0.5.0.md)), **v0.4.1** ([release notes](docs/releases/v0.4.1.md)), **v0.4.0** ([release notes](docs/releases/v0.4.0.md)), and **v0.3.2** ([release notes](docs/releases/v0.3.2.md)).

- **Windows 10/11 x64** — Run the `AvaNevis-Setup-<version>.exe` installer. Installers may be unsigned when signing credentials are not configured, and Windows SmartScreen may warn.
- **macOS 15 or later, Apple Silicon** — Open the DMG and drag AvaNevis into Applications. Official releases (`v0.5.0+`) are Developer ID signed and Apple notarized. Local builds without signing credentials are ad-hoc signed and may require **Open Anyway** in Privacy & Security. See the [macOS installation guide](docs/guides/MACOS_INSTALLATION.md).
- **Linux x86_64 Core Beta** — Omarchy 4 and CachyOS on Hyprland/Wayland with PipeWire are the supported tier. Use the pacman package or AppImage. The `.deb` package is experimental, as are other Linux desktops and distributions. See the [Linux guide](docs/guides/LINUX_EXPERIMENTAL.md) for the matrix and limitations.

The installers bundle the required runtime. A system Python installation is not needed. Windows, signed macOS releases (`v0.5.0+`), and Linux AppImage offer in-app updates. Ad-hoc macOS builds open the DMG download, and Linux package installs provide upgrade commands.

The direct Windows, macOS and Linux versions keep your recordings when you uninstall them. The Microsoft Store version does not: Windows deletes them with the app, so [export them first](docs/guides/TROUBLESHOOTING.md#repair-or-uninstall-the-microsoft-store-version).

## First recording

![AvaNevis recording screen](docs/assets/record-screen.png)

1. Open AvaNevis and grant microphone or desktop-audio permissions when requested. First-launch setup asks which languages you record in, shows what it will download and how large it is, and lets you check your microphone and add optional features. You can put it off and run it again from **Settings → About**.
2. Choose the audio sources on the Record tab, start recording, and stop when finished. You can also choose **Import audio or video** from Library or the navigation rail.
3. Transcribe locally. Manage your languages and their models in **Settings → Transcription** (you can also record audio only and transcribe it later). Parakeet v3 uses the bundled CPU runtime on Windows and Linux with optional NVIDIA GPU setup, and Metal on Apple Silicon. TinyASR runs on the processor everywhere. Qwen3-ASR runs on the processor, NVIDIA CUDA 13 or Apple Silicon Metal; the Microsoft Store version does not have it. Search, review, and export the resulting transcript from Library.

Optional speaker identification (Speakrs) and **Summaries & Chat** are installed only when you start their setup. They require compatible hardware and additional model downloads. Speakrs runs locally without a token on Windows (CUDA), macOS (Apple Silicon CoreML), and Linux (CUDA on the NVIDIA driver; no CUDA runtime install). On Linux, Speakrs and Summaries & Chat each check for a compatible NVIDIA GPU and driver. See the [GPU setup guide](docs/guides/SETUP_GPU.md) for the feature requirements.

## Privacy and storage

Recording, transcription, speaker identification, summaries, and Chat run locally. AvaNevis has no accounts, audio uploads, or telemetry. The app uses the network to download models and optional add-ons when you start their setup, and to check GitHub Releases for updates (shortly after launch and every six hours; Store builds leave updates to the store). You can turn the automatic check off in **Settings → Updates** and check by hand instead. An update is downloaded only when you ask for it or have turned on automatic update downloads. Electron spellcheck and its dictionary downloads are disabled on all platforms. The **Support AvaNevis** footer link opens GitHub Sponsors only when clicked. It is shown in Direct and Flathub builds and hidden in Microsoft Store and Mac App Store builds. Recordings, metadata, transcripts, and AI sidecars are stored in the app's user-data directory. See the [privacy policy](https://avanevis.com/privacy.html), [recording library and storage](docs/guides/MEETING_TRANSCRIPTION.md), and [third-party notices](THIRD_PARTY_NOTICES.md).

## Migrating from internal 3.x builds

v0.3.2 starts a new public release sequence and will not be offered as a newer automatic update from internal 3.x builds. Back up recordings and app data before attempting a manual install. Downgrade and migration from internal 3.x builds have not yet been qualified. Keep the backup until you have verified the result. See the [recording library and storage guide](docs/guides/MEETING_TRANSCRIPTION.md).

## Develop and contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and checks, the [documentation index](docs/README.md) for guides and contracts, and [todo.md](todo.md) for open work. AvaNevis is distributed under the [MIT license](LICENSE.txt).

The name AvaNevis, the app icon and the star mark are not part of that license. You may use, change and publish the code, but an app that you publish needs a name and an icon of its own, and must not look as if it came from this project.

## Support

Email [support@avanevis.com](mailto:support@avanevis.com) for support. For a security or privacy problem, see [SECURITY.md](SECURITY.md).
