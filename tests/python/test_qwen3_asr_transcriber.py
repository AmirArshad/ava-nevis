"""Tests for Qwen3-ASR CrispASR transcriber adapter and bootstrap CLI (zero onnxruntime)."""

from __future__ import annotations

import json
import subprocess
import sys
import wave
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.transcription import captions as captions_mod
from backend.transcription import qwen3_asr_bootstrap as bootstrap
from backend.transcription import qwen3_asr_chunking as chunking
from backend.transcription import qwen3_asr_transcriber as transcriber_mod
from backend.transcription.qwen3_asr_transcriber import (
    Qwen3AsrCancelledError,
    Qwen3AsrProcessError,
    Qwen3AsrTranscriber,
    Qwen3AsrValidationError,
    aggregate_detected_language,
    build_crispasr_command,
    deduplicate_overlap_segments,
    offset_chunk_segments,
    parse_crispasr_output,
    sanitize_context_terms,
)


MIXED_FARSI_MEDICAL = "بیمار با تشخیص hypertension و مصرف metformin 500mg مراجعه کرد"


def _write_pcm_wav(path: Path, *, duration_sec: float, sample_rate: int = 16000) -> Path:
    nframes = int(round(duration_sec * sample_rate))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * nframes)
    return path


def test_no_onnxruntime_imported_by_transcriber_or_bootstrap():
    import subprocess
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.path.insert(0, 'backend'); import backend.transcription.qwen3_asr_transcriber; import backend.transcription.qwen3_asr_bootstrap; assert 'onnxruntime' not in sys.modules",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_sanitize_context_terms_strips_controls_preserves_farsi_zwnj_and_caps_length():
    raw = "  hypertension,\x00\x07\n\tmetformin 500mg،   می\u200cشود\r\nبیمارستان\u200cها  "
    cleaned = sanitize_context_terms(raw)
    assert cleaned == "hypertension, metformin 500mg، می\u200cشود بیمارستان\u200cها"
    assert "\x00" not in cleaned
    assert "\n" not in cleaned
    assert "\u200c" in cleaned

    long_input = " ".join(["metformin"] * 200)
    capped = sanitize_context_terms(long_input, max_chars=50)
    assert len(capped) <= 50
    assert not capped.endswith(" ")
    assert sanitize_context_terms(None) == ""
    assert sanitize_context_terms("   \x00\x01  ") == ""


def test_build_crispasr_command_flags_for_cpu_cuda_and_1_7b():
    cpu_cmd = build_crispasr_command(
        runtime_bin="/bin/crispasr",
        model_path="/models/qwen3-0.6b.gguf",
        model_id="qwen3-asr-0.6b",
        wav_chunk_path="/tmp/chunk_0000.wav",
        output_prefix="/tmp/result_0000",
        language="fa",
        context_terms="hypertension, metformin 500mg",
        device="cpu",
        threads=4,
    )
    assert cpu_cmd == [
        "/bin/crispasr",
        "--backend", "qwen3",
        "-m", "/models/qwen3-0.6b.gguf",
        "-f", "/tmp/chunk_0000.wav",
        "-l", "fa",
        "--gpu-backend", "cpu",
        "-ng",
        "-t", "4",
        "--context", "hypertension, metformin 500mg",
        "-oj", "-of", "/tmp/result_0000",
        "-np",
    ]

    cuda_cmd = build_crispasr_command(
        runtime_bin="/bin/crispasr",
        model_path="/models/qwen3-1.7b.gguf",
        model_id="qwen3-asr-1.7b",
        wav_chunk_path="/tmp/chunk_0001.wav",
        output_prefix="/tmp/result_0001",
        language="auto",
        context_terms="   ",
        device="cuda",
        threads=6,
    )
    assert "--backend" in cuda_cmd
    assert cuda_cmd[cuda_cmd.index("--backend") + 1] == "qwen3-1.7b"
    assert "--gpu-backend" in cuda_cmd
    assert cuda_cmd[cuda_cmd.index("--gpu-backend") + 1] == "cuda"
    assert "-ng" not in cuda_cmd
    assert "--context" not in cuda_cmd
    assert "-np" not in cuda_cmd
    assert cuda_cmd[cuda_cmd.index("--lid-backend") + 1] == "off"


def test_build_crispasr_command_leading_hyphen_context_is_flag_safe():
    for raw_ctx in ("-5 dB", "--help", "---flag"):
        cmd = build_crispasr_command(
            runtime_bin="/bin/crispasr",
            model_path="/models/qwen3-0.6b.gguf",
            model_id="qwen3-asr-0.6b",
            wav_chunk_path="/tmp/chunk_0000.wav",
            output_prefix="/tmp/result_0000",
            language="en",
            context_terms=raw_ctx,
            device="cpu",
            threads=4,
        )
        ctx_val = cmd[cmd.index("--context") + 1]
        assert not ctx_val.startswith("-")
        assert ctx_val.strip() == raw_ctx


