---
license: apache-2.0
language: [af, am, ar, as, az, ba, be, bg, bn, bs, cs, da, de, el, en, es, et, fa, fi, fr, gu, he, hi, hr, hu, hy, id, is, it, ja, ka, kk, km, kn, ko, ku, ky, lo, lt, lv, mk, ml, mn, mr, ms, my, nb, nl, nn, or, pa, pl, pt, ro, ru, si, sk, sl, sq, sr, sv, ta, te, tg, th, tk, tr, tt, uk, ur, uz, vi, yue, zh]
pipeline_tag: automatic-speech-recognition
library_name: tinyasr
tags: [tinyasr, automatic-speech-recognition, multilingual, voice-activity-detection]
---

# TinyASR: AvaNevis copy

Unmodified copies of the files that [AvaNevis](https://avanevis.com) uses to transcribe speech on the processor on Windows, macOS and Linux: 38 speech models for one or a few languages each, one file that finds speech and one that tells which language is spoken.

## Credit and licence

- **Speech models** (`models/*.tzf.gz`): [TinyASR](https://github.com/dkaraush/tinyasr), published by its makers at [`{upstream}`](https://huggingface.co/{upstream}) under [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0). They were trained mainly on [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (ESPnet, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)). The Uzbek model was trained in collaboration with [kotib.ai](https://kotib.ai/).
- **Language detection** (`models/tinylid.bin.gz`): `tinylid` by the makers of TinyASR, Apache 2.0. Its base is [Whisper tiny](https://huggingface.co/openai/whisper-tiny), Copyright (c) 2022 OpenAI, MIT License.
- **Speech detection** (`models/silero_vad.onnx.gz`): [Silero VAD](https://github.com/snakers4/silero-vad), Copyright (c) 2020-present Silero Team, MIT License.

The full licences are in `LICENSE` (Apache 2.0) and the folder `LICENSES`.

## About this copy

AvaNevis hosts this copy so that first-time setup keeps working if the original files move. The models belong to their authors, who do not endorse AvaNevis. For new versions, questions and other uses, go to the original repository, which also has files that are not here.

- **Copied from:** [`{upstream}`](https://huggingface.co/{upstream}/tree/{upstream_revision}) at commit `{upstream_revision}`
- **Changes:** none. Every model file is byte-for-byte identical to the original, compressed with gzip as its makers publish it.
- **Versions:** files are only added, never replaced. Each version used by an AvaNevis release has a tag.

## Verify

Compare a downloaded file with the table before you unpack it, using `sha256sum <file>` on Linux, `shasum -a 256 <file>` on macOS or `Get-FileHash <file>` in PowerShell.

{checksums}
