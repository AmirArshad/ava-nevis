# Transcription guide

AvaNevis records microphone audio, desktop audio or both. When using both sources it aligns and mixes the tracks after recording stops. You can also import WAV, MP3 or Opus audio. AvaNevis transcribes the saved audio locally and keeps it with the timestamped transcript in History.

## Set up Parakeet v3

> First-launch setup and **Record audio only** are new in v0.5.1, which is not released yet. In v0.5.0, set up Parakeet in **Settings → Transcription**.

1. Select **Set up Parakeet** in first-launch setup, or open **Settings → Transcription → Download model** and review the download before confirming. Windows and Linux Direct packages include the CPU `int8` runtime. Apple Silicon Direct packages include the MLX/Metal runtime.
2. On Windows and Linux you can also set up the NVIDIA GPU adapter under **Run Parakeet on**. See [GPU setup](SETUP_GPU.md) for requirements and repair.
3. Record or import audio. Open History to play the audio, search the transcript or export text and subtitles.

You can record before Parakeet is ready by choosing **Record audio only**. The recording is saved without a transcript. Open it in History and select **Transcribe** after setup finishes.

## Spoken language

Parakeet v3 automatically detects spoken language across Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Russian, Slovak, Slovenian, Spanish, Swedish and Ukrainian. The picker defaults to **Auto-detect**. A manually selected language labels the recording. It does not steer recognition.

Changing Settings does not rewrite a saved recording request. Existing transcripts in languages outside this list remain readable, searchable and exportable. Retry is unavailable when a recording's saved language is unsupported.

## Improve the recording

Keep speech audible, avoid clipping, and check that the selected microphone and desktop sources contain the audio you need. Turn-taking helps when several people share a microphone. Use **Activity** to follow transcription after saving. You can start another recording while transcription is queued or running.

Speaker identification and Summaries & Chat have separate setup in **Settings → AI Add-ons**. Transcription, speaker identification, summaries and Chat inference share the local compute queue.

## Related guides

- [Recording history and transcript storage](MEETING_TRANSCRIPTION.md)
- [GPU setup](SETUP_GPU.md)
- [Troubleshooting](TROUBLESHOOTING.md)
