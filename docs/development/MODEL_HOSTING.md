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

Summaries & Chat models, `llama.cpp` builds and Python wheels are not copied. The weekly check below still covers them.

## How the app uses them

- `src/ai-addon/model-mirrors.json` maps each original repository and commit to our repository and commit. Both are pinned to full commits.
- The app downloads from our copy first. It uses the original only when ours answers HTTP 401, 403, 404, 410 or 5xx. A cancel, connection failure, full disk or checksum mismatch stops the download instead.
- File lists, sizes and SHA-256 values stay in `build/parakeet/*.lock.json`, `build/qwen3-asr/*.lock.json` and `src/ai-addon/speakrs-model-files.json`. Both sources must match them.
- The original repository and commit stay the model's identity in folder names and saved recordings. Changing where a file is hosted never makes anyone download it again.

## Rules for the published copies

- Only add files. Never delete, replace, squash or force-push: released apps can't change their links.
- Tag every commit the app uses (`avanevis-r1`, then `-r2`, and so on). Never move a tag.
- Files stay byte-identical to the original. Each page credits the authors, includes the licence, links the pinned source and lists checksums.
- Free public storage on Hugging Face is best-effort, so keep the original as the second source.

## Weekly check

`node scripts/check-pinned-downloads.js` asks for the headers of every pinned download: both copies of the speech models, Summaries & Chat models, `llama.cpp` and Python wheels. It fails and names the address if a file is missing or its size or SHA-256 changed. CI runs it every Monday from `master` and on manual runs. Run it before each release too.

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
