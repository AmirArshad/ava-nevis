"""Fields this version does not know survive every way it writes a recording.

A newer version, or the phone app, can have written them. The library is read back from disk, so a
field that is only dropped while saving is noticed too.
"""

from __future__ import annotations

import copy
import json

import pytest

from backend.meeting_manager import MeetingManager
from backend.meetings import normalization as meeting_norm

ID = "20260713_120000"
OLD_ATTEMPT = "11111111-1111-4111-8111-111111111111"
NEW_ATTEMPT = "22222222-2222-4222-8222-222222222222"
MADE_UP = {"text": "ä", "list": [1, {"deep": None}], "number": 1.5, "nothing": None}


def _request(attempt):
    return {
        "schemaVersion": 1, "attemptId": attempt, "engine": "whisper", "language": "en", "modelSize": "small",
        "artifactRevision": None,
    }


def _result(attempt):
    return {**_request(attempt), "device": "cpu", "computeType": "int8"}


def _unknown(value, path=""):
    """Every field that only this test and the phone app know, by its place in the record."""
    found = {}
    for key, item in value.items() if isinstance(value, dict) else ():
        place = f"{path}.{key}".lstrip(".")
        if key.startswith(("madeUp", "mobile")):
            found[place] = item
        else:
            found.update(_unknown(item, place))
    return found


