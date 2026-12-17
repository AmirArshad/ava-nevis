---
license: cc-by-4.0
pipeline_tag: voice-activity-detection
library_name: speakrs
base_model:
- pyannote/speaker-diarization-community-1
- pyannote/segmentation-3.0
- pyannote/wespeaker-voxceleb-resnet34-LM
tags: [speaker-diarization, coreml, safetensors, speakrs]
---

# Speakrs models: AvaNevis copy

An unmodified copy of the files that [AvaNevis](https://avanevis.com) downloads for optional Speaker Identification. It holds only the files AvaNevis uses, not the full original repository.

## Credit and licence

- **Segmentation:** [pyannote/segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0), Copyright (c) 2020 CNRS, MIT License.
- **Speaker embeddings:** [WeSpeaker](https://github.com/wenet-e2e/wespeaker) through [pyannote/wespeaker-voxceleb-resnet34-LM](https://huggingface.co/pyannote/wespeaker-voxceleb-resnet34-LM), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **PLDA and VBx parameters:** [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1), CC BY 4.0.
- **Conversion:** [avencera](https://huggingface.co/avencera/speakrs-models) for [Speakrs](https://github.com/avencera/speakrs).

Details are in `ATTRIBUTION.md` and full licence texts are in `LICENSES/`.

## About this copy

AvaNevis hosts this copy so that first-time setup keeps working if the original files move. The model belongs to its authors, who do not endorse AvaNevis. For new versions, questions and other uses, go to the original repository.

- **Copied from:** [`{upstream}`](https://huggingface.co/{upstream}/tree/{upstream_revision}) at commit `{upstream_revision}`
- **Changes:** none. Every model file is byte-for-byte identical to the original.
- **Versions:** files are only added, never replaced. Each version used by an AvaNevis release has a tag.

## Verify

Compare a downloaded file with the table, using `sha256sum <file>` on Linux, `shasum -a 256 <file>` on macOS or `Get-FileHash <file>` in PowerShell.

{checksums}
