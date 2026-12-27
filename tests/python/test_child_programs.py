"""What FFmpeg and the other child programs print, and what they get as input."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from backend.diarization import audio_prep, speakrs_runner
from backend.transcription import cuda_probe, parakeet_transcriber, qwen3_asr_chunking
from backend.transcription.parakeet_transcriber import ParakeetTranscriber

# "Réunion" in an old one-byte tag is no valid UTF-8. Real bytes from a real child, whatever the code page is.
PRINTS_AN_OLD_TAG = (
    "import sys; sys.stderr.buffer.write(b'title: R\\xe9union\\n  Duration: 00:00:01.00, start: 0\\n')"
)


@pytest.fixture
def children(monkeypatch):
    """Runs the script of the test in place of each program, and keeps how it was started."""
    real = subprocess.Popen
    started = []

    class Child(real):
        script = PRINTS_AN_OLD_TAG

        def __init__(self, args, **kwargs):
            started.append((args, kwargs.get("stdin")))
            super().__init__([sys.executable, "-c", Child.script], **kwargs)

    monkeypatch.setattr(subprocess, "Popen", Child)
    started_with = lambda: [stdin for _args, stdin in started]
    return Child, started_with


def _transcriber(tmp_path, *, ffprobe="missing-ffprobe"):
    return ParakeetTranscriber(model_dir="unused", adapter_id="parakeet-onnx-cpu-v1", ffmpeg="ffmpeg",
                               ffprobe=str(ffprobe), decode_temp_dir=str(tmp_path))


def test_the_length_is_read_although_the_tag_is_no_utf8(tmp_path, children):
    assert _transcriber(tmp_path)._duration("meeting.opus") == 1.0


def test_ffprobe_may_print_a_tag_that_is_no_utf8(tmp_path, children):
    ffprobe = tmp_path / "ffprobe"
    ffprobe.write_bytes(b"")
    children[0].script = "import sys; print(2.5); sys.stderr.buffer.write(b'R\\xe9union')"
    assert _transcriber(tmp_path, ffprobe=ffprobe)._duration("meeting.opus") == 2.5


def test_speaker_audio_is_prepared_although_the_tag_is_no_utf8(tmp_path, children):
    source = tmp_path / "meeting.mp3"
    source.write_bytes(b"mp3")
    target = tmp_path / "meeting.diarization.16k.wav"
    children[0].script = f"{PRINTS_AN_OLD_TAG}; open({str(target)!r}, 'wb').close()"
    assert audio_prep.prepare_diarization_audio(str(source), str(tmp_path)) == target


def test_no_child_program_shares_the_input_of_its_parent(tmp_path, children):
    """A program that reads the shared input can take what was meant for its parent, or wait for ever."""
    child, started_with = children
    source = tmp_path / "meeting.mp3"
    source.write_bytes(b"mp3")
    transcriber = _transcriber(tmp_path, ffprobe=source)
    transcriber._duration(str(source))
    transcriber._decode_window_ffmpeg(str(source), 0.0, 1.0)
    with pytest.raises(parakeet_transcriber.InvalidParakeetOutput):
        transcriber._ensure_pcm_source(str(source))
    with pytest.raises(RuntimeError):
        audio_prep.prepare_diarization_audio(str(source), str(tmp_path))
    qwen3_asr_chunking.run_program(["crispasr"], timeout=30)
    speakrs_runner.spawn_speakrs_cli(Path("speakrs"), source, env=dict(os.environ)).communicate()
    child.script = "print('GPU, 610.57, 8.9')"
    assert cuda_probe.probe_nvidia_smi_devices()[0]["name"] == "GPU"
    assert started_with() == [subprocess.DEVNULL] * 8
