# v0.5.1 runtime upgrades

What each upgrade changed, what was run, where, and what was not. The plan is in
2026-12-15-v0.5.1-runtime-upgrades.md.
All `2026-12-15` local runs were on one machine: Windows 11 x64, RTX 4070 12 GB, NVIDIA driver 621.47,
in throwaway profiles (**nothing from that pass was run on macOS or Linux**). The `2026-12-16`
long-recording summary truncation follow-up below was measured on Linux x86_64 (RTX 4070 12 GB), and
the `2026-12-17` macOS results on an Apple M4 Pro.

## Python 3.13.18 → 3.14.11

- Bundled build: python-build-standalone `20261211` on all three platforms. Release `20261208`
  was skipped because it linked `_ssl` and `_hashlib` separately on Linux and macOS
  (corrected in `20261210`).
- No package version changed. Every pin in the three `requirements-*-build.txt` files and
  the five Parakeet locks already publishes a cp314 or ABI-neutral wheel for its platform
  (PyPI JSON, 2026-12-15). Only the cp313 wheels were swapped for the cp314 builds of the same release.
- Tcl 9 in the new Windows build adds `libtommath.dll`. It and `zlib1.dll` are used by no
  other binary in the tree, so the Windows trim now removes both.
- Python 3.14 includes Zstandard. The Windows archive's license file covers it; the Linux one does
  not, so its notice now ships in `legal/zstandard-LICENSE.txt` on every platform.

### Effect on existing installs

This table covers the Python change alone. The later Parakeet model update means Windows and Linux installs also download a new model through Repair.

| Install | After the update |
|---|---|
| CPU (Windows, Linux), Apple Silicon | The runtime ships in the app. The model is reused. Nothing to do. |
| Parakeet GPU from v0.5.0 (CUDA 13, cp313) | Reported as outdated. Needs Repair, which downloads the runtime again and reuses the model. |
| Parakeet GPU from v0.4.1 or earlier (CUDA 12) | Unchanged: the CUDA 12 upgrade card offers it. |

The last two rows used to share one `runtimeOutdated` flag, so a v0.5.0 install would have been
described as CUDA 12. The status now sets `legacyCudaMajor: 12` only when NVIDIA `*_cu12` wheels are present.

### Evidence

| Check | Result |
|---|---|
| Locks against real PyPI bytes (`--verify`) | Every replaced wheel matched in all three GPU/Metal locks. `nvidia-cublas` and `nvidia-cudnn-cu13` were skipped by the tool's 300 MB cap; their entries did not change. |
| `npm run test:all` (PowerShell) | Exit 0. JS 1,992 passed, 14 skipped. Python 1,056 passed, 10 skipped. |
| `npm run build:dir`, trim, base-runtime and Speakrs verifiers | Passed, unsigned. |
| Published v0.5.0 app → new build, GPU profile | v0.5.0 installed the GPU runtime (`df6b1976…`). The new build reported `repair-required` with cp313 found, kept the CUDA 12 card hidden, and Repair finished in 82 s. The old runtime was removed. |
| 5-minute recording, v0.5.0 app vs new build | Transcript text byte-identical on CUDA (float32) and on CPU (int8). |

Not run: an upgrade from a real v0.4.1 CUDA 12 install (deferred), a Store MSIX build,
a signed installer.

## llama.cpp b13023 → b13171

- One build for every model on every platform: CUDA 13.5 on Windows and Linux, Metal on macOS.
  Upstream commit `88405c1afe4557e6e90e078650d94d61a3a568aa`, published 2026-12-11. Every
  archive hash was computed from the downloaded file and matches the digest GitHub reports.
- `b13023` and older stay in the catalog so existing installs keep working. They are reported
  as outdated and offered Repair (about 660 MB on Windows; the models are reused).
