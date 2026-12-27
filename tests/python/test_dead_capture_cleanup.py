"""Which captures the start-up search and the History scan may delete, and which they never touch."""

from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest
from filelock import FileLock

import backend.audio.streaming_post_processor as spp
from backend.audio.capture_manifest import (
    CaptureManifestCoordinator,
    MANIFEST_FILENAME,
    SESSION_LOCK_FILENAME,
)
from backend.audio.capture_recovery import (
    list_interrupted_captures,
    list_recovery_handoffs,
    recover_capture,
    write_recovery_handoff,
)
from backend.meetings.attention import library_attention
from backend.meetings.scan_import import recover_or_cleanup_recorder_temps
from recorder_process import PLATFORMS, SELECTION, RecorderProcess

CLEANERS = {"start-up": list_interrupted_captures, "scan": recover_or_cleanup_recorder_temps}


@pytest.fixture(params=CLEANERS)
def clean(request):
    return CLEANERS[request.param]


def make_capture(root, stem="recording_a", *, committed=0, on_disk=0, state="recording"):
    coordinator = CaptureManifestCoordinator.create(
        root / f"{stem}.wav", started_at_ns=1, started_at_iso="2026-12-01T09:30:00.000Z")
    coordinator.set_processing_profile("linux-v1")
    coordinator.add_track("mic", sample_rate=48000, channels=2, dtype="<f4")
    if on_disk or committed:
        (coordinator.session_dir / "mic_0000.pcm.part").write_bytes(b"\1" * 8 * max(on_disk, committed))
    if committed:
        coordinator.commit_track("mic", ["mic_0000.pcm.part"], committed)
    coordinator.set_state(state)
    return coordinator


# --- handoffs --------------------------------------------------------------------------------------


@pytest.mark.parametrize("fault", ["broken", "list", "no-audio", "bad-name", "link", "nested", "surrogate"])
def test_one_bad_handoff_does_not_hide_the_others(tmp_path, fault, capsys):
    for stem in ("recording_a", "recording_c"):
        audio = tmp_path / f"{stem}.opus"
        audio.write_bytes(b"opus")
        write_recovery_handoff(tmp_path, stem, str(audio), 1.0, SELECTION)
    bad = tmp_path / "recording_b.recovery-request.json"
    if fault == "link":
        try:
            bad.symlink_to(tmp_path / "recording_a.recovery-request.json")
        except OSError:
            pytest.skip("no symlinks here")
    elif fault == "no-audio":
        write_recovery_handoff(tmp_path, "recording_b", str(tmp_path / "recording_b.opus"), 1.0, SELECTION)
    elif fault == "bad-name":
        bad = tmp_path / "recording b.recovery-request.json"
        bad.write_text("{}")
    elif fault == "surrogate":
        audio = tmp_path / "recording_b.opus"
        audio.write_bytes(b"opus")
        write_recovery_handoff(tmp_path, "recording_b", str(audio), 1.0, SELECTION)
        bad.write_text(json.dumps({**json.loads(bad.read_text()), "note": "\ud83d"}))
    elif fault == "nested":
        bad.write_text("[" * 200_000)
    else:
        bad.write_text({"broken": '{"audioPath": ', "list": "[]"}[fault])
    assert [Path(item["audioPath"]).stem for item in list_recovery_handoffs(tmp_path)] == [
        "recording_a", "recording_c"]
    assert bad.name in capsys.readouterr().err
    assert os.path.lexists(bad)


# --- discarded sessions ----------------------------------------------------------------------------


@pytest.mark.parametrize("recovered", [True, False], ids=["recovered", "live"])
def test_a_discarded_session_is_never_finalized(tmp_path, recovered):
    coordinator = make_capture(tmp_path, committed=4800, state="discarded")
    session = coordinator.session_dir
    coordinator.close()
    with pytest.raises(spp.FinalizationError, match="discarded"):
        spp.finalize_capture(session, tmp_path / "recording_a.opus", recovered=recovered)
    assert json.loads((session / MANIFEST_FILENAME).read_text())["state"] == "discarded"
    assert sorted(path.name for path in tmp_path.iterdir() if path.suffix != ".lock") == [session.name]


