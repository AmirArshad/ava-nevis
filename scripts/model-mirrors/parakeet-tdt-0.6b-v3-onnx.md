---
license: cc-by-4.0
language: [bg, hr, cs, da, nl, en, et, fi, fr, de, el, hu, it, lv, lt, mt, pl, pt, ro, sk, sl, es, sv, ru, uk]
base_model: nvidia/parakeet-tdt-0.6b-v3
pipeline_tag: automatic-speech-recognition
library_name: onnx-asr
tags: [onnx, automatic-speech-recognition, parakeet]
---

# Parakeet TDT 0.6B v3 ONNX: AvaNevis copy

An unmodified copy of the ONNX speech-to-text files that [AvaNevis](https://avanevis.com) downloads on Windows and Linux: `int8` for CPU and full precision (`fp32`) for NVIDIA GPUs.

## Credit and licence

- **Model:** [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) by NVIDIA, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **ONNX conversion:** [istupakov](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx), published under CC BY 4.0.

The full licence is in `LICENSE`.

## About this copy

AvaNevis hosts this copy so that first-time setup keeps working if the original files move. The model belongs to its authors, who do not endorse AvaNevis. For new versions, questions and other uses, go to the original repository.

- **Copied from:** [`{upstream}`](https://huggingface.co/{upstream}/tree/{upstream_revision}) at commit `{upstream_revision}`
- **Changes:** none. Every model file is byte-for-byte identical to the original.
- **Versions:** files are only added, never replaced. Each version used by an AvaNevis release has a tag.

## Verify

Compare a downloaded file with the table, using `sha256sum <file>` on Linux, `shasum -a 256 <file>` on macOS or `Get-FileHash <file>` in PowerShell.

{checksums}
