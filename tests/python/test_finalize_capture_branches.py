"""Every way ``finalize_capture`` can end: what it raises, what it writes to the manifest and
in which order, which files stay, and whether the ``before_cleanup`` hook ran.

A wrong branch here can delete the only copy of a recording.
"""

from __future__ import annotations

import errno
import json
import os
import wave
from pathlib import Path

import numpy as np
import pytest
from fake_disk import FOLDER as FOLDER_NAME, FakeDisk
from filelock import Timeout

import backend.audio.streaming_post_processor as spp
from backend.audio.capture_manifest import (
    CaptureManifestCoordinator,
    CaptureManifestError,
    MANIFEST_FILENAME,
)
from backend.audio.capture_recovery import write_recovery_handoff
from backend.audio.constants import (
    FINAL_CAPTURE_PCM_NAME,
    NORMALIZED_DESKTOP_NAME,
    NORMALIZED_MIC_NAME,
)
from capture_reference import write_int16_pcm_wav

FRAMES = 4800
MIC, DESKTOP = "mic_0000.pcm.part", "desktop_0000.pcm.part"
INPUTS = {MANIFEST_FILENAME, MIC, DESKTOP}
NORMALIZED = {NORMALIZED_MIC_NAME, NORMALIZED_DESKTOP_NAME}
WITH_PCM = INPUTS | NORMALIZED | {FINAL_CAPTURE_PCM_NAME}

START = [("state", "finalizing"), ("progress", "post_processing_started"), ("progress", "audio_normalizing")]
MIXED = [
    *START,
    ("stage", "normalize"),
    ("progress", "audio_mixing"),
    ("stage", "mix peak"),
    ("stage", "post-mix stats"),
    ("stream",),
]
VERIFIED = [
    *MIXED,
    ("stage", "final WAV"),
    ("decode", FINAL_CAPTURE_PCM_NAME),
    ("stage", "verify WAV"),
    ("progress", "audio_encoding"),
    ("encode",),
]
ENCODED = [*VERIFIED, ("stage", "encode"), ("decode", "meeting.opus"), ("stage", "verify opus")]
COMPLETE = [("final", "meeting.opus"), ("state", "complete"), ("close",), ("cleanup",)]
DONE = [("stage", "cleanup"), ("progress", "post_processing_complete")]


