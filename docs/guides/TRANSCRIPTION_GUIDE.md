# Transcription guide

AvaNevis records microphone audio, desktop audio or both. When using both sources it aligns and mixes the tracks after recording stops. You can also import WAV, MP3, Opus, or M4A audio, or extract the first audio track from MP4, MOV, M4V, MKV, WebM, or AVI video files (your video stays where it is, unchanged). AvaNevis transcribes the saved audio locally and keeps it with the timestamped transcript in History.

## Set up Parakeet v3

> First-launch setup and **Record audio only** require v0.5.1 or later. In v0.5.0, set up Parakeet in **Settings → Transcription**.

1. Select **Set up Parakeet v3** in first-launch setup, or open **Settings → Transcription → Download model** and review the download before confirming. Windows and Linux Direct packages include the CPU `int8` runtime. Apple Silicon Direct packages include the MLX/Metal runtime.
2. On Windows and Linux you can also set up the NVIDIA GPU adapter under **Run Parakeet on**. See [GPU setup](SETUP_GPU.md) for requirements and repair.
3. Record or import audio or video. Open History to play the audio, search the transcript or export text and subtitles.

From v0.5.4, first-launch setup first asks which languages you record in and recommends Parakeet v3, Qwen3-ASR or both. You can change them later under **Your languages** in Settings.

You can record before a transcription model is ready by choosing **Record audio only**. The recording is saved without a transcript. Open it in History and select **Transcribe** after setup finishes. From v0.5.4, **Transcribe** and **Retry transcription** use the engine chosen in **Settings → Transcription** when it is ready and can take the recording's language, and say which engine will run.

## Spoken language

Parakeet v3 automatically detects spoken language across Bulgarian, Croatian, Czech, Danish, Dutch, English, Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian, Lithuanian, Maltese, Polish, Portuguese, Romanian, Russian, Slovak, Slovenian, Spanish, Swedish and Ukrainian. The picker defaults to **Auto-detect**. A manually selected language labels the recording. It does not steer recognition.

Changing Settings does not rewrite a saved recording request. Existing transcripts in languages outside this list remain readable, searchable and exportable. **Retry transcription** is unavailable when no engine that is set up can transcribe the recording's language.

A finished recording cannot be transcribed a second time. To get a new transcript, import its audio file as a new recording; see [Troubleshooting](TROUBLESHOOTING.md#transcript-is-garbled-or-empty-parakeet-v3-on-the-processor).

## Improve the recording

Keep speech audible, avoid clipping, and check that the selected microphone and desktop sources contain the audio you need. Turn-taking helps when several people share a microphone. Use **Recent recordings** on Home to follow transcription after saving. You can start another recording while transcription is queued or running.

Speaker identification and Summaries & Chat have separate setup in **Settings → AI Add-ons**. Transcription, speaker identification, summaries and Chat inference share the local compute queue.

## Related guides

- [Recording history and transcript storage](MEETING_TRANSCRIPTION.md)
- [GPU setup](SETUP_GPU.md)
- [Troubleshooting](TROUBLESHOOTING.md)
