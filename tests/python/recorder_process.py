"""Runs a platform recorder in its own process with fake devices, so a test can kill it.

Everything but the devices is real: ``main()``, the pipes, the spools, the manifest and ffmpeg.
The microphone plays ``MIC_HZ`` and the desktop ``DESKTOP_HZ``. Started as a script it is the
recorder; imported it is the helper that starts one.
"""

from __future__ import annotations

import functools
import json
import os
import re
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
RATE = 48000
BLOCK = 2400
MIC_HZ, DESKTOP_HZ = 440, 1000
PLATFORMS = ("linux", "macos", "windows")
DEVICE_ARGS = {
    "linux": ["--mic", "pulse-source:mic", "--loopback", "pulse-monitor:out.monitor"],
    "macos": ["--mic", "0", "--loopback", "1"],
    "windows": ["--mic", "0", "--loopback", "1"],
}
SELECTION = {
    "schemaVersion": 1, "attemptId": "12345678-1234-4234-8234-123456789abc", "engine": "whisper",
    "language": "fr", "artifactRevision": None, "modelSize": "small",
}


def tone(hz, frames, *, start=0, level=0.2):
    mono = level * np.sin(2 * np.pi * hz * np.arange(start, start + frames) / RATE)
    return np.repeat(mono.astype(np.float32)[:, None], 2, axis=1)


def tone_strength(samples, hz, window=RATE // 10):
    """The level of one frequency in each tenth of a second of mono samples."""
    count = len(samples) // window
    wave = np.exp(-2j * np.pi * hz * np.arange(window) / RATE)
    return np.abs(samples[: count * window].reshape(count, window) @ wave) * 2 / window


def decode(path):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32)