class Capture:
    """One capture on disk, plus fakes for ffmpeg that record the order of every effect."""

    def __init__(self, tmp_path, monkeypatch, *, profile="windows-v1", primary="mic"):
        self.root = tmp_path
        self.patch = monkeypatch
        self.output = tmp_path / "meeting.opus"
        self.wav = tmp_path / "meeting.wav"
        self.trace = []
        self.undecodable = set()
        self.output.unlink(missing_ok=True)  # Of the capture before, when a test makes several.
        self.coordinator = CaptureManifestCoordinator.create(
            self.output, started_at_ns=1, started_at_iso="2026-07-13T12:00:00.000Z"
        )
        self.dir = self.coordinator.session_dir
        self.coordinator.set_processing_profile(profile)
        self.coordinator.set_mix_params()
        if primary == "mic":
            self.add_track("mic", MIC, 0.1)
            self.add_track("desktop", DESKTOP, 0.3)
            self.coordinator.set_include_desktop(True)
        else:
            self.add_track("desktop", DESKTOP, 0.3)
        self.coordinator.set_primary_track(primary)
        self._install_fakes()

    def add_track(self, name, segment, level):
        frames = np.full((FRAMES, 2), level, dtype=np.float32)
        (self.dir / segment).write_bytes(frames.tobytes())
        self.coordinator.add_track(name, sample_rate=48000, channels=2, dtype="<f4")
        self.coordinator.commit_track(name, [segment], committed_frames=FRAMES)

    def _install_fakes(self):
        trace = self.trace

        def record(owner, name, event):
            real = getattr(owner, name)

            def wrapper(*args, **kwargs):
                trace.append(event(*args))
                return real(*args, **kwargs)

            self.patch.setattr(owner, name, wrapper)

        record(CaptureManifestCoordinator, "set_state", lambda _self, state: ("state", state))
        record(CaptureManifestCoordinator, "set_final_relative_path", lambda _self, name: ("final", name))
        record(CaptureManifestCoordinator, "close", lambda _self: ("close",))
        record(spp, "cleanup_completed_capture_session", lambda _path: ("cleanup",))
        record(spp, "format_finalize_stage_line", lambda entry: ("stage", entry["name"]))

        def stream(*, ffmpeg_path, output_path, frame_iter, sample_rate=48000):
            trace.append(("stream",))
            return self.write_pcm(output_path, np.concatenate(list(frame_iter), axis=0))

        def encode(input_path, output_path, sample_rate, **_kwargs):
            trace.append(("encode",))
            Path(output_path).write_bytes(Path(input_path).read_bytes())
            return str(output_path), {"ratio": 0.0}

        def can_decode(path, _ffmpeg_path):
            trace.append(("decode", Path(path).name))
            return Path(path).name not in self.undecodable

        self.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", stream)
        self.patch.setattr(spp, "compress_and_report", encode)
        self.patch.setattr(spp, "ffmpeg_can_decode", can_decode)
        self.patch.setattr(
            spp, "look_at_finished_file", lambda *args: "sound" if can_decode(*args) else "damaged")

    @staticmethod
    def write_pcm(path, audio):
        samples = (np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
        write_int16_pcm_wav(path, samples.reshape(-1), channels=2, sample_rate=48000)
        return int(audio.shape[0])

    def edit_manifest(self, change):
        """Change the manifest on disk, for states no setter can produce."""
        manifest = self.dir / MANIFEST_FILENAME
        data = json.loads(manifest.read_text(encoding="utf-8"))
        change(data)
        manifest.write_text(json.dumps(data), encoding="utf-8")
        self.reopen()

    def reopen(self):
        self.coordinator.close()
        self.coordinator = CaptureManifestCoordinator.open_existing(self.dir)

    def fail(self, owner, name, error, *, when=lambda *_args: True):
        real = getattr(owner, name)

        def wrapper(*args, **kwargs):
            if when(*args):
                raise error
            return real(*args, **kwargs)

        self.patch.setattr(owner, name, wrapper)

    def hook(self, path, duration):
        self.trace.append(("hook", Path(path).name, round(duration, 3)))

    def progress(self, stage, _message):
        self.trace.append(("progress", stage))

    def finalize(self, *, owned=False, **kwargs):
        if owned and not self.coordinator._closed:
            self.coordinator.close()
        self.trace.clear()
        kwargs.setdefault("before_cleanup", self.hook)
        kwargs.setdefault("progress_callback", self.progress)
        return spp.finalize_capture(
            self.dir / MANIFEST_FILENAME,
            kwargs.pop("output", self.output),
            chunk_frames=1000,
            coordinator=None if owned else self.coordinator,
            **kwargs,
        )

    def finalize_error(self, **kwargs):
        with pytest.raises(spp.FinalizationError) as caught:
            self.finalize(**kwargs)
        return caught.value

    def files(self):
        """Names in the capture folder. Windows removes the lock file on release, so it is left out."""
        names = {path.name for path in self.dir.iterdir()} if self.dir.exists() else set()
        return names - {"session.lock"}

    def saved_state(self):
        return json.loads((self.dir / MANIFEST_FILENAME).read_text(encoding="utf-8"))["state"]

    def is_locked(self):
        try:
            CaptureManifestCoordinator.open_existing(self.dir, lock_timeout=0).close()
        except Timeout:
            return True
        return False


@pytest.fixture
def capture(tmp_path, monkeypatch):
    made = []

    def make(**kwargs):
        made.append(Capture(tmp_path, monkeypatch, **kwargs))
        return made[-1]

    yield make
    monkeypatch.undo()
    for item in made:
        item.coordinator.close()


HOOK = ("hook", "meeting.opus", 0.1)


@pytest.mark.parametrize("owned", [True, False], ids=["owned", "passed-in"])
def test_success_runs_every_effect_in_order_and_removes_the_capture(capture, owned):
    cap = capture()
    result = cap.finalize(owned=owned, recovered=owned)
    assert cap.trace == [*ENCODED, HOOK, *COMPLETE, *DONE]
    assert not cap.dir.exists()
    assert (result.final_path, result.temp_wav_path, result.recovered) == (str(cap.output), None, owned)
    assert result.duration == pytest.approx(0.1)
    stages = result.stats.pop("stages")
    assert result.stats == {
        "processingProfile": "windows-v1",
        "frames": FRAMES,
        "includeDesktop": True,
        "compress": {"ratio": 0.0},
    }
    assert [stage["name"] for stage in stages] == list(spp.FINALIZE_STAGE_NAMES)
    assert stages[-1]["totalSeconds"] == pytest.approx(sum(stage["elapsedSeconds"] for stage in stages))


def test_success_works_without_hook_or_progress_callback(capture):
    cap = capture()
    cap.finalize(before_cleanup=None, progress_callback=None)
    assert [event for event in cap.trace if event[0] in ("hook", "progress")] == []
    assert not cap.dir.exists()


def test_a_failing_progress_callback_never_fails_the_save(capture):
    cap = capture()

    def progress(stage, message):
        cap.progress(stage, message)
        raise RuntimeError("closed pipe")

    cap.finalize(progress_callback=progress)
    assert cap.trace == [*ENCODED, HOOK, *COMPLETE, *DONE]


@pytest.mark.parametrize("stage_index", range(5))
def test_an_interrupt_from_the_progress_callback_is_not_turned_into_an_error(capture, stage_index):
    cap = capture()
    stages = ["post_processing_started", "audio_normalizing", "audio_mixing", "audio_encoding",
              "post_processing_complete"]

    def progress(stage, message):
        if stage == stages[stage_index]:
            raise KeyboardInterrupt
        cap.progress(stage, message)

    with pytest.raises(KeyboardInterrupt):
        cap.finalize(progress_callback=progress)
    full = [*ENCODED, HOOK, *COMPLETE, *DONE]
    assert cap.trace == full[: full.index(("progress", stages[stage_index]))]


def test_the_stage_clock_starts_after_the_normalizing_event(capture):
    cap = capture()
    ticks = iter(range(100, 200))
    cap.patch.setattr(spp.time, "perf_counter", lambda: cap.trace.append(("clock",)) or float(next(ticks)))
    result = cap.finalize()
    assert cap.trace.index(("clock",)) == cap.trace.index(("progress", "audio_normalizing")) + 1
    assert [(stage["elapsedSeconds"], stage["totalSeconds"]) for stage in result.stats["stages"]] == [
        (1.0, float(total)) for total in range(1, 9)
    ]


# --- before the try block: raw errors ----------------------------------------------------------


def test_a_bad_chunk_size_is_refused_before_the_manifest_is_opened(tmp_path):
    with pytest.raises(ValueError, match="chunk_frames must be positive"):
        spp.finalize_capture(tmp_path / "none.capture", tmp_path / "meeting.opus", chunk_frames=0)


def test_a_missing_manifest_raises_the_manifest_error_itself(tmp_path):
    with pytest.raises(CaptureManifestError, match="Missing capture manifest"):
        spp.finalize_capture(tmp_path / "none.capture", tmp_path / "meeting.opus")


def test_recovery_does_not_wait_for_a_locked_capture(capture):
    cap = capture()
    with pytest.raises(Timeout):
        spp.finalize_capture(cap.dir, cap.output, recovered=True)
    assert cap.files() == INPUTS


def test_the_capture_folder_is_accepted_in_place_of_its_manifest(capture):
    cap = capture()
    cap.coordinator.close()
    assert spp.finalize_capture(cap.dir, cap.output).final_path == str(cap.output)
    assert not cap.dir.exists()


# --- manifest checks ---------------------------------------------------------------------------


@pytest.mark.parametrize("owned", [True, False], ids=["owned", "passed-in"])
def test_a_missing_profile_stops_before_any_write(capture, owned):
    cap = capture()
    cap.edit_manifest(lambda data: data.pop("processingProfile"))
    error = cap.finalize_error(owned=owned)
    assert "Missing or invalid processingProfile" in str(error)
    assert error.recoverable_path is None
    assert cap.trace == ([("close",)] if owned else [])
    assert cap.files() == INPUTS
    # Only a coordinator opened here is closed here.
    assert cap.is_locked() is not owned


@pytest.mark.parametrize("primary", ["mic", "desktop"])
def test_an_empty_primary_track_is_refused(capture, primary):
    cap = capture(primary=primary)
    if primary == "mic":
        cap.coordinator.set_include_desktop(False)
    segment = MIC if primary == "mic" else DESKTOP
    cap.coordinator.commit_track(primary, [segment], committed_frames=0)
    error = cap.finalize_error()
    assert str(error) == f"No {primary} audio was captured"
    assert error.recoverable_path is None
    assert cap.trace == START
    assert cap.saved_state() == "finalizing"
    assert segment in cap.files()


def test_a_microphone_that_never_delivered_is_silence_beside_the_desktop_audio(capture):
    cap = capture()
    cap.coordinator.commit_track("mic", [MIC], committed_frames=0)
    result = cap.finalize()
    assert result.duration == pytest.approx(0.1)
    samples = np.frombuffer(cap.output.read_bytes()[-FRAMES * 4:], dtype="<i2") / 32767
    assert samples == pytest.approx(0.3, abs=0.01)


def test_a_track_shorter_than_committed_keeps_the_capture(capture):
    cap = capture()
    cap.coordinator.commit_track("desktop", [DESKTOP], committed_frames=FRAMES * 2)
    error = cap.finalize_error()
    assert "short of committed" in str(error)
    assert cap.trace == START
    assert cap.saved_state() == "finalizing"
    assert INPUTS <= cap.files()


def test_a_discarded_capture_is_refused_before_any_write(capture):
    cap = capture()
    cap.coordinator.set_state("discarded")
    error = cap.finalize_error()
    assert "discarded" in str(error) and error.recoverable_path is None
    assert cap.trace == [] and cap.saved_state() == "discarded" and cap.files() == INPUTS


@pytest.mark.parametrize("state", ["recording", "error", "complete"])
def test_states_that_are_finalized_from_the_tracks(capture, state):
    """``complete`` without a final path takes the same way as an open capture."""
    cap = capture()
    cap.coordinator.set_state(state)
    cap.finalize()
    assert cap.trace == [*ENCODED, HOOK, *COMPLETE, *DONE]
    assert cap.output.is_file() and not cap.dir.exists()


# --- a capture that is already complete ---------------------------------------------------------


def _complete(cap, *, duration=0.1):
    cap.coordinator.set_final_relative_path("meeting.opus")
    cap.coordinator.set_state("complete")
    cap.output.write_bytes(b"saved")
    cap.patch.setattr(
        spp, "probe_audio_duration_seconds",
        lambda path, ffmpeg: cap.trace.append(("probe", Path(path).name, ffmpeg)) or duration,
    )


@pytest.mark.parametrize("hook", [True, False], ids=["hook", "no-hook"])
@pytest.mark.parametrize("owned", [True, False], ids=["owned", "passed-in"])
def test_a_complete_capture_is_accepted_without_a_new_file(capture, owned, hook):
    cap = capture()
    _complete(cap)
    result = cap.finalize(
        owned=owned, recovered=True, ffmpeg_path="", before_cleanup=cap.hook if hook else None
    )
    assert cap.trace == [
        ("probe", "meeting.opus", "ffmpeg"),
        ("decode", "meeting.opus"),
        *([HOOK] if hook else []),
        # The lock is released before the folder is removed, but only by its owner.
        *([("close",)] if owned else []),
        ("cleanup",),
    ]
    assert result == spp.FinalizationResult(
        final_path=str(cap.output), duration=0.1, temp_wav_path=None, recovered=True,
        stats={"idempotentComplete": True},
    )
    assert cap.output.read_bytes() == b"saved"
    assert MIC not in cap.files()


@pytest.mark.parametrize("fault", ["undecodable", "short"])
def test_a_damaged_file_beside_a_whole_complete_capture_is_made_again(capture, fault):
    cap = capture()
    for name, segment in (("mic", MIC), ("desktop", DESKTOP)):
        (cap.dir / segment).write_bytes(np.full((FRAMES * 10, 2), 0.1, dtype=np.float32).tobytes())
        cap.coordinator.commit_track(name, [segment], committed_frames=FRAMES * 10)
    _complete(cap, duration=0.5 if fault == "short" else 1.0)
    if fault == "undecodable":
        cap.undecodable.add("meeting.opus")
    result = cap.finalize(recovered=True, promote_to_path=cap.output, output=cap.root / "meeting.recovering.opus")
    assert result.stats["frames"] == FRAMES * 10
    assert result.final_path == str(cap.output)
    assert cap.output.stat().st_size > FRAMES * 10 * 4
    assert not cap.dir.exists()


@pytest.mark.parametrize("fault", ["missing", "undecodable", "no-duration", "longer"])
def test_a_complete_capture_with_a_bad_output_keeps_its_tracks(capture, fault):
    """A file that is gone can be a deleted recording, and a longer one is not the work of a crash.
    A length that cannot be read says nothing about a file that decodes."""
    cap = capture()
    _complete(cap, duration={"longer": 5.0, "no-duration": None}.get(fault, 0.1))
    if fault == "undecodable":
        (cap.dir / DESKTOP).write_bytes(b"")  # Part of the raw audio is gone, so nothing can be made again.
    if fault == "missing":
        cap.output.unlink()
    if fault == "undecodable":
        cap.undecodable.add("meeting.opus")
    error = cap.finalize_error()
    assert "missing, undecodable, or truncated" in str(error)
    assert error.recoverable_path is None
    assert not {"hook", "state", "cleanup"} & {event[0] for event in cap.trace}
    assert cap.saved_state() == "complete"
    assert cap.files() == INPUTS


def test_a_failing_hook_keeps_a_complete_capture(capture):
    cap = capture()
    _complete(cap)
    failure = OSError("disk full")

    def hook(_path, _duration):
        raise failure

    error = cap.finalize_error(owned=True, before_cleanup=hook)
    assert (str(error), error.recoverable_path, error.__cause__) == ("disk full", None, failure)
    assert cap.trace[-1] == ("close",)
    assert cap.files() == INPUTS


def test_a_failing_close_does_not_stop_the_cleanup_of_a_complete_capture(capture):
    cap = capture()
    _complete(cap)
    cap.coordinator.close()
    cap.fail(CaptureManifestCoordinator, "close", RuntimeError("close failed"))
    assert cap.finalize(owned=True).stats == {"idempotentComplete": True}
    assert cap.trace[-1] == ("cleanup",)


# --- failures before the final PCM file is good -------------------------------------------------


@pytest.mark.parametrize("leftover", [True, False], ids=["old-pcm", "no-pcm"])
def test_a_failure_before_the_stage_clock_still_looks_for_an_old_final_pcm(capture, leftover):
    """Nothing is known about this run yet, but an earlier one may have left a usable file."""
    cap = capture()
    if leftover:
        cap.write_pcm(cap.dir / FINAL_CAPTURE_PCM_NAME, np.zeros((FRAMES, 2)))
    failure = CaptureManifestError("cannot write")
    cap.fail(CaptureManifestCoordinator, "set_state", failure)
    error = cap.finalize_error()
    assert (str(error), error.__cause__) == ("cannot write", failure)
    assert error.recoverable_path == (str(cap.wav) if leftover else None)
    assert cap.wav.is_file() is leftover
    assert INPUTS <= cap.files()
    assert cap.saved_state() == "recording"


def test_an_old_final_pcm_is_removed_before_the_new_one_is_written(capture):
    cap = capture()
    (cap.dir / FINAL_CAPTURE_PCM_NAME).write_bytes(b"stale")
    real = spp._stream_final_wav_via_ffmpeg

    def stream(**kwargs):
        assert not kwargs["output_path"].exists()
        return real(**kwargs)

    cap.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", stream)
    cap.finalize()
    assert cap.trace[-1] == DONE[-1]


@pytest.mark.parametrize("after_write", [True, False], ids=["after-write", "before-write"])
def test_a_failed_stream_keeps_the_capture_and_offers_what_was_written(capture, after_write):
    cap = capture()
    real = spp._stream_final_wav_via_ffmpeg
    failure = RuntimeError("ffmpeg died")

    def stream(**kwargs):
        if after_write:
            real(**kwargs)
        raise failure

    cap.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", stream)
    error = cap.finalize_error()
    assert (str(error), error.__cause__) == ("ffmpeg died", failure)
    assert error.recoverable_path == (str(cap.wav) if after_write else None)
    assert cap.wav.is_file() is after_write
    assert cap.saved_state() == "finalizing"
    assert cap.files() == INPUTS | NORMALIZED | ({FINAL_CAPTURE_PCM_NAME} if after_write else set())
    assert not {"hook", "final", "cleanup"} & {event[0] for event in cap.trace}


def test_a_stream_that_broke_off_offers_nothing(capture):
    """ffmpeg can end the header of a file that lacks audio."""
    cap = capture()

    def stream(*, output_path, frame_iter, **_kwargs):
        cap.write_pcm(output_path, next(frame_iter))
        raise RuntimeError("ffmpeg died")

    cap.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", stream)
    error = cap.finalize_error()
    assert (str(error), error.recoverable_path) == ("ffmpeg died", None)
    assert not cap.wav.exists() and INPUTS <= cap.files()


def test_a_short_final_pcm_of_an_earlier_run_is_not_offered(capture):
    cap = capture()
    cap.edit_manifest(lambda data: [track.update(committedFrames=FRAMES * 5) for track in data["tracks"].values()])
    cap.write_pcm(cap.dir / FINAL_CAPTURE_PCM_NAME, np.zeros((FRAMES, 2)))
    cap.fail(CaptureManifestCoordinator, "set_state", CaptureManifestError("cannot write"))
    error = cap.finalize_error()
    assert error.recoverable_path is None and not cap.wav.exists()


@pytest.mark.parametrize("copied", [True, False], ids=["copied", "not-copied"])
def test_a_final_pcm_that_fails_its_check_is_offered_as_a_wav(capture, copied):
    cap = capture()
    failure = spp.FinalizationError("bad geometry")
    cap.fail(spp, "_verify_final_temp", failure)
    if not copied:
        cap.undecodable.add(FINAL_CAPTURE_PCM_NAME)
    error = cap.finalize_error()
    assert (str(error), error.__cause__) == ("bad geometry", failure)
    assert error.recoverable_path == (str(cap.wav) if copied else None)
    assert cap.wav.is_file() is copied
    assert cap.trace == [*MIXED, ("stage", "final WAV"), ("decode", FINAL_CAPTURE_PCM_NAME)]
    assert cap.files() == WITH_PCM


def test_the_final_pcm_check_compares_the_written_frames(capture):
    cap = capture()
    real = spp._stream_final_wav_via_ffmpeg
    cap.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", lambda **kwargs: real(**kwargs) + 5)
    error = cap.finalize_error()
    assert "frame count mismatch" in str(error)
    # A file with other frames than the mix is not whole, so nothing is handed on.
    assert error.recoverable_path is None and not cap.wav.exists()
    assert cap.files() == WITH_PCM


# --- failures of the encoded file ----------------------------------------------------------------


def test_a_failed_encoder_offers_the_final_pcm(capture):
    cap = capture()
    failure = OSError("no encoder")
    cap.fail(spp, "compress_and_report", failure)
    error = cap.finalize_error()
    assert (str(error), error.recoverable_path, error.__cause__) == ("no encoder", str(cap.wav), failure)
    assert cap.trace == [*VERIFIED[:-1], ("decode", FINAL_CAPTURE_PCM_NAME)]
    assert cap.files() == WITH_PCM


@pytest.mark.parametrize("offered", ["wav", "output", "nothing"])
def test_an_output_that_does_not_decode_keeps_the_capture(capture, offered):
    cap = capture()
    cap.undecodable.add("meeting.opus")
    if offered != "wav":
        cap.patch.setattr(spp, "_copy_recoverable_wav", lambda *_args, **_kwargs: None)
    if offered == "nothing":
        cap.patch.setattr(spp, "compress_and_report", lambda _src, dest, _rate, **_kwargs: (str(dest), None))
    error = cap.finalize_error()
    assert str(error) == f"Final output failed decode verification: {cap.output}"
    assert error.recoverable_path == {"wav": str(cap.wav), "output": str(cap.output), "nothing": None}[offered]
    assert [event for event in cap.trace if event[0] == "stage"][-2:] == [("stage", "encode"), ("stage", "verify opus")]
    assert not {"hook", "final", "cleanup"} & {event[0] for event in cap.trace}
    assert cap.saved_state() == "finalizing"
    assert cap.files() == WITH_PCM


# --- promotion --------------------------------------------------------------------------------------


@pytest.mark.parametrize("suffix", [".opus", ".wav"])
def test_promotion_moves_the_file_before_the_hook_and_keeps_its_real_suffix(capture, suffix):
    cap = capture()
    target = cap.root / f"kept{suffix}"
    result = cap.finalize(promote_to_path=target)
    kept = cap.root / "kept.opus"
    assert result.final_path == str(kept)
    assert kept.is_file() and not cap.output.exists()
    assert cap.trace == [
        *ENCODED, ("hook", "kept.opus", 0.1), ("final", "kept.opus"), *COMPLETE[1:], *DONE,
    ]


def test_promotion_to_the_same_file_does_not_move_it(capture):
    cap = capture()
    cap.fail(os, "replace", OSError("moved"), when=lambda src, _dest: Path(src) == cap.output)
    assert cap.finalize(promote_to_path=cap.output).final_path == str(cap.output)


@pytest.mark.parametrize("staged_left", [True, False], ids=["staged-left", "staged-gone"])
def test_a_failed_promotion_keeps_the_capture_and_offers_the_staged_file(capture, staged_left):
    cap = capture()
    failure = PermissionError("in use")
    real = os.replace

    def replace(src, dest):
        if Path(src) != cap.output:
            return real(src, dest)
        if not staged_left:
            cap.output.unlink()
        raise failure

    cap.patch.setattr(os, "replace", replace)
    error = cap.finalize_error(promote_to_path=cap.root / "kept.opus")
    assert str(error) == "Failed to promote recovered audio to canonical path: in use"
    assert error.__cause__ is failure
    assert error.recoverable_path == (str(cap.output) if staged_left else None)
    assert cap.trace == ENCODED
    assert cap.saved_state() == "finalizing"
    assert cap.files() == WITH_PCM


# --- failures after the output is good ----------------------------------------------------------------


@pytest.mark.parametrize("promote", [True, False], ids=["promoted", "in-place"])
@pytest.mark.parametrize("copied", [True, False], ids=["copied", "not-copied"])
@pytest.mark.parametrize("step", ["hook", "final", "complete"])
def test_a_late_failure_keeps_the_capture_and_still_names_a_file(capture, step, copied, promote):
    cap = capture()
    failure = RuntimeError("late")
    if not copied:
        cap.patch.setattr(spp, "_copy_recoverable_wav", lambda *_args, **_kwargs: None)
    kwargs = {"promote_to_path": cap.root / "kept.opus"} if promote else {}
    saved = cap.root / ("kept.opus" if promote else "meeting.opus")
    if step == "hook":
        def hook(path, _duration):
            assert path == str(saved)
            raise failure
        kwargs["before_cleanup"] = hook
    elif step == "final":
        cap.fail(CaptureManifestCoordinator, "set_final_relative_path", failure)
    else:
        cap.fail(CaptureManifestCoordinator, "set_state", failure, when=lambda _self, state: state == "complete")
    error = cap.finalize_error(**kwargs)
    assert (str(error), error.__cause__) == ("late", failure)
    # The copy of the PCM file comes first, the finished output is the fallback.
    assert error.recoverable_path == (str(cap.wav) if copied else str(saved))
    assert saved.is_file()
    assert ("cleanup",) not in cap.trace
    assert cap.saved_state() == "finalizing"
    assert cap.files() == WITH_PCM


def test_files_that_cannot_be_removed_do_not_fail_a_finished_save(capture):
    cap = capture()
    cap.patch.setattr(spp, "cleanup_completed_capture_session", lambda _path: cap.trace.append(("cleanup",)))
    cap.fail(Path, "unlink", PermissionError("in use"), when=lambda path, *_args: path.parent == cap.dir)
    assert cap.finalize().final_path == str(cap.output)
    assert cap.trace == [*ENCODED, HOOK, *COMPLETE, *DONE]


def test_cleanup_removes_every_intermediate_and_segment_after_the_manifest_is_complete(capture):
    cap = capture()
    seen = []
    cap.patch.setattr(
        spp, "cleanup_completed_capture_session", lambda _path: seen.append((cap.saved_state(), cap.files()))
    )
    cap.finalize()
    assert seen == [("complete", {MANIFEST_FILENAME})]


@pytest.mark.parametrize("owned", [True, False], ids=["owned", "passed-in"])
def test_a_failing_close_does_not_fail_a_finished_save(capture, owned):
    cap = capture()
    if owned:
        cap.coordinator.close()
    cap.fail(CaptureManifestCoordinator, "close", RuntimeError("close failed"))
    assert cap.finalize(owned=owned).final_path == str(cap.output)
    assert cap.trace == [*ENCODED, HOOK, ("final", "meeting.opus"), ("state", "complete"), ("cleanup",), *DONE]


def test_a_cleanup_that_raises_after_complete_still_names_the_output(capture):
    cap = capture()
    failure = RuntimeError("cleanup failed")
    cap.fail(spp, "cleanup_completed_capture_session", failure)
    error = cap.finalize_error()
    assert (str(error), error.recoverable_path, error.__cause__) == ("cleanup failed", str(cap.output), failure)
    assert cap.trace == [*ENCODED, HOOK, *COMPLETE[:-1]]


# --- the two handlers and the finally block ---------------------------------------------------------


@pytest.mark.parametrize("copied", [True, False], ids=["copied", "not-copied"])
def test_a_path_inside_the_capture_is_never_handed_out(capture, copied):
    cap = capture()
    inner = spp.FinalizationError("stream", recoverable_path=str(cap.dir / FINAL_CAPTURE_PCM_NAME))
    real = spp._stream_final_wav_via_ffmpeg

    def stream(**kwargs):
        real(**kwargs)
        raise inner

    cap.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", stream)
    if not copied:
        cap.undecodable.add(FINAL_CAPTURE_PCM_NAME)
    error = cap.finalize_error()
    assert error is not inner and error.__cause__ is inner and str(error) == "stream"
    assert error.recoverable_path == (str(cap.wav) if copied else None)


def test_another_finalization_error_is_passed_on_as_it_is(capture):
    cap = capture()
    inner = spp.FinalizationError("stream", recoverable_path="elsewhere.wav")
    cap.fail(spp, "_stream_final_wav_via_ffmpeg", inner)
    assert cap.finalize_error() is inner


def test_a_failing_copy_falls_back_to_the_known_output(capture):
    cap = capture()
    failure = RuntimeError("late")
    cap.fail(CaptureManifestCoordinator, "set_final_relative_path", failure)
    cap.fail(spp, "_copy_recoverable_wav", OSError("copy failed"))
    error = cap.finalize_error()
    assert (str(error), error.recoverable_path, error.__cause__) == ("late", str(cap.output), failure)


@pytest.mark.parametrize("owned", [True, False], ids=["owned", "passed-in"])
def test_only_a_coordinator_opened_here_is_closed_after_a_failure(capture, owned):
    cap = capture()
    cap.fail(spp, "compress_and_report", OSError("no encoder"))
    cap.finalize_error(owned=owned)
    assert cap.trace.count(("close",)) == int(owned)
    assert cap.is_locked() is not owned


def test_a_failing_close_does_not_hide_the_first_error(capture):
    cap = capture()
    cap.coordinator.close()
    cap.fail(CaptureManifestCoordinator, "close", RuntimeError("close failed"))
    cap.fail(spp, "compress_and_report", OSError("no encoder"))
    assert str(cap.finalize_error(owned=True)) == "no encoder"


def test_a_manifest_without_mix_or_alignment_uses_the_defaults(capture):
    cap = capture()
    cap.coordinator.set_mix_params(mic_volume=1.0, desktop_volume=1.0, mic_boost=spp.MIC_BOOST_LINEAR)
    cap.coordinator.set_alignment()
    mixes = []
    real = spp._stream_final_wav_via_ffmpeg

    def stream(**kwargs):
        chunks = list(kwargs["frame_iter"])
        mixes.append(np.concatenate(chunks, axis=0))
        if len(mixes) == 1:
            raise RuntimeError("first run")
        return real(**{**kwargs, "frame_iter": chunks})

    cap.patch.setattr(spp, "_stream_final_wav_via_ffmpeg", stream)
    cap.finalize_error()
    cap.edit_manifest(lambda data: [data.pop(key, None) for key in ("mix", "alignment")])
    cap.finalize()
    assert mixes[0].any() and np.array_equal(mixes[0], mixes[1])


@pytest.mark.parametrize("profile", ["macos-v1", "linux-v1"])
def test_desktop_audio_from_before_the_microphone_is_cut_off(capture, profile):
    """``desktopTrimFrames`` keeps the desktop track in time with the microphone."""
    trim, click = 1200, 3000
    cap = capture(profile=profile)
    desktop = np.zeros((FRAMES, 2), dtype=np.float32)
    desktop[click : click + 10] = 0.5
    (cap.dir / DESKTOP).write_bytes(desktop.tobytes())
    (cap.dir / MIC).write_bytes(np.zeros_like(desktop).tobytes())
    cap.coordinator.set_alignment(desktop_trim_frames=trim)
    assert cap.finalize().stats["frames"] == FRAMES

    with wave.open(str(cap.output), "rb") as saved:
        mixed = np.frombuffer(saved.readframes(FRAMES), dtype="<i2").reshape(-1, 2).astype(float)
    loud = np.flatnonzero(np.abs(mixed[:, 0]) > np.abs(mixed[:, 0]).max() / 2)
    assert (loud[0], loud[-1]) == (click - trim, click - trim + 9)


@pytest.mark.parametrize("recovered", [True, False], ids=["recovered", "live"])
def test_a_missing_include_desktop_key_keeps_the_desktop_track(capture, recovered):
    """Before v0.5.3 the recorders wrote ``includeDesktop`` only at Stop, so a crash left no key.
    That means "not known", and committed desktop audio goes into the file. Only an explicit
    ``false`` leaves it out.
    """
    def make():
        cap = capture()
        # A ramp, because two level tracks can add up to the same file as one.
        ramp = np.repeat(np.linspace(-0.3, 0.3, FRAMES, dtype=np.float32), 2)
        (cap.dir / DESKTOP).write_bytes(ramp.tobytes())
        return cap

    cap = make()
    cap.edit_manifest(lambda data: data.pop("includeDesktop"))
    assert cap.saved_state() == "recording" and DESKTOP in cap.files()
    result = cap.finalize(owned=True, recovered=recovered)
    assert result.stats["includeDesktop"] is True
    assert not cap.dir.exists()
    crashed = cap.output.read_bytes()

    mixed = make()
    mixed.finalize()
    assert mixed.output.read_bytes() == crashed
    mic_only = make()
    mic_only.coordinator.set_include_desktop(False)
    mic_only.finalize()
    assert mic_only.output.read_bytes() != crashed


# --- the finished file is on disk before the capture goes ----------------------------------------


def watch_disk(cap, *, fail=None, error=None):
    """Trace each forced write of a finished file or its folder, and fail the one named ``fail``."""
    real = os.fsync

    def fsync(handle):
        inode = os.fstat(handle).st_ino
        for path in (*cap.root.glob("*.opus"), *cap.root.glob("*.wav"), cap.root):
            if path.stat().st_ino == inode:
                name = "folder" if path == cap.root else path.name
                cap.trace.append(("disk", name))
                if name == fail:
                    raise error or OSError(errno.EIO, "disk error")
        return real(handle)

    cap.patch.setattr(os, "fsync", fsync)


FOLDER = [("disk", "folder")] if os.name != "nt" else []


@pytest.mark.parametrize("way", ["opus", "wav-fallback", "promoted"])
def test_the_finished_file_is_forced_to_disk_before_the_manifest_is_complete(capture, way):
    cap = capture()
    watch_disk(cap)
    kwargs, name = {}, "meeting.opus"
    if way == "wav-fallback":
        name = "meeting.wav"

        def encode(source, _dest, _rate, **_kwargs):
            cap.wav.write_bytes(Path(source).read_bytes())
            return str(cap.wav), {}

        cap.patch.setattr(spp, "compress_and_report", encode)
    elif way == "promoted":
        name = "kept.opus"
        kwargs["promote_to_path"] = cap.root / name
    cap.finalize(**kwargs)
    # The final name is on disk too, so the folder comes after the file was moved there.
    assert cap.trace[-len([*FOLDER, *COMPLETE, *DONE]) - 2:] == [
        ("disk", name), *FOLDER, ("hook", name, 0.1), ("final", name), *COMPLETE[1:], *DONE]


@pytest.mark.parametrize("fail", ["meeting.opus", "folder"])
def test_a_finished_file_that_does_not_reach_the_disk_keeps_the_capture(capture, fail):
    if fail == "folder" and not FOLDER:
        pytest.skip("Windows cannot flush a folder")
    cap = capture()
    watch_disk(cap, fail=fail)
    assert "disk error" in str(cap.finalize_error())
    assert not {"hook", "final", "cleanup"} & {event[0] for event in cap.trace}
    assert cap.saved_state() == "finalizing" and INPUTS <= cap.files()


@pytest.mark.skipif(os.name == "nt", reason="Windows cannot flush a folder")
def test_a_folder_that_cannot_be_flushed_by_design_does_not_fail_the_save(capture):
    cap = capture()
    watch_disk(cap, fail="folder", error=OSError(errno.EINVAL, "not supported"))
    cap.finalize()
    assert not cap.dir.exists()


def test_an_earlier_complete_file_is_forced_to_disk_before_its_capture_goes(capture):
    cap = capture()
    _complete(cap)
    watch_disk(cap, fail="meeting.opus")
    assert "disk error" in str(cap.finalize_error())
    assert cap.files() == INPUTS
    cap.patch.setattr(os, "fsync", lambda _handle: cap.trace.append(("disk",)))
    cap.finalize()
    assert cap.trace.index(("disk",)) < cap.trace.index(HOOK) < cap.trace.index(("cleanup",))


HANDOFF = "meeting.recovery-request.json.tmp"


@pytest.mark.parametrize("platform, folder, full", [
    ("darwin", [("plain", FOLDER_NAME), ("full", FOLDER_NAME)], True),
    ("linux", [("plain", FOLDER_NAME)], False),
    ("win32", [], False),
])
def test_the_file_the_folder_and_the_handoff_are_on_disk_before_the_mark_and_the_removal(
        capture, platform, folder, full):
    cap = capture()
    names = (cap.output.name, HANDOFF, FOLDER_NAME)
    FakeDisk(cap.patch, cap.root, platform, lambda flush: cap.trace.append(flush) if flush[1] in names else None)

    def handoff(audio, duration):
        assert INPUTS <= cap.files()
        write_recovery_handoff(cap.root, cap.output.stem, audio, duration, {"engine": "parakeet"})

    cap.finalize(before_cleanup=handoff)

    def file(name):
        return [("plain", name), *([("full", name)] if full else [])]

    assert cap.trace[len(ENCODED):] == [*file(cap.output.name), *folder, *file(HANDOFF), *folder, *COMPLETE, *DONE]


@pytest.mark.parametrize("name", ["meeting.opus", FOLDER_NAME, HANDOFF])
def test_a_write_that_macos_reports_as_lost_keeps_the_capture(capture, name):
    cap = capture()
    FakeDisk(cap.patch, cap.root, "darwin", lambda _flush: None, refuse={name: OSError(errno.EIO, "lost")})

    def handoff(audio, duration):
        write_recovery_handoff(cap.root, cap.output.stem, audio, duration, {"engine": "parakeet"})

    assert "lost" in str(cap.finalize_error(before_cleanup=handoff))
    assert cap.saved_state() == "finalizing" and INPUTS <= cap.files()


@pytest.mark.parametrize("loud", [0, 1], ids=["left", "right"])
@pytest.mark.parametrize("level", [0.1, 0.99], ids=["quiet", "loud"])
def test_a_one_sided_linux_microphone_gets_the_gain_of_its_loud_channel(capture, loud, level):
    """The loud channel is copied to both sides. The gain of the other side was measured on the
    near-silent channel that the copy replaced, and turned the copy up until it was only noise.
    """
    def save(channels):
        cap = capture(profile="linux-v1")
        cap.coordinator.set_include_desktop(False)
        (cap.dir / MIC).write_bytes(np.column_stack(channels).astype("<f4").tobytes())
        cap.finalize()
        with wave.open(str(cap.output), "rb") as saved:
            return np.frombuffer(saved.readframes(FRAMES), dtype="<i2").reshape(-1, 2)

    speech = level * np.sin(2 * np.pi * 440 * np.arange(FRAMES) / 48000)
    channels = [speech * 0.001, speech * 0.001]
    channels[loud] = speech
    # Both sides sound like a microphone that recorded the same speech on both sides.
    np.testing.assert_array_equal(save(channels), save([speech, speech]))
