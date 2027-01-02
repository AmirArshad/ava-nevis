"""A recording kept "audio only" stays that way through crash recovery and the History scan."""

from __future__ import annotations

import json
import shutil
import types
from pathlib import Path

import pytest

import backend.audio.linux_recorder as linux_mod
import backend.audio.streaming_post_processor as spp
from backend.audio.capture_manifest import (
    MANIFEST_FILENAME,
    CaptureManifestCoordinator,
    CaptureManifestError,
    validate_manifest_data,
)
from backend.audio.capture_recovery import (
    acknowledge_recovery_handoff,
    list_interrupted_captures,
    list_recovery_handoffs,
    recover_capture,
    recorder_handoff_hook,
    write_recovery_handoff,
)
from backend.meeting_manager import MeetingManager
from backend.meetings.normalization import build_audio_only_transcript_placeholder
from backend.search.history_index import _is_placeholder_transcript
from tests.python.test_capture_recovery import _build_interrupted_session, _patch_finalize_io

ROOT = Path(__file__).resolve().parents[2]
STEM = "recording_2026-12-01T09-30-00"
MEETING_ID = "20261201_093000"
_LOCK = json.loads((ROOT / "build/parakeet/linux-cuda.lock.json").read_text(encoding="utf-8"))
AUDIO_ONLY_ERROR = "AUDIO_ONLY_NOT_TRANSCRIBED"
SELECTION = {
    "schemaVersion": 1,
    "attemptId": "11111111-1111-4111-8111-111111111111",
    "engine": "parakeet",
    "language": "fr",
    "modelId": _LOCK["model"]["id"],
    "artifactRevision": _LOCK["model"]["revision"],
    "adapterId": _LOCK["adapterId"],
    "runtimeLockId": _LOCK["lockDigest"],
    "boundaryPolicy": "parakeet-boundaries-v1",
}


def _handoff(root: Path, stem: str = STEM) -> Path:
    return root / f"{stem}.recovery-request.json"


def _interrupted_audio_only_session(root: Path) -> Path:
    session = _build_interrupted_session(
        root, stem=STEM, started_at_iso="2026-12-01T09:30:00.000Z", desktop_frames=None, mic_frames=4800,
    )
    manifest = session / MANIFEST_FILENAME
    data = json.loads(manifest.read_text())
    data.update(transcriptionSelection=SELECTION, audioOnly=True)
    manifest.write_text(json.dumps(data))
    return session


def _assert_audio_only(meeting: dict, *, language: str = "fr") -> None:
    assert meeting["transcriptionStatus"] == "failed"
    assert meeting["transcriptionError"] == "AUDIO_ONLY_NOT_TRANSCRIBED"
    assert "transcriptionRequest" not in meeting
    assert "transcriptionResult" not in meeting
    assert meeting["language"] == language


def test_manifest_stores_the_choice_and_files_without_it_stay_normal(tmp_path):
    for audio_only in (False, True):
        coordinator = CaptureManifestCoordinator.create(
            tmp_path / f"recording_{audio_only}.opus", started_at_ns=1,
            started_at_iso="2026-12-01T09:30:00.000Z", audio_only=audio_only,
        )
        data = json.loads((coordinator.session_dir / MANIFEST_FILENAME).read_text())
        coordinator.close()
        assert ("audioOnly" in data) is audio_only
        assert validate_manifest_data(data)
    for invalid in ("true", 1, {}):
        with pytest.raises(CaptureManifestError, match="audioOnly"):
            validate_manifest_data({**data, "audioOnly": invalid})


def test_crash_recovery_imports_an_audio_only_capture_without_a_request(tmp_path, monkeypatch):
    _patch_finalize_io(monkeypatch)
    session = _interrupted_audio_only_session(tmp_path)

    (candidate,) = list_interrupted_captures(tmp_path)
    assert candidate["audioOnly"] is True
    assert "transcriptionSelection" not in candidate

    recovered = recover_capture(tmp_path, session)
    assert recovered["audioOnly"] is True
    assert "transcriptionSelection" not in recovered
    assert "recoveryHandoff" not in recovered
    # The manifest is gone, so the handoff alone carries the choice to the scan, even after a restart.
    assert not session.exists()
    assert _handoff(tmp_path).is_file()
    assert list_recovery_handoffs(tmp_path) == []

    manager = MeetingManager(recordings_dir=str(tmp_path))
    assert manager.scan_and_sync_recordings()["added"] == 1
    meeting = manager.get_meeting(MEETING_ID)
    _assert_audio_only(meeting)
    assert meeting["model"] == SELECTION["modelId"]
    assert meeting["durationSeconds"] == pytest.approx(recovered["duration"])
    assert "Saved without a transcript" in meeting["transcript"]
    assert "Retry" not in meeting["transcript"] and "failed" not in meeting["transcript"]
    assert _is_placeholder_transcript(meeting["transcript"], "completed")
    assert not _handoff(tmp_path).exists()
    assert manager.scan_and_sync_recordings()["added"] == 0


