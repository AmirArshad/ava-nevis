# Speech model hosting

AvaNevis keeps its own unmodified copies of the speech models it downloads, under the [`avanevis`](https://huggingface.co/avanevis) organisation on Hugging Face. Setup keeps working if an original author moves or deletes files, as happened to the Parakeet ONNX model in December 2026.

| Our copy | Original | Used for |
|---|---|---|
| [`avanevis/parakeet-tdt-0.6b-v3-onnx`](https://huggingface.co/avanevis/parakeet-tdt-0.6b-v3-onnx) | `istupakov/parakeet-tdt-0.6b-v3-onnx` | Parakeet on Windows and Linux (CPU `int8`, GPU `fp32`) |
| [`avanevis/parakeet-tdt-0.6b-v3-mlx`](https://huggingface.co/avanevis/parakeet-tdt-0.6b-v3-mlx) | `mlx-community/parakeet-tdt-0.6b-v3` | Parakeet on macOS |
| [`avanevis/silero-vad-onnx`](https://huggingface.co/avanevis/silero-vad-onnx) | `istupakov/silero-vad-onnx` | Speech detection on Windows and Linux |
| [`avanevis/speakrs-models`](https://huggingface.co/avanevis/speakrs-models) | `avencera/speakrs-models` | Speaker Identification |
| [`avanevis/qwen3-asr-0.6b-gguf`](https://huggingface.co/avanevis/qwen3-asr-0.6b-gguf) | `cstr/qwen3-asr-0.6b-GGUF` | Qwen3-ASR 0.6B (`Q8_0` GGUF, `avanevis-r2`) on Windows, macOS, and Linux |
| [`avanevis/qwen3-asr-1.7b-gguf`](https://huggingface.co/avanevis/qwen3-asr-1.7b-gguf) | `cstr/qwen3-asr-1.7b-GGUF` | Qwen3-ASR 1.7B (`Q4_K` GGUF) on Windows, macOS, and Linux |
| [`avanevis/tinyasr`](https://huggingface.co/avanevis/tinyasr) | `TelegramMessenger/TinyASR` | TinyASR on Windows, macOS and Linux: 38 speech models, the speech detector and the language detector, as gzip like the original (`avanevis-r1`) |
| [`avanevis/parakeet-tdt-0.6b-v3-coreml`](https://huggingface.co/avanevis/parakeet-tdt-0.6b-v3-coreml) | `FluidInference/parakeet-tdt-0.6b-v3-coreml` | Parakeet, used by the iPhone and iPad app (Core ML, `int8-v2`, `avanevis-r1`). The desktop app does not download it |

Four more copies belong to the iPhone and iPad app only, published on `2026-12-30`: [`nemotron-3-diarization-coreml`](https://huggingface.co/avanevis/nemotron-3-diarization-coreml), [`speaker-diarization-coreml`](https://huggingface.co/avanevis/speaker-diarization-coreml), [`gemma-4-e4b-it-gguf`](https://huggingface.co/avanevis/gemma-4-e4b-it-gguf) and [`ternary-bonsai-2-9b-gguf`](https://huggingface.co/avanevis/ternary-bonsai-2-9b-gguf).

The Summaries & Chat models of the desktop app, `llama.cpp` builds and Python wheels are not copied. The weekly check below still covers them.

## The copy for the iPhone and iPad app

The Core ML copy belongs to the mobile app, whose lock file holds its pins. It is listed here because the weekly check runs in this repository.

- It holds the 20 files the mobile app installs (632,169,729 bytes, CC BY 4.0), unmodified and under the same paths as the original. The older `int8` encoder is not on it.
- It is not in `model-mirrors.json`, which ships in the desktop app, and `publish-model-mirror.py` does not publish it. It was published by hand: the 12 large files were copied on Hugging Face from the original repository to ours, the 8 small ones were uploaded, and every size and SHA-256 was then compared with the mobile lock file. If this copy fails, publish the same bytes again the same way.
- The weekly check reads its files from `scripts/model-mirrors/parakeet-tdt-0.6b-v3-coreml.files.json`: both repositories, both commits, and each path with its size and SHA-256.
- A new version of that copy changes this list too. Publish it by the rules below, update the mobile lock file, then the list and what `tests/js/check-pinned-downloads.test.js` pins about it (the total, the number of files, the encoder's folder). Nothing notices a list that is left behind: the check would keep asking for the old commit.

The four other copies of that app follow the same rules. Each has its own list, `scripts/model-mirrors/<name>.files.json`; the check reads every file with that ending.

## How the app uses them

- `build/shared/model-mirrors.json` maps each original repository and commit to our repository and commit. Both are pinned to full commits. An entry whose `revision` is `null` is not published yet: the app then asks only the original. `tag` beside an entry replaces the common one.
- The app downloads from our copy first. It uses the original only when ours answers HTTP 401, 403, 404, 410 or 5xx, or cannot be reached (a refused connection, an unknown host, no answer before the response starts). A cancel, a broken transfer, a TLS failure, a full disk or a wrong size or checksum stops the download instead. Within one set-up, a copy that could not be reached is asked last for the files that are left; the next set-up asks it first again. The exact rule is in the local AI contract, under "Speech model downloads".
- Both copies are on the same host today, so the second source helps against a missing or blocked repository now, and against an unreachable host only once one of the copies moves.
- File lists, sizes and SHA-256 values stay in `build/parakeet/*.lock.json`, `build/qwen3-asr/*.lock.json`, `build/tinyasr/tinyasr-models.lock.json` and `build/shared/speakrs-model-files.json`. Both sources must match them.
- The original repository and commit stay the model's identity in folder names and saved recordings. Changing where a file is hosted never makes anyone download it again.

## Rules for the published copies

- Only add files. Never delete, replace, squash or force-push: released apps can't change their links.
- Tag every commit the app uses (`avanevis-r1`, then `-r2`, and so on). Never move a tag.
- Files stay byte-identical to the original. Each page credits the authors, includes the licence, links the pinned source and lists checksums.
- Free public storage on Hugging Face is best-effort, so keep the original as the second source.

## Weekly check

`node scripts/check-pinned-downloads.js` asks for the headers of every pinned download: both copies of the speech models, the mobile app's Core ML copy and its original, Summaries & Chat models, `llama.cpp` and Python wheels. It fails and names the address if a file is missing or its size or SHA-256 changed. CI runs it every Monday from `master` and on manual runs. Run it before each release too.

Hugging Face reports a SHA-256 only for large files. For a small file the check sees a missing or resized file and nothing else; both commits are pinned, so its content cannot change. A fault in the Core ML list (a missing commit, a path listed twice, a total that is not the sum) stops the check before any address is asked.

If our copy fails, publish the same bytes again. If an original fails, our copy still serves users; choose a new second source in the next release.

## Publishing

Needs Python with `huggingface_hub` and about 6 GB of free disk space. Use a fine-grained token that can write only to the `avanevis` organisation, keep it in a file outside the repository, and delete it on Hugging Face afterwards.

```bash
python scripts/publish-model-mirror.py --cache DIR                              # dry run
python scripts/publish-model-mirror.py --cache DIR --upload --token-file FILE
python scripts/publish-model-mirror.py --cache DIR --verify                     # no token
node scripts/check-pinned-downloads.js
```

The script checks every original file before uploading, writes the new commit into `model-mirrors.json`, and refuses to replace a file or move a tag. Add `--only <repository>` to publish one. Page text is in `scripts/model-mirrors/`.

## Updating a model

1. When planning a release, look for new original versions. Don't adopt them automatically.
2. Compare the candidate with the current version on the same audio: accuracy, speed, memory, silence and noise, and word times.
3. Adopt it only for a clear benefit, or for security or compatibility. Test every platform it affects.
4. Update the pins, the `model-mirrors.json` entry (with `revision` set to `null`) and the tag, then publish.
5. Keep older versions in place.

Step 4 has one gap. If a new version reuses a file name with different bytes, the script stops, because the app expects the same path in both repositories. Add a folder field to `model-mirrors.json` when that first happens.