- Upstream [#34157](https://github.com/ggml-org/llama.cpp/issues/34157) reports a Windows CUDA crash
  on 19k–32k-token prompts on `b13019` and `b13069`, not reproduced on `b13121`. `b13023` sits
  inside the affected range.
- Upstream [#34789](https://github.com/ggml-org/llama.cpp/pull/34789) (Metal) is newer than `b13171`.
  It matters only for attention head sizes that are not a multiple of 16. Every catalog model's
  GGUF header gives 128, 256 or 512, so none is affected.

| Check | Result |
|---|---|
| `npm run test:all` (PowerShell) | Exit 0. Python 1,066 passed, 10 skipped. |
| v0.5.0 install (b13023, Qwen3.5 4B and 9B) → new build | Both models stayed ready and were marked outdated; the CUDA 12 card stayed hidden. Repair took 27 s and 20 s and removed the old runtime. |
| Long summary and Chat, Qwen3.5 9B | Correct on both builds. Summary 64.0 s on b13171, 64.5 s on b13023. |
| Repeated long summary, Qwen3.5 4B, 8 runs per build | b13171: 4 of 8 failed. b13023: 3 of 8 failed. Same error each time: no JSON object in the output. |
| 30k-token prompt at 32k context (Qwen3.5 4B, 9B; Gemma 4 12B; Bonsai 2.5 27B) | No crash. 12 of 12 planted facts recalled by each model. |

The Qwen3.5 4B failures happen on both builds, so they are not a regression from this upgrade, but
they were a real reliability problem on long recordings. The 2026-12-16 fix below addressed it, and Qwen3.5 4B
then completed all 32 macOS runs. Windows has not been rechecked.

Not run: macOS Metal, Linux CUDA, the other catalog models, a Store MSIX build.

## Long-recording summary JSON truncation fix (2026-12-16)

Investigation on Linux x86_64 (RTX 4070 12 GB) against resident `llama-server b13171` using the
app's real sampling descriptors and server flags (`balanced` profile, `meeting` template, 1,600-token cap)
identified three compounding causes behind `"model output did not contain a JSON object"` and silent
truncation on long recordings:

1. **Unbounded `timestamps` arrays and missing untimed guidance (`backend/summaries/templates.py`):**
   Six templates asked for `"timestamps": ["MM:SS"]` with no cardinality cap while `llama-server`
   used `response_format: {"type": "json_object"}`. On untimed transcripts, Qwen3.5 9B invented
   consecutive timestamps (`"00:00", "00:01", ...`) until hitting 1,600 tokens; on repetitive timed
   transcripts, it enumerated every transcript timestamp. Prompt rules alone still ran away on
   2 of 4 timed runs without `json_schema` `maxItems`.
2. **Pretty-printed JSON indentation bloat:** The multi-line indented schema example caused models
   to spend ~450–550 tokens on whitespace and indented timestamp lines, pushing a varied 30-minute
   6-chapter meeting (`realistic_timed`) past 1,600 tokens on 8 of 8 baseline Qwen3.5 9B runs.
3. **Ignored `finish_reason == "length"`, silent inner-object salvage, and doomed repair:**
   `run_llama_server_prompt` did not inspect `finish_reason`. When root JSON cut off after
   `topics[0]` closed, `extract_json_object` skipped past the unclosed root `{` and returned
   `topics[0]` (which has a `"summary"` key), while `validate_summary_json` defaulted all missing
   section arrays to `[]` — silently saving one topic as an empty meeting summary. When no `}`
   existed, `build_json_repair_messages` quoted the truncated runaway list back into the repair
   prompt, repeating the exact same 1,600-token cutoff.

### Changes

- `backend/summaries/templates.py`: Switched `render_schema_instruction()` to a compact single-line
  JSON example with explicit timestamp-cap, no-invented-timestamps, and deduplication rules
  (benefiting both `llama-server` and `llama-cli`), and added `build_summary_json_schema()` to
  generate strict per-template `json_schema` (`timestamps` bounded with `maxItems: 3`; optional
  `max_section_items` used only on truncation retries so normal summaries stay uncapped).
- `backend/summaries/summary_pipeline.py` & `backend/summaries/__init__.py`: Added
  `SummaryOutputTruncatedError(SummaryValidationError)` and hardened `extract_json_object()` so it
  never steps inside an unclosed root JSON object to salvage a nested child object.
- `backend/summaries/llama_runtime.py`: Loads optional sibling `<prompt>.schema.json` sidecars
  (falling back to `{"type": "json_object"}` for language checks and callers without a sidecar) and
  fails closed with `SummaryOutputTruncatedError` on `finish_reason == "length"` (SSE and non-SSE).
- `backend/summaries/summary_runner.py`: Writes `.schema.json` beside chunk, merge, repair, and
  retry prompts; retries `SummaryOutputTruncatedError` once via concise regeneration from the
  original grounded prompt without quoting runaway output (`max_timestamps=2`, `max_section_items=6`).
- `backend/history_qa/qa_runner.py` was inspected and left unchanged (grounded Chat has no
  unbounded `timestamps` arrays or inner-object salvage path and already fails closed via
  `parse_qa_json` / `citation_verifier`).

### Evidence (`b13171`, Linux x86_64, RTX 4070 12 GB, 8 runs per case)

| Model | Case | Before (complete / silent corrupt / fail) | Before avg time (tokens) | After (complete / corrupt / fail) | After avg time (tokens) |
|---|---|---|---:|---|---:|
| Qwen3.5 9B | `synthetic_untimed` (260 lines) | 0/8 (0 corrupt, 8 fail) | 44.96 s (1600×2) | **8/8** (0 / 0) | **19.92 s** (544–1155) |
| Qwen3.5 9B | `synthetic_timed` (260 lines) | 0/8 (2 corrupt, 6 fail) | 40.96 s (1600) | **8/8** (0 / 0) | **12.13 s** (744–1010) |
| Qwen3.5 9B | `realistic_timed` (~30 min, 6 topics) | 0/8 (8 corrupt, 0 fail) | 21.55 s (1600) | **8/8** (0 / 0) | **13.95 s** (905–1263) |
| Qwen3.5 9B | `qual_en` (`tests/fixtures/...-en.md`) | 1/1 (1 run) | 7.76 s (565) | **8/8** (0 / 0) | **4.64 s** (316–327) |
| Gemma 4 12B | `synthetic_untimed` (260 lines) | 2/8 (6 corrupt, 0 fail) | 32.66 s (1508–1600) | **8/8** (0 / 0) | **18.93 s** (727–896) |
| Gemma 4 12B | `realistic_timed` (~30 min, 6 topics) | 8/8 (0 / 0) | 30.01 s (1253–1430) | **8/8** (0 / 0) | **21.59 s** (853–927) |
| Gemma 4 12B | `qual_en` (`tests/fixtures/...-en.md`) | 8/8 (0 / 0) | 11.09 s (508–558) | **8/8** (0 / 0) | **5.41 s** (210–242) |

Additional checks on Qwen3.5 9B:
- Template/profile/language matrix on `b13171`: **7/7 passed** (`other`, `lecture`, `call`, `concise`, `detailed`, `action-items`, German `de`).
- Legacy `llama-server b13023` accepted `json_schema` with `maxItems: 3` (`realistic_timed` 1,011 tokens, 15.15 s).
- `llama-cli b13171` fallback passed both `synthetic_untimed` (11.31 s) and `realistic_timed` (15.03 s) in compact single-line JSON.
- `npm run test:all` passed with new focused regression tests (JS 2,022 passed / 2 skipped; Python 1,075 passed / 9 skipped).

Not run: Windows CUDA / `q8_0` KV cache. Qwen3.5 4B and macOS Metal were measured on `2026-12-17`, below.

### macOS Metal (`b13171`, Apple M4 Pro 48 GB, `2026-12-17`)

Same cases through `llama-server`. "Retried" counts runs that needed the concise second attempt, which
keeps at most 6 items per section. No run was corrupt or failed.

| Model | Case | Complete | Average time | Retried |
|---|---|---|---:|---:|
| Qwen3.5 4B | `synthetic_untimed` | 8/8 | 15.0 s | not recorded |
| Qwen3.5 4B | `synthetic_timed` | 8/8 | 69.4 s | 3 |
| Qwen3.5 4B | `realistic_timed` | 8/8 | 21.7 s | not recorded |
| Qwen3.5 4B | German | 8/8 | 18.4 s | 1 |
| Qwen3.5 9B | `synthetic_untimed` | 6/6 | 92.9 s | 4 |
| Qwen3.5 9B | `synthetic_timed` | 6/6 | 134.4 s | 5 |
| Qwen3.5 9B | `realistic_timed` | 6/6 | 39.1 s | not recorded |

- 4 of the 8 German Qwen3.5 4B summaries contained stray Chinese characters.
- Gemma 4 12B was not run on macOS.
- The `llama-cli` fallback had no schema and failed 3 of 6 runs with an error. With the schema passed as
  `--json-schema-file` it completed 6 of 6 on `b13171`. `b12631` rejects every prompt with that flag, so
  the app sends it only to builds `b13171` and newer. Store and legacy runtime folders carry no build id
  and stay unconstrained.

## Quantized KV cache (`q8_0`) — on for measured models on Windows

The two upstream fixes it depends on, [#33682](https://github.com/ggml-org/llama.cpp/pull/33682) (CUDA)
and [#33887](https://github.com/ggml-org/llama.cpp/pull/33887) (Metal), are ancestors of the `b13171`
commit and not of `b13023` (GitHub compare, 2026-12-15).

Measured with `llama-server`, the app's own flags, a 32k context and a 30k-token synthetic
transcript holding 12 planted facts. One run per cell.

| Model | VRAM f16 → q8_0 (MiB, peak) | Saved | Generation (tokens/s) | Facts recalled |
|---|---|---|---|---|
| Qwen3.5 4B | 3,957 → 3,593 | 364 | 99.6 → 106.6 | 12 → 12 |
| Qwen3.5 9B | 6,245 → 5,855 | 390 | 68.0 → 70.7 | 12 → 12 |
| Gemma 4 12B | 8,201 → 7,773 | 428 | 51.2 → 47.4 | 12 → 12 |
| Bonsai 2.5 27B | 9,545 → 8,677 | 868 | 43.0 → 41.2 | 12 → 12 |

It is on only for those four models, on Windows, on an installed CUDA 13 build `b13171` or newer
(`src/ai-addon/summary-kv-cache.js`). It stays off for:

- installs still on an earlier build, until Repair;
- Linux CUDA and macOS Metal, until each is tested on real hardware;
- Store builds, because packaging does not check which llama.cpp build was bundled;
- models that were not measured.

Memory-fit estimates are unchanged, so they are now slightly cautious for these models.

In the packaged app, the running `llama-server` had the cache flags on a repaired `b13171` profile
and did not on a `b13023` profile. The Qwen3.5 9B summary and Chat answer were the same in both.
Qwen3.5 4B failed 1 of 8 repeated long summaries with `q8_0`. The `llama-cli` fallback accepted the
flags on Qwen3.5 4B and Bonsai 2.5 27B. `npm run test:all` (PowerShell) on the
final code: exit 0, JS 1,999 passed, 14 skipped; Python 1,067 passed, 10 skipped. The final packaged
build also transcribed a 5-minute file on CUDA and CPU and answered in Chat.

Not run: Linux CUDA, macOS Metal.

*Measured on macOS Metal on `2026-12-25`, for `v0.5.4`:* Qwen3.5 9B, three runs per cell. It stays off on macOS: the long prompt was as good and used 477 MiB less, but the summaries of the same text missed two of the limits set before the run ([numbers](V0_5_QUALIFICATION.md#quantized-cache-for-summaries--chat-on-metal-slice-52)). Linux CUDA is still not run.

## onnx-asr 0.13.0 and Silero VAD v6.3 — held

`onnx-asr 0.12.0` and the pinned VAD (`b3e3ee3c`) stay. 0.13.0 rewrites the VAD and moves
`batch_size` from `with_vad()` to `recognize()`, so the adapter needs a small change. Both were
compared through the app's own CPU int8 adapter and window code, with ONNX Runtime 1.32.0:

| Word error rate, % | 0.12.0 + pinned VAD | 0.12.0 + v6.3 | 0.13.0 + pinned VAD | 0.13.0 + v6.3 |
|---|---|---|---|---|
| Clean speech | 9.13 | 8.96 | 9.22 | 8.78 |
| Quiet (−30 dB) | 12.09 | 11.30 | 11.83 | 11.57 |
| Noise, 10 dB SNR | 12.52 | 12.52 | 12.52 | 12.43 |
| Noise, 0 dB SNR | 47.22 | 49.91 | 48.26 | 49.39 |

Speech was the 73-clip LibriSpeech test sample joined with random pauses, with light text
normalization, so compare columns rather than reading the absolute rates. Added noise was synthetic.
No combination transcribed words from noise alone, and speed was the same.

The differences are small and mixed: slightly better on clean and quiet speech, slightly worse in
heavy noise. Adopting either would change the Parakeet locks, sending every GPU install through
Repair again, for no clear gain. CUDA and real noisy meetings were not tested. Reconsider with a
larger set of real recordings.

Checked again on `2026-12-24`: 0.13.0 (`2026-12-11`) is still the newest release, and there are no
new accuracy results. A fix for a speech-splitting fault in 0.13.0
([PR 182](https://github.com/istupakov/onnx-asr/pull/182)) is merged but not released. Still held;
look again at the next release.

## `@electron/asar` 4.3.4 — landed in v0.5.2

Held in this pass, because stable `electron-builder` pins `@electron/asar` 3.4.1 exactly. Landed on
`2026-12-18` (`4401b51e`) through an override in `package.json`, which also cleared the `glob`
advisory in the build tools. `v0.5.2` and `v0.5.3` were built with it. Remove the override when
`electron-builder` 27 is stable; on `2026-12-24` it was `27.0.0-alpha.18`.

## FFmpeg — still open

Not part of this work. Version, hashes and notices are unchanged.

## Pre-release dependency pass (2026-12-17)

### Upgraded

| Dependency | Change | Notes |
|---|---|---|
| `electron` | `46.0.0-beta.3` → `46.0.0-beta.5` | 7 commits: 77 Chromium/ANGLE/Dawn/Skia/V8 security and bug fixes (`#56353`), PGO profiles, and removal of two superseded patches (`#56310` moves the private D-Bus status-icon connection into `TrayIconLinux`; `#56325` adopts upstream Node `kNoAddonPermissionForLinkedBindings`, unused by AvaNevis). Chromium (`160.0.8195.20`) and Node (`26.15.0`) stay on the same majors. Updated `package.json`, `package-lock.json`, both Linux version guards (`src/ai-addon-token-store.js`, `src/main-process/linux-electron-bootstrap.js`), and `tests/js/linux-packaging.test.js`. |
| `marked` | `18.4.1` → `18.4.2` | Parser bug fixes, quadratic email lookahead ReDoS fix (`#4276`), and `Object.prototype` property guard in `marked.use()` (`#4355`). DOMPurify remains the sole HTML sanitizer; verified with the real Chromium strict-CSP test and updated `THIRD_PARTY_NOTICES.md`. |
| `PyYAML` | `6.0.4` → `6.0.5` | Security fix (`CVE-2026-142207`, base60 int limit) and `6.0.4` merge-key regression fix across `requirements-{windows,macos,linux}-build.txt` + `legal/PYTHON-BUNDLED-PACKAGES.md`. `cp314` wheels verified on PyPI for Windows x64, macOS arm64 and Linux x86_64 (`check-build-requirements-closure.py`). |
| `tqdm` | `4.70.1` → `4.70.2` | Pure-Python (`py3-none-any`) patch release across `requirements-{windows,macos,linux}-build.txt` + `legal/PYTHON-BUNDLED-PACKAGES.md`. |
| `dtolnay/rust-toolchain` | `683b588c…` → `d915a31d…` | CI-only GitHub Action pin in `ci.yml`, `build-release.yml` and `tests/js/speakrs-packaging.test.js` (covers Dependabot PR #20; adds Rust `1.100.1` patch metadata). |

### Already absorbed or held

- **`protobuf` `7.37.0` (Dependabot PR #14):** already at `7.37.0` in `requirements-{linux,windows}-build.txt` since `43c689d8` (transitive dep of `onnxruntime`); `build/parakeet/*-cuda.lock.json` stays held at `7.36.2` with the Parakeet locks.
- **`@electron/asar` `3.4.1` → `4.3.4` (Dependabot PR #19):** held in this pass, landed on `2026-12-18` for `v0.5.2` (see above).
- **`electron-builder` `26.18.0` → `26.18.1`:** held; only fixes `fpm`/`rpmbuild 4.20+` for RPMs, which AvaNevis does not ship.
- **`huggingface-hub` `2.7.0` → `2.8.0`:** held; minor release changing download resume, offline cache fallback, and Xet token refresh — would require live model-download re-testing across OSs.
- **`filelock` `4.5.3` → `4.6.1`:** held; minor release directly used in capture manifest/recovery locking with no security fix for supported platforms.
- **`pipWheel` `26.3` → `26.3.1` (`build/download-manifest.js`):** held; build-time-only (pruned before packaging), no advisory, avoids unnecessary resource-manifest invalidation.
- **`python-build-standalone` `20261211` → `20261215`:** held; CPython is still `3.14.11` and `20261211` is hardware-tested.
- **`gaurav-nelson/github-action-markdown-link-check` `1.0.17`:** held; deprecated upstream but already `continue-on-error: true` in `ci.yml`.
- **Rust / Cargo (`native/speakrs-cli`, `native/speakrs-cpu-smoke`) and Swift (`swift/AudioCaptureHelper`):** all direct crates and Rust `1.100.1` are current with `0` `cargo audit --deny warnings` findings; Swift helper has no external packages.
- **Pre-decided holds unchanged:** `onnx-asr 0.12.0` + Silero VAD, FFmpeg `8.1.2`, Python `3.15`, Parakeet locks, `onnxruntime 1.32.0`, `llama.cpp b13171`, `parakeet-mlx 0.8.1`, Speakrs `0.8.1`, and `vcRuntimeWin 14.44.17.14`.

## Looked at again for v0.5.4 (2026-12-24)

### Upgraded

| Dependency | Change | Notes |
|---|---|---|
| `huggingface-hub` | `2.7.0` → `2.8.0` | The hold of `2026-12-17` ends. A connection that is reset during a model download now continues with a range request, where 2.7.0 failed at once. A download whose process ends still starts again from the beginning, in both versions: each attempt writes its own partial file. The next attempt now deletes those files first. No new package comes with it, our calls pass `token=False` and keep Xet off, and the offline settings make no request. Checked on macOS with a real 2.56 GB model: a full download, one ended at 47% (no installed file, no partial file left) and the retry, which ended with the pinned hash. |
| `filelock` | `4.6.2` → `4.7.0` | 4.7.0 limits who may open the marker files of soft locks on Windows. The app uses only `FileLock` with no file mode, so the library, capture, scan and index locks get the same input as before. |
| `protobuf` | `7.37.0` → `7.37.1` | Windows and Linux build files only. The Linux binary is the same as 7.37.0, the Windows one was rebuilt. The wheels were not run on those systems here. |
| `softprops/action-gh-release` | `3.0.6` → `3.1.0` (`b8fc24e1…`) | It fails when two files of a release would get the same name, and checks each upload's size and hash. The release uploads 15 files with 15 names. Proven only by the next release build. |

The Parakeet locks in `build/parakeet/` are unchanged, so no GPU install needs Repair. FFmpeg stays at `8.1.2`; the dated reason is in [packaging.md](contracts/packaging.md).

### Still held

- **Half-size (`fp16`) Parakeet for GPU:** not landed in `v0.5.4`, and its measurement on CUDA moves to a later release. It is a 1.47 GB download instead of 2.55 GB. Landing it needs a new precision path and sends every GPU install to Repair. `onnx-asr` 0.12.0 can stop with an error on `fp16` with CUDA, so the measurement counts that too.
- **Python `3.15`:** `onnxruntime` 1.32.0 and `onnxruntime-gpu` 1.32.0, both the newest, have no `cp315` wheel ([PR 33359](https://github.com/microsoft/onnxruntime/pull/33359) is open). Every other pinned package has a wheel that fits, and python-build-standalone offers 3.15.3. Landing it sends every GPU install through Repair.
- **`backend/` bytecode (`H-10` Stage 2):** held. Measured on a packaged macOS build with `backend/` compiled in a copy (112 files, 1.9 → 4.3 MB), warm, 15 repeats, twice:

| Call | Without | With | Saved |
|---|---:|---:|---:|
| Recordings list (empty library) | 73 / 68 ms | 56 / 53 ms | 17 / 16 ms |
| Search (empty library) | 59 / 56 ms | 45 / 43 ms | 14 / 13 ms |
| Start of a recording (import) | 177 / 174 ms | 137 / 136 ms | 40 / 38 ms |
| Chat question (import) | 142 / 165 ms | 88 / 103 ms | 54 / 62 ms |
| Summary (import) | 104 / 122 ms | 76 / 88 ms | 29 / 34 ms |
| Parakeet on macOS (import) | 464 / 462 ms | 452 / 452 ms | 12 / 9 ms |

  The most a call gains is about 60 ms, before a Chat answer that then takes seconds, and the list and the search gain about 15 ms. That does not pay for a new way to ship code that no longer matches its source. The single-model rule would not be touched either way. Not measured: a cold start after a restart, and Windows.

### Found: the processor model can give garbled text on x64 processors without VNNI

On `2026-12-21` a user of `onnx-asr` reported that the `int8` Parakeet v3 model gives garbled or empty text on x64 processors without VNNI, such as an Intel i7-6770HQ and a Ryzen 7 5800X ([issue 193](https://github.com/istupakov/onnx-asr/issues/193)). The maintainer confirmed it and published a corrected model (`14bad59`) on `2026-12-23`. The revision reported as broken is `2b137cc`. AvaNevis has shipped `12905fe` for processor transcription on Windows and Linux since `v0.5.1`; its encoder file is the same as in `2b137cc`.

Tried on `2026-12-24` on a Mac in x86_64 emulation, which offers AVX2 and no VNNI, with `onnxruntime` 1.23.2 and a public 22-second clip of 44 known words:

| Model | Through | Result |
|---|---|---|
| `2b137cc` (reported broken) | `onnx-asr` | garbled, six words |
| `12905fe` (shipped) | `onnx-asr` | garbled, six words |
| `12905fe` (shipped) | the app's processor adapter | garbled, six words |
| `12905fe` with the session setting `session.x64quantprecision` = `1` | both | all words |
| `14bad59` (corrected) | both | all words |

No error is raised, so the bad text would be saved as a finished transcript. The audio is not touched. This is emulation with another `onnxruntime` version, not a real processor: a processor transcription with the packaged app on an x64 computer without VNNI decides it. Apple Silicon and GPU transcription do not use this model.

Fixed in `v0.5.4` with the session setting, not with a new model. By the source of `onnxruntime` 1.32.0 the setting `session.x64quantprecision` = `1` turns signed 8-bit weights into unsigned ones when the model loads, so the exact arithmetic is used; a runtime that does not know the key ignores it. It also acts on processors with VNNI, where the text stays the same and the model is expected to be slower, so the app sets it only where it is needed: before the processor adapter loads the model it runs one small built-in matrix product with known numbers, and sets the setting on the encoder and the decoder only when the result is wrong or the check cannot run. No model, lock file or download changes, and no install needs Repair. In the same emulation the check reports the overflow (4,080 where 516,128 is exact) and the shipped `12905fe` gives all words of the clip, where the code before gave "And so my fellow. Stolf. Well,". Not shown on a real processor: that the check finds the overflow on one without VNNI, and that it finds none on one with VNNI, where speed must then be as in `v0.5.3`.

## Hardware checks still open

| Host | Check |
|---|---|
| macOS arm64 | `q8_0` KV cache on Metal; Gemma 4 12B long summaries. The packaged checks passed ([results](V0_5_QUALIFICATION.md#macos-apple-silicon-v051-smoke-2026-12-17)) |
| Linux x86_64 + NVIDIA | The packaged checks passed on `2026-12-17` ([results](V0_5_QUALIFICATION.md#linux-x86_64-v051-smoke-2026-12-17)): Python `3.14.11` AppImage/unpacked launch and recording, Parakeet `12905fe` CPU `int8` & GPU `fp32` setup/Repair/transcription, Speakrs `0.8.1` CUDA, Summaries & Chat `b13023` → `b13171` Repair, cancel-on-disconnect, and `Qwen3.5 4B` long-summary spot-checks. Still open: `q8_0` KV cache evaluation with long prompts (deferred to `v0.5.3`) |
| Windows x64 | The packaged checks passed ([results](V0_5_QUALIFICATION.md#windows-x64-v051-smoke-2026-12-17)). Still open: long summaries; upgrade from a real CUDA 12 install (deferred); Store MSIX; signed installer; GPUs other than the RTX 4070 |