def test_live_stop_keeps_the_choice_until_history_has_the_recording(tmp_path, monkeypatch):
    _patch_finalize_io(monkeypatch)
    session = _interrupted_audio_only_session(tmp_path)
    recorder = types.SimpleNamespace(audio_only=True, transcription_selection=SELECTION)
    result = spp.finalize_capture(
        session / MANIFEST_FILENAME, tmp_path / f"{STEM}.opus", before_cleanup=recorder_handoff_hook(recorder),
    )
    audio = Path(result.final_path)
    assert not session.exists()

    # The app died before it could save the meeting. Its placeholder may already be there.
    audio.with_suffix(".md").write_text("# Recording Awaiting Transcription\n", encoding="utf-8")
    crashed = tmp_path / "crashed"
    crashed.mkdir()
    for path in (audio, audio.with_suffix(".md")):
        shutil.copy2(path, crashed / path.name)
    write_recovery_handoff(crashed, STEM, str(crashed / audio.name), 2.0, SELECTION, audio_only=True)
    manager = MeetingManager(recordings_dir=str(crashed))
    assert manager.scan_and_sync_recordings()["added"] == 1
    _assert_audio_only(manager.get_meeting(MEETING_ID))

    # The normal path: saving the meeting uses the handoff up.
    manager = MeetingManager(recordings_dir=str(tmp_path))
    manager.add_meeting(
        str(audio), str(audio.with_suffix(".md")), duration=1, language="fr",
        transcription_status="failed", transcription_error="AUDIO_ONLY_NOT_TRANSCRIBED",
    )
    assert not _handoff(tmp_path).exists()
    assert manager.scan_and_sync_recordings()["added"] == 0
    assert len(manager.list_meetings()) == 1


@pytest.mark.parametrize("choices, kept", [
    ({}, False),
    ({"audio_only": False, "transcription_selection": None}, False),
    ({"audio_only": False, "transcription_selection": SELECTION}, True),
    ({"audio_only": True, "transcription_selection": None}, True),
])
def test_a_stop_leaves_the_choices_when_there_are_any(tmp_path, choices, kept):
    recorder_handoff_hook(types.SimpleNamespace(**choices))(str(tmp_path / f"{STEM}.opus"), 1.0)
    assert _handoff(tmp_path).exists() is kept


@pytest.mark.parametrize("audio_only", [True, False])
def test_choices_that_cannot_be_written_never_fail_a_stop(tmp_path, capsys, audio_only):
    hook = recorder_handoff_hook(types.SimpleNamespace(audio_only=audio_only, transcription_selection=SELECTION))
    hook(str(tmp_path / "missing" / "a.opus"), 1.0)
    assert "Could not record the choices" in capsys.readouterr().err


def _stopped(tmp_path) -> Path:
    """The finished audio of a normal Stop with its handoff, before History has it."""
    audio = tmp_path / f"{STEM}.wav"
    shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", audio)
    audio.with_suffix(".md").write_text("# Recording Awaiting Transcription\n", encoding="utf-8")
    write_recovery_handoff(tmp_path, STEM, str(audio), 14.2, SELECTION)
    return audio


@pytest.mark.parametrize("request_in_history", [SELECTION, None])
def test_saving_a_recording_uses_its_handoff_up(tmp_path, request_in_history):
    audio = _stopped(tmp_path)
    manager = MeetingManager(recordings_dir=str(tmp_path))
    saved = manager.add_meeting(
        str(audio), str(audio.with_suffix(".md")), duration=14.2, language="fr",
        transcription_status="pending", transcription_request=request_in_history,
    )
    assert Path(saved["audioPath"]).is_file()
    assert not _handoff(tmp_path).exists()
    assert manager.scan_and_sync_recordings()["added"] == 0


