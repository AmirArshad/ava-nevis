"""Raw audio that lies in the recordings folder: a scan removes it only when the finished file surely holds it."""

from __future__ import annotations

import errno
import io
import json
import os
import wave
from pathlib import Path

import pytest

from backend.meeting_manager import MeetingManager
from meetings import recently_deleted_io, scan_import

STEM = "recording_2026-01-02T03-04-05"


def wav_bytes(seconds: float, level: int = 1) -> bytes:
    data = io.BytesIO()
    with wave.open(data, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(8000)
        out.writeframes(bytes([level, 0]) * int(8000 * seconds))
    return data.getvalue()


@pytest.fixture
def folder(tmp_path):
    return MeetingManager(str(tmp_path / "recordings")).recordings_dir


def scan_twice(folder: Path):
    for _ in range(2):
        manager = MeetingManager(str(folder))
        manager.scan_and_sync_recordings()
    return [Path(row["audioPath"]).name for row in json.loads((folder / "meetings.json").read_text(encoding="utf-8"))]


def refuse_replace(monkeypatch, source: Path):
    """The raw file cannot get another name, as when another program holds it open on Windows."""
    real_replace, real_rename = Path.replace, os.rename

    def refuse(real):
        def rename(first, second, *args, **options):
            if Path(first) == source:
                raise PermissionError(errno.EACCES, "in use")
            return real(first, second, *args, **options)
        return rename

    monkeypatch.setattr(Path, "replace", refuse(real_replace))
    monkeypatch.setattr(os, "rename", refuse(real_rename))


def fill_the_disk(monkeypatch, limit: int):
    """Every file that is opened for writing takes ``limit`` bytes in all, then the disk is full."""
    real_write = os.write
    real_fdopen, real_open = os.fdopen, io.open
    written = {"bytes": 0}

    class Full(io.RawIOBase):
        def __init__(self, number):
            self._number = number

        def writable(self):
            return True

        def fileno(self):
            return self._number

        def write(self, data):
            room = limit - written["bytes"]
            if room <= 0:
                raise OSError(errno.ENOSPC, "No space left on device")
            count = real_write(self._number, bytes(data)[:room])
            written["bytes"] += count
            return count

        def close(self):
            if not self.closed:
                super().close()
                os.close(self._number)

    def fdopen(number, mode="r", *args, **options):
        return io.BufferedWriter(Full(number)) if mode == "wb" else real_fdopen(number, mode, *args, **options)

    def open_file(path, mode="r", *args, **options):
        if mode == "wb":
            return io.BufferedWriter(Full(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC)))
        return real_open(path, mode, *args, **options)

    monkeypatch.setattr(os, "fdopen", fdopen)
    monkeypatch.setattr("builtins.open", open_file)
    monkeypatch.setattr(io, "open", open_file)


def test_a_copy_that_a_full_disk_cuts_short_does_not_pass_for_the_recording(folder, monkeypatch):
    raw = folder / f"{STEM}.pcm.tmp"
    sound = wav_bytes(10)
    raw.write_bytes(sound)
    with monkeypatch.context() as patch:
        refuse_replace(patch, raw)
        fill_the_disk(patch, 5000)
        result = scan_import.recover_or_cleanup_recorder_temps(folder)
    assert result["recovered"] == 0 and result["skipped"] == 1
    assert [path.name for path in folder.iterdir() if path.suffix in (".wav", ".tmp")] == [raw.name]
    assert scan_twice(folder) == [f"{STEM}.wav"]
    assert (folder / f"{STEM}.wav").read_bytes() == sound


def test_a_raw_file_that_is_in_use_is_copied_whole_and_goes_later(folder, monkeypatch):
    raw = folder / f"{STEM}.pcm.tmp"
    sound = wav_bytes(2)
    raw.write_bytes(sound)
    with monkeypatch.context() as patch:
        refuse_replace(patch, raw)
        real_unlink = Path.unlink

        def unlink(path, *args, **options):
            if path == raw:
                raise PermissionError(errno.EACCES, "in use")
            return real_unlink(path, *args, **options)

        patch.setattr(Path, "unlink", unlink)
        assert scan_import.recover_or_cleanup_recorder_temps(folder)["recovered"] == 1
    assert raw.read_bytes() == (folder / f"{STEM}.wav").read_bytes() == sound
    assert scan_twice(folder) == [f"{STEM}.wav"]
    assert not raw.exists() and (folder / f"{STEM}.wav").read_bytes() == sound


def test_a_copy_that_is_not_the_same_as_the_raw_file_is_not_kept(folder, monkeypatch):
    raw = folder / f"{STEM}.pcm.tmp"
    sound = wav_bytes(2)
    raw.write_bytes(sound)
    with monkeypatch.context() as patch:
        refuse_replace(patch, raw)
        real_unlink = Path.unlink

        def unlink(path, *args, **options):
            if path != raw:
                raise PermissionError(errno.EACCES, "in use")
            return real_unlink(path, *args, **options)

        # The copy differs, and nothing that was written can be removed again.
        patch.setattr(recently_deleted_io, "same_bytes", lambda first, second: False)
        patch.setattr(Path, "unlink", unlink)
        assert scan_import.recover_or_cleanup_recorder_temps(folder)["recovered"] == 0
    assert raw.read_bytes() == sound and not (folder / f"{STEM}.wav").exists()