def test_parse_crispasr_output_handles_transcription_format_with_farsi_medical_text(tmp_path):
    json_file = tmp_path / "result_0000.json"
    payload = {
        "result": {"language": "fa"},
        "transcription": [
            {
                "timestamps": {"from": "00:00:00,250", "to": "00:00:04,750"},
                "offsets": {"from": 250, "to": 4750},
                "text": f"  {MIXED_FARSI_MEDICAL}  ",
            }
        ],
    }
    json_file.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    segments, lang = parse_crispasr_output(json_file, chunk_duration_sec=10.0)
    assert lang == "fa"
    assert segments == [
        {"start": 0.25, "end": 4.75, "text": MIXED_FARSI_MEDICAL}
    ]


def test_parse_crispasr_output_handles_segments_format_and_stdout_fallback(tmp_path):
    json_file = tmp_path / "segments.json"
    payload = {
        "language": "Persian",
        "segments": [
            {"start": 1.0, "end": 3.5, "text": "فشار خون بیمار کنترل شد"},
            {"start": 3.5, "end": 6.2, "text": "dose of metformin 500mg"},
        ],
    }
    json_file.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    segments, lang = parse_crispasr_output(json_file, chunk_duration_sec=8.0)
    assert lang == "fa"
    assert len(segments) == 2
    assert segments[0]["text"] == "فشار خون بیمار کنترل شد"
    assert segments[1]["text"] == "dose of metformin 500mg"

    # Missing JSON falls back to stdout text.
    fallback_segs, fallback_lang = parse_crispasr_output(
        tmp_path / "missing.json",
        stdout_text=MIXED_FARSI_MEDICAL,
        chunk_duration_sec=5.0,
    )
    assert fallback_lang is None
    assert fallback_segs == [{"start": 0.0, "end": 5.0, "text": MIXED_FARSI_MEDICAL}]


def test_offset_and_deduplicate_overlap_segments():
    chunk0 = offset_chunk_segments(
        [{"start": 0.0, "end": 28.0, "text": "بیمار با تشخیص hypertension مراجعه کرد"}],
        chunk_start_sec=0.0,
        chunk_duration_sec=28.0,
        total_duration_sec=55.0,
    )
    chunk1 = offset_chunk_segments(
        [{"start": 0.0, "end": 12.0, "text": "مراجعه کرد و مصرف metformin 500mg آغاز شد"}],
        chunk_start_sec=27.5,
        chunk_duration_sec=27.5,
        total_duration_sec=55.0,
    )
    assert chunk1[0]["start"] == 27.5
    assert chunk1[0]["end"] == 39.5

    merged = deduplicate_overlap_segments(chunk0, chunk1)
    assert len(merged) == 2
    assert merged[0]["text"] == "بیمار با تشخیص hypertension مراجعه کرد"
    assert merged[1]["text"] == "و مصرف metformin 500mg آغاز شد"
    assert merged[1]["start"] >= merged[0]["end"]


def _join_at_border(before, after, heard=None):
    """Joins the texts of two chunks that share half a second. ``heard`` is what the model hears around the border."""
    segments = [{"start": 0.0, "end": 28.0, "text": before}]
    incoming = [{"start": 27.5, "end": 55.0, "text": after}]
    merged = deduplicate_overlap_segments(segments, incoming, hear_border=lambda: heard)
    return [seg["text"] for seg in merged]


@pytest.mark.parametrize("before, after, heard, expected", [
    # Chinese, Japanese and Thai have no spaces. The full stop at a cut comes from the model.
    ("虚拟实地考察是高科技。", "科技的解决方案", "考察是高科技的解决方案", "的解决方案"),
    ("泳いで戻るのは難しくありません。", "ありません。宇宙にある", "難しくありません。", "宇宙にある"),
    ("ยังมีซากของป่า", "ของป่าใหญ่ที่หลงเหลืออยู่", "ซากของป่าใหญ่", "ใหญ่ที่หลงเหลืออยู่"),
    ("他喜欢喝咖啡。", "咖啡，咖啡已经没有了", "他喜欢喝咖啡，咖啡已经没有了", "咖啡已经没有了"),
    ("the soup was good. Good.", "Good cooks are rare", "The soup was good. Good cooks", "cooks are rare"),
])
def test_a_word_that_two_chunks_share_stands_once(before, after, heard, expected):
    assert _join_at_border(before, after, heard) == [before, expected]


@pytest.mark.parametrize("before, after, heard", [
    ("请把书给老师。", "老师会看的", "请把书给老师，老师会看的"),
    ("次に会うのは京都", "京都の冬は寒いです", "会うのは京都。京都の冬は"),
    ("She wants to know when.", "When does the train leave?", "to know when. When does the train"),
    # One character says too little, and a Thai word must not lose its first letter and keep the sign above it.
    ("路过多数偏。", "偏僻的边缘地区", "多数偏僻的边缘"),
    ("เขามาที", "มาที่บ้าน", "เขามาที่บ้าน"),
    ("นี่คือ แม", "แม่ มาก", "นี่คือแม่มาก"),
    # Without an answer nothing says that the word was only heard twice.
    ("虚拟实地考察是高科技。", "科技的解决方案", ""),
])
def test_a_word_that_was_said_twice_or_is_in_doubt_stays(before, after, heard):
    assert _join_at_border(before, after, heard) == [before, after]