@pytest.mark.parametrize("audio_only", [False, True])
def test_a_save_that_ended_before_it_removed_the_original_is_not_saved_twice(tmp_path, monkeypatch, audio_only):
    audio = _stopped(tmp_path)
    write_recovery_handoff(tmp_path, STEM, str(audio), 14.2, SELECTION, audio_only=audio_only)
    audio.with_suffix(".md").write_text(
        build_audio_only_transcript_placeholder(audio.name) if audio_only
        else MeetingManager(recordings_dir=str(tmp_path))._build_pending_transcript_placeholder(audio.name),
        encoding="utf-8",
    )

    class Killed(BaseException):
        pass

    unlink = Path.unlink

    def end_here(path, *args, **kwargs):
        if path == audio:
            raise Killed
        return unlink(path, *args, **kwargs)

    manager = MeetingManager(recordings_dir=str(tmp_path))
    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", end_here)
        with pytest.raises(Killed):
            manager.add_meeting(
                str(audio), str(audio.with_suffix(".md")), duration=14.2, language="fr",
                transcription_status="failed" if audio_only else "pending",
                transcription_request=None if audio_only else SELECTION,
                transcription_error=AUDIO_ONLY_ERROR if audio_only else None,
            )
    assert audio.exists()
    manager = MeetingManager(recordings_dir=str(tmp_path))
    assert manager.scan_and_sync_recordings()["added"] == 0
    (kept,) = manager.list_meetings()
    assert Path(kept["audioPath"]).is_file()
    assert not audio.exists() and not _handoff(tmp_path).exists() and not audio.with_suffix(".md").exists()
    assert manager.scan_and_sync_recordings()["added"] == 0


@pytest.mark.parametrize("audio_only", [False, True])
def test_a_save_that_ended_before_the_library_had_it_keeps_the_original_with_its_choices(
    tmp_path, monkeypatch, audio_only,
):
    """The copy is there without a row. The scan adds it, and that row must not count as the saved recording."""
    audio = _stopped(tmp_path)
    write_recovery_handoff(tmp_path, STEM, str(audio), 14.2, SELECTION, audio_only=audio_only)
    audio.with_suffix(".md").write_text(
        build_audio_only_transcript_placeholder(audio.name) if audio_only
        else MeetingManager(recordings_dir=str(tmp_path))._build_pending_transcript_placeholder(audio.name),
        encoding="utf-8",
    )

    class Killed(BaseException):
        pass

    def killed(*_args):
        raise Killed

    with monkeypatch.context() as patch:
        patch.setattr("backend.meeting_manager.meeting_store.flush_file", killed)
        with pytest.raises(Killed):
            MeetingManager(recordings_dir=str(tmp_path)).add_meeting(
                str(audio), str(audio.with_suffix(".md")), duration=14.2, language="fr",
                transcription_status="failed" if audio_only else "pending",
                transcription_request=None if audio_only else SELECTION,
                transcription_error=AUDIO_ONLY_ERROR if audio_only else None,
            )
    manager = MeetingManager(recordings_dir=str(tmp_path))
    for _ in range(2):
        manager.scan_and_sync_recordings()
        kept = manager.get_meeting(MEETING_ID)
        assert audio.exists()
        if audio_only:
            _assert_audio_only(kept)
        else:
            assert kept["transcriptionRequest"]["attemptId"] == SELECTION["attemptId"]


def test_another_recording_is_never_taken_for_what_a_save_left(tmp_path):
    audio = _stopped(tmp_path)
    manager = MeetingManager(recordings_dir=str(tmp_path))
    whole = audio.read_bytes()
    saved = manager.add_meeting(
        str(audio), str(audio.with_suffix(".md")), duration=14.2, language="fr",
        transcription_status="pending", transcription_request=SELECTION,
    )
    # As long as the saved one, and only its last byte is different.
    audio = _stopped(tmp_path)
    audio.write_bytes(whole[:-1] + bytes([whole[-1] ^ 1]))
    write_recovery_handoff(tmp_path, STEM, str(audio), 14.2, {**SELECTION, "attemptId": "22222222-2222-4222-8222-222222222222"})
    assert manager.scan_and_sync_recordings()["added"] == 1
    # The same bytes that no recorder left: a person put them there.
    (tmp_path / "copied.wav").write_bytes(Path(saved["audioPath"]).read_bytes())
    assert manager.scan_and_sync_recordings()["added"] == 1
    assert audio.exists() and (tmp_path / "copied.wav").exists()
    assert len(manager.list_meetings()) == 3


