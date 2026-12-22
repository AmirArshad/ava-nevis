# Persian accuracy on Qwen3-ASR 0.6B CPU

## Windows CPU comparison, 2026-12-18

The earlier Q4_K 0.6B model made substantial errors on clear Persian read speech.
Increasing precision reduced the total by 41 word edits on this sample. Even
Q8 made 292 errors in 630 reference words. Treat names, negations and numbers
as requiring human verification. This benchmark cannot establish accuracy for
specialist speech or conversations.

**Start with the base model.** Qwen reports **53.76% Persian word error rate for 0.6B and 29.90% for 1.7B** on FLEURS, versus 4.39% and 3.35% for English ([technical report, Table A.2b, page 16](https://arxiv.org/pdf/2601.21337#page=16)). This makes model capacity a strong candidate even in auto mode. These figures describe read speech under Qwen's evaluation conditions. The local subset and scoring rules differ, so compare local runs to one another.

| 0.6B variant | Language | Word edits | WER | CER | Wall time |
|---|---|---:|---:|---:|---:|
| Q4_K (669 MB) | fa | 333 | 52.86% | 24.98% | 103 s |
| Q4_K (669 MB) | auto | 332 | 52.70% | 24.50% | 112 s |
| Q4_K imatrix (669 MB) | fa | 366 | 58.10% | 35.88% | 104 s |
| Q8_0 (1,007 MB) | fa | 292 | 46.35% | 19.61% | 130 s |

Q8 improved 21 clips, worsened eight and tied three against forced Q4.
The 6.51 percentage point WER reduction cost 26% more processing time and
337 MB more model storage. A paired bootstrap over utterances gave a 95%
percentile interval of 1.9 to 11.2 points for that reduction (10,000 draws,
Python `random.Random(42).choices`, recomputing the ratio of sums).
This measures variation within the sample only. Each setting had nonempty
output on all 32 clips.

### Reproduction

- Start at `4e109d2` with the [locked](../../build/qwen3-asr/qwen3-asr-models.lock.json) Windows x64 AVX2 CPU build of CrispASR v0.8.60. Use the [same upstream 0.6B revision](https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF/tree/9583ae4cc0f74c1d1fa0e82f85657dbf876deb30) for all three GGUFs. The imatrix variant was calibrated on English and German.
- Use Google's [FLEURS fa_ir test set](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/fa_ir) (CC BY 4.0). In TSV order keep rows with 80,000–240,000 samples inclusive (column 6), retaining only the first eligible recording per sentence ID (column 1). Take the first 32. Use column 2 for the audio filename and column 4 as reference. Total audio was 405.18 seconds.
- Run `Qwen3AsrTranscriber` with four threads, device `cpu`, no vocabulary, one file per call and `save_markdown=False`. Score each result's `text` against its reference with the [offline scorer](TESTING.md#measuring-transcription-accuracy). The short clips isolate recognition from overlap handling. Wall times include FFmpeg and a fresh CLI process per clip. This machine does not establish legacy CPU performance.

## Forced Persian has a reproducible prompt mismatch

The [renderer](../../src/renderer/transcription-engine-helpers.js#L440) selects `fa`. The [adapter](../../backend/transcription/qwen3_asr_transcriber.py#L168) also reduces Persian and Farsi to `fa` and [passes it to the CLI](../../backend/transcription/qwen3_asr_transcriber.py#L240). CrispASR v0.8.60 [lowercases the argument](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/examples/cli/cli.cpp#L381-L383). Its [Qwen backend](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/examples/cli/crispasr_backend_qwen3.cpp#L255-L265) calls a [helper](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/examples/cli/crispasr_backend_utils.h#L64-L68) whose [map](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/src/core/lang_names.h#L29-L65) omits `fa`. The [separate translation map](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/examples/cli/crispasr_run.cpp#L156-L175) includes Persian but does not serve ASR.

| Path | Assistant suffix | Expected token IDs |
|---|---|---|
| AvaNevis `-l fa` | `language fa<asr_text>` | 11528, 2218, 151704 |
| Direct CLI `-l Persian` | `language persian<asr_text>` | 11528, 7413, 1103, 151704 |
| [Qwen reference](https://github.com/QwenLM/Qwen3-ASR/blob/7c6daf77a2421100f5fb066495372c00129d39ff/qwen_asr/inference/qwen3_asr.py#L448-L465) with [canonical name](https://huggingface.co/Qwen/Qwen3-ASR-0.6B/blob/5eb144179a02acc5e5ba31e748d22b0cf3e303b0/config.json#L32) | `language Persian<asr_text>` | 11528, 49861, 151704 |

Derived from Qwen's [vocabulary](https://huggingface.co/Qwen/Qwen3-ASR-0.6B/blob/5eb144179a02acc5e5ba31e748d22b0cf3e303b0/vocab.json), [BPE merges](https://huggingface.co/Qwen/Qwen3-ASR-0.6B/blob/5eb144179a02acc5e5ba31e748d22b0cf3e303b0/merges.txt) and [added token](https://huggingface.co/Qwen/Qwen3-ASR-0.6B/blob/5eb144179a02acc5e5ba31e748d22b0cf3e303b0/tokenizer_config.json#L493-L500). The local Q4_K vocabulary contains the expected entries at 11528, 2218, 49861 and 151704. This matters because [CrispASR matches bare tags only if present](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/src/qwen3_asr.cpp#L1434-L1469). [Context enters the system turn](https://github.com/CrispStrobe/CrispASR/blob/fdbbb53cabdc926a82f0f83cc5e6d60e96240890/src/core/qwen3_prompt.h#L18-L38) and cannot replace the assistant suffix. Auto starts without that suffix, so the mismatch alone cannot explain poor auto results.

## Independent checks on Windows CUDA 13

These were separate comparisons using the pinned CUDA build and the same
16 kHz mono PCM conversion. Run each configuration in a single batch of
32 files with one JSON output per file, four CPU threads, greedy decoding
and external language identification off. Compare within each column.
The second set comprises the next 32 eligible IDs (583 words).

| Change from Q4_K with `-l fa` | First 32 WER | Next 32 WER |
|---|---:|---:|
| Baseline | 52.38% | 53.86% |
| Q8_0 | — | 51.63% |
| Canonical Persian token | 52.54% | — |
| Lowercase persian | 52.38% | — |
| Auto | 51.43% | — |
| `--context` with `زبان فارسی` | 50.95% | 54.89% |
| `--context` with `این متن به زبان فارسی نوشته شده است.` | 53.65% | 53.86% |
| `CRISP_AUDIO_WINDOWED_ATTN=1` | 53.81% | 56.78% |
| FFmpeg `atempo=0.90` | 53.33% | 54.37% |

For the canonical control only, a disposable GGUF copy swapped the two
vocabulary labels at 2218 and 49861 so the existing `fa` input selected
the canonical embedding. The weights were unchanged and the swap was
reversed for scoring. No edited model is distributed. Auto identified one
Persian clip as Hungarian. Keep explicit language selection available.

Q8 improved 16 clips and worsened ten in the second set. The 2.23 point
reduction was smaller and uncertain (paired 95% interval from a 2.5 point
increase to a 6.6 point reduction). No prompting or audio change gave
consistent gains. A shared comma-separated vocabulary on the second set
also hurt Q4_K. It contained the first word of six or more characters from
each reference (longest word if none) and five distractors. WER was 60.55%
as raw context, 57.80% with a Persian vocabulary label and 56.26% via
`--hotwords`. This artificial experiment used reference information.
Test short relevant lists separately before recommending them.

## Windows legacy CPU and 8 GB RAM

The [i5-3470](https://www.intel.com/content/www/us/en/products/sku/68316/intel-core-i53470-processor-6m-cache-up-to-3-60-ghz/specifications.html)
supports AVX. AvaNevis selects the [portable x64 build](https://github.com/CrispStrobe/CrispASR/blob/v0.8.60/.github/workflows/release.yml#L2486-L2515)
when AVX2 is unavailable. The following runs used that exact legacy executable
on a newer Windows machine. Each used four threads, forced Persian and a
30-second concatenation of public clips. Windows process memory counters
cover CrispASR alone. Commit measures memory backed by RAM or the page file.

| Model | Peak working set | Peak commit | Elapsed |
|---|---:|---:|---:|
| Q4_K | 1,478 MiB | 3,353 MiB | 45 s |
| Q8_0 | 1,829 MiB | 4,119 MiB | 32 s |
| Q8_0 with 1,000 characters of synthetic context | 1,926 MiB | 4,148 MiB | 58 s |

The 2 GiB working set estimate drives a low-memory warning. Allow additional
headroom for Windows, Electron and other apps. Leave the page file enabled.
These single trials establish that the legacy runtime loads Q8 and produces
text. They cannot predict throughput or paging on a physical 8 GB i5.
An isolated upgrade test with real weights and the legacy archive reported
Repair for Q4, ran the staged Q8 smoke inference and reached Ready.

## Runtime corrections

- [CrispASR writes the request to JSON](https://github.com/CrispStrobe/CrispASR/blob/v0.8.60/examples/cli/crispasr_output.cpp#L843-L853) and [quiet mode suppresses the detected language](https://github.com/CrispStrobe/CrispASR/blob/v0.8.60/examples/cli/crispasr_backend_qwen3.cpp#L590-L633). The adapter now distinguishes a request from native Auto detection. It prevents [external identification on the token-limit retry](https://github.com/CrispStrobe/CrispASR/blob/v0.8.60/examples/cli/crispasr_backend_qwen3.cpp#L169-L196).
- A hard split at 55.5 seconds on a 55.6-second recording left 0.1 seconds of new audio. The planner reserves four seconds for the final window while preserving hard-cut overlap. This change cannot explain gains on single-window clips.
- The [model catalog](LOCAL_AI_MODEL_CATALOG.md#qwen3-asr-transcription) documents the explicit upgrade. Parakeet retains its existing recognition path and benchmark normalization.