@pytest.mark.parametrize("before, after, heard, expected", [
    # A sign belongs to its number, also in full width. Other punctuation after the shared word goes.
    ("气温降至", "降至-5°C", "气温降至-5°C", "-5°C"),
    ("气温降至", "降至 \uff0d5°C", "气温降至\uff0d5°C", "\uff0d5°C"),
    ("气温降至", "降至\u22125°C", "气温降至\u22125°C", "\u22125°C"),
    ("气温降至", "降至\uff0b5°C", "气温降至\uff0b5°C", "\uff0b5°C"),
    ("价格下降", "下降\u2013¥5", "价格下降\u2013¥5", "\u2013¥5"),
    # So does a decimal point, also behind a sign.
    ("价格", "价格 .5 元", "价格 .5 元", ".5 元"),
    ("气温降至", "降至\uff0d\uff0e５°C", "气温降至\uff0d\uff0e５°C", "\uff0d\uff0e５°C"),
    ("请把书给老师。", "老师，\u20145月再来", "请把书给老师，5月再来", "5月再来"),
    ("请把书给老师。", "老师 - 他会看的", "请把书给老师，他会看的", "他会看的"),
])
def test_a_sign_before_a_number_stays_after_a_shared_word(before, after, heard, expected):
    assert _join_at_border(before, after, heard) == [before, expected]


@pytest.mark.parametrize("before, after, heard, expected", [
    # Said three times, and both chunks have two of them.
    ("我说可以可以", "可以可以走", "我说可以可以可以走", "可以走"),
    ("I said yes yes", "yes yes please", "I said yes yes yes please", "yes please"),
    ("oh thank you thank you", "thank you thank you all", "thank you thank you thank you all", "thank you all"),
    ("他说对对", "对对走吧", "他说对对对走吧", "对走吧"),
    # Said four times, or only twice.
    ("我说可以可以", "可以可以走", "我说可以可以可以可以走", "可以可以走"),
    ("我说可以可以", "可以可以走", "我说可以可以走", "走"),
    ("I said yes yes", "yes yes please", "I said yes yes please", "please"),
    ("大家谢谢", "谢谢大家", "谢谢大家", "大家"),
    # More copies in the first chunk than in the next one: never more goes than both have.
    ("no no no", "no I do", "no I do", "I do"),
    # A space beside a word does not decide in scripts without spaces.
    ("老师。", "老师 好", "老师老师好", "老师 好"),
    ("老师。", "老师 好", "老师好", "好"),
    ("我说 可以可以", "可以可以 走", "我说可以可以可以走", "可以 走"),
    ("เขารัก แม่", "แม่ มาก", "เขารักแม่มาก", "มาก"),
    ("这个 API 老师", "API 老师 好", "这个API老师API老师好", "API 老师 好"),
    ("这个 API 老师", "API 老师 好", "这个API老师好", "好"),
    # A dash that stands alone is no word. It goes with the word before it when both chunks have it there.
    ("I said yes —", "yes — please", "I said yes — please", "please"),
    ("I said yes — yes", "yes — yes please", "I said yes — yes please", "please"),
    ("I said yes", "yes — please", "I said yes — please", "— please"),
    ("I said yes —", "yes —", "I said yes", None),
])
def test_as_many_copies_stay_as_are_heard_across_the_border(before, after, heard, expected):
    assert _join_at_border(before, after, heard) == [before, *([expected] if expected else [])]


@pytest.mark.parametrize("before, after, heard, expected", [
    ("it fell to 5", "-5 degrees", "it fell to -5 degrees", "-5 degrees"),
    ("it grew by 5", ".5 percent", "it grew by .5 percent", ".5 percent"),
    ("we paid 15", "1.5 euros", "we paid 1.5 euros", "1.5 euros"),
    ("it fell to -5.", "-5 degrees", "it fell to -5 degrees", "degrees"),
    ("we paid 1.5,", "1.5 euros", "we paid 1.5 euros", "euros"),
    # Thai digits, without spaces. A number that is the same goes, whole.
    ("อุณหภูมิ๑๕", "-๑๕องศา", "อุณหภูมิ-๑๕องศา", "-๑๕องศา"),
    ("ราคา๑๕", "๑.๕บาท", "ราคา๑.๕บาท", "๑.๕บาท"),
    ("ราคา๒๑๕", "๑๕บาท", "ราคา๒๑๕บาท", "๑๕บาท"),
    ("อุณหภูมิ-๑๕", "-๑๕องศา", "อุณหภูมิ-๑๕องศา", "องศา"),
    ("ราคา๑.๕", "ราคา๑.๕บาท", "ราคา๑.๕บาท", "บาท"),
    ("ราคา๑๕", "๑๕บาท", "ราคา๑๕บาท", "บาท"),
])
def test_other_numbers_are_other_words_at_a_border(before, after, heard, expected):
    assert _join_at_border(before, after, heard) == [before, expected]