def test_a_handoff_that_outlived_the_save_goes_with_the_next_scan(tmp_path):
    audio = _stopped(tmp_path)
    left = _handoff(tmp_path).read_bytes()
    manager = MeetingManager(recordings_dir=str(tmp_path))
    manager.add_meeting(
        str(audio), str(audio.with_suffix(".md")), duration=14.2, language="fr",
        transcription_status="pending", transcription_request=SELECTION,
    )
    _handoff(tmp_path).write_bytes(left)  # The app was ended between the save and the removal.
    assert manager.scan_and_sync_recordings()["added"] == 0
    assert not _handoff(tmp_path).exists()
    assert len(manager.list_meetings()) == 1


def test_the_scan_stores_the_chosen_engine_and_removes_the_settled_handoffs(tmp_path):
    manager = MeetingManager(recordings_dir=str(tmp_path))
    normal = tmp_path / f"{STEM}.wav"
    shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", normal)
    write_recovery_handoff(tmp_path, STEM, str(normal), 3.0, SELECTION)
    # Its audio is gone, for example because the recording was deleted.
    write_recovery_handoff(tmp_path, "recording_gone", str(tmp_path / "recording_gone.opus"), 3.0, None, audio_only=True)

    assert [item["transcriptionSelection"] for item in list_recovery_handoffs(tmp_path)] == [SELECTION]
    assert manager.scan_and_sync_recordings()["added"] == 1
    # Whoever resumes it next uses the engine and language that the user chose, not the default.
    saved = manager.get_meeting(MEETING_ID)
    assert (saved["transcriptionStatus"], saved["transcriptionRequest"]) == ("pending", SELECTION)
    assert (saved["language"], saved["model"]) == ("fr", SELECTION["modelId"])
    # A resume or its failure is only accepted for a stored attempt.
    assert manager.fail_transcription_attempt(MEETING_ID, SELECTION["attemptId"], "x")["transcriptionStatus"] == "failed"
    assert not _handoff(tmp_path).exists()
    acknowledge_recovery_handoff(tmp_path, str(normal))
    assert not _handoff(tmp_path, "recording_gone").exists()


@pytest.mark.parametrize("fault", ["unusable", "save fails", "transcribed"])
def test_a_handoff_that_the_scan_did_not_store_stays(tmp_path, monkeypatch, fault):
    manager = MeetingManager(recordings_dir=str(tmp_path))
    audio = tmp_path / f"{STEM}.wav"
    shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", audio)
    write_recovery_handoff(
        tmp_path, STEM, str(audio), 3.0, {**SELECTION, "engine": "later"} if fault == "unusable" else SELECTION)
    if fault == "save fails":
        def fail(_meetings):
            raise OSError("disk full")
        monkeypatch.setattr(manager, "_save_meetings_unlocked", fail)
        with pytest.raises(OSError):
            manager.scan_and_sync_recordings()
    else:
        if fault == "transcribed":
            audio.with_suffix(".md").write_text("# Transcript\n\n**[00:01 - 00:04]** Hello.\n", encoding="utf-8")
        assert manager.scan_and_sync_recordings()["added"] == 1
        saved = manager.get_meeting(MEETING_ID)
        assert saved.get("transcriptionRequest") is None
        assert saved["transcriptionStatus"] == ("completed" if fault == "transcribed" else "pending")
    assert _handoff(tmp_path).is_file()


def test_a_later_scan_removes_a_stored_handoff_that_could_not_be_removed(tmp_path):
    manager = MeetingManager(recordings_dir=str(tmp_path))
    audio = tmp_path / f"{STEM}.wav"
    shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", audio)
    write_recovery_handoff(tmp_path, STEM, str(audio), 3.0, SELECTION)
    left = _handoff(tmp_path).read_bytes()
    assert manager.scan_and_sync_recordings()["added"] == 1
    _handoff(tmp_path).write_bytes(left)  # The app was closed between the save and the removal.
    assert manager.scan_and_sync_recordings()["added"] == 0
    assert not _handoff(tmp_path).exists()
    # One with another request than History holds is not settled.
    _handoff(tmp_path).write_text(json.dumps({**json.loads(left), "transcriptionSelection": {**SELECTION, "language": "de"}}))
    manager.scan_and_sync_recordings()
    assert _handoff(tmp_path).exists()


