import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.transcription import captions as captions_module
from backend.transcription.captions import (
    CAPTIONS_SCHEMA_VERSION,
    MAX_CUE_CHARS,
    MAX_CUE_DURATION_MS,
    MIN_CUE_DURATION_MS,
    build_caption_cues,
    build_captions_payload,
    captions_sidecar_path_for_audio,
    hash_transcript_text,
    normalize_caption_engine,
    validate_captions_payload,
    write_captions_sidecar_atomic,
    write_text_atomic,
)


def test_hash_transcript_text_normalizes_line_endings():
    lf = "# Transcript\n\nHello world.\nLine two.\n"
    crlf = "# Transcript\r\n\r\nHello world.\r\nLine two.\r\n"
    cr = "# Transcript\r\rHello world.\rLine two.\r"

    digest = hash_transcript_text(lf)
    assert digest.startswith("sha256:")
    assert len(digest) == len("sha256:") + 64
    assert hash_transcript_text(crlf) == digest
    assert hash_transcript_text(cr) == digest
    assert hash_transcript_text(None) == hash_transcript_text("")


def test_normalize_caption_engine_maps_aliases_and_rejects_unknown():
    assert normalize_caption_engine("lightning-whisper-mlx") == "mlx-whisper"
    assert normalize_caption_engine("MLX") == "mlx-whisper"
    assert normalize_caption_engine(" mlx-whisper ") == "mlx-whisper"
    assert normalize_caption_engine("faster") == "faster-whisper"
    assert normalize_caption_engine("faster-whisper") == "faster-whisper"
    assert normalize_caption_engine("parakeet") == "parakeet"

    for bad in ("", "whisper", "cloud", None):
        with pytest.raises(ValueError, match="Unsupported caption engine"):
            normalize_caption_engine(bad)


def test_sidecar_path_helpers(tmp_path):
    audio = tmp_path / "meeting_20260101_120000.opus"
    assert captions_sidecar_path_for_audio(audio) == tmp_path / "meeting_20260101_120000.captions.json"


def test_build_caption_cues_word_timed_leading_space_objects_attach_punctuation():
    words = [
        SimpleNamespace(word=" Hello", start=0.10, end=0.45),
        SimpleNamespace(word=" world", start=0.45, end=0.90),
        SimpleNamespace(word=",", start=0.90, end=0.95),
        SimpleNamespace(word=" next", start=1.00, end=1.40),
    ]
    cues, precision = build_caption_cues([{"start": 0.1, "end": 1.4, "text": "Hello world, next", "words": words}])

    assert precision == "word"
    assert cues == [
        {
            "startMs": 100,
            "endMs": 1400,
            "text": "Hello world, next",
        }
    ]


def test_build_caption_cues_word_timed_without_leading_spaces_never_glues_words():
    words = [
        SimpleNamespace(word="Hello", start=0.0, end=0.4),
        SimpleNamespace(word="world", start=0.4, end=0.8),
        SimpleNamespace(word="again", start=0.8, end=1.2),
    ]
    cues, precision = build_caption_cues([{"start": 0.0, "end": 1.2, "text": "Hello world again", "words": words}])

    assert precision == "word"
    assert cues == [
        {
            "startMs": 0,
            "endMs": 1200,
            "text": "Hello world again",
        }
    ]


def test_build_caption_cues_dict_words_flush_on_speaker_duration_and_char_limits():
    words = [
        {"text": "Speaker", "startMs": 0, "endMs": 400, "speaker": "Speaker 1"},
        {"text": "one", "startMs": 400, "endMs": 800, "speaker": "Speaker 1"},
        {"text": ".", "startMs": 800, "endMs": 850, "joinNoSpace": True, "speaker": "Speaker 1"},
        {"text": "Speaker", "startMs": 900, "endMs": 1300, "speaker": "Speaker 2"},
        {"text": "two", "startMs": 1300, "endMs": 1700, "speaker": "Speaker 2"},
        # Pushes duration past MAX_CUE_DURATION_MS (900 -> 8500 = 7600ms > 7000ms)
        {"text": "continues", "startMs": 8100, "endMs": 8500, "speaker": "Speaker 2"},
        # Pushes char count past MAX_CUE_CHARS
        {"text": "x" * 78, "startMs": 8600, "endMs": 9200, "speaker": "Speaker 2"},
    ]
    cues, precision = build_caption_cues([{"start": 0.0, "end": 9.2, "text": "ignored", "words": words}])

    assert precision == "word"
    assert len(cues) == 4
    assert cues[0] == {"startMs": 0, "endMs": 850, "text": "Speaker one.", "speaker": "Speaker 1"}
    assert cues[1] == {"startMs": 900, "endMs": 1700, "text": "Speaker two", "speaker": "Speaker 2"}
    assert cues[2] == {"startMs": 8100, "endMs": 8500, "text": "continues", "speaker": "Speaker 2"}
    assert cues[3] == {"startMs": 8600, "endMs": 9200, "text": "x" * 78, "speaker": "Speaker 2"}