def test_the_border_is_heard_again_only_when_both_chunks_have_the_same_words_there(tmp_path, monkeypatch):
    def run(second_text, error=None):
        transcriber = Qwen3AsrTranscriber(runtime_bin="runtime", model_path="model", language="zh")
        transcriber._loaded = True
        audio = _write_pcm_wav(tmp_path / "long.wav", duration_sec=50.0)
        monkeypatch.setattr("backend.transcription.qwen3_asr_chunking.detect_silences", lambda *args, **kwargs: [])
        monkeypatch.setattr("backend.transcription.qwen3_asr_chunking.resolve_ffmpeg_path", lambda path: "ffmpeg")

        def decode(source, target, *, start_sec=None, duration_sec=None, **kwargs):
            return _write_pcm_wav(Path(target), duration_sec=duration_sec)

        monkeypatch.setattr("backend.transcription.qwen3_asr_chunking.decode_wav_chunk", decode)
        spans, texts = [], {0.0: "他说很重要", 27.5: second_text}

        def run_chunk(chunk, **kwargs):
            assert Path(chunk.path).is_file()
            spans.append((chunk.start_sec, chunk.end_sec))
            if error and len(spans) == 3:
                raise error
            return [{"start": 0.0, "end": chunk.duration_sec, "text": texts.get(chunk.start_sec, "他说很重要的事情")}], "zh"

        monkeypatch.setattr(transcriber, "_run_chunk", run_chunk)
        progress = []
        result = transcriber.transcribe_file(str(audio), save_markdown=False, progress_callback=lambda *a: progress.append(a[:2]))
        return spans, [seg["text"] for seg in result["segments"]], progress

    assert run("重要的事情") == ([(0.0, 28.0), (27.5, 50.0), (24.75, 30.75)], ["他说很重要", "的事情"], [(0, 2), (1, 2), (2, 2)])
    assert run("别的事情") == ([(0.0, 28.0), (27.5, 50.0)], ["他说很重要", "别的事情"], [(0, 2), (1, 2), (2, 2)])
    # The transcript is already there, so a failure of this extra step loses nothing. A cancel still ends the job.
    assert run("重要的事情", Qwen3AsrProcessError("failed"))[1] == ["他说很重要", "重要的事情"]
    with pytest.raises(Qwen3AsrCancelledError):
        run("重要的事情", Qwen3AsrCancelledError("Transcription cancelled."))


def test_aggregate_detected_language_duration_weighted():
    assert aggregate_detected_language([("en", 4.0), ("fa", 26.0), ("fa", 20.0)]) == "fa"
    assert aggregate_detected_language([("auto", 30.0), (None, 10.0)]) is None
    # Tie goes to first seen.
    assert aggregate_detected_language([("fa", 10.0), ("en", 10.0)]) == "fa"


def test_qwen_language_detection_matches_persistence_catalog():
    from meetings.normalization import QWEN3_ASR_SUPPORTED_LANGUAGES

    assert set(transcriber_mod._LANGUAGE_NAMES) == QWEN3_ASR_SUPPORTED_LANGUAGES
    assert aggregate_detected_language([("zz", 20.0), ("Farsi", 4.0)]) == "fa"


def test_transcribe_preserves_repetition_across_nonoverlapping_chunks(tmp_path, monkeypatch):
    transcriber = Qwen3AsrTranscriber(runtime_bin="runtime", model_path="model")
    transcriber._loaded = True
    chunks = [
        SimpleNamespace(index=0, start_sec=0.0, end_sec=10.0, duration_sec=10.0, path=tmp_path / "0.wav"),
        SimpleNamespace(index=1, start_sec=10.0, end_sec=20.0, duration_sec=10.0, path=tmp_path / "1.wav"),
    ]
    plan = SimpleNamespace(windows=chunks, duration_sec=20.0, temp_dir=tmp_path, cleanup=lambda: None)
    monkeypatch.setattr(transcriber_mod, "plan_audio_chunks", lambda *args, **kwargs: plan)
    monkeypatch.setattr(transcriber_mod, "iter_audio_chunks", lambda *args, **kwargs: iter(chunks))
    monkeypatch.setattr(transcriber, "_run_chunk", lambda chunk, **kwargs: (
        [{"start": 9.0 if chunk.index == 0 else 0.0,
          "end": 10.0 if chunk.index == 0 else 1.0, "text": "hello"}], None))
    result = transcriber.transcribe_file("audio.wav", save_markdown=False)
    assert [segment["text"] for segment in result["segments"]] == ["hello", "hello"]


