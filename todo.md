# AvaNevis roadmap and status

**v0.3.2** is the first public release. See its [release notes](docs/releases/v0.3.2.md) and the [releases page](https://github.com/AmirArshad/ava-nevis/releases). Internal 3.x builds precede this public version. Installation from them is manual. The [pre-public launch archive](docs/completed/todo-archives/pre-public-launch.md) preserves earlier status and evidence, including historical version numbers.

## Open qualification and maintenance

The historical [v3.2 qualification record](docs/development/V3_2_QUALIFICATION.md) describes what was tested and the limits accepted at that time. Revalidate on the exact public artifacts and hardware before making broader support claims.

- [ ] Complete Windows physical-device recording and end-to-end add-on setup, repair, and lifecycle acceptance. Qualify Windows 10 and a disposable-runner installer.
- [ ] Complete remaining macOS 15, permission-variant, Keychain migration, Pyannote, and representative-speech checks.
- [ ] Complete Linux live AppImage update, interactive citation playback, and representative-speech acceptance. Maintain the supported and experimental desktop distinctions in the [Linux guide](docs/guides/LINUX_EXPERIMENTAL.md).
- [ ] Qualify Speakrs multi-speaker separation with representative speech on each supported platform.
- [ ] Complete Windows and Linux Inkling qualification, Windows CUDA checks for peer models, and platform-specific summary-language qualification before expanding model claims.
- [ ] Reassess held Electron, FFmpeg, ONNX Runtime, Speakrs, and local model runtime updates with native compatibility and security evidence.
- [ ] Qualify Windows Authenticode and macOS Developer ID signing and notarization when signing accounts are available.

## Deferred work

- [ ] Revisit AUR package ownership and publishing automation. See the [AUR guide](docs/guides/AUR_PACKAGE_GUIDE.md).
- [ ] Review the recording-preflight trusted-renderer-sender observation as a separate security task.
- [ ] Consider the [Python modernization plan](docs/superpowers/plans/2026-10-09-python-modernization.md) as a separately reviewed change.

See the [documentation index](docs/README.md) for user guides, development contracts, and historical records.
