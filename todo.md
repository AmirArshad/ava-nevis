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
- [x] Qualify base ONNX Runtime 1.32.0 against 1.31.1 on Windows. A disposable hosted Windows runner recorded 20 ETW events with both opt-outs absent and zero using the app's pre-import guard. The real Silero VAD matched speech probabilities and boundaries and returned no speech for silence. Windows and Linux base requirements now pin 1.32.0. [Hosted candidate qualification](https://github.com/AmirArshad/ava-nevis/actions/runs/46678917368/job/142754722880)
- [x] Qualify Windows x64 Python 3.13.18/cp313 on RTX 4070 with NVIDIA driver 621.40 (2026-12-01).
  - Prior packaged evidence on RTX 4070 covers CPU and CUDA Whisper, Pyannote CUDA validation, and Parakeet CUDA transcription. A microphone-plus-Realtek-loopback recording captured and transcribed the speech fixture. Microphone speech quality still needs a separate check.
  - Parakeet rejected a real cp311 extension inserted into its cp313 runtime. Repair returned to Ready and preserved the recording hash. A full historical Parakeet installation upgrade remains untested.
  - Pyannote detected a reconstructed Windows cp311 dependency tree with 290 native extensions and reinstalled the cp313 dependencies through Enable. It reused the saved token and passed separate CUDA and runtime checks. The tree used the pinned dependency set under Python 3.11.9. The rebuilt package completed guided transcription with Pyannote on CUDA and Whisper small on CUDA/float16. It assigned one speaker to the 14-second two-voice fixture. The fixture and all four prior recording audio hashes stayed unchanged. Speaker separation remains unqualified.
  - Historical Windows GPU setup ran from the pre-migration source on the pinned Python 3.11.18 in a disposable interpreter and reached CUDA Ready on the RTX 4070. With that CUDA on PATH, the packaged app stayed on CPU/int8 until explicit managed setup, then ran the fixture on CUDA/float16. A separate test inserted a real cp311 extension into the managed DLL directory. Transcription failed closed and repair restored CUDA/float16. A staged repair with the GPU hidden failed and preserved the active generation. Managed uninstall restored CPU/int8. The saved fixture audio and all fingerprinted NVIDIA package files (38 shared user-site and 45 historical environment files) stayed unchanged.
  - These tests cover a real historical CUDA dependency setup, a reconstructed full cp311 Pyannote dependency tree, and separately injected native extensions. An end-to-end upgrade of the complete historical NSIS application remains untested.
  - Local checks passed on the integrated inputs. `npm run legal:sbom`, `npm run test:all` (1,426 JS and 1,023 Python passed, five skips each), the separate Python 3.13.18 suite, and the unsigned Windows x64 build all exited successfully. The packaged interpreter imported ONNX Runtime 1.32.0 and faster-whisper 1.2.1 with the user site disabled. The hosted Ubuntu runner also passed CPU VAD parity and the network syscall check.
  - A disposable GitHub-hosted Windows runner built the unsigned x64 NSIS installer from implementation commit `dfa663086d47bf3545f21f5dbcacffc5d32076f1`, matched installed resources to the unpacked build, imported Python 3.13.18 and ONNX Runtime 1.32.0, and verified uninstall. The runner reported Authenticode `NotSigned`. [Final hosted installer verification](https://github.com/AmirArshad/ava-nevis/actions/runs/46681565959/job/142764080250)
- [ ] Qualify Windows Authenticode and macOS Developer ID signing and notarization when signing accounts are available.

## Deferred work

- [ ] Revisit AUR package ownership and publishing automation. See the [AUR guide](docs/guides/AUR_PACKAGE_GUIDE.md).
- [ ] Review the recording-preflight trusted-renderer-sender observation as a separate security task.
- [ ] Consider the [Python modernization plan](docs/superpowers/plans/2026-10-09-python-modernization.md) as a separately reviewed change.

See the [documentation index](docs/README.md) for user guides, development contracts, and historical records.