def test_transcribe_file_multi_chunk_end_to_end_with_mocked_crispasr(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "clinic.wav", duration_sec=52.0)
    runtime_bin = tmp_path / "crispasr.exe"
    runtime_bin.write_bytes(b"fake-crispasr")
    model_file = tmp_path / "qwen3-asr-0.6b-q4_k.gguf"
    model_file.write_bytes(b"GGUF\x00\x00\x00\x00")
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "qwen3_tmp"

    def fake_ffmpeg_run(cmd, **kwargs):
        if "null" in cmd:
            return SimpleNamespace(
                returncode=0,
                stdout="",
                stderr="[silencedetect] silence_start: 26.0\n[silencedetect] silence_end: 27.0\n",
            )
        _write_pcm_wav(Path(cmd[-1]), duration_sec=5.0)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", fake_ffmpeg_run)

    crisp_calls = []

    class FakePopen:
        def __init__(self, cmd, **kwargs):
            self.cmd = cmd
            self.returncode = 0
            crisp_calls.append(cmd)

        def poll(self):
            return self.returncode

        def communicate(self, timeout=None):
            prefix = Path(self.cmd[self.cmd.index("-of") + 1])
            idx = len(crisp_calls) - 1
            if idx == 0:
                payload = {
                    "crispasr": {"language": "fa"},
                    "transcription": [
                        {
                            "offsets": {"from": 500, "to": 12500},
                            "text": MIXED_FARSI_MEDICAL,
                        }
                    ],
                }
            else:
                payload = {
                    "crispasr": {"language": "fa"},
                    "transcription": [
                        {
                            "offsets": {"from": 1000, "to": 14000},
                            "text": "توصیه به پیگیری HbA1c سه ماه آینده شد",
                        }
                    ],
                }
            Path(f"{prefix}.json").write_text(
                json.dumps(payload, ensure_ascii=False),
                encoding="utf-8",
            )
            return "", ""

    monkeypatch.setattr(transcriber_mod.subprocess, "Popen", FakePopen)

    progress_events = []
    out_md = tmp_path / "clinic.md"
    out_captions = tmp_path / "clinic.captions.json"

    transcriber = Qwen3AsrTranscriber(
        runtime_bin=str(runtime_bin),
        model_path=str(model_file),
        model_id="qwen3-asr-0.6b",
        device="cpu",
        language="fa",
        context_terms="hypertension, metformin 500mg, HbA1c",
        ffmpeg_path=str(ffmpeg_bin),
        temp_root=temp_root,
        threads=4,
    )
    result = transcriber.transcribe_file(
        str(audio),
        output_path=str(out_md),
        captions_output_path=str(out_captions),
        progress_callback=lambda done, total, pct: progress_events.append((done, total, pct)),
    )

    assert len(crisp_calls) == 2
    assert result["engine"] == "qwen3-asr"
    assert result["transcriptionEngine"] == "qwen3-asr"
    assert result["transcriptionModel"] == "qwen3-asr-0.6b"
    assert result["transcriptionDevice"] == "cpu"
    assert result["detectedLanguage"] is None
    assert result["languageSource"] == "qwen3-asr-requested"
    assert result["language"] == "fa"
    assert len(result["segments"]) == 2
    assert result["segments"][0] == {
        "start": 0.5,
        "end": 12.5,
        "text": MIXED_FARSI_MEDICAL,
    }
    # Second chunk started at 26.5s (midpoint of 26.0..27.0 silence).
    assert result["segments"][1] == {
        "start": 27.5,
        "end": 40.5,
        "text": "توصیه به پیگیری HbA1c سه ماه آینده شد",
    }
    assert MIXED_FARSI_MEDICAL in result["text"]
    assert progress_events == [(0, 2, 0), (1, 2, 50), (2, 2, 100)]

    md_text = out_md.read_text(encoding="utf-8")
    assert MIXED_FARSI_MEDICAL in md_text
    assert "Qwen3-ASR 0.6B" in md_text
    assert out_captions.is_file()
    captions_payload = json.loads(out_captions.read_text(encoding="utf-8"))
    assert captions_payload["engine"] == "qwen3-asr"
    assert len(captions_payload["cues"]) == 2

    # Temp directory must be cleaned up after completion.
    assert list(temp_root.iterdir()) == []

    # An interrupted write keeps the transcript that was there.
    def stop(_fd):
        raise OSError("disk full")

    monkeypatch.setattr(captions_mod.os, "fsync", stop)
    crisp_calls.clear()
    before = sorted(path.name for path in tmp_path.iterdir())
    out_md.write_text("old", encoding="utf-8")
    with pytest.raises(OSError, match="disk full"):
        transcriber.transcribe_file(str(audio), output_path=str(out_md))
    assert out_md.read_text(encoding="utf-8") == "old"
    assert sorted(path.name for path in tmp_path.iterdir()) == before