def heard_between(path, hz, window=RATE // 10):
    """The first and the last moment of a tone in an audio file, in seconds, to one window.

    A tone that starts inside a window counts from the start of that window, and to the end of its last one.
    """
    loud = np.flatnonzero(tone_strength(decode(path), hz, window) > 0.02)
    return None if loud.size == 0 else (float(loud[0]) * window / RATE, float(loud[-1] + 1) * window / RATE)


def onset_seconds(path, hz):
    """When a tone starts in an audio file, or None when it is not there."""
    strength = tone_strength(decode(path), hz)
    loud = np.flatnonzero(strength > 0.02)
    return None if loud.size == 0 else float(loud[0]) / 10


def interpreter(env):
    """The interpreter itself. In a Windows venv ``sys.executable`` only starts it as a child, and
    a killed launcher returns while the recorder still holds its files."""
    if os.name != "nt" or sys._base_executable == sys.executable:
        return sys.executable
    env["__PYVENV_LAUNCHER__"] = sys.executable
    return sys._base_executable


class RecorderProcess:
    """``places()`` says where the sound of each source belongs, however slowly the machine started them."""

    def __init__(self, platform, output, *extra, desktop_delay=0.0, failing_writer="", hold_timeout=15.0,
                 wait_for="recording_started", clock_step=0.0, helper_process=False,
                 helper_ready_delay=0.0, mic_seconds=0.0, desktop_seconds=0.0, desktop_end="lost",
                 mic_no_data_seconds=10.0, desktop_pause=""):
        # The fake macOS helper is a script that asks the PATH for python3. It gets this interpreter:
        # the one of the system can be missing for a moment while an installer replaces it.
        env = {**os.environ, "PATH": os.pathsep.join([os.path.dirname(sys.executable), os.environ["PATH"]]),
               "PYTHONPATH": os.pathsep.join([str(ROOT), str(ROOT / "backend")]),
               "FAKE_DESKTOP_DELAY": str(desktop_delay), "FAKE_FAILING_WRITER": failing_writer,
               "FAKE_HOLD_TIMEOUT": str(hold_timeout), "FAKE_CLOCK_STEP": str(clock_step),
               "FAKE_HELPER_PROCESS": "1" if helper_process else "",
               "FAKE_HELPER_READY_DELAY": str(helper_ready_delay),
               "FAKE_MIC_SECONDS": str(mic_seconds), "FAKE_DESKTOP_SECONDS": str(desktop_seconds),
               "FAKE_DESKTOP_END": desktop_end, "FAKE_MIC_NO_DATA": str(mic_no_data_seconds),
               "FAKE_DESKTOP_PAUSE": desktop_pause}
        if helper_process and os.name == "nt":
            pytest.skip("the fake macOS helper is a script and needs POSIX pipes")
        self.platform, self.capture = platform, Path(output).with_suffix(".capture")
        self.hold = "--hold-capture" in extra
        self.process = subprocess.Popen(
            [interpreter(env), __file__, platform, *DEVICE_ARGS[platform], "--output", str(output), *extra],
            cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.messages, self.changed = [], threading.Condition()
        self.stderr = []
        self.readers = [threading.Thread(target=self._read, daemon=True),
                        threading.Thread(target=lambda: self.stderr.extend(self.process.stderr), daemon=True)]
        for reader in self.readers:
            reader.start()
        if wait_for:
            self.wait_event(wait_for)

    def _read(self):
        for line in self.process.stdout:
            if line.strip():
                with self.changed:
                    self.messages.append(json.loads(line))
                    self.changed.notify_all()

    def events(self, name):
        with self.changed:
            return [item for item in self.messages if item.get("event") == name]

    def wait_until(self, check, timeout=20):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                if check():
                    return
            except PermissionError:
                pass  # Windows refuses to open a file in the moment it is replaced.
            if self.process.poll() is not None:
                break
            time.sleep(0.02)
        self.kill()
        messages = [item for item in self.messages if item.get("type") != "levels"]
        raise AssertionError(f"timed out: {messages} {''.join(self.stderr)}")

    def wait_event(self, name):
        self.wait_until(lambda: self.events(name))

    def committed(self, track):
        try:
            return json.loads((self.capture / "manifest.json").read_text())["tracks"][track]["committedFrames"]
        except (OSError, ValueError, KeyError):
            return 0

    def wait_committed(self, seconds):
        self.wait_until(lambda: min(self.committed("mic"), self.committed("desktop")) >= seconds * RATE)

    def times(self):
        """What the devices said: the opening, and for each source its first block of the recording.

        That is when the block was due, when it came, and how many seconds the source had played before it.
        """
        said = "".join(self.stderr)
        opened = re.findall(r"FAKE opened ([\d.]+)", said)
        first = re.findall(r"FAKE (\d+) Hz due ([\d.]+) came ([\d.]+) after ([\d.]+)", said)
        return float(opened[-1]) if opened else None, {
            int(hz): (float(due), float(came), float(after)) for hz, due, came, after in first}

    def ended(self, hz):
        """How many seconds a source played, once it handed over the last of them, else None."""
        found = re.search(rf"FAKE {hz} Hz ended after ([\d.]+)", "".join(self.stderr))
        return float(found[1]) if found else None

    def places(self):
        """Where the first sound of each source belongs in the saved file, in seconds by its frequency.

        Linux and macOS place a track by the arrival of its first block, and the file starts with the
        earlier one. After a hold, desktop audio on macOS starts at the opening. Windows counts from the
        opening, and what a block holds from before it is below zero. There the blocks that waited behind
        a late first one show how late it was, as far as they reach.
        """
        opened, times = self.times()
        first = {hz: (due, came) for hz, (due, came, _after) in times.items()}
        if self.hold and self.platform == "macos" and DESKTOP_HZ in first:
            first[DESKTOP_HZ] = (opened, opened)
        if self.platform == "windows":
            from backend.audio.track_placement import MAX_WAITING_BLOCKS

            return {hz: due - BLOCK / RATE - opened + max(0.0, came - due - MAX_WAITING_BLOCKS * BLOCK / RATE)
                    for hz, (due, came) in first.items()}
        return {hz: came - min(came for _due, came in first.values()) for hz, (_due, came) in first.items()}

    def send(self, line):
        self.process.stdin.write(f"{line}\n")
        self.process.stdin.flush()

    def finish(self, timeout=15):
        """Wait for the recorder to end by itself and return the messages it sent."""
        try:
            self.process.wait(timeout)
        except subprocess.TimeoutExpired:
            self.kill()
            raise
        for reader in self.readers:
            reader.join(5)
        self.process.stdin.close()
        return self.messages

    def kill(self):
        self.process.kill()
        self.process.wait(10)


def run_with_dead_app(platform, output, *extra):
    """Start a recorder through a parent that dies, which closes all three pipes at once."""
    parent = (
        "import sys, time; sys.path.insert(0, sys.argv[1]); from recorder_process import RecorderProcess;"
        "r = RecorderProcess(sys.argv[2], sys.argv[3], *sys.argv[4:]); r.wait_committed(1);"
        "print(r.process.pid, flush=True); import os; os._exit(0)"
    )
    done = subprocess.run(
        [sys.executable, "-c", parent, str(Path(__file__).parent), platform, str(output), *extra],
        capture_output=True, text=True, timeout=60, check=True,
    )
    return int(done.stdout)


# --- the recorder side ---------------------------------------------------------------------------


def _move_wall_clock(step, wall=time.time):
    """The user or a time server sets the system clock. Audio and monotonic time go on as before."""
    time.time = lambda: wall() + step
    time.time_ns = lambda: int(time.time() * 1e9)


def _block_played(hz, blocks):
    if hz == MIC_HZ and blocks == 3 and float(os.environ["FAKE_CLOCK_STEP"]):
        _move_wall_clock(float(os.environ["FAKE_CLOCK_STEP"]))


def _ended(hz, seconds):
    """The source delivers no more. Zero: it never ends. Below zero: it never starts."""
    limit = float(os.environ["FAKE_MIC_SECONDS" if hz == MIC_HZ else "FAKE_DESKTOP_SECONDS"])
    return bool(limit) and seconds >= limit


def _say(text):
    """For ``times()`` and ``ended()``. One write, so that no other thread gets between."""
    sys.stderr.write(f"FAKE {text}\n")


_opened, _told, _came = [], set(), {MIC_HZ: [], DESKTOP_HZ: []}


def _say_first(hz, sent, due):
    """The first block of a source, and once more the first one after the opening of a held capture.

    That one can come before ``_opened`` is set, so it is looked up when the next one comes.
    """
    if hz in _told:
        return
    block = (due, time.monotonic(), sent / RATE)
    _came[hz].append(block)
    after_opening = [item for item in _came[hz] if _opened and item[1] >= _opened[0]]
    if after_opening:
        _told.add(hz)
        block = after_opening[0]
    if after_opening or sent == 0:
        _say("{} Hz due {} came {} after {}".format(hz, *block))


def _tell_the_opening(hold):
    begin = hold.begin

    def telling(self):
        # Between two blocks. Of one that comes in the same moment nobody could say if it is kept.
        while self.held and any(came and time.monotonic() - came[-1][1] < 0.005 for came in _came.values()):
            time.sleep(0.001)
        held, now = self.held, time.monotonic()
        begin(self)
        if held and not self.held:
            _opened.append(now)
            _say(f"opened {now}")

    hold.begin = telling


def _paced_tone(hz, delay, deliver, running):
    time.sleep(delay)
    started, sent = time.monotonic(), 0
    while running() and not _ended(hz, sent / RATE):
        _block_played(hz, sent // BLOCK)
        time.sleep(max(0.0, started + (sent + BLOCK) / RATE - time.monotonic()))
        _say_first(hz, sent, started + (sent + BLOCK) / RATE)
        deliver(tone(hz, BLOCK, start=sent))
        sent += BLOCK
    _say(f"{hz} Hz ended after {sent / RATE}")


def _install_linux(module, delay):
    """A lost monitor is no longer listed, and its stream blocks, or goes on with silence.

    FAKE_DESKTOP_END: "lost" (silence), "blocked".
    """
    lost = threading.Event()

    class Stream:
        def __init__(self, hz):
            self.blocks = 0
            self.hz = hz
            self.told_end = False

        def __enter__(self):
            if self.hz == DESKTOP_HZ:
                time.sleep(delay)
            self.started = time.monotonic()
            return self

        def __exit__(self, *_args):
            return False

        def record(self, numframes):
            _block_played(self.hz, self.blocks)
            start = self.blocks * numframes
            ended = _ended(self.hz, start / RATE)
            if ended and not self.told_end:
                self.told_end = True
                _say(f"{self.hz} Hz ended after {start / RATE}")
            if ended and self.hz == DESKTOP_HZ:
                lost.set()
            if ended and (self.hz == MIC_HZ or os.environ["FAKE_DESKTOP_END"] == "blocked"):
                threading.Event().wait()
            self.blocks += 1
            time.sleep(max(0.0, self.started + (start + numframes) / RATE - time.monotonic()))
            _say_first(self.hz, start, self.started + (start + numframes) / RATE)
            return tone(self.hz, numframes, start=start, level=0.0 if ended else 0.2)

    def device(name, hz):
        return types.SimpleNamespace(id=name, name=name, channels=2, recorder=lambda **_kwargs: Stream(hz))

    devices = [device("mic", MIC_HZ), device("out.monitor", DESKTOP_HZ)]

    class Pulse:
        def source_list(self):
            return [types.SimpleNamespace(name=item.name) for item in devices
                    if item.name == "mic" or not lost.is_set()]

        def close(self):
            return None

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    module._load_soundcard = lambda: types.SimpleNamespace(all_microphones=lambda include_loopback=False: devices)
    module._default_pulse_factory = Pulse


def _install_macos(module, delay):
    class InputStream:
        def __init__(self, callback, **_kwargs):
            self.callback, self.open = callback, True

        def __enter__(self):
            threading.Thread(target=_paced_tone, daemon=True, args=(
                MIC_HZ, 0.0, lambda data: self.callback(data, len(data), None, None), lambda: self.open)).start()

        def __exit__(self, *_args):
            self.open = False

    class Helper:
        last_error = last_audio_time = first_audio_time = None
        audio_filter = audio_sink = status_wakeup_event = None

        def __init__(self, **_kwargs):
            self.error_event = threading.Event()
            self.buffer_lock = threading.Lock()
            self.audio_buffer = []
            self.open = True

        def deliver(self, data):
            if self.audio_sink is None:
                return
            now = time.monotonic()
            data = self.audio_filter(data)
            if data is None:
                return
            self.last_audio_time = now
            if self.first_audio_time is None:
                self.first_audio_time = self.last_audio_time
            self.audio_sink(data)

        def start_recording(self):
            threading.Thread(target=_paced_tone, daemon=True, args=(
                DESKTOP_HZ, delay, self.deliver, lambda: self.open)).start()
            return True

        def stop_recording(self):
            self.open = False

        cleanup = abandon = stop_recording

        def drain_warnings(self):
            return []

    device = {"name": "fake", "max_input_channels": 2}
    module.sd = types.SimpleNamespace(InputStream=InputStream, query_devices=lambda: [device, device])
    if os.environ["FAKE_HELPER_PROCESS"]:
        helper_path = Path(__file__).with_name("fake_audiocapture_helper.py")
        module.SwiftAudioCapture = functools.partial(module.SwiftAudioCapture, helper_path=helper_path)
    else:
        module.SwiftAudioCapture = Helper
    module.SWIFT_CAPTURE_AVAILABLE = True


def _install_windows(module, delay):
    """FAKE_DESKTOP_END: "lost" (the stream ends), "silent" (it stays open and calls nobody)."""
    opened = []

    class Stream:
        def __init__(self, index, callback):
            self.hz = MIC_HZ if index == 0 else DESKTOP_HZ
            self.callback, self.open = callback, True

        def start_stream(self):
            def deliver(data):
                pcm = (data * 32767).astype("<i2").tobytes()
                self.callback(pcm, len(data), None, 0)

            def play():
                _paced_tone(self.hz, delay if self.hz == DESKTOP_HZ else 0.0, deliver, lambda: self.open)
                if self.hz == DESKTOP_HZ and os.environ["FAKE_DESKTOP_END"] == "lost":
                    self.open = False

            threading.Thread(target=play, daemon=True).start()

        def is_active(self):
            return self.open

        def stop_stream(self):
            self.open = False

        close = stop_stream

    class PyAudio:
        def get_device_count(self):
            return 2

        def get_device_info_by_index(self, _index):
            return {"name": "fake", "maxInputChannels": 2, "defaultSampleRate": RATE}

        def open(self, input_device_index, stream_callback=None, **_kwargs):
            if stream_callback is not None and not opened:
                opened.append(True)
                _say(f"opened {time.monotonic()}")
            return Stream(input_device_index, stream_callback)

        def terminate(self):
            return None

    module.pyaudio.PyAudio = PyAudio


def _fail_writer(track):
    """The writer of one track breaks after a second of audio, as it does on a disk error."""
    from backend.audio.track_spool import TrackSpool

    apply = TrackSpool._apply_chunk

    def broken(self, payload, frame_position):
        if self._track_name == track and self._written_frames >= RATE:
            raise OSError("disk error")
        apply(self, payload, frame_position)

    TrackSpool._apply_chunk = broken


def _main():
    platform = sys.argv.pop(1)
    if os.environ["FAKE_FAILING_WRITER"]:
        _fail_writer(os.environ["FAKE_FAILING_WRITER"])
    if platform == "windows":
        sys.modules["pyaudiowpatch"] = types.SimpleNamespace(paInt16=8, paContinue=0, paComplete=1)
    import importlib

    module = importlib.import_module(f"backend.audio.{platform}_recorder")
    from backend.audio import capture_hold

    from backend.audio import source_loss

    source_loss.MIC_NO_DATA_SECONDS = float(os.environ["FAKE_MIC_NO_DATA"])
    capture_hold.HOLD_TIMEOUT_SECONDS = float(os.environ["FAKE_HOLD_TIMEOUT"])
    _tell_the_opening(capture_hold.CaptureHold)
    globals()[f"_install_{platform}"](module, float(os.environ["FAKE_DESKTOP_DELAY"]))
    module.main()


if __name__ == "__main__":
    _main()
