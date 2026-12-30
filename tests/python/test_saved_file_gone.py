"""A saved recording lost its audio file, while the raw audio of its capture is still there.

It can be saved again, after a yes. The capture is deleted only then, History keeps its one entry, and no file
that is there is replaced. A recording that was deleted, or whose file may be elsewhere, is never offered.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess

import pytest

from backend.audio import capture_recovery, compressor, streaming_post_processor as spp, whole_copy
from backend.audio.capture_recovery import SaveAgainError, discover_captures, recover_capture, write_recovery_handoff
from backend.audio.streaming_post_processor import FinalizationError
from backend.meeting_manager import MeetingManager
from recorder_process import DESKTOP_HZ, MIC_HZ, SELECTION, decode, tone_strength
from test_crash_recovery_desktop_audio import STEM, crashed_capture
from test_library_attention import NOW
from backend.meetings import attention
from meetings import saved_file_gone  # As capture_recovery finds it.

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")


@pytest.fixture
def folder(tmp_path):
    recordings = tmp_path / "recordings"
    recordings.mkdir()
    return recordings


def saved_capture(folder, saved=f"{STEM}.opus", **fields):
    def change(data):
        data.update(includeDesktop=True, state="complete", finalRelativePath=saved, alignment={
            "desktopTrimFrames": 0, "desktopLeadingPadFrames": 0, "micLeadingPadFrames": 0}, **fields)

    return crashed_capture(folder, change=change, desktop_after=0.0)


def history(folder):
    return json.loads((folder / "meetings.json").read_text(encoding="utf-8"))


def listed(folder, *, name=None, **fields):
    """A recording that went through the real "add to History", which renames its files."""
    audio, text = folder / f"{STEM}.opus", folder / f"{STEM}.md"
    audio.write_bytes(b"OggS saved audio")
    text.write_text("# Audio Transcript\n\nHello.", encoding="utf-8")
    entry = MeetingManager(recordings_dir=str(folder)).add_meeting(
        audio_path=str(audio), transcript_path=str(text), duration=4.0, title="Planning", tag="interview",
        transcription_request=SELECTION)
    return entry


def lost_recording(folder):
    """What stays when the file of a finished recording is removed by hand."""
    session = saved_capture(folder)
    entry = listed(folder)
    os.unlink(entry["audioPath"])
    return session, entry


def offered(folder):
    candidates, lost = discover_captures(folder)
    assert candidates == []
    return lost


def offered_for_recovery(folder):
    candidates, lost = discover_captures(folder)
    assert lost == []
    return candidates


def refusal(folder, session):
    with pytest.raises(SaveAgainError) as caught:
        recover_capture(folder, session, save_again=True)
    return caught.value.code


def test_a_recording_is_saved_again_into_its_own_entry(folder):
    session, entry = lost_recording(folder)
    before = history(folder)
    [lost] = offered(folder)
    assert (lost["title"], lost["captureDir"], lost["startedAtIso"]) == (
        "Planning", str(session.resolve()), "2026-12-01T09:30:00.000Z")

    done = recover_capture(folder, session, save_again=True)

    assert done["audioPath"] == entry["audioPath"] and done["duration"] == pytest.approx(4.0, abs=0.1)
    # The request was carried out already. A second one would replace the transcript.
    assert "transcriptionSelection" not in done and not list(folder.glob("*.recovery-request.json*"))
    sound = decode(entry["audioPath"])
    assert tone_strength(sound, MIC_HZ).max() > 0.01 and tone_strength(sound, DESKTOP_HZ).max() > 0.01
    assert history(folder) == before
    assert not session.exists() and offered(folder) == []
    MeetingManager(recordings_dir=str(folder)).scan_and_sync_recordings()
    assert history(folder) == before
    assert sorted(path.name for path in folder.glob("*.opus")) == [os.path.basename(entry["audioPath"])]


def test_nothing_happens_without_a_yes(folder):
    session, _entry = lost_recording(folder)
    before = {path: path.read_bytes() for path in folder.rglob("*") if path.is_file()}
    offered(folder)
    offered(folder)
    assert {path: path.read_bytes() for path in folder.rglob("*") if path.is_file()} == before
    assert attention.library_attention(folder, NOW)["captures"][0]["kind"] == "saved-gone"


def test_an_ordinary_recovery_does_not_save_it_again(folder):
    session, entry = lost_recording(folder)
    with pytest.raises(FinalizationError):
        recover_capture(folder, session)
    assert session.is_dir() and not os.path.exists(entry["audioPath"])


def test_a_recording_that_never_reached_history_is_saved_again_with_its_request(folder):
    session = saved_capture(folder)
    MeetingManager(recordings_dir=str(folder))
    (folder / "meetings.json").write_text("[]")
    write_recovery_handoff(folder, STEM, str(folder / f"{STEM}.opus"), 4.0, SELECTION)
    [lost] = offered(folder)
    assert lost["title"] is None

    done = recover_capture(folder, session, save_again=True)

    assert done["transcriptionSelection"] == SELECTION and done["recoveryHandoff"] is True
    assert [item["audioPath"] for item in capture_recovery.list_recovery_handoffs(folder)] == [done["audioPath"]]
    MeetingManager(recordings_dir=str(folder)).scan_and_sync_recordings()
    assert len(history(folder)) == 1


def test_history_names_the_new_file_when_the_old_one_was_a_wav(folder):
    session = saved_capture(folder, saved=f"{STEM}.wav")
    entry = listed(folder)
    rows = history(folder)
    os.unlink(entry["audioPath"])
    rows[0]["audioPath"] = entry["audioPath"].replace(".opus", ".wav")
    (folder / "meetings.json").write_text(json.dumps(rows), encoding="utf-8")

    done = recover_capture(folder, session, save_again=True)

    assert done["audioPath"].endswith(".opus")
    assert history(folder) == [{**rows[0], "audioPath": entry["audioPath"]}]


# --- not offered ---------------------------------------------------------------------------------

def move_to_recently_deleted(folder, entry):
    MeetingManager(recordings_dir=str(folder)).delete_meeting(entry["id"])


def forget_the_entry(folder, _entry):
    (folder / "meetings.json").write_text("[]")


def damage_the_list(folder, _entry):
    (folder / "meetings.json").write_text('[{"id": ')


def remove_the_list(folder, _entry):
    (folder / "meetings.json").unlink()


def name_a_folder_that_is_away(folder, entry):
    rows = history(folder)
    rows[0]["audioPath"] = str(folder.parent / "drive" / "recordings" / "meeting.opus")
    (folder / "meetings.json").write_text(json.dumps(rows))


def leave_a_cut_off_delete(folder, entry):
    (folder / f".{os.path.basename(entry['audioPath'])}.deleting.4711").write_bytes(b"audio")


def damage_an_entry_there(folder, _entry):
    other = folder.parent / "recently-deleted" / ("a" * 32)
    other.mkdir(parents=True)
    (other / "entry.json").write_text("{")


@pytest.mark.parametrize("change", [
    move_to_recently_deleted, forget_the_entry, damage_the_list, remove_the_list, name_a_folder_that_is_away,
    leave_a_cut_off_delete, damage_an_entry_there,
], ids=lambda change: change.__name__)
def test_a_recording_that_may_be_deleted_or_elsewhere_is_not_offered(folder, change):
    session = saved_capture(folder)
    entry = listed(folder)
    if change is not move_to_recently_deleted:
        os.unlink(entry["audioPath"])
    change(folder, entry)
    assert offered(folder) == []
    assert refusal(folder, session) == "SAVE_AGAIN_NOT_POSSIBLE"
    assert session.is_dir() and not list(folder.glob("*.opus"))
    [found] = attention.library_attention(folder, NOW)["captures"]
    assert found["kind"] == "raw-kept"


def test_a_file_that_cannot_be_looked_at_is_not_gone(folder, monkeypatch):
    session, entry = lost_recording(folder)
    real = type(session).lstat

    def refuse(path, *args, **options):
        if path.name == os.path.basename(entry["audioPath"]):
            raise PermissionError(13, "Permission denied")
        return real(path, *args, **options)

    monkeypatch.setattr(type(session), "lstat", refuse)
    assert offered(folder) == []


def test_a_capture_that_lost_a_part_of_its_audio_is_not_offered(folder):
    session, _entry = lost_recording(folder)
    part = session / "desktop_0000.pcm.part"
    part.write_bytes(part.read_bytes()[:1000])
    assert offered(folder) == []
    assert refusal(folder, session) == "SAVE_AGAIN_NOT_POSSIBLE"
    assert session.is_dir()


# --- a file that came back, and a save that fails ------------------------------------------------

@pytest.mark.parametrize("suffix", [".opus", ".wav"])
def test_a_file_that_came_back_is_not_replaced(folder, suffix):
    session, entry = lost_recording(folder)
    back = os.path.splitext(entry["audioPath"])[0] + suffix
    with open(back, "wb") as handle:
        handle.write(b"the old file")
    assert offered(folder) == []
    # In the other format its entry in History does not name it, and nothing is certain any more.
    assert refusal(folder, session) in ("SAVED_FILE_FOUND", "SAVE_AGAIN_NOT_POSSIBLE")
    with open(back, "rb") as handle:
        assert handle.read() == b"the old file"
    assert session.is_dir()


@pytest.mark.parametrize("links", [True, False], ids=["links", "no-links"])
def test_a_file_that_comes_back_during_the_save_is_not_replaced(folder, monkeypatch, links):
    session, entry = lost_recording(folder)
    before = history(folder)
    real = spp.sync_saved_file

    def come_back(path):
        real(path)
        with open(entry["audioPath"], "wb") as handle:
            handle.write(b"the old file")

    monkeypatch.setattr(spp, "sync_saved_file", come_back)
    if not links:
        monkeypatch.setattr(whole_copy.os, "link", lambda *_args: (_ for _ in ()).throw(OSError(45, "no links")))
    assert refusal(folder, session) == "SAVED_FILE_FOUND"
    with open(entry["audioPath"], "rb") as handle:
        assert handle.read() == b"the old file"
    assert session.is_dir() and history(folder) == before
    assert not list(folder.glob("*.recovering.*"))


def test_a_save_that_fails_keeps_the_capture_and_the_offer(folder, monkeypatch):
    session, entry = lost_recording(folder)
    before = history(folder)

    def full(*_args, **_options):
        raise OSError(28, "No space left on device")

    with monkeypatch.context() as patch:
        patch.setattr(spp, "_encode_final_audio", full)
        with pytest.raises(FinalizationError):
            recover_capture(folder, session, save_again=True)
    assert history(folder) == before and not os.path.exists(entry["audioPath"])
    assert len(offered(folder)) == 1
    recover_capture(folder, session, save_again=True)
    assert os.path.isfile(entry["audioPath"]) and not session.exists()


def test_a_recording_deleted_during_the_save_does_not_come_back(folder, monkeypatch):
    session, entry = lost_recording(folder)
    real = spp._encode_final_audio

    def encode(*args, **options):
        (folder / "meetings.json").write_text("[]")
        return real(*args, **options)

    monkeypatch.setattr(spp, "_encode_final_audio", encode)
    with pytest.raises(FinalizationError):
        recover_capture(folder, session, save_again=True)
    assert session.is_dir() and not list(folder.glob("*.opus"))


def test_a_save_that_is_cut_off_after_the_file_is_finished_by_the_next_start(folder, monkeypatch):
    """The file has its name, but the capture is still there. The finished transcript is not made again."""
    session, entry = lost_recording(folder)

    def killed(*_args, **_options):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(spp, "_cleanup_finalized_session", killed)
        with pytest.raises(KeyboardInterrupt):
            recover_capture(folder, session, save_again=True)
    before = history(folder)
    [waiting] = discover_captures(folder)[0]
    done = recover_capture(folder, waiting["captureDir"])
    assert done["audioPath"] == entry["audioPath"] and "transcriptionSelection" not in done
    assert not session.exists() and history(folder) == before
    assert not list(folder.glob("*.recovery-request.json"))


def test_the_commands_name_and_save_it(folder, capsys):
    session, entry = lost_recording(folder)
    assert capture_recovery.main(["--recordings-dir", str(folder), "--list"]) == 0
    reply = json.loads(capsys.readouterr().out)
    assert reply["candidates"] == [] and [item["title"] for item in reply["savedFileGone"]] == ["Planning"]
    command = ["--recordings-dir", str(folder), "--recover", str(session), "--save-again"]
    assert capture_recovery.main(command) == 0
    assert json.loads(capsys.readouterr().out)["recovered"][0]["audioPath"] == entry["audioPath"]


def test_the_command_says_why_it_refuses(folder, capsys):
    session, _entry = lost_recording(folder)
    (folder / f"{STEM}.opus").write_bytes(b"the old file")
    command = ["--recordings-dir", str(folder), "--recover", str(session), "--save-again"]
    assert capture_recovery.main(command) == 1
    assert json.loads(capsys.readouterr().out)["failed"][0]["code"] == "SAVED_FILE_FOUND"


def write_anew(target, text):
    with open(target, "wb") as handle:
        handle.write(text)


def put_beside_and_move(target, text):
    write_anew(f"{target}.tmp", text)
    os.replace(f"{target}.tmp", target)


def remove_and_write(target, text):
    os.unlink(target)
    write_anew(target, text)


def before_history_is_told(monkeypatch, step):
    real = saved_file_gone.put_audio_back

    def put(manager, lost, audio):
        step(audio)
        return real(manager, lost, audio)

    monkeypatch.setattr(saved_file_gone, "put_audio_back", put)


@pytest.mark.parametrize("replace", [put_beside_and_move, remove_and_write, write_anew], ids=lambda way: way.__name__)
def test_a_save_that_history_refuses_keeps_a_file_that_somebody_else_put_there(folder, monkeypatch, replace):
    session, entry = lost_recording(folder)

    def restore(audio):
        replace(audio, b"the only copy of the restored recording")
        (folder / "meetings.json").write_text("[]")

    before_history_is_told(monkeypatch, restore)
    with pytest.raises(FinalizationError, match="changed in Library"):
        recover_capture(folder, session, save_again=True)
    with open(entry["audioPath"], "rb") as handle:
        assert handle.read() == b"the only copy of the restored recording"
    assert session.is_dir()


def test_a_save_that_history_refuses_keeps_the_file_on_a_disk_that_does_not_number_its_files(folder, monkeypatch):
    session, entry = lost_recording(folder)
    real = os.lstat

    def without_number(path, **options):
        info = real(path, **options)
        return os.stat_result((info.st_mode, 0, *info[2:])) if os.path.basename(path) == os.path.basename(entry["audioPath"]) else info

    monkeypatch.setattr(whole_copy.os, "lstat", without_number)
    before_history_is_told(monkeypatch, lambda _audio: (folder / "meetings.json").write_text("[]"))
    with pytest.raises(FinalizationError, match="changed in Library"):
        recover_capture(folder, session, save_again=True)
    assert os.path.isfile(entry["audioPath"]) and session.is_dir()


def test_a_save_that_is_deleted_at_the_last_moment_leaves_no_file(folder, monkeypatch):
    session, _entry = lost_recording(folder)
    before_history_is_told(monkeypatch, lambda _audio: (folder / "meetings.json").write_text("[]"))
    with pytest.raises(FinalizationError, match="changed in Library"):
        recover_capture(folder, session, save_again=True)
    assert session.is_dir() and not list(folder.glob("*.opus"))


# --- a save that is cut off when no Opus file could be made ----------------------------------------

def save_again_as_wav_and_stop(folder, session, monkeypatch, step):
    """The encoder fails, and the process ends at the call of ``step``, a module and a name."""
    run = subprocess.run

    def no_opus(command, *args, **options):
        if "libopus" in command:
            raise subprocess.CalledProcessError(1, command, stderr=b"no encoder")
        return run(command, *args, **options)

    def killed(*_args, **_options):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(compressor.subprocess, "run", no_opus)
        patch.setattr(*step, killed)
        with pytest.raises(KeyboardInterrupt):
            recover_capture(folder, session, save_again=True)
    data = json.loads((session / "manifest.json").read_text())
    assert (data["state"], data["schemaVersion"]) == ("complete", 1)
    return data["finalRelativePath"]


def scan(folder):
    MeetingManager(recordings_dir=str(folder)).scan_and_sync_recordings()


def test_a_wav_that_history_does_not_name_yet_is_taken_by_the_next_start(folder, monkeypatch):
    session, entry = lost_recording(folder)
    [before] = history(folder)
    named = save_again_as_wav_and_stop(folder, session, monkeypatch, (saved_file_gone, "put_audio_back"))
    wav = os.path.splitext(entry["audioPath"])[0] + ".wav"
    assert os.path.isfile(wav) and named == os.path.basename(wav)
    scan(folder)
    [waiting] = offered_for_recovery(folder)
    done = recover_capture(folder, waiting["captureDir"])
    assert done["audioPath"] == wav and "transcriptionSelection" not in done
    scan(folder)
    assert history(folder) == [{**before, "audioPath": wav}]
    assert not session.exists() and not list(folder.glob("*.recovery-request.json"))


def test_a_wav_of_an_audio_only_recording_is_taken_by_the_next_start(folder, monkeypatch):
    session, audio = saved_audio_only(folder)
    [before] = listed_by_a_scan(folder, session, audio)
    assert before["transcriptionError"] == "AUDIO_ONLY_NOT_TRANSCRIBED"
    os.unlink(before["audioPath"])
    save_again_as_wav_and_stop(folder, session, monkeypatch, (saved_file_gone, "put_audio_back"))
    [waiting] = offered_for_recovery(folder)
    recover_capture(folder, waiting["captureDir"])
    scan(folder)
    assert history(folder) == [{**before, "audioPath": str(audio.with_suffix(".wav"))}]
    assert not session.exists() and not list(folder.glob("*.recovery-request.json"))


def test_a_save_that_ends_before_the_file_has_its_name_is_offered_again(folder, monkeypatch):
    session, entry = lost_recording(folder)
    save_again_as_wav_and_stop(folder, session, monkeypatch, (spp, "move_to_free_name"))
    assert len(offered(folder)) == 1
    done = recover_capture(folder, session, save_again=True)
    assert done["audioPath"] == entry["audioPath"] and not session.exists()
    assert not list(folder.glob("*.recovering.*"))


def test_a_file_that_came_back_during_a_wav_save_is_finished_by_the_next_start(folder, monkeypatch):
    session, entry = lost_recording(folder)
    other = folder.parent / "other"
    other.mkdir()
    shutil.copytree(session, other / session.name)
    old = other / f"{STEM}.opus"
    spp.finalize_capture(other / session.name, old, saves_again=True)
    real = spp._is_as_long_as
    seen = []

    def come_back(path, *args):
        # The first look is the one at the encoded file. The save then falls back to a WAV.
        seen.append(path)
        if len(seen) == 1:
            shutil.copy(old, entry["audioPath"])
            return False
        return real(path, *args)

    monkeypatch.setattr(spp, "_is_as_long_as", come_back)
    assert refusal(folder, session) == "SAVED_FILE_FOUND"
    [waiting] = offered_for_recovery(folder)
    assert recover_capture(folder, waiting["captureDir"])["audioPath"] == entry["audioPath"]
    assert not session.exists()


# --- an audio-only recording that never reached History ---------------------------------------------

def saved_audio_only(folder):
    session = saved_capture(folder, audioOnly=True)
    MeetingManager(recordings_dir=str(folder))
    (folder / "meetings.json").write_text("[]")
    audio = folder / f"{STEM}.opus"
    write_recovery_handoff(folder, STEM, str(audio), 4.0, SELECTION, audio_only=True)
    return session, audio


def listed_by_a_scan(folder, session, audio):
    """A scan takes no file that has its capture beside it, so the capture comes back afterwards."""
    aside = session.rename(folder.parent / session.name)
    audio.write_bytes(b"OggS saved audio")
    scan(folder)
    aside.rename(session)
    return history(folder)


def test_a_scan_keeps_the_offer_for_an_audio_only_recording(folder):
    session, audio = saved_audio_only(folder)
    assert len(offered(folder)) == 1
    scan(folder)
    scan(folder)
    assert len(offered(folder)) == 1 and history(folder) == []
    done = recover_capture(folder, session, save_again=True)
    assert done["audioPath"] == str(audio) and done["audioOnly"] is True and not session.exists()
    scan(folder)
    [row] = history(folder)
    assert (row["transcriptionError"], row["language"]) == ("AUDIO_ONLY_NOT_TRANSCRIBED", SELECTION["language"])
    assert not list(folder.glob("*.recovery-request.json"))


def test_a_scan_in_doubt_keeps_what_the_offer_needs(folder):
    session, _audio = saved_audio_only(folder)
    damage_an_entry_there(folder, None)
    scan(folder)
    assert offered(folder) == []
    shutil.rmtree(folder.parent / "recently-deleted")
    assert len(offered(folder)) == 1


@pytest.mark.parametrize("gone_for_good", [False, True], ids=["recently-deleted", "deleted-now"])
def test_a_deleted_audio_only_recording_is_not_offered_after_a_scan(folder, gone_for_good):
    session, audio = saved_audio_only(folder)
    request = audio.with_name(f"{STEM}.recovery-request.json")
    left = request.read_bytes()
    [row] = listed_by_a_scan(folder, session, audio)
    manager = MeetingManager(recordings_dir=str(folder))
    manager.delete_meeting(row["id"])
    # A request that could not be removed in time must not bring the recording back.
    request.write_bytes(left)
    scan(folder)
    assert not request.exists() and offered(folder) == []
    if gone_for_good:
        shutil.rmtree(folder.parent / "recently-deleted")
        scan(folder)
    assert offered(folder) == [] and history(folder) == []
    assert refusal(folder, session) == "SAVE_AGAIN_NOT_POSSIBLE"


def test_a_scan_removes_an_audio_only_request_that_no_capture_needs(folder):
    session, audio = saved_audio_only(folder)
    shutil.rmtree(session)
    scan(folder)
    assert not audio.with_name(f"{STEM}.recovery-request.json").exists()