def test_crispasr_nonzero_exit_raises_and_cleans_temp_dir(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "short.wav", duration_sec=8.0)
    runtime_bin = tmp_path / "crispasr.exe"
    runtime_bin.write_bytes(b"fake-crispasr")
    model_file = tmp_path / "qwen3.gguf"
    model_file.write_bytes(b"GGUF\x00\x00\x00\x00")
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "qwen3_tmp"

    monkeypatch.setattr(
        chunking,
        "run_program",
        lambda cmd, **kwargs: (
            _write_pcm_wav(Path(cmd[-1]), duration_sec=8.0)
            and SimpleNamespace(returncode=0, stdout="", stderr="")
        ),
    )

    class FailingPopen:
        def __init__(self, cmd, **kwargs):
            self.returncode = 2

        def poll(self):
            return self.returncode

        def communicate(self, timeout=None):
            return "", "fatal: /private/model context: secret words"

    monkeypatch.setattr(transcriber_mod.subprocess, "Popen", FailingPopen)

    transcriber = Qwen3AsrTranscriber(
        runtime_bin=str(runtime_bin),
        model_path=str(model_file),
        ffmpeg_path=str(ffmpeg_bin),
        temp_root=temp_root,
    )
    with pytest.raises(Qwen3AsrProcessError, match="exit 2") as error:
        transcriber.transcribe_file(str(audio), save_markdown=False)

    assert "/private" not in str(error.value)
    assert "secret words" not in str(error.value)
    assert error.value.stderr == ""
    assert list(temp_root.iterdir()) == []


def test_validate_runtime_smoke_success_and_failure(tmp_path, monkeypatch):
    runtime_bin = tmp_path / "crispasr.exe"
    runtime_bin.write_bytes(b"fake-crispasr")
    model_file = tmp_path / "qwen3.gguf"
    model_file.write_bytes(b"GGUF\x00\x00\x00\x00")
    temp_root = tmp_path / "validate_tmp"

    run_calls = []

    def fake_validate_run(cmd, **kwargs):
        run_calls.append((cmd, kwargs.get("timeout")))
        if "--version" in cmd:
            return SimpleNamespace(returncode=0, stdout="crispasr v0.8.61\n", stderr="")
        # Verify the real 1.0 s 16 kHz mono PCM16 silent WAV was generated inside temp_root.
        wav_path = Path(cmd[cmd.index("-f") + 1])
        assert wav_path.is_file()
        assert wav_path.parent.parent == temp_root.resolve()
        with wave.open(str(wav_path), "rb") as wf:
            assert wf.getnchannels() == 1
            assert wf.getsampwidth() == 2
            assert wf.getframerate() == 16000
            assert wf.getnframes() == 16000
        assert cmd[cmd.index("--backend") + 1] == "qwen3"
        assert cmd[cmd.index("-l") + 1] == "en"
        assert cmd[cmd.index("--gpu-backend") + 1] == "cpu"
        assert "-ng" in cmd
        assert "-oj" in cmd
        assert "-np" in cmd
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(transcriber_mod, "run_program", fake_validate_run)

    transcriber = Qwen3AsrTranscriber(
        runtime_bin=str(runtime_bin),
        model_path=str(model_file),
        model_id="qwen3-asr-0.6b",
        device="cpu",
        temp_root=temp_root,
    )
    info = transcriber.validate_runtime()
    assert info["ok"] is True
    assert info["smokeInference"] is True
    assert info["runtimeVersion"] == "crispasr v0.8.61"
    assert transcriber.get_model_info()["loaded"] is True
    assert len(run_calls) == 2
    assert list(temp_root.iterdir()) == []

    # Failure during --version raises Qwen3AsrValidationError.
    monkeypatch.setattr(
        transcriber_mod,
        "run_program",
        lambda cmd, **kwargs: SimpleNamespace(returncode=1, stdout="", stderr="bad binary"),
    )
    with pytest.raises(Qwen3AsrValidationError, match="exited with code 1"):
        transcriber.validate_runtime()

    # Failure during smoke inference raises Qwen3AsrValidationError and cleans up temp dir.
    def fake_smoke_fail(cmd, **kwargs):
        if "--version" in cmd:
            return SimpleNamespace(returncode=0, stdout="crispasr v0.8.61\n", stderr="")
        return SimpleNamespace(returncode=3, stdout="", stderr="cuda init failed")

    monkeypatch.setattr(transcriber_mod, "run_program", fake_smoke_fail)
    with pytest.raises(Qwen3AsrValidationError, match="smoke inference exited with code 3"):
        transcriber.validate_runtime()
    assert list(temp_root.iterdir()) == []