def test_a_session_discarded_while_its_recovery_starts_is_not_accepted(tmp_path, monkeypatch):
    coordinator = make_capture(tmp_path, committed=4800)
    session, final = coordinator.session_dir, tmp_path / "recording_a.opus"
    coordinator.close()
    final.write_bytes(b"an older file")
    monkeypatch.setattr("backend.audio.capture_recovery.look_at_finished_file", lambda *_args: "sound")

    def discarded_meanwhile(*_args):
        other = CaptureManifestCoordinator.open_existing(session)
        other.set_state("discarded")
        other.close()
        return 0.1

    monkeypatch.setattr("backend.audio.capture_recovery.probe_audio_duration_seconds", discarded_meanwhile)
    result = recover_capture(tmp_path, session)
    assert result["cancelled"] is True and "audioPath" not in result
    assert not session.exists()


def test_a_discarded_session_that_is_still_in_use_is_left_alone(tmp_path, clean):
    coordinator = make_capture(tmp_path, committed=4800, state="discarded")
    before = {path.name for path in coordinator.session_dir.iterdir()}
    clean(tmp_path)
    assert {path.name for path in coordinator.session_dir.iterdir()} == before
    assert recover_capture(tmp_path, coordinator.session_dir)["cancelled"] is True
    assert {path.name for path in coordinator.session_dir.iterdir()} == before
    coordinator.close()
    clean(tmp_path)
    assert not coordinator.session_dir.exists()