def test_build_caption_cues_segment_only_preserves_long_text_and_duration():
    long_text = (
        "We reviewed the Q3 roadmap in detail, covering onboarding delays and API limits. "
        "Then we agreed on concrete next steps for every engineering team before Friday."
    )
    cues, precision = build_caption_cues(
        [
            {
                "start": 0.0,
                "end": 18.0,
                "text": long_text,
                "speaker": "Speaker 1",
            }
        ],
        audio_duration=18.0,
    )

    assert precision == "segment"
    assert cues == [{"startMs": 0, "endMs": 18000, "text": long_text, "speaker": "Speaker 1"}]


def test_build_caption_cues_cjk_no_space_text_and_clamps_overlapping_negative_inputs():
    cjk_text = "今天下午我们一起讨论了产品发布计划并且确认了测试时间节点和交付标准" * 4
    cues, precision = build_caption_cues(
        [
            {"start": 5.0, "end": 5.5, "text": "Second overlapping item"},
            {"start": -1.5, "end": 5.1, "text": "First clamped item"},
            {"start": 5.5, "end": 20.0, "text": cjk_text},
        ],
        audio_duration=20.0,
    )

    assert precision == "segment"
    assert cues[0]["startMs"] == 0
    assert cues[0]["text"] == "First clamped item"
    prev_end = 0
    for cue in cues:
        assert cue["startMs"] >= prev_end
        assert cue["endMs"] - cue["startMs"] >= MIN_CUE_DURATION_MS
        prev_end = cue["endMs"]
    assert "".join(c["text"] for c in cues[2:]) == cjk_text


def test_validate_captions_payload_enforces_schema_and_invariants():
    valid_hash = hash_transcript_text("hello")
    valid_payload = build_captions_payload(
        source_transcript_hash=valid_hash,
        engine="faster",
        cues=[{"startMs": 0, "endMs": 500, "text": "hello", "speaker": "Speaker 1"}],
        timing_precision="word",
    )
    assert valid_payload["schemaVersion"] == CAPTIONS_SCHEMA_VERSION
    assert valid_payload["engine"] == "faster-whisper"
    assert validate_captions_payload(valid_payload, expected_transcript_hash=valid_hash, require_non_empty=True) == (True, None)

    invalid_cases = [
        (["not-a-dict"], {}),
        ({**valid_payload, "schemaVersion": 2}, {}),
        ({**valid_payload, "schemaVersion": True}, {}),
        ({**valid_payload, "sourceTranscriptHash": "sha256:not-hex"}, {}),
        ({**valid_payload, "sourceTranscriptHash": valid_hash.upper()}, {}),
        (valid_payload, {"expected_transcript_hash": hash_transcript_text("different")}),
        ({**valid_payload, "engine": "not a name"}, {}),
        ({**valid_payload, "timingPrecision": "char"}, {}),
        ({**valid_payload, "cues": "not-a-list"}, {}),
        ({**valid_payload, "cues": []}, {"require_non_empty": True}),
        ({**valid_payload, "cues": [{"startMs": 100, "endMs": 100, "text": "zero"}]}, {}),
        ({**valid_payload, "cues": [{"startMs": 500, "endMs": 600, "text": "a"}, {"startMs": 550, "endMs": 700, "text": "b"}]}, {}),
        ({**valid_payload, "cues": [{"startMs": -1, "endMs": 200, "text": "neg"}]}, {}),
        ({**valid_payload, "cues": [{"startMs": 0, "endMs": 200, "text": "   "}]}, {}),
        ({**valid_payload, "cues": [{"startMs": 0, "endMs": 200, "text": "ok", "speaker": ""}]}, {}),
        ({**valid_payload, "cues": [{"startMs": 0, "endMs": 200, "text": "ok", "speaker": "   "}]}, {}),
    ]

    for payload, kwargs in invalid_cases:
        ok, reason = validate_captions_payload(payload, **kwargs)
        assert ok is False
        assert isinstance(reason, str) and reason


def test_validate_captions_payload_allows_empty_cues_when_not_required():
    valid_hash = hash_transcript_text("silent")
    payload = build_captions_payload(
        source_transcript_hash=valid_hash,
        engine="parakeet",
        cues=[],
        timing_precision="segment",
    )
    assert validate_captions_payload(payload, expected_transcript_hash=valid_hash, require_non_empty=False) == (True, None)


def test_write_captions_sidecar_atomic_writes_valid_json_without_tmp_files(tmp_path):
    target = tmp_path / "nested" / "meeting.captions.json"
    payload = build_captions_payload(
        source_transcript_hash=hash_transcript_text("sample"),
        engine="mlx",
        cues=[{"startMs": 0, "endMs": 1000, "text": "Sample cue"}],
        timing_precision="segment",
    )

    written = write_captions_sidecar_atomic(target, payload)
    assert written == target
    assert json.loads(target.read_text(encoding="utf-8")) == payload
    assert list(target.parent.glob("*.tmp")) == []