def test_transcribe_file_deletes_chunk_wav_and_json_incrementally_and_supports_mid_prep_cancel(tmp_path, monkeypatch):
    audio = _write_pcm_wav(tmp_path / "clinic_inc.wav", duration_sec=52.0)
    runtime_bin = tmp_path / "crispasr.exe"
    runtime_bin.write_bytes(b"fake-crispasr")
    model_file = tmp_path / "qwen3-asr-0.6b-q4_k.gguf"
    model_file.write_bytes(b"GGUF\x00\x00\x00\x00")
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "inc_tmp"

    def fake_ffmpeg_run(cmd, **kwargs):
        if "null" in cmd:
            return SimpleNamespace(
                returncode=0,
                stdout="",
                stderr="[silencedetect] silence_start: 26.0\n[silencedetect] silence_end: 27.0\n",
            )
        _write_pcm_wav(Path(cmd[-1]), duration_sec=5.0)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", fake_ffmpeg_run)

    observed_files_per_chunk = []

    class InspectingPopen:
        def __init__(self, cmd, **kwargs):
            self.cmd = cmd
            self.returncode = 0
            wav_path = Path(cmd[cmd.index("-f") + 1])
            job_dir = wav_path.parent
            # Only the current chunk WAV should exist; prior WAV and JSON must already be deleted.
            observed_files_per_chunk.append(sorted(p.name for p in job_dir.iterdir()))

        def poll(self):
            return 0

        def communicate(self, timeout=None):
            prefix = Path(self.cmd[self.cmd.index("-of") + 1])
            Path(f"{prefix}.json").write_text(
                json.dumps({"result": {"language": "en"}, "text": "hello world"}),
                encoding="utf-8",
            )
            return "", ""

    monkeypatch.setattr(transcriber_mod.subprocess, "Popen", InspectingPopen)

    transcriber = Qwen3AsrTranscriber(
        runtime_bin=str(runtime_bin),
        model_path=str(model_file),
        ffmpeg_path=str(ffmpeg_bin),
        temp_root=temp_root,
    )
    transcriber.transcribe_file(str(audio), save_markdown=False)
    assert observed_files_per_chunk == [["chunk_0000.wav"], ["chunk_0001.wav"]]
    assert list(temp_root.iterdir()) == []

    # Mid-preparation cancellation during silencedetect must raise Qwen3AsrCancelledError and clean up.
    popen_called = False

    class NeverCalledPopen:
        def __init__(self, cmd, **kwargs):
            nonlocal popen_called
            popen_called = True

    def cancel_in_silencedetect(cmd, **kwargs):
        if "null" in cmd:
            transcriber.cancel()
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(chunking, "run_program", cancel_in_silencedetect)
    monkeypatch.setattr(transcriber_mod.subprocess, "Popen", NeverCalledPopen)

    with pytest.raises(Qwen3AsrCancelledError):
        transcriber.transcribe_file(str(audio), save_markdown=False)
    assert popen_called is False
    assert list(temp_root.iterdir()) == []