def test_a_finished_wav_is_never_written_over_by_raw_audio(folder):
    finished, raw = folder / f"{STEM}.wav", folder / f"{STEM}.pcm.tmp"
    finished.write_bytes(wav_bytes(2, level=7))
    raw.write_bytes(wav_bytes(2, level=1))
    scan_twice(folder)
    assert finished.read_bytes() == wav_bytes(2, level=7)
    assert not raw.exists(), "the finished file is as long"


# --- Which finished file is good enough to let the raw audio go -------------------------------------


@pytest.mark.parametrize("ending", ["_temp.wav", ".temp.wav", ".pcm.tmp"])
def test_a_file_that_a_person_named_like_raw_audio_stays(folder, ending):
    mine, other = wav_bytes(3, level=5), wav_bytes(3, level=9)
    (folder / "interview.wav").write_bytes(mine)
    (folder / f"interview{ending}").write_bytes(other)
    scan_twice(folder)
    assert (folder / "interview.wav").read_bytes() == mine
    assert (folder / f"interview{ending}").read_bytes() == other


def cut_wav() -> bytes:
    """What a copy leaves that broke off: the start still says that it is 10 seconds long."""
    return wav_bytes(10)[:4000]


@pytest.mark.parametrize("ending", ["_temp.wav", ".pcm.tmp"])
@pytest.mark.parametrize(("name", "finished"), [
    (f"{STEM}.opus", b""), (f"{STEM}.wav", b""), (f"{STEM}.opus", b"OggS cut off"),
    (f"{STEM}.wav", cut_wav()), (f"{STEM}.wav", wav_bytes(4)),
], ids=["empty opus", "empty wav", "cut opus", "cut wav", "shorter wav"])
def test_raw_audio_stays_beside_a_finished_file_that_does_not_hold_it(folder, name, finished, ending):
    raw = folder / f"{STEM}{ending}"
    raw.write_bytes(wav_bytes(10))
    (folder / name).write_bytes(finished)
    scan_twice(folder)
    assert raw.read_bytes() == wav_bytes(10)
    assert (folder / name).read_bytes() == finished


@pytest.mark.parametrize("ending", ["_temp.wav", ".temp.wav", ".pcm.tmp"])
def test_raw_audio_goes_when_the_finished_recording_is_whole(folder, ending):
    raw = folder / f"{STEM}{ending}"
    raw.write_bytes(wav_bytes(10))
    (folder / f"{STEM}.wav").write_bytes(wav_bytes(10))
    assert scan_twice(folder) == [f"{STEM}.wav"]
    assert not raw.exists()


def with_data_size(sound: bytes, size: int) -> bytes:
    """The same file with another length of the audio in its header."""
    return sound[:40] + size.to_bytes(4, "little") + sound[44:]


@pytest.mark.parametrize("ending", ["_temp.wav", ".temp.wav", ".pcm.tmp"])
@pytest.mark.parametrize(("raw_bytes", "finished"), [
    (with_data_size(wav_bytes(10), 0), wav_bytes(1)),
    (with_data_size(wav_bytes(11), 16000), wav_bytes(1)),
    (b"RIFF" + b"\1" * 5000, wav_bytes(10)),
    (wav_bytes(10), wav_bytes(10)[:-40]),
], ids=["header says nothing", "header says less", "no header", "finished file lost its last bytes"])
def test_raw_audio_stays_when_its_real_length_is_longer_or_not_known(folder, ending, raw_bytes, finished):
    raw = folder / f"{STEM}{ending}"
    raw.write_bytes(raw_bytes)
    (folder / f"{STEM}.wav").write_bytes(finished)
    scan_twice(folder)
    assert raw.read_bytes() == raw_bytes
    assert (folder / f"{STEM}.wav").read_bytes() == finished


@pytest.mark.parametrize("beside", [None, wav_bytes(10)], ids=["alone", "beside a finished file"])
def test_a_disk_error_removes_and_replaces_nothing(folder, monkeypatch, beside):
    raw, final = folder / f"{STEM}.pcm.tmp", folder / f"{STEM}.wav"
    raw.write_bytes(wav_bytes(4))
    if beside:
        final.write_bytes(beside)
    real_stat, real_lstat = os.stat, os.lstat
    # The listing still names the files, but nothing can be asked about them.
    monkeypatch.setattr(scan_import, "iter_recorder_temp_audio_files", lambda _folder: [raw])

    def broken(real):
        def ask(path, *args, **options):
            if isinstance(path, (str, os.PathLike)) and Path(path) in (raw, final):
                raise OSError(errno.EIO, "disk error")
            return real(path, *args, **options)
        return ask

    with monkeypatch.context() as patch:
        patch.setattr(os, "stat", broken(real_stat))
        patch.setattr(os, "lstat", broken(real_lstat))
        assert scan_import.recover_or_cleanup_recorder_temps(folder)["skipped"] == 1
    assert raw.read_bytes() == wav_bytes(4)
    assert final.exists() is bool(beside) and (not beside or final.read_bytes() == beside)
