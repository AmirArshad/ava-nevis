"""How much of a recording can be read, against what its file states. With the real FFmpeg."""

from __future__ import annotations

import shutil
import subprocess

import pytest

from transcription.readable_audio import measure, read_stated_seconds

FFMPEG = shutil.which("ffmpeg")
needs_ffmpeg = pytest.mark.skipif(FFMPEG is None, reason="needs ffmpeg")


def _make(path, *codec, late=0):
    subprocess.run([FFMPEG, "-nostdin", "-v", "error", *(["-itsoffset", str(late)] if late else []), "-f", "lavfi", "-i",
                    "anoisesrc=d=30:a=0.3:r=48000", *codec, str(path)], check=True)
    return path


@needs_ffmpeg
@pytest.mark.parametrize(("name", "codec", "late"), [
    ("a.wav", (), 0), ("a.flac", (), 0), ("a.m4a", (), 0), ("late.mka", ("-c:a", "flac"), 3), ("late.m4a", (), 3), ("a.aac", (), 0),
])
def test_a_whole_file_is_never_called_damaged(tmp_path, name, codec, late):
    found = measure(str(_make(tmp_path / name, *codec, late=late)), FFMPEG)
    assert not found["isPartlyReadable"] and found["missingSeconds"] is None, found
    assert abs(found["readableSeconds"] - 30) < 0.1


@needs_ffmpeg
@pytest.mark.parametrize("name", ["a.flac", "a.m4a"])
@pytest.mark.parametrize(("start", "end"), [(0.3, 0.6), (0.5, 0.97)])
def test_a_missing_piece_counts_wherever_it_is(tmp_path, name, start, end):
    path = _make(tmp_path / name)
    data = bytearray(path.read_bytes())
    first, last = int(len(data) * start), int(len(data) * end)
    data[first:last] = bytes(last - first)
    path.write_bytes(data)
    found = measure(str(path), FFMPEG)
    assert found["isPartlyReadable"] and abs(found["statedSeconds"] - 30) < 0.1, found
    assert abs(found["missingSeconds"] - (30 - found["readableSeconds"])) < 0.2, found


@pytest.mark.parametrize(("report", "seconds"), [
    ("  Duration: 01:02:03.50, start: 0.000000, bitrate: 1 kb/s\n  Stream #0:0: Audio: opus\n", 3723.5),
    ("  Duration: 00:00:33.00, start: 3.000000, bitrate: 1 kb/s\n", 30.0),
    ("  Duration: 00:00:30.00, bitrate: 1 kb/s\n  Stream #0:1: Video: mjpeg, 64x64 (attached pic)\n", 30.0),
    ("  Duration: 00:00:30.00, start: 0.000000\n  Stream #0:0(und): Video: h264, 64x64\n", None),
    ("[mp3] Estimating duration from bitrate, this may be inaccurate\n  Duration: 00:00:30.00, start: 0.0\n", None),
    ("  Duration: N/A, start: 0.000000\n", None), ("", None),
])
def test_only_a_length_that_the_file_states_counts(report, seconds):
    assert read_stated_seconds(report) == seconds


@needs_ffmpeg
def test_an_opus_file_that_states_no_length_is_damaged_unless_its_saved_length_is_there(tmp_path):
    """Every whole Opus file states its length at its end. A live WebM file never does."""
    whole = _make(tmp_path / "a.opus", "-c:a", "libopus")
    assert not measure(str(whole), FFMPEG)["isPartlyReadable"]
    live = _make(tmp_path / "a.webm", "-c:a", "libopus", "-live", "1")
    assert measure(str(live), FFMPEG)["statedSeconds"] is None and not measure(str(live), FFMPEG)["isPartlyReadable"]

    data = whole.read_bytes()
    first = int(len(data) * 0.6)
    whole.write_bytes(data[:first] + bytes(len(data) - first))
    found = measure(str(whole), FFMPEG)
    assert found["statedSeconds"] is None and found["isPartlyReadable"] and found["missingSeconds"] is None, found
    assert measure(str(whole), FFMPEG, 30.0)["isPartlyReadable"]
    assert not measure(str(whole), FFMPEG, found["readableSeconds"])["isPartlyReadable"]


@needs_ffmpeg
@pytest.mark.parametrize("saved", [None, 30.0])
def test_a_file_that_cannot_be_opened_is_neither_whole_nor_damaged(tmp_path, saved):
    # A lock can end before the engine reads the file, so nobody may take it for whole.
    with pytest.raises(OSError):
        measure(str(tmp_path / "gone.opus"), FFMPEG, saved)


@needs_ffmpeg
def test_a_file_without_anything_to_read_is_damaged_when_its_length_was_saved(tmp_path):
    path = tmp_path / "zeros.opus"
    path.write_bytes(bytes(100_000))
    assert measure(str(path), FFMPEG, 30.0)["isPartlyReadable"]