def test_a_discarded_session_that_cannot_be_deleted_keeps_its_mark(tmp_path, clean, monkeypatch):
    coordinator = make_capture(tmp_path, committed=4800, state="discarded")
    coordinator.close()
    real = Path.unlink

    def unlink(path, *args, **kwargs):
        if path.name.endswith(".pcm.part"):
            raise PermissionError("in use")
        return real(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", unlink)
    clean(tmp_path)
    assert json.loads((coordinator.session_dir / MANIFEST_FILENAME).read_text())["state"] == "discarded"
    monkeypatch.undo()
    clean(tmp_path)
    assert not coordinator.session_dir.exists()


# --- captures without audio ------------------------------------------------------------------------


@pytest.mark.parametrize("state", ["recording", "finalizing", "error"])
def test_a_capture_without_any_audio_is_removed_when_nothing_uses_it(tmp_path, clean, state):
    coordinator = make_capture(tmp_path, state=state)
    (coordinator.session_dir / "mic_0000.pcm.part").touch()
    clean(tmp_path)
    assert coordinator.session_dir.is_dir(), "a recorder that has just started, or is held, owns it"
    coordinator.close()
    clean(tmp_path)
    assert not coordinator.session_dir.exists()
    assert list_interrupted_captures(tmp_path) == []


@pytest.mark.parametrize("doubt", ["committed", "committed-but-empty", "on-disk", "other-file", "complete", "broken", "odd-count"])
def test_any_doubt_keeps_a_capture(tmp_path, clean, doubt):
    coordinator = make_capture(
        tmp_path, committed=1 if doubt.startswith("committed") else 0, on_disk=1 if doubt == "on-disk" else 0,
        state="complete" if doubt == "complete" else "recording",
    )
    session = coordinator.session_dir
    coordinator.close()
    manifest = session / MANIFEST_FILENAME
    if doubt == "committed-but-empty":
        (session / "mic_0000.pcm.part").write_bytes(b"")
    elif doubt == "other-file":
        (session / "final.pcm.tmp").write_bytes(b"audio")
    elif doubt == "broken":
        manifest.write_text("{")
    elif doubt == "odd-count":
        data = json.loads(manifest.read_text())
        data["tracks"]["mic"]["committedFrames"] = None
        manifest.write_text(json.dumps(data))
    before = {path.name for path in session.iterdir()}
    clean(tmp_path)
    assert {path.name for path in session.iterdir()} >= before - {SESSION_LOCK_FILENAME}


def test_a_link_to_a_capture_elsewhere_is_not_followed(tmp_path, clean):
    elsewhere, recordings = tmp_path / "elsewhere", tmp_path / "recordings"
    elsewhere.mkdir()
    recordings.mkdir()
    coordinator = make_capture(elsewhere, state="discarded")
    coordinator.close()
    try:
        (recordings / "recording_a.capture").symlink_to(coordinator.session_dir, target_is_directory=True)
    except OSError:
        pytest.skip("no symlinks here")
    clean(recordings)
    assert (coordinator.session_dir / MANIFEST_FILENAME).is_file()


@pytest.mark.parametrize("platform", PLATFORMS)
def test_a_held_recorder_keeps_its_empty_capture_until_it_dies(tmp_path, platform, clean):
    recorder = RecorderProcess(platform, tmp_path / "meeting.wav", "--hold-capture")
    clean(tmp_path)
    assert (recorder.capture / MANIFEST_FILENAME).is_file()
    recorder.kill()
    clean(tmp_path)
    assert not recorder.capture.exists()


# --- a capture that is being created ---------------------------------------------------------------


@pytest.mark.parametrize("step", ["before-the-lock", "before-the-manifest"])
def test_a_capture_that_is_being_created_is_not_an_orphan(tmp_path, monkeypatch, clean, step):
    """The folder exists for a moment without its lock and its manifest, like a real orphan."""
    reached, go_on, made = threading.Event(), threading.Event(), []

    def wait(function):
        def waiting(*args, **kwargs):
            if threading.current_thread() is creator and (tmp_path / "recording_new.capture").exists():
                reached.set()
                assert go_on.wait(10)
            return function(*args, **kwargs)
        return waiting

    def create():
        made.append(CaptureManifestCoordinator.create(
            tmp_path / "recording_new.wav", started_at_ns=1, started_at_iso="2026-12-01T09:30:00.000Z"))

    creator = threading.Thread(target=create)
    if step == "before-the-lock":
        monkeypatch.setattr(FileLock, "acquire", wait(FileLock.acquire))
    else:
        real = CaptureManifestCoordinator._write_atomic_unlocked
        monkeypatch.setattr(CaptureManifestCoordinator, "_write_atomic_unlocked", wait(real))
    orphan = tmp_path / "recording_old.capture"
    orphan.mkdir()
    # An orphan can look exactly as new as the folder that is being created.
    creator.start()
    assert reached.wait(10)
    clean(tmp_path)
    assert (tmp_path / "recording_new.capture").is_dir()
    go_on.set()
    creator.join(10)
    (coordinator,) = made
    assert (coordinator.session_dir / MANIFEST_FILENAME).is_file()
    clean(tmp_path)
    assert (coordinator.session_dir / MANIFEST_FILENAME).is_file()
    assert not orphan.exists()
    coordinator.close()


def test_a_recording_starts_even_when_the_creation_lock_cannot_be_had(tmp_path, monkeypatch):
    from backend.audio import capture_manifest

    monkeypatch.setattr(capture_manifest, "CREATION_LOCK_WAIT_SECONDS", 0.05)
    with FileLock(str(tmp_path / "capture_create.lock")):
        coordinator = make_capture(tmp_path)
    assert (coordinator.session_dir / MANIFEST_FILENAME).is_file()
    coordinator.close()


# --- a capture that is being copied back ------------------------------------------------------------


def test_a_manifest_whose_audio_is_still_being_copied_back_stays_for_a_day(tmp_path, clean, monkeypatch):
    coordinator = make_capture(tmp_path, committed=4800, state="error")
    session = coordinator.session_dir
    coordinator.close()
    audio = (session / "mic_0000.pcm.part").read_bytes()
    (session / "mic_0000.pcm.part").unlink()
    clean(tmp_path)
    assert (session / MANIFEST_FILENAME).is_file()
    # Nobody is told of it meanwhile: a discard that could not be finished looks the same.
    now = datetime.now(timezone.utc)
    assert list_interrupted_captures(tmp_path) == []
    assert library_attention(tmp_path, now)["captures"] == []

    (session / "mic_0000.pcm.part").write_bytes(audio)
    assert [Path(item["captureDir"]).name for item in list_interrupted_captures(tmp_path)] == [session.name]
    assert [item["kind"] for item in library_attention(tmp_path, now)["captures"]] == ["recoverable"]

    (session / "mic_0000.pcm.part").unlink()
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() + 23 * 3600)
    clean(tmp_path)
    assert session.exists()
    monkeypatch.setattr(time, "time", lambda: real() + 25 * 3600)
    clean(tmp_path)
    assert not session.exists()
