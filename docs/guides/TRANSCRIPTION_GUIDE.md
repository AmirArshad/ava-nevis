# Transcription guide

AvaNevis records microphone audio, desktop audio or both. When using both sources it aligns and mixes the tracks after recording stops. You can also import WAV, MP3, Opus, or M4A audio, or extract the first audio track from MP4, MOV, M4V, MKV, WebM, or AVI video files (your video stays where it is, unchanged). AvaNevis transcribes the saved audio locally and keeps it with the timestamped transcript in Library.

## Choose your languages

1. First-launch setup asks which languages you record in. The first one is your usual language.
2. It then shows which models it will download, why, and how large they are. One button downloads all of them. You can go on with the set-up meanwhile.
3. Record or import audio or video. Open Library to play the audio, search the transcript or export text and subtitles.

Change your languages later in **Settings → Transcription**. Each language has its model. Open a language to use another model, to repair it or to remove it.

| Model | First choice for | Runs on |
|---|---|---|
| **Parakeet v3** | English, Croatian, Danish, Dutch, French, German, Hungarian, Italian, Maltese, Polish, Portuguese, Romanian, Russian, Spanish, Swedish, Ukrainian | Processor, or an NVIDIA card (Windows, Linux); Apple Silicon |
| **TinyASR** | All other languages, such as Persian, Arabic, Hindi, Japanese, Korean and Turkish | Processor, on every computer |
| **Qwen3-ASR** | Chinese, Cantonese, Filipino | Processor, NVIDIA card, Apple Silicon. Not in the Microsoft Store version |

On Windows and Linux you can also set up the NVIDIA version of Parakeet v3, in the details of a language that uses it. See [GPU setup](SETUP_GPU.md) for requirements and repair.

You can record before a model is ready by choosing **Record audio only**. The recording is saved without a transcript. Open it in Library and select **Transcribe** after the set-up has finished.

## Spoken language

**Auto-detect** is used when Parakeet v3 takes all your languages. Otherwise a recording starts in your usual language, and you can change it on Record until you select **Stop**. Choose the language that is really spoken: TinyASR and Qwen3-ASR write in the language they are told.

After a transcription the line "This may not be …" can appear above the transcript. The app then heard another language than the one you chose. It does not notice every mistake.

## Transcribe a recording again

Open the recording and select **Retranscribe**. Choose the language and, if you like, another model. The old transcript stays until the new one is ready. The app asks first when speaker names or edited text would be lost.

When only a part of a damaged recording can be read, the app keeps the transcript you have. **Transcribe it anyway** uses the part that is left.

## After an update

**Update your models** opens once after an update when there is something for you: a better model for one of your languages, a part that needs a Repair, the small language check (5.8 MB) when it is missing, or an old model that nothing uses any more. Untick what you do not want. Nothing is downloaded or removed before you press the button.

## Improve the recording

Keep speech audible, avoid clipping, and check that the selected microphone and desktop sources contain the audio you need. Turn-taking helps when several people share a microphone. Use **Recent recordings** on Home (the **Record** page) to follow transcription after saving. You can start another recording while transcription is queued or running.

Speaker names need a Mac or a supported NVIDIA card. A transcript made with Qwen3-ASR has none. In Japanese, Korean, Chinese, Cantonese, Thai, Lao and Burmese they are less exact with TinyASR.

Speaker identification and Summaries & Chat have separate setup in **Settings → AI Add-ons**. Transcription, speaker identification, summaries and Chat inference share the local compute queue.

## Related guides

- [Recording library and transcript storage](MEETING_TRANSCRIPTION.md)
- [GPU setup](SETUP_GPU.md)
- [Troubleshooting](TROUBLESHOOTING.md)