def test_bootstrap_validate_and_transcribe_cli(tmp_path, monkeypatch, capsys):
    audio = _write_pcm_wav(tmp_path / "visit.wav", duration_sec=6.0)
    runtime_bin = tmp_path / "crispasr.exe"
    runtime_bin.write_bytes(b"fake-crispasr")
    model_file = tmp_path / "qwen3.gguf"
    model_file.write_bytes(b"GGUF\x00\x00\x00\x00")
    ffmpeg_bin = tmp_path / "ffmpeg.exe"
    ffmpeg_bin.write_bytes(b"fake-ffmpeg")
    temp_root = tmp_path / "boot_tmp"
    out_md = tmp_path / "visit.md"

    monkeypatch.setattr(
        transcriber_mod,
        "run_program",
        lambda cmd, **kwargs: SimpleNamespace(returncode=0, stdout="crispasr 0.8.61\n", stderr=""),
    )
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("AVANEVIS_PACKAGED", "1")
    monkeypatch.setenv("PATH", "existing")
    rc = bootstrap.main([
        "--mode", "validate",
        "--runtime-bin", str(runtime_bin),
        "--model-path", str(model_file),
        "--model-id", "qwen3-asr-0.6b",
        "--device", "cpu",
    ])
    assert rc == 0
    captured = capsys.readouterr()
    assert bootstrap.os.environ["PATH"].split(bootstrap.os.pathsep) == [str(Path(sys.executable).parent), "existing"]
    val_json = json.loads(captured.out)
    assert val_json["ok"] is True
    assert val_json["runtimeVersion"] == "crispasr 0.8.61"
    progress_lines = [json.loads(line) for line in captured.err.strip().splitlines()]
    assert all(ev["type"] == "progress" and ev["feature"] == "transcription" for ev in progress_lines)
    monkeypatch.setattr(transcriber_mod, "run_program", chunking.run_program)

    monkeypatch.setattr(
        chunking,
        "run_program",
        lambda cmd, **kwargs: (
            _write_pcm_wav(Path(cmd[-1]), duration_sec=6.0)
            and SimpleNamespace(returncode=0, stdout="", stderr="")
        ),
    )

    class FakePopen:
        def __init__(self, cmd, **kwargs):
            self.cmd = cmd
            self.returncode = 0

        def poll(self):
            return 0

        def communicate(self, timeout=None):
            prefix = Path(self.cmd[self.cmd.index("-of") + 1])
            Path(f"{prefix}.json").write_text(
                json.dumps(
                    {
                        "result": {"language": "fa"},
                        "transcription": [
                            {"offsets": {"from": 0, "to": 5500}, "text": MIXED_FARSI_MEDICAL}
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            return "", ""

    monkeypatch.setattr(transcriber_mod.subprocess, "Popen", FakePopen)

    rc = bootstrap.main([
        "--mode", "transcribe",
        "--runtime-bin", str(runtime_bin),
        "--model-path", str(model_file),
        "--model-id", "qwen3-asr-0.6b",
        "--device", "cpu",
        "--audio-path", str(audio),
        "--language", "fa",
        "--context-terms", "hypertension, metformin 500mg",
        "--ffmpeg-path", str(ffmpeg_bin),
        "--temp-root", str(temp_root),
        "--output-markdown", str(out_md),
        "--title", "Clinic Visit",
        "--recorded-at=2026-07-09T23:30:05.123456",
    ])
    assert rc == 0
    captured = capsys.readouterr()
    out_json = json.loads(captured.out)
    assert out_json["text"] == MIXED_FARSI_MEDICAL
    assert out_json["detectedLanguage"] == "fa"
    assert out_json["title"] == "Clinic Visit"
    assert out_md.is_file()
    assert MIXED_FARSI_MEDICAL in out_md.read_text(encoding="utf-8")
    assert "**Date:** 2026-07-09 23:30:05\n" in out_md.read_text(encoding="utf-8")
    assert list(temp_root.iterdir()) == []


def test_parse_crispasr_output_ignores_requested_language_and_reads_native_detection(tmp_path):
    # CrispASR v0.8.61 emits `"crispasr": {"language": "fa"}` rather than `"result"`.
    json_nested = tmp_path / "nested_lang.json"
    json_nested.write_text(
        json.dumps(
            {
                "crispasr": {"backend": "qwen3", "language": "fa"},
                "transcription": [
                    {"offsets": {"from": 0, "to": 2000}, "text": "سلام"}
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    segs, lang = parse_crispasr_output(json_nested, chunk_duration_sec=2.0)
    assert lang is None
    assert segs == [{"start": 0.0, "end": 2.0, "text": "سلام"}]

    # When JSON carries `"language": "auto"`, fall back to CrispASR stderr detection line.
    json_auto = tmp_path / "auto_lang.json"
    json_auto.write_text(
        json.dumps(
            {
                "crispasr": {"backend": "qwen3", "language": "auto"},
                "transcription": [
                    {"offsets": {"from": 0, "to": 2000}, "text": "سلام"}
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    segs_auto, lang_auto = parse_crispasr_output(
        json_auto,
        stderr_text="crispasr[qwen3]: detected 'persian' (p=1.000) via model output\n",
        chunk_duration_sec=2.0,
    )
    assert lang_auto == "fa"
    assert segs_auto == [{"start": 0.0, "end": 2.0, "text": "سلام"}]


@pytest.mark.parametrize("name, code", [
    ("Czech", "cs"), ("Danish", "da"), ("Greek", "el"),
    ("Finnish", "fi"), ("Filipino", "fil"), ("Hungarian", "hu"),
    ("Indonesian", "id"), ("Macedonian", "mk"), ("Malay", "ms"),
    ("Romanian", "ro"), ("Thai", "th"), ("Vietnamese", "vi"),
    ("Cantonese", "yue"), ("non", None), ("zz", None), ("Urdu", None),
])
def test_detected_language_names_from_cli(name, code, tmp_path):
    _, detected = parse_crispasr_output(
        tmp_path / "missing.json",
        stderr_text=f"crispasr[qwen3]: detected '{name}' (p=1.000) via model output\n",
    )
    assert detected == code


@pytest.mark.parametrize("model_id", ["qwen3-asr-0.6b", "qwen3-asr-1.7b"])
@pytest.mark.parametrize("on", [True, False])
def test_the_table_says_for_each_model_whether_it_hears_quiet_speech_raised(tmp_path, monkeypatch, model_id, on):
    for name in ("qwen3-asr-0.6b", "qwen3-asr-1.7b"):
        monkeypatch.setitem(transcriber_mod.EVENED_OUT, name, on == (name == model_id))
    transcriber = Qwen3AsrTranscriber(runtime_bin="runtime", model_path="model", model_id=model_id)
    transcriber._loaded = True
    monkeypatch.setattr(chunking, "resolve_ffmpeg_path", lambda path: "ffmpeg")
    asked = []

    def decode(source, target, *, raise_quiet, **kwargs):
        asked.append(raise_quiet)
        return _write_pcm_wav(Path(target), duration_sec=5.0)

    monkeypatch.setattr(chunking, "decode_heard_chunk", decode)
    monkeypatch.setattr(transcriber, "_run_chunk", lambda chunk, **kwargs: ([], "en"))
    transcriber.transcribe_file(str(_write_pcm_wav(tmp_path / "short.wav", duration_sec=5.0)), save_markdown=False)
    assert asked == [on]
