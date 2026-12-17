---
license: apache-2.0
language: [ar, cs, da, de, el, en, es, fa, fi, fil, fr, hi, hu, id, it, ja, ko, mk, ms, nl, pl, pt, ro, ru, sv, th, tr, vi, yue, zh]
base_model: Qwen/Qwen3-ASR-1.7B
pipeline_tag: automatic-speech-recognition
library_name: ggml
tags: [gguf, ggml, automatic-speech-recognition, qwen3-asr, multilingual]
---

# Qwen3-ASR 1.7B GGUF: AvaNevis copy

An unmodified copy of the `Q4_K` GGUF speech-to-text model that [AvaNevis](https://avanevis.com) downloads for high-accuracy multilingual transcription (52 languages and dialects, including Persian/Farsi) on Windows, macOS, and Linux.

## Credit and licence

- **Model:** [Qwen/Qwen3-ASR-1.7B](https://huggingface.co/Qwen/Qwen3-ASR-1.7B) by the Qwen Team (Alibaba Cloud), licensed under [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0).
- **GGUF conversion:** [cstr/qwen3-asr-1.7b-GGUF](https://huggingface.co/cstr/qwen3-asr-1.7b-GGUF) for [CrispASR](https://github.com/CrispStrobe/CrispASR), published under Apache 2.0.

The full licence is in `LICENSE`.

## About this copy

AvaNevis hosts this copy so that first-time setup keeps working if the original files move. The model belongs to its authors, who do not endorse AvaNevis. For new versions, questions and other uses, go to the original repository.

- **Copied from:** [`{upstream}`](https://huggingface.co/{upstream}/tree/{upstream_revision}) at commit `{upstream_revision}`
- **Changes:** none. Every model file is byte-for-byte identical to the original.
- **Versions:** files are only added, never replaced. Each version used by an AvaNevis release has a tag.

## Verify

Compare a downloaded file with the table, using `sha256sum <file>` on Linux, `shasum -a 256 <file>` on macOS or `Get-FileHash <file>` in PowerShell.

{checksums}
