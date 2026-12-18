---
license: apache-2.0
language: [ar, cs, da, de, el, en, es, fa, fi, fil, fr, hi, hu, id, it, ja, ko, mk, ms, nl, pl, pt, ro, ru, sv, th, tr, vi, yue, zh]
base_model: Qwen/Qwen3-ASR-0.6B
pipeline_tag: automatic-speech-recognition
library_name: ggml
tags: [gguf, ggml, automatic-speech-recognition, qwen3-asr, multilingual]
---

# Qwen3-ASR 0.6B GGUF: AvaNevis copy

[AvaNevis](https://avanevis.com) uses this unmodified `Q8_0` GGUF for lightweight multilingual transcription on Windows, macOS and Linux, including Persian (Farsi). The previous `Q4_K` file remains available under [avanevis-r1](https://huggingface.co/avanevis/qwen3-asr-0.6b-gguf/tree/avanevis-r1).

## Credit and licence

- **Model:** [Qwen/Qwen3-ASR-0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B) by the Qwen Team (Alibaba Cloud), licensed under [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0).
- **GGUF conversion:** [cstr/qwen3-asr-0.6b-GGUF](https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF) for [CrispASR](https://github.com/CrispStrobe/CrispASR), published under Apache 2.0.

The full licence is in `LICENSE`.

## About this copy

AvaNevis hosts this copy so that first-time setup keeps working if the original files move. The model belongs to its authors, who do not endorse AvaNevis. For new versions, questions and other uses, go to the original repository.

- **Copied from:** [`{upstream}`](https://huggingface.co/{upstream}/tree/{upstream_revision}) at commit `{upstream_revision}`
- **Changes:** none. Every model file is byte-for-byte identical to the original.
- **Versions:** files are only added, never replaced. Each version used by an AvaNevis release has a tag.

## Verify

Compare a downloaded file with the table, using `sha256sum <file>` on Linux, `shasum -a 256 <file>` on macOS or `Get-FileHash <file>` in PowerShell.

{checksums}