def test_a_new_attempt_removes_the_stored_handoff_of_the_one_before(tmp_path):
    manager = MeetingManager(recordings_dir=str(tmp_path))
    audio = tmp_path / f"{STEM}.wav"
    shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", audio)
    write_recovery_handoff(tmp_path, STEM, str(audio), 3.0, SELECTION)
    left = _handoff(tmp_path).read_bytes()
    manager.scan_and_sync_recordings()
    _handoff(tmp_path).write_bytes(left)  # Another program held the file.
    retry = {**SELECTION, "attemptId": "22222222-2222-4222-8222-222222222222", "language": "de"}
    assert manager.stage_transcription_request(MEETING_ID, retry)["transcriptionRequest"] == retry
    assert list_recovery_handoffs(tmp_path) == []


@pytest.mark.parametrize("damage", ["half a surrogate pair", "deep nesting"])
def test_a_damaged_handoff_does_not_stop_the_scan(tmp_path, damage):
    manager = MeetingManager(recordings_dir=str(tmp_path))
    for stem in (STEM, "recording_2026-12-01T10-30-00"):
        shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", tmp_path / f"{stem}.wav")
    audio = tmp_path / f"{STEM}.wav"
    selection = {
        "schemaVersion": 1, "attemptId": SELECTION["attemptId"], "engine": "parakeet", "language": "\ud83d",
    }
    text = json.dumps({"audioPath": str(audio), "duration": 3.0, "audioOnly": True, "transcriptionSelection": selection})
    _handoff(tmp_path).write_text(text if damage == "half a surrogate pair" else "[" * 200_000)
    assert manager.scan_and_sync_recordings()["added"] == 2
    assert _handoff(tmp_path).exists()


def test_linux_recorder_cli_passes_the_choice_to_the_recorder(tmp_path, monkeypatch):
    seen = []

    class Recorder:
        def __init__(self, **kwargs):
            seen.append(kwargs["audio_only"])
            raise RuntimeError("stop here")

    monkeypatch.setattr(linux_mod, "LinuxAudioRecorder", Recorder)
    for extra in ([], ["--audio-only"]):
        monkeypatch.setattr("sys.argv", [
            "linux_recorder", "--mic", "a", "--loopback", "b", "--output", str(tmp_path / "x.wav"), *extra,
        ])
        with pytest.raises((SystemExit, RuntimeError)):
            linux_mod.main()
    assert seen == [False, True]


@pytest.mark.parametrize("platform", ["linux", "macos", "windows"])
def test_every_recorder_wires_the_choice(platform):
    spools = ("macos_capture_spools.py",) if platform == "macos" else ()
    source = "".join(
        (ROOT / "backend" / "audio" / name).read_text(encoding="utf-8")
        for name in (f"{platform}_recorder.py", "recorder_cli.py", *spools)
    )
    for wiring in (
        '"--audio-only", action="store_true"',
        "audio_only=args.audio_only,",
        'audio_only=getattr(self, "audio_only", False) is True,',
        "before_cleanup=recorder_handoff_hook(self),",
    ):
        assert source.count(wiring) == 1, wiring


@pytest.mark.parametrize("audio_only", [False, True])
def test_an_original_that_cannot_be_removed_is_not_transcribed_a_second_time(tmp_path, monkeypatch, audio_only):
    audio = _stopped(tmp_path)
    write_recovery_handoff(tmp_path, STEM, str(audio), 14.2, SELECTION, audio_only=audio_only)
    unlink = Path.unlink

    def refuse(path, *args, **kwargs):
        if path == audio:
            raise PermissionError("a virus scanner has it")
        return unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", refuse)
    manager = MeetingManager(recordings_dir=str(tmp_path))
    first = manager.add_meeting(
        str(audio), str(audio.with_suffix(".md")), duration=14.2, language="fr",
        transcription_status="failed" if audio_only else "pending",
        transcription_request=None if audio_only else SELECTION,
        transcription_error=AUDIO_ONLY_ERROR if audio_only else None,
    )
    manager.scan_and_sync_recordings()
    again = [meeting for meeting in manager.list_meetings() if meeting["id"] != first["id"]]
    # The handoff of an audio-only one stays, and by that and its bytes the scan knows it as the saved one.
    assert [meeting.get("transcriptionRequest") for meeting in again] == ([] if audio_only else [None])
    assert audio.exists()
