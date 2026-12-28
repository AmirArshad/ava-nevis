"""The scan reads the note that the app leaves beside a recording without a transcript.

The app writes the note before it saves the recording to History. When that save fails, or the
library is lost later, the note is what is left, and it must not pass for a finished transcript.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from backend.audio.capture_recovery import write_recovery_handoff
from backend.meeting_manager import MeetingManager
from backend.meetings import normalization
from tests.python.test_audio_only_capture import SELECTION

ROOT = Path(__file__).resolve().parents[2]
STEM = "recording_2026-12-01T09-30-00"
MEETING_ID = "20261201_093000"
AUDIO_ONLY = normalization.AUDIO_ONLY_TRANSCRIPTION_ERROR
SPEECH = "# Audio Transcript\n\n**Duration:** 1:05\n\n**[00:01 - 00:04]** Hello.\n"

RECOVERED = {
    "Recording Saved Before Quit": (
        "Transcription was not completed because the app quit while recording was active.",
        "Open AvaNevis again to keep this recording in history.",
    ),
    "Recording Ended Early": (
        "Desktop audio was lost, so the recording ended early. The audio up to that moment was saved.",
        "Open History to continue with this recording.",
    ),
    "Recording Recovered After Unexpected Exit": (
        "The recorder exited unexpectedly, but the audio file was recovered.",
        "Open History to continue with this recording.",
    ),
}


def _recovered(heading):
    return "\n".join([
        f"# {heading}", "", "**Date:** 2026-12-01T09:31:05.000Z", "**Duration:** 1:05", "", *RECOVERED[heading], "",
    ])


def _main_note(**options):
    """The note as the main process builds it."""
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is not installed")
    code = (
        "const { buildTranscriptionPlaceholderMarkdown: build } = require(process.argv[1]);"
        "process.stdout.write(build(JSON.parse(process.argv[2])));"
    )
    return subprocess.run(
        [node, "-e", code, str(ROOT / "src/main-process/transcription-placeholder.js"),
         json.dumps({"audioPath": f"{STEM}.wav", "duration": 65, **options})],
        capture_output=True, text=True, encoding="utf-8", check=True, timeout=60,
    ).stdout


WAITING = {
    "main": lambda: _main_note(status="pending"),
    "main with a reason": lambda: _main_note(status="pending", errorMessage="The model\nis not ready."),
    # A guard: the note can say this, but no caller writes it today.
    "main after a failure": lambda: _main_note(status="failed"),
    "scan": lambda: normalization.build_pending_transcript_placeholder(f"{STEM}.wav"),
    **{heading: lambda heading=heading: _recovered(heading) for heading in RECOVERED},
}
KEPT_WITHOUT = {
    "main": lambda: _main_note(audioOnly=True),
    "scan": lambda: normalization.build_audio_only_transcript_placeholder(f"{STEM}.wav"),
}


class _Folder:
    def __init__(self, root):
        self.root = root
        self.manager = MeetingManager(recordings_dir=str(root))
        self.audio = root / f"{STEM}.wav"
        self.note = root / f"{STEM}.md"
        self.handoff = root / f"{STEM}.recovery-request.json"
        shutil.copyfile(ROOT / "tests" / "fixtures" / "speakrs-two-speaker-16k.wav", self.audio)

    def scan(self, text):
        self.note.write_text(text, encoding="utf-8")
        assert self.manager.scan_and_sync_recordings()["added"] == 1
        # The scan leaves the note itself alone.
        assert self.note.read_text(encoding="utf-8") == text
        return self.manager.get_meeting(MEETING_ID)


@pytest.fixture
def folder(tmp_path):
    return _Folder(tmp_path)


def test_the_recovered_texts_here_are_the_ones_the_recorder_service_writes():
    source = (ROOT / "src/main/recorder-service.js").read_text(encoding="utf-8")
    for heading, lines in RECOVERED.items():
        assert all(f"'{text}'" in source for text in (heading, *lines))


@pytest.mark.parametrize("kind", WAITING)
def test_a_recording_that_waits_for_transcription_can_be_retried(folder, kind):
    saved = folder.scan(WAITING[kind]())
    assert saved["transcriptionStatus"] == "pending"
    assert saved.get("transcriptionError") is None
    assert "transcriptionResult" not in saved
    assert "transcriptionRequest" not in saved
    assert saved["durationSeconds"] > 0


@pytest.mark.parametrize("kind", KEPT_WITHOUT)
def test_an_audio_only_recording_stays_audio_only_without_its_handoff(folder, kind):
    saved = folder.scan(KEPT_WITHOUT[kind]())
    assert (saved["transcriptionStatus"], saved["transcriptionError"]) == ("failed", AUDIO_ONLY)
    assert "transcriptionResult" not in saved
    assert "transcriptionRequest" not in saved
    assert saved["durationSeconds"] > 0


def test_a_waiting_recording_gets_the_request_of_its_handoff(folder):
    write_recovery_handoff(folder.root, STEM, str(folder.audio), 3.0, SELECTION)
    saved = folder.scan(WAITING["scan"]())
    assert (saved["transcriptionStatus"], saved["transcriptionRequest"]) == ("pending", SELECTION)
    assert (saved["language"], saved["model"]) == ("fr", SELECTION["modelId"])
    assert saved["durationSeconds"] == 3.0
    assert not folder.handoff.exists()


def test_an_empty_note_that_a_full_disk_left_is_no_transcript(folder):
    write_recovery_handoff(folder.root, STEM, str(folder.audio), 3.0, SELECTION)
    saved = folder.scan("")
    assert (saved["transcriptionStatus"], saved["transcriptionRequest"]) == ("pending", SELECTION)
    assert "transcriptionResult" not in saved


def test_the_note_gives_the_duration_when_the_audio_does_not(folder):
    folder.audio.write_bytes(b"audio")
    assert folder.scan(_recovered("Recording Ended Early"))["durationSeconds"] == 65


@pytest.mark.parametrize("text", [
    SPEECH,
    "# Recording Awaiting Transcription\n",
    f"{SPEECH}\n{_recovered('Recording Ended Early')}",
    f"{normalization.build_pending_transcript_placeholder('a.wav')}\n**[00:01 - 00:04]** Hello.\n",
    f"{normalization.build_audio_only_transcript_placeholder('a.wav')}\nMy own notes.\n",
    f"{_recovered('Recording Saved Before Quit')}\nMy own notes.\n",
], ids=["speech", "heading only", "quoted", "speech added", "notes added", "notes after recovery"])
def test_any_other_text_is_still_a_finished_transcript(folder, text):
    saved = folder.scan(text)
    assert saved["transcriptionStatus"] == "completed"
    assert saved["transcriptionResult"]["engine"] == "unknown"


def test_a_failed_save_keeps_the_note_and_the_next_scan_adds_the_recording(folder, monkeypatch):
    note = WAITING["scan"]()
    folder.note.write_text(note, encoding="utf-8")
    with monkeypatch.context() as patch:
        def fail(_meetings):
            raise OSError("disk full")
        patch.setattr(folder.manager, "_save_meetings_unlocked", fail)
        with pytest.raises(OSError):
            folder.manager.scan_and_sync_recordings()
    assert folder.audio.is_file()
    assert folder.scan(note)["transcriptionStatus"] == "pending"


@pytest.mark.parametrize("note", [WAITING["scan"], KEPT_WITHOUT["scan"]], ids=["waiting", "audio only"])
@pytest.mark.parametrize("fields", [
    {"transcriptionStatus": "completed", "transcriptionResult": {"schemaVersion": 1, "engine": "unknown"}},
    {"transcriptionStatus": "failed", "transcriptionError": "Out of memory."},
    {"transcriptionStatus": "pending"},
], ids=["completed", "failed", "pending"])
@pytest.mark.parametrize("damaged", [False, True])
def test_a_scan_changes_nothing_in_a_recording_that_is_in_history(folder, note, fields, damaged):
    folder.note.write_text(note(), encoding="utf-8")
    row = {
        "id": "20260101_100000", "title": "Mine", "date": "2026-01-01T10:00:00", "duration": "0:09",
        "durationSeconds": 9, "audioPath": str(folder.audio), "transcriptPath": str(folder.note),
        "language": "de", "model": "small", "speakerNames": {"Speaker 1": "Ada"}, **fields,
    }
    library = folder.manager.metadata_file
    # Damage around the row: the reader repairs the list and keeps the row.
    library.write_text(json.dumps([None, row, 7] if damaged else [row]), encoding="utf-8")
    before = folder.manager.list_meetings()
    for _ in range(2):
        assert MeetingManager(recordings_dir=str(folder.root)).scan_and_sync_recordings()["added"] == 0
        assert folder.manager.list_meetings() == before
    stored = json.loads(library.read_text(encoding="utf-8"))
    assert [item for item in stored if isinstance(item, dict)] == [row]


def test_a_second_scan_does_not_change_what_the_first_one_added(folder):
    folder.scan(WAITING["scan"]())
    first = folder.manager.metadata_file.read_bytes()
    assert folder.manager.scan_and_sync_recordings()["added"] == 0
    assert folder.manager.metadata_file.read_bytes() == first


@pytest.mark.parametrize("header, seconds", [
    ("", 14.22),                       # A transcript that says no length: that of the audio.
    ("**Duration:** 0:00\n\n", 14.22),
    ("**Duration:** 1:05\n\n", 65),   # One that says it is believed, as before.
])
def test_a_transcript_that_says_no_length_gets_that_of_its_audio(tmp_path, header, seconds):
    manager = MeetingManager(recordings_dir=str(tmp_path / "recordings"))
    folder = tmp_path / "recordings"
    shutil.copyfile(ROOT / "tests/fixtures/speakrs-two-speaker-16k.wav", folder / f"{STEM}.wav")
    (folder / f"{STEM}.md").write_text(f"# Notes\n\n{header}**[00:01 - 00:04]** Hello.\n", encoding="utf-8")

    assert manager.scan_and_sync_recordings()["added"] == 1

    meeting = manager.get_meeting(MEETING_ID)
    assert meeting["transcriptionStatus"] == "completed"
    assert meeting["durationSeconds"] == pytest.approx(seconds, abs=0.05)
