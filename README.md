# AvaNevis

AvaNevis records microphone and desktop audio, imports audio files, and transcribes them on your device. Search recordings locally, export transcripts, and optionally add speaker labels, summaries, and Chat.

![AvaNevis History with a sample recording and transcript](docs/assets/history-screen.png)

*History shown with sample recordings and a synthetic transcript.*

## Install

The first public release is **v0.3.2**. Download installers when available from [GitHub Releases](https://github.com/AmirArshad/ava-nevis/releases). See the [release notes](docs/releases/v0.3.2.md) for details and known limits.

- **Windows 10/11 x64** — Run the `AvaNevis-Setup-<version>.exe` installer. Installers may be unsigned when signing credentials are not configured, and Windows SmartScreen may warn.
- **macOS 15 or later, Apple Silicon** — Open the DMG and drag AvaNevis into Applications. Without signing credentials, the app is ad-hoc signed and not notarized. macOS may require **Open Anyway** in Privacy & Security. See the [macOS installation guide](docs/guides/MACOS_INSTALLATION.md).
- **Linux x86_64 Core Beta** — Omarchy 4 and CachyOS on Hyprland/Wayland with PipeWire are the supported tier. Use the pacman package or AppImage. Other Linux desktops and distributions are experimental. See the [Linux guide](docs/guides/LINUX_EXPERIMENTAL.md) for the matrix and limitations.

The installers bundle the required runtime. A system Python installation is not needed. Windows and Linux AppImage offer in-app updates. Ad-hoc macOS builds open the DMG download, and Linux package installs provide upgrade commands.

## First recording

![AvaNevis recording screen](docs/assets/record-screen.png)

1. Open AvaNevis and grant microphone or desktop-audio permissions when requested.
2. Choose the audio sources on the Record tab, start recording, and stop when finished. You can also choose **Import audio** from History or the navigation rail.
3. Transcribe locally. First-Time Setup downloads and caches the default Whisper model. Choosing other models may require additional downloads. Search, review, and export the resulting transcript from History.

Optional speaker identification and **Summaries & Chat** are installed explicitly in Settings. They require compatible hardware and additional model downloads. On Linux, Speakrs and Summaries & Chat require a managed CUDA runtime. They do not fall back to CPU or cloud processing. Pyannote speaker identification is available on Windows and macOS and requires your own Hugging Face token.

## Privacy and storage

Recording, transcription, speaker identification, summaries, and Chat run locally. AvaNevis has no telemetry or background audio uploads. First-Time Setup downloads the default transcription model. Optional add-ons and their models are downloaded when you start setup. Update checks also use the network. Recordings, metadata, transcripts, and AI sidecars are stored in the app's user-data directory. See [recording history and storage](docs/guides/MEETING_TRANSCRIPTION.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## Migrating from internal 3.x builds

v0.3.2 starts a new public release sequence and will not be offered as a newer automatic update from internal 3.x builds. Back up recordings and app data before attempting a manual install. Downgrade and migration from internal 3.x builds have not yet been qualified. Keep the backup until you have verified the result. See the [recording history and storage guide](docs/guides/MEETING_TRANSCRIPTION.md).

## Develop and contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and checks, the [documentation index](docs/README.md) for guides and contracts, and [todo.md](todo.md) for open work. AvaNevis is distributed under the [MIT license](LICENSE.txt).
