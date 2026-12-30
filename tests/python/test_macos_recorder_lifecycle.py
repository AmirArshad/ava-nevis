"""How a macOS recording starts, stops, cancels and fails: what is sent to Electron, in which
order the threads, spools and manifest are closed, and what is left on disk.

The recorder, its spools and its manifest are real. Only the devices and the final encode are
fakes, so this runs on every host. A wrong branch here can lose a recording.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

import backend.audio.capture_manifest as manifest_mod
import backend.audio.macos_recorder as macos
import backend.audio.track_spool as spool_mod
from backend.audio.streaming_post_processor import FinalizationError

RATE = 48000
SELECTION = {
    "schemaVersion": 1, "attemptId": "12345678-1234-4234-8234-123456789abc", "engine": "whisper",
    "language": "en", "artifactRevision": None, "modelSize": "small",
}


class TracedEvent(threading.Event):
    """Records each set(). Waiters may only wake once the recorder has stopped and freed its lock."""

    def __init__(self, session, name):
        super().__init__()
        self.session, self.name = session, name

    def set(self):
        lock = self.session.recorder._running_lock
        assert lock.acquire(timeout=1), f"{self.name} was set while the running lock was held"
        lock.release()
        assert not self.session.recorder.is_running, f"{self.name} was set before the recorder stopped"
        self.session.trace.append(f"signal {self.name}")
        super().set()


class TracedThread:
    """A capture thread whose join is recorded."""

    def __init__(self, session, name, thread):
        self.session, self.name, self.thread = session, name, thread

    def is_alive(self):
        return self.thread.is_alive()

    def join(self, timeout=None):
        self.session.trace.append(f"join {self.name} {timeout:g}")
        self.thread.join(timeout)


class FakeDesktop:
    """The surface of the Swift helper that the recorder uses."""

    start_error = None
    start_gate = None
    drain_error = None

    def __init__(self, session):
        self.session = session
        self.audio_sink = self.audio_filter = self.status_wakeup_event = None
        self.error_event = threading.Event()
        self.last_error = None
        self.first_audio_time = self.last_audio_time = None
        self.buffer_lock = threading.Lock()
        self.audio_buffer = []
        self.warnings = []

    def start_recording(self):
        if self.start_gate is not None:
            self.start_gate.wait(5)
        if isinstance(self.start_error, Exception):
            raise self.start_error
        self.last_error = self.start_error
        return self.start_error is None

    def stop_recording(self):
        self.session.trace.append("helper stop")
        self.stopped_with_sink = self.audio_sink is not None
        if self.session.helper_stop_error:
            raise self.session.helper_stop_error

    def abandon(self):
        self.session.trace.append(f"helper cleanup, sink cleared {self.audio_sink is None}")

    def drain_warnings(self):
        if self.drain_error:
            raise self.drain_error
        warnings, self.warnings = self.warnings, []
        return warnings


class Session:
    def __init__(self, tmp_path, patch, mode="mic-and-desktop"):
        self.root, self.patch = tmp_path, patch
        self.output = tmp_path / "recording.wav"
        self.trace, self.sent, self.finalized = [], [], []
        self.callback = None
        self.mic_error = None
        self.mic_gate = None
        self.mic_close_error = None
        self.helper_stop_error = None
        self.manifest_errors = {}
        self._patch_devices()
        self._patch_storage()
        self.recorder = macos.MacOSAudioRecorder(
            mic_device_id=0, desktop_device_id=-1, output_path=str(self.output),
            preroll_seconds=0, capture_mode=mode,
        )
        self.desktop = self.recorder.desktop_capture
        self.recorder._stop_signal = TracedEvent(self, "stop")
        self.recorder._desktop_wake_event = TracedEvent(self, "desktop wake")
        self.recorder._external_stop_event = TracedEvent(self, "main loop")
        self.sent.clear()

    def _patch_devices(self):
        session = self

        class InputStream:
            def __init__(self, **options):
                if session.mic_gate is not None:
                    session.mic_gate.wait(5)
                if session.mic_error:
                    raise session.mic_error
                session.stream_options = {k: v for k, v in options.items() if k != "callback"}
                session.callback = options["callback"]

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                if session.mic_close_error:
                    raise session.mic_close_error
                return False

        devices = [{"name": "Test mic", "max_input_channels": 1}]
        self.patch.setattr(macos, "sd", SimpleNamespace(InputStream=InputStream, query_devices=lambda: devices))
        self.patch.setattr(macos, "SWIFT_CAPTURE_AVAILABLE", True)
        self.patch.setattr(macos, "SwiftAudioCapture", lambda **_: FakeDesktop(self))
        self.patch.setattr(macos, "_send_json_message", self.sent.append)

    def _patch_storage(self):
        session = self
        close = spool_mod.TrackSpool.close

        def traced_close(spool, final_frame_count=None, **options):
            session.trace.append(f"close {spool._track_name} pad {final_frame_count}")
            return close(spool, final_frame_count, **options)

        self.patch.setattr(spool_mod.TrackSpool, "close", traced_close)
        coordinator = manifest_mod.CaptureManifestCoordinator

        def trace_manifest(name, label):
            original = getattr(coordinator, name)

            def traced(manifest, *args, **kwargs):
                errors = session.manifest_errors.get(name)
                if errors:
                    raise errors.pop(0)
                session.trace.append(label(*args, **kwargs))
                return original(manifest, *args, **kwargs)

            self.patch.setattr(coordinator, name, traced)

        trace_manifest("set_state", lambda state: f"state {state}")
        trace_manifest("set_include_desktop", lambda include: f"include desktop {include}")
        trace_manifest("close", lambda: "close manifest")

        def finalize(manifest_path, output_path, *, coordinator, progress_callback, **_):
            data = coordinator.to_dict()
            session.finalized.append(data)
            session.samples = {
                name: np.concatenate([np.empty(0, dtype=track["dtype"])] + [
                    np.fromfile(path, dtype=track["dtype"])
                    for path in sorted(Path(manifest_path).parent.glob(f"{name}_*.pcm*"))
                ]).reshape(-1, track["channels"])
                for name, track in data["tracks"].items()
            }
            assert Path(manifest_path).is_file() and output_path == str(session.output)
            progress_callback("audio_mixing", "Mixing...")
            if session.finalize_error:
                raise session.finalize_error
            return SimpleNamespace(final_path=str(session.root / "recording.opus"), duration=2.5)

        self.finalize_error = None
        self.patch.setattr(macos, "finalize_capture", finalize)

    def start(self):
        ok = self.recorder.start_recording()
        for name in ("mic", "desktop"):
            thread = getattr(self.recorder, f"{name}_thread")
            if thread is not None:
                setattr(self.recorder, f"{name}_thread", TracedThread(self, name, thread))
                # Each stream reports from its own thread, maybe after start_recording() returns.
                if ok:
                    wait_for(lambda: f"{name}_stream_opened" in self.codes)
        return ok

    def record(self, *, mic=4800, desktop=2400):
        if mic:
            self.callback(np.full((mic, 1), 0.25, dtype=np.float32), mic, None, None)
        if desktop:
            chunk = self.desktop.audio_filter(np.full((desktop, 2), 0.5, dtype=np.float32))
            self.desktop.first_audio_time = self.recorder.mic_capture_start_time or time.time()
            self.desktop.last_audio_time = self.desktop.first_audio_time
            assert self.desktop.audio_sink(chunk)

    @property
    def codes(self):
        return [m.get("code") or m.get("event") for m in self.sent]

    @property
    def captures(self):
        return sorted(p.name for p in self.root.glob("*.capture"))


def wait_for(condition):
    end = time.monotonic() + 5
    while not condition():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.005)


@pytest.fixture
def session(tmp_path, monkeypatch):
    made = []

    def make(**options):
        made.append(Session(tmp_path, monkeypatch, **options))
        return made[-1]

    yield make
    for item in made:
        item.manifest_errors.clear()
        item.recorder._set_running(False)
        item.recorder._release_capture_spools()


SIGNALS = ["signal stop", "signal desktop wake", "signal main loop"]
JOINED = [*SIGNALS, "join mic 2", "join desktop 2", "helper stop"]


def released(session):
    recorder = session.recorder
    return (recorder._mic_spool, recorder._desktop_spool, recorder._capture_manifest) == (None, None, None)


# --- start ---------------------------------------------------------------------------------


def test_start_opens_the_spools_before_the_streams_and_reports_each_stage(session):
    s = session()
    assert s.start() is True
    assert set(s.codes) == {"desktop_stream_opened", "mic_stream_opened", "recording_started"}
    assert [m["desktopStatus"] for m in s.sent if m["event"] == "recording_started"] == ["active"]
    assert s.stream_options == {"device": 0, "channels": 1, "samplerate": RATE, "blocksize": 4096}
    data = s.recorder._capture_manifest.to_dict()
    assert {n: (t["channels"], t["dtype"]) for n, t in data["tracks"].items()} == {"mic": (1, "<f4"), "desktop": (2, "<f4")}
    assert (data["primaryTrack"], data["processingProfile"], data["state"]) == ("mic", "macos-v1", "recording")
    assert s.recorder.is_recording() and s.recorder.start_recording() is True


@pytest.mark.parametrize("mode, tracks", [("mic-only", {"mic"}), ("desktop-only", {"desktop"})])
def test_start_opens_only_the_requested_tracks(session, mode, tracks):
    s = session(mode=mode)
    assert s.start() is True
    data = s.recorder._capture_manifest.to_dict()
    assert set(data["tracks"]) == tracks and data["primaryTrack"] in tracks
    assert (s.recorder.mic_thread is None) == ("mic" not in tracks)
    assert (s.recorder.desktop_thread is None) == ("desktop" not in tracks)


def test_a_microphone_that_cannot_open_aborts_the_start_and_leaves_nothing(session):
    s = session()
    s.mic_error = RuntimeError("device busy")
    assert s.start() is False
    assert "MIC_START_FAILED" in s.codes and "recording_started" not in s.codes
    assert s.captures == [] and released(s) and not s.recorder.is_recording()
    assert s.recorder._has_async_recording_error()
    assert s.trace.index("helper cleanup, sink cleared True") < s.trace.index("close mic pad None")
    assert s.trace[-3:] == ["close mic pad None", "close desktop pad None", "close manifest"]


@pytest.mark.parametrize("error, code, message", [
    ("PERMISSION_DENIED: Not allowed.", "PERMISSION_DENIED", "Not allowed."),
    ("no display", "DESKTOP_START_FAILED", "swift desktop audio failed to start: no display"),
    (RuntimeError("helper gone"), "DESKTOP_START_FAILED", "Desktop audio recording failed: helper gone"),
])
def test_desktop_audio_that_cannot_start_aborts_the_start_and_leaves_nothing(session, error, code, message):
    s = session()
    s.desktop.start_error = error
    assert s.start() is False
    assert [(m["code"], m["message"]) for m in s.sent if m.get("code")] == [(code, message)]
    assert "recording_started" not in s.codes
    assert s.captures == [] and released(s) and not s.recorder.is_recording()
    assert s.desktop.audio_sink is None and s.desktop.audio_filter is None and s.desktop.status_wakeup_event is None


@pytest.mark.parametrize("source, code", [("mic", "MIC_START_TIMEOUT"), ("desktop", "DESKTOP_START_TIMEOUT")])
def test_a_source_that_is_never_ready_aborts_the_start_and_leaves_nothing(session, monkeypatch, source, code):
    s = session()
    gate = threading.Event()
    monkeypatch.setattr(macos, f"{source.upper()}_START_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(s if source == "mic" else s.desktop, f"{'mic' if source == 'mic' else 'start'}_gate", gate)

    def open_after_the_timeout():
        # Not after a fixed time: on a busy PC the source could be ready before the start waits for it.
        deadline = time.monotonic() + 10
        while code not in s.codes and time.monotonic() < deadline:
            time.sleep(0.01)
        gate.set()

    threading.Thread(target=open_after_the_timeout, daemon=True).start()
    assert s.start() is False
    assert code in s.codes and "recording_started" not in s.codes
    assert s.captures == [] and released(s) and not s.recorder.is_recording()


def test_a_capture_that_cannot_be_opened_starts_no_stream_and_leaves_nothing(session, monkeypatch):
    s = session()

    def fail(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(manifest_mod.CaptureManifestCoordinator, "add_track", fail)
    assert s.start() is False
    assert s.codes == ["CAPTURE_SPOOL_OPEN_FAILED"]
    assert s.callback is None and s.recorder.mic_thread is None
    assert s.captures == [] and released(s) and not s.recorder.is_recording()


# --- stop ----------------------------------------------------------------------------------


def test_stop_ends_the_threads_then_commits_both_tracks_then_finalizes(session):
    s = session()
    s.start()
    s.record()
    s.trace.clear()
    s.recorder.stop_recording()
    assert s.trace == [
        *JOINED, "close mic pad None", "close desktop pad None",
        "include desktop True", "state finalizing",
    ]
    assert s.desktop.stopped_with_sink and s.desktop.audio_sink is None and s.desktop.status_wakeup_event is None
    [data] = s.finalized
    assert data["includeDesktop"] is True and data["primaryTrack"] == "mic"
    assert {n: t["committedFrames"] for n, t in data["tracks"].items()} == {"mic": 4800, "desktop": 2400}
    assert set(data["alignment"].values()) == {0}
    assert s.samples["mic"].shape == (4800, 1) and np.all(s.samples["mic"] == 0.25)
    # The mixer fills the rest. A pad would count as desktop audio after the microphone's end.
    assert s.samples["desktop"].shape == (2400, 2) and np.all(s.samples["desktop"] == 0.5)
    assert s.recorder.recording_failure is None and s.recorder.recording_duration == 2.5
    assert s.recorder.final_output_path.endswith("recording.opus")
    assert s.codes[-1] == "audio_mixing" and released(s)


@pytest.mark.parametrize("mic_at, desktop_at, expected", [
    (0.25, 0.5, {"desktopLeadingPadFrames": 12000}),
    (0.5, 0.25, {"micLeadingPadFrames": 12000}),
    (0.0, -0.25, {"desktopTrimFrames": 12000}),
])
def test_stop_saves_how_far_the_tracks_started_apart(session, mic_at, desktop_at, expected):
    s = session()
    s.start()
    s.record()
    s.recorder.recording_start_time = 1000.0
    s.recorder.mic_capture_start_time = 1000.0 + mic_at
    s.desktop.first_audio_time = 1000.0 + desktop_at
    s.recorder.stop_recording()
    alignment = s.finalized[0]["alignment"]
    assert {name: frames for name, frames in alignment.items() if frames} == expected


def test_a_muted_source_is_silent_in_its_track_and_comes_back(session):
    s = session()
    s.start()
    for muted in (True, False):
        for source in ("mic", "desktop"):
            s.recorder.set_source_muted(source, muted)
        s.record(mic=4800, desktop=4800)
    s.recorder.stop_recording()
    for name, level in (("mic", 0.25), ("desktop", 0.5)):
        track = s.samples[name]
        assert len(track) == 9600
        assert not track[2400:4800].any() and np.all(track[-2400:] == level), name


def test_the_capture_keeps_the_transcription_choice_for_a_recovery(session):
    s = session()
    s.recorder.transcription_selection = SELECTION
    s.start()
    assert s.recorder._capture_manifest.to_dict()["transcriptionSelection"] == SELECTION


def test_a_second_recording_does_not_inherit_the_desktop_audio_of_the_first(session):
    s = session()
    s.start()
    s.record()
    s.recorder.cancel_recording()
    s.start()
    s.record(desktop=0)
    s.recorder.stop_recording()
    assert "NO_DESKTOP_AUDIO_CAPTURED" in s.codes and s.finalized[0]["includeDesktop"] is False


def test_stop_without_a_recording_does_nothing(session):
    s = session()
    s.recorder.stop_recording()
    assert (s.trace, s.sent, s.finalized) == ([], [], [])


def test_stop_without_desktop_audio_saves_the_microphone_and_warns(session):
    s = session()
    s.start()
    s.record(desktop=0)
    s.trace.clear()
    s.recorder.stop_recording()
    assert s.trace[len(JOINED):] == [
        "close mic pad None", "close desktop pad None", "include desktop False", "state finalizing",
    ]
    assert s.codes[-3:] == ["DESKTOP_CAPTURE_DIAGNOSTICS", "NO_DESKTOP_AUDIO_CAPTURED", "audio_mixing"]
    assert s.finalized[0]["includeDesktop"] is False and s.recorder.recording_failure is None


def test_desktop_only_stop_saves_the_desktop_track_as_the_output(session):
    s = session(mode="desktop-only")
    s.start()
    s.record(mic=0)
    s.recorder.stop_recording()
    [data] = s.finalized
    assert (data["primaryTrack"], data["includeDesktop"]) == ("desktop", False)
    assert "NO_DESKTOP_AUDIO_CAPTURED" not in s.codes and s.recorder.recording_failure is None


def test_desktop_only_stop_without_audio_fails_and_saves_nothing(session):
    s = session(mode="desktop-only")
    s.start()
    s.recorder.stop_recording()
    assert s.finalized == [] and s.recorder.recording_failure["code"] == "CAPTURE_SPOOL_CLOSE_FAILED"
    assert s.captures == ["recording.capture"] and released(s)


# --- failures while recording --------------------------------------------------------------


def test_a_late_desktop_failure_keeps_the_desktop_audio_before_it(session):
    s = session()
    s.start()
    s.record()
    s.desktop.last_error = "helper died"
    s.desktop.error_event.set()
    assert s.recorder._consume_desktop_helper_failure() == "Desktop audio capture failed: helper died"
    s.recorder._consume_desktop_helper_failure()
    assert s.codes.count("DESKTOP_AUDIO_FAILED") == 1 and s.recorder.is_recording()
    # The app can no longer mute it, so nothing more is kept.
    assert s.desktop.audio_filter(np.ones((480, 2), dtype=np.float32)) is None
    assert s.recorder.set_source_muted("desktop", True) is False
    s.trace.clear()
    s.recorder.stop_recording()
    assert "close desktop pad None" in s.trace and "include desktop True" in s.trace
    assert s.finalized[0]["includeDesktop"] is True and len(s.samples["desktop"]) == 2400 and s.recorder.recording_failure is None
    assert "NO_DESKTOP_AUDIO_CAPTURED" not in s.codes


def test_a_helper_that_dies_just_before_stop_keeps_its_audio(session):
    s = session()
    s.start()
    s.record()
    s.desktop.last_error = "helper died"
    s.desktop.error_event.set()
    s.recorder.stop_recording()
    assert s.codes.count("DESKTOP_AUDIO_FAILED") == 1 and "close desktop pad None" in s.trace
    assert s.finalized[0]["includeDesktop"] is True and s.recorder.recording_failure is None


def test_a_desktop_track_that_fails_only_at_stop_is_left_out_of_the_mix(session):
    s = session()
    s.start()
    s.record()
    s.recorder._desktop_spool._mark_failed("disk stalled")
    s.recorder.stop_recording()
    [warning] = [m for m in s.sent if m.get("code") == "DESKTOP_SPOOL_FAILED"]
    assert warning["message"] == (
        "Desktop capture spool failed: disk stalled. Continuing with microphone audio only.")
    assert s.finalized[0]["includeDesktop"] is False and s.recorder.recording_failure is None


def test_a_desktop_thread_that_fails_after_the_start_keeps_the_microphone(session):
    s = session()
    s.start()
    s.record()
    s.desktop.drain_error = RuntimeError("bad status")
    threading.Event.set(s.recorder._desktop_wake_event)  # As the helper does, while recording.
    wait_for(lambda: "DESKTOP_RECORDING_FAILED" in s.codes)
    s.desktop.drain_error = None
    assert s.recorder.is_recording() and not s.recorder._has_async_recording_error()
    s.recorder.stop_recording()
    assert s.finalized[0]["includeDesktop"] is True and s.recorder.recording_failure is None


def test_a_microphone_that_fails_after_the_start_is_a_failure_and_keeps_the_capture(session):
    s = session()
    s.start()
    s.record()
    s.mic_close_error = RuntimeError("device lost")
    s.recorder.stop_recording()
    assert "MIC_RECORDING_FAILED" in s.codes and "MIC_START_FAILED" not in s.codes
    assert s.recorder.recording_failure == {
        "code": "RECORDING_THREAD_FAILED", "message": "Microphone recording failed: device lost",
    }
    assert s.finalized == [] and s.captures == ["recording.capture"] and released(s)


def test_a_helper_that_fails_to_stop_keeps_its_audio(session):
    s = session()
    s.start()
    s.record()
    s.helper_stop_error = RuntimeError("no answer")
    s.recorder.stop_recording()
    assert "DESKTOP_STOP_FAILED" in s.codes and s.desktop.audio_sink is None
    assert s.finalized[0]["includeDesktop"] is True and s.recorder.recording_failure is None


def test_a_stalled_microphone_writer_stops_the_session_and_keeps_the_capture(session):
    s = session()
    s.start()
    s.record()
    s.recorder._mic_spool._mark_failed("disk stalled")
    s.trace.clear()
    s.callback(np.zeros((480, 1), dtype=np.float32), 480, None, None)
    assert s.trace == SIGNALS and not s.recorder.is_recording()
    assert s.recorder._has_async_recording_error()
    s.recorder.stop_recording()
    assert s.trace[3:] == [
        "join mic 2", "join desktop 2", "helper stop", "close mic pad None", "close desktop pad None",
        "include desktop True", "state finalizing", "close manifest",
    ]
    assert s.finalized == [] and s.recorder.recording_duration == 0.0
    assert s.recorder.recording_failure == {
        "code": "RECORDING_THREAD_FAILED", "message": "Microphone capture spool failed: disk stalled",
    }
    assert s.captures == ["recording.capture"] and released(s)


def test_a_microphone_track_that_fails_only_at_stop_is_a_failure_too(session):
    s = session()
    s.start()
    s.record()
    s.recorder._mic_spool._mark_failed("disk stalled")
    assert not s.recorder._has_async_recording_error()
    s.recorder.stop_recording()
    assert s.recorder.recording_failure["code"] == "RECORDING_THREAD_FAILED" and s.finalized == []
    assert s.captures == ["recording.capture"] and released(s)


@pytest.mark.parametrize("held_until", ["mic", "desktop"])  # the spool is closed; the recorder let go of it too
@pytest.mark.parametrize("disk_failed", [False, True])
def test_a_callback_that_ends_after_stop_closed_the_track_is_no_error(session, monkeypatch, held_until, disk_failed):
    s = session()
    s.start()
    s.record()
    in_callback, let_go = threading.Event(), threading.Event()
    to_bytes, close = macos._float32_to_pcm_bytes, spool_mod.TrackSpool.close
    errors = []

    def held_conversion(frames):
        in_callback.set()
        assert let_go.wait(10)
        return to_bytes(frames)

    def late_callback():
        try:
            s.callback(np.zeros((480, 1), dtype=np.float32), 480, None, None)
        except Exception as error:
            errors.append(error)

    callback = threading.Thread(target=late_callback, daemon=True)

    def close_then_let_the_callback_end(spool, final_frame_count=None):
        result = close(spool, final_frame_count)
        if spool._track_name == held_until:
            let_go.set()
            callback.join(10)
        return result

    monkeypatch.setattr(macos, "_float32_to_pcm_bytes", held_conversion)
    monkeypatch.setattr(spool_mod.TrackSpool, "close", close_then_let_the_callback_end)
    callback.start()
    assert in_callback.wait(10)
    if disk_failed:
        s.recorder._mic_spool._mark_failed("disk stalled")
    s.recorder.stop_recording()
    assert not callback.is_alive() and errors == []
    if disk_failed:
        # Nobody saw the failure before Stop, so Stop reports it.
        assert s.recorder.recording_failure == {
            "code": "RECORDING_THREAD_FAILED", "message": "Microphone capture spool failed: disk stalled",
        }
        assert s.finalized == [] and s.captures == ["recording.capture"]
    else:
        assert s.recorder.recording_failure is None and s.recorder._last_error is None
        assert s.samples["mic"].shape[0] == 4800 and s.recorder.recording_duration == 2.5
    assert released(s)


def test_a_failed_recording_still_offers_the_audio_that_exists(session):
    s = session()
    recorder = s.recorder
    assert recorder._resolve_recoverable_output_path() is None
    temp = Path(macos.build_recorder_temp_pcm_path(str(s.output)))
    temp.write_bytes(b"\0" * 4096)
    promoted = recorder._resolve_recoverable_output_path()
    assert promoted.endswith(".wav") and Path(promoted).is_file() and not temp.exists()
    assert recorder.final_output_path == promoted
    recorder.final_output_path = None
    opus = s.root / "recording.opus"
    opus.write_bytes(b"x")
    assert recorder._resolve_recoverable_output_path() == str(opus)


@pytest.mark.parametrize("error, code, path", [
    (FinalizationError("no encoder", recoverable_path="kept.wav"), "CAPTURE_FINALIZE_FAILED", "kept.wav"),
    (FinalizationError("no encoder"), "CAPTURE_FINALIZE_FAILED", None),
    (ValueError("boom"), "RECORDER_FAILED", None),
])
def test_a_failed_finalization_is_reported_and_keeps_the_capture(session, error, code, path):
    s = session()
    s.start()
    s.record()
    s.finalize_error = error
    s.recorder.stop_recording()
    assert s.recorder.recording_failure["code"] == code and s.recorder.final_output_path == path
    assert s.captures == ["recording.capture"] and released(s)


def test_a_manifest_that_cannot_take_the_desktop_settings_fails_the_stop(session):
    s = session()
    s.start()
    s.record()
    s.manifest_errors["set_include_desktop"] = [OSError("read-only")]
    s.recorder.stop_recording()
    assert s.recorder.recording_failure == {
        "code": "CAPTURE_SPOOL_CLOSE_FAILED",
        "message": "Failed to close capture spools: Failed to persist desktop mix settings before finalization: read-only",
    }
    assert s.finalized == [] and "DESKTOP_MANIFEST_UPDATE_FAILED" not in s.codes
    assert s.captures == ["recording.capture"] and released(s)


def test_desktop_only_stop_fails_when_the_manifest_cannot_be_written(session):
    s = session(mode="desktop-only")
    s.start()
    s.record(mic=0)
    s.manifest_errors["set_include_desktop"] = [OSError("read-only")]
    s.recorder.stop_recording()
    assert s.recorder.recording_failure["code"] == "CAPTURE_SPOOL_CLOSE_FAILED"
    assert s.finalized == [] and "DESKTOP_MANIFEST_UPDATE_FAILED" not in s.codes
    assert s.captures == ["recording.capture"] and released(s)


@pytest.mark.parametrize("warning_fails", [False, True])
def test_a_manifest_that_fails_once_without_desktop_audio_warns_and_saves(session, monkeypatch, warning_fails):
    s = session()
    s.start()
    s.record(desktop=0)
    s.manifest_errors["set_include_desktop"] = [OSError("read-only")]
    if warning_fails:
        send = macos._send_warning_message

        def broken(code, *args, **kwargs):
            if code == "DESKTOP_MANIFEST_UPDATE_FAILED":
                raise BrokenPipeError()
            send(code, *args, **kwargs)

        monkeypatch.setattr(macos, "_send_warning_message", broken)
    s.recorder.stop_recording()
    warned = [m for m in s.sent if m.get("code") == "DESKTOP_MANIFEST_UPDATE_FAILED"]
    assert [(m["message"], m["help"]) for m in warned] == ([] if warning_fails else [(
        "Could not update capture manifest (read-only); continuing with microphone only.",
        "The meeting audio was saved from the microphone. Desktop/system audio may be missing.",
    )])
    assert s.finalized[0]["includeDesktop"] is False and s.recorder.recording_failure is None


def test_a_manifest_that_fails_twice_fails_the_stop_and_keeps_the_capture(session):
    s = session()
    s.start()
    s.record(desktop=0)
    s.manifest_errors["set_include_desktop"] = [OSError("read-only"), OSError("still read-only")]
    s.recorder.stop_recording()
    assert s.recorder.recording_failure["message"].endswith(
        "Failed to update capture manifest before finalization: still read-only")
    assert s.finalized == [] and s.captures == ["recording.capture"] and released(s)


# --- cancel --------------------------------------------------------------------------------


def test_cancel_marks_the_capture_discarded_before_it_is_deleted(session):
    s = session()
    s.start()
    s.record()
    s.trace.clear()
    sent = len(s.sent)
    s.recorder.cancel_recording()
    assert s.trace == [
        *JOINED, "close mic pad None", "close desktop pad None", "state discarded", "close manifest",
    ]
    assert s.finalized == [] and s.sent[sent:] == []
    assert s.captures == [] and released(s) and not s.recorder.is_recording()
    assert s.desktop.stopped_with_sink and s.desktop.audio_sink is None


def test_a_cancel_does_not_wait_until_a_slow_disk_has_all_the_audio(session):
    s = session()
    assert s.start()
    spool, go_on = s.recorder._desktop_spool, threading.Event()
    spool._close_join_timeout_s = 0.3
    write = spool._write_bytes

    def slow_write(payload):
        write(payload)
        go_on.wait(0.1)

    spool._write_bytes = slow_write
    try:
        for _ in range(50):
            s.record(mic=0, desktop=480)
        s.recorder.cancel_recording()
        assert spool.written_frames < 50 * 480
    finally:
        go_on.set()
        spool._worker.join(10)


def test_a_cancel_that_cannot_be_marked_still_deletes_the_capture(session):
    s = session()
    s.start()
    s.record()
    s.manifest_errors["set_state"] = [OSError("no space left")]
    s.recorder.cancel_recording()
    assert s.captures == [] and s.finalized == [] and released(s)


# --- running state, levels and mute --------------------------------------------------------


def test_the_running_state_wakes_every_waiter_when_it_ends(session):
    s = session()
    recorder = s.recorder
    recorder._set_running(True)
    assert (recorder.is_recording(), recorder._get_running(), s.trace) == (True, True, [])
    recorder._set_running(False)
    assert s.trace == SIGNALS and not recorder.is_recording()
    recorder._set_running(True)
    assert not recorder._get_stop_signal().is_set() and not recorder._get_desktop_wake_event().is_set()
    assert recorder._external_stop_event.is_set()


def test_levels_stay_in_range_and_a_muted_source_reads_zero(session):
    s = session()
    s.start()
    s.record()
    assert s.recorder.get_audio_levels() == (0.25, 0.5)
    assert s.recorder.set_source_muted("mic", True) is True
    assert s.recorder.get_audio_levels() == (0.0, 0.5)
    s.record(mic=4800, desktop=0)
    assert s.recorder.get_audio_levels() == (0.0, 0.5)
    s.recorder.mic_level = 0.4  # A callback that measured its level just before the mute.
    assert s.recorder.get_audio_levels() == (0.0, 0.5)
    s.recorder.mic_level, s.recorder.desktop_level = None, 7
    s.recorder.set_source_muted("mic", False)
    assert s.recorder.get_audio_levels() == (0.0, 1.0)
    assert [(m["source"], m["muted"]) for m in s.sent if m.get("event") == "source_mute_changed"] == [
        ("mic", True), ("mic", False)]


def test_desktop_audio_after_the_spool_is_gone_is_refused(session):
    s = session()
    chunk = np.zeros((480, 2), dtype=np.float32)
    assert s.recorder._write_gated_desktop_chunk(chunk) is False