def test_write_text_atomic_writes_the_same_bytes_as_write_text(tmp_path):
    text = "# Weekly\n\nGrüße, سلام.\n"
    (tmp_path / "plain.md").write_text(text, encoding="utf-8")
    write_text_atomic(tmp_path / "atomic.md", text)
    assert (tmp_path / "atomic.md").read_bytes() == (tmp_path / "plain.md").read_bytes()


@pytest.mark.parametrize("step", ["write", "fsync", "replace"])
@pytest.mark.parametrize("before", [None, "old"])
def test_write_text_atomic_leaves_the_old_file_when_interrupted(tmp_path, monkeypatch, step, before):
    target = tmp_path / "weekly.md"
    if before is not None:
        target.write_text(before, encoding="utf-8")
    text = "new"
    if step == "write":
        text = "new \ud800"  # Cannot be encoded, so the write itself fails.
    else:
        def stop(*_args):
            raise OSError("disk full")

        monkeypatch.setattr(captions_module.os, step, stop)
    with pytest.raises((OSError, UnicodeError)):
        write_text_atomic(target, text)
    assert [path.name for path in tmp_path.iterdir()] == ([] if before is None else ["weekly.md"])
    if before is not None:
        assert target.read_text(encoding="utf-8") == before


def test_mlx_dictionary_word_tokens_preserve_internal_joining():
    words = [
        {"word": " Hello", "start": 0.0, "end": 0.2},
        {"word": " wor", "start": 0.2, "end": 0.4},
        {"word": "ld", "start": 0.4, "end": 0.6},
    ]
    cues, precision = build_caption_cues([{"text": "Hello world", "words": words}])
    assert precision == "word"
    assert cues[0]["text"] == "Hello world"


def test_write_text_atomic_waits_for_a_file_that_is_locked_for_a_moment(tmp_path, monkeypatch):
    replace = captions_module.os.replace
    refusals = [PermissionError("locked"), PermissionError("locked")]

    def locked_twice(source, target):
        if refusals:
            raise refusals.pop()
        replace(source, target)

    monkeypatch.setattr(captions_module.os, "replace", locked_twice)
    write_text_atomic(tmp_path / "weekly.md", "new")
    assert refusals == []
    assert [path.name for path in tmp_path.iterdir()] == ["weekly.md"]


def test_timings_of_any_well_formed_engine_name_are_read_but_only_our_own_are_written():
    fixture = Path(__file__).parents[1] / "fixtures" / "caption-engine-names.json"
    names = json.loads(fixture.read_text(encoding="utf-8"))
    payload = {
        "schemaVersion": 1, "sourceTranscriptHash": hash_transcript_text("text"), "timingPrecision": "segment",
        "cues": [{"startMs": 0, "endMs": 1000, "text": "Hello"}],
    }
    for expected, engines in ((True, names["readable"]), (False, names["refused"])):
        for engine in engines:
            assert validate_captions_payload({**payload, "engine": engine})[0] is expected, repr(engine)
    with pytest.raises(ValueError, match="Unsupported caption engine"):
        normalize_caption_engine("apple-speech")


def test_captions_with_one_start_keep_their_order():
    segments = [{"start": 1.0, "end": end, "text": text} for end, text in ((4.0, "Yes."), (2.4, "Sir."))]
    cues, _ = build_caption_cues([*segments, {"start": 5.0, "end": 6.0, "text": "Go."}], audio_duration=8.0)
    assert [cue["text"] for cue in cues] == ["Yes.", "Sir.", "Go."]


@pytest.mark.parametrize("words, duration, expected", [
    # A word at the very end, alone and behind another one.
    ([(1.0, 1.0, "end")], 1.0, [(900, 1000, "end")]),
    ([(0.2, 0.95, "the"), (0.98, 1.0, "end")], 1.0, [(200, 900, "the"), (900, 1000, "end")]),
    # Many short ones there: each keeps its text and its place in the order.
    ([(0.9, 1.0, "a"), (0.95, 1.0, "b"), (1.0, 1.0, "c")], 1.0, [(700, 800, "a"), (800, 900, "b"), (900, 1000, "c")]),
    # A recording that is shorter than its captions need.
    ([(0.0, 0.05, "a"), (0.05, 0.05, "b")], 0.05, [(0, 25, "a"), (25, 50, "b")]),
    # Nothing else moves.
    ([(0.2, 0.3, "a"), (3.0, 3.0, "b")], 4.0, [(200, 300, "a"), (3000, 3100, "b")]),
])
def test_no_caption_ends_after_the_recording_and_none_is_lost(words, duration, expected):
    # Another speaker for each word, so that each is a caption of its own.
    segments = [{"start": start, "end": end, "text": text, "speaker": f"Speaker {index % 2 + 1}",
                 "words": [{"start": start, "end": end, "text": text}]} for index, (start, end, text) in enumerate(words)]
    cues, _ = build_caption_cues(segments, audio_duration=duration)
    assert [(cue["startMs"], cue["endMs"], cue["text"]) for cue in cues] == expected
    build_captions_payload(source_transcript_hash=hash_transcript_text("x"), engine="parakeet", cues=cues)