class _Library:
    def __init__(self, folder):
        self.folder = folder
        folder.mkdir()
        self.path = folder / "meetings.json"
        self.write([self._row(ID, "Planning"), self._row("20260714_120000", "Other")])
        self.manager = MeetingManager(recordings_dir=str(folder))

    def _row(self, meeting_id, title):
        audio, transcript, segments, summary = (
            self.folder / f"meeting_{meeting_id}{suffix}" for suffix in (".opus", ".md", ".speakers.json", ".summary.json")
        )
        audio.write_bytes(b"audio")
        transcript.write_text("# Audio Transcript\n\nHello.\n", encoding="utf-8")
        for sidecar in (segments, summary):
            sidecar.write_text("{}", encoding="utf-8")
        return {
            "id": meeting_id, "title": title, "date": "2026-07-13T12:00:00", "duration": "1:05",
            "audioPath": str(audio.resolve()), "transcriptPath": str(transcript.resolve()),
            "language": "en", "model": "small", "tag": "call", "transcriptionStatus": "completed", "transcriptionError": None,
            "transcriptionRequest": {**_request(OLD_ATTEMPT), "madeUpOption": MADE_UP},
            "transcriptionResult": {**_result(OLD_ATTEMPT), "madeUpFact": MADE_UP},
            "ai": {
                "diarization": {
                    "status": "completed", "segmentsPath": str(segments.resolve()), "speakerNames": {"Speaker 1": "Ann"},
                    "madeUpLabels": MADE_UP,
                },
                "summary": {"status": "completed", "jsonPath": str(summary.resolve()), "madeUpStyle": MADE_UP},
                "madeUpFeature": MADE_UP,
            },
            "madeUpObject": MADE_UP, "madeUpNothing": None, "madeUpFlag": False,
            "mobileCapture": {"device": "phone", "tracks": [{"start": 0}]},
            "mobileTranscriptionRequest": {"engine": "apple-speech", "language": "de"},
            "mobileTranscriptionFailure": {"code": "INTERRUPTED", "at": "2026-07-13T12:05:00Z"},
            "mobileTranscriptionRun": {"engine": "apple-speech", "chunks": [1, 2]},
            "mobileTranscriptVersions": [{"transcript": "older.md", "captions": None}],
        }

    def rows(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def row(self):
        return next(row for row in self.rows() if row["id"] == ID)

    def write(self, rows):
        self.path.write_text(json.dumps(rows), encoding="utf-8")

    def add_audio(self, name):
        path = self.folder / name
        path.write_bytes(b"audio")
        return path

    def stage(self):
        return self.manager.stage_transcription_request(ID, _request(NEW_ATTEMPT))

    def commit(self):
        name = meeting_norm.expected_attempt_transcript_name(self.row()["audioPath"], NEW_ATTEMPT)
        candidate = self.folder / name
        candidate.write_text("# Audio Transcript\n\nHello again.\n", encoding="utf-8")
        # The recording has a speaker name, so the commit wants the answer to "replace it?".
        agreed = self.manager.get_meeting(ID, with_replacement=True)["transcriptReplacement"]["stamp"]
        return self.manager.commit_transcription_attempt(
            ID, attempt_id=NEW_ATTEMPT, candidate_path=str(candidate), result=_result(NEW_ATTEMPT),
            cancel_generation=0, delete_generation=0, replacement_stamp=agreed,
        )


@pytest.fixture
def library(tmp_path):
    return _Library(tmp_path / "recordings")


def _add_another(library):
    transcript = library.folder / "new.md"
    transcript.write_text("# Audio Transcript\n\nNew.\n", encoding="utf-8")
    return library.manager.add_meeting(str(library.add_audio("new.opus")), str(transcript), 1.0)


def _exclude(library):
    """Only a waiting recording without a request is excluded, so its made-up option goes first."""
    rows = library.rows()
    for row in rows:
        row.update(transcriptionStatus="pending", transcriptionRequest=None)
    library.write(rows)
    return library.manager.exclude_incomplete_transcription(ID)


def _scan(library):
    library.add_audio("meeting_20260715_120000.opus")
    return library.manager.scan_and_sync_recordings()["added"] == 1


def _repair(library):
    """A damaged row beside it makes the library be written again."""
    library.write([*library.rows(), "no recording"])
    MeetingManager(recordings_dir=str(library.folder)).update_meeting("20260714_120000", title="Saved again")
    return len(library.rows()) == 2


KEEPS_EVERYTHING = {
    "rename": lambda library: library.manager.update_meeting(ID, title="Budget"),
    "tag": lambda library: library.manager.update_meeting(ID, tag="interview"),
    "clear the tag": lambda library: library.manager.update_meeting(ID, tag=None),
    "speaker names": lambda library: library.manager.update_meeting(ID, speaker_names={"Speaker 1": "Bo", "Speaker 2": "Cy"}),
    "clear a speaker name": lambda library: library.manager.update_meeting(ID, speaker_names={"Speaker 1": ""}),
    "transcription fields": lambda library: library.manager.update_transcription(
        ID, status="failed", error="E", language="de", model="base", duration=9, device="cpu", compute_type="int8"),
    "new summary": lambda library: library.manager.update_meeting_ai(ID, summary={"status": "completed", "language": "de"}),
    "failed summary": lambda library: library.manager.update_meeting_ai(ID, summary={"status": "error", "error": "E"}),
    "new speakers": lambda library: library.manager.update_meeting_ai(ID, diarization={"status": "completed", "speakerCount": 3}),
    "failed speakers": lambda library: library.manager.update_meeting_ai(ID, diarization={"status": "error", "error": "E"}),
    "rename of another": lambda library: library.manager.update_meeting("20260714_120000", title="Else"),
    "delete of another": lambda library: library.manager.delete_meeting("20260714_120000"),
    "add of another": _add_another,
    "scan that adds another": _scan,
    "repair of the library": _repair,
}


@pytest.mark.parametrize("way", KEEPS_EVERYTHING)
def test_unknown_fields_survive(library, way):
    before = library.row()
    raw = library.path.read_bytes()
    assert KEEPS_EVERYTHING[way](library)
    assert library.path.read_bytes() != raw, "the library was written"
    assert len(_unknown(before)) == 13
    assert _unknown(library.row()) == _unknown(before)


def test_unknown_fields_survive_an_exclusion(library):
    before = _unknown(library.row())
    assert _exclude(library)["transcriptionStatus"] == "failed"
    before.pop("transcriptionRequest.madeUpOption")
    assert _unknown(library.row()) == before


def _lost(library, before):
    after = _unknown(library.row())
    assert after == {place: value for place, value in before.items() if place in after}, "nothing is changed or new"
    return sorted(set(before) - set(after))


def test_a_new_attempt_replaces_the_request_and_nothing_else(library):
    """The request describes one attempt, so what the last one said about itself goes with it."""
    before = copy.deepcopy(_unknown(library.row()))
    assert library.stage()
    assert _lost(library, before) == ["transcriptionRequest.madeUpOption"]
    before = _unknown(library.row())
    assert library.manager.fail_transcription_attempt(ID, NEW_ATTEMPT, "E")
    assert _lost(library, before) == []


def test_a_new_transcript_replaces_its_result_and_drops_the_speakers(library):
    """The one known exception: all of ``ai.diarization`` goes, with every unknown field inside it.

    The speakers belong to the old transcript. Its result is replaced for the same reason. Whoever
    changes what a commit keeps has to change this list on purpose.
    """
    library.stage()
    before = _unknown(library.row())
    assert library.commit()["transcriptionStatus"] == "completed"
    assert "diarization" not in library.row()["ai"]
    assert _lost(library, before) == ["ai.diarization.madeUpLabels", "transcriptionResult.madeUpFact"]
