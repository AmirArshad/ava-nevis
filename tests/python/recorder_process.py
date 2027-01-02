"""Runs a platform recorder in its own process with fake devices, so a test can kill it.

Everything but the devices and the time is real: ``main()``, the pipes, the spools, the manifest and
ffmpeg. The microphone plays ``MIC_HZ`` and the desktop ``DESKTOP_HZ``. Started as a script it is the
recorder; imported it is the helper that starts one.

The recorder places audio by the time a block arrives, so a fake device that a busy computer holds up
would change the recording. ``DeviceClock`` is the time of the devices and of the recorder: it waits for
whoever is late. A test that says when something happens therefore says it in the time of the devices
(``open_after``, ``desktop_delay``, ``mic_seconds``) and never with a sleep of its own.
"""

from __future__ import annotations

import errno
import json
import os
import queue  # noqa: F401  It keeps the real clock only when it is loaded before the clock is replaced.
import re
import shutil
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
RATE = 48000
BLOCK = 2400
TIMEOUT = 120  # Seconds until something counts as never happening. A busy computer is many times slower.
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
    """``places()`` says where the sound of each source belongs.

    A held capture opens ``open_after`` seconds after its devices did, however late the command comes.
    ``devices`` is the list of macOS and Windows, in order: (name, whether it is desktop audio).
    ``opened_devices()`` says which of them were opened.
    """

    def __init__(self, platform, output, *extra, desktop_delay=0.0, failing_writer="", hold_timeout=600.0,
                 wait_for="recording_started", clock_step=0.0, helper_process=False,
                 helper_ready_delay=0.0, mic_seconds=0.0, desktop_seconds=0.0, desktop_end="lost",
                 mic_no_data_seconds=10.0, desktop_pause="0,0", open_after=1.52,
                 discard="works", encoder="works", unopenable="", devices=(("fake", False), ("fake", True))):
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
               "FAKE_DESKTOP_PAUSE": desktop_pause, "FAKE_OPEN_AFTER": str(open_after),
               "FAKE_DISCARD": discard, "FAKE_ENCODER": encoder, "FAKE_UNOPENABLE": unopenable,
               "FAKE_DEVICES": json.dumps(devices)}
        if helper_process and os.name == "nt":
            import pytest  # Not above: the tests of the new app start this file without it.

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

    def wait_until(self, check, timeout=TIMEOUT):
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

    def wait_for_opening(self):
        """The time has come to the opening of a held capture and stands still until ``begin_capture``."""
        self.wait_until(lambda: "FAKE waits for the opening" in "".join(self.stderr))

    def times(self):
        """What the devices said: the opening, and for each source its first block of the recording.

        That is when the block came and how many seconds the source had played before it.
        """
        said = "".join(self.stderr)
        opened = re.findall(r"FAKE opened ([\d.]+)", said)
        first = re.findall(r"FAKE (\d+) Hz came ([\d.]+) after ([\d.]+)", said)
        return float(opened[-1]) if opened else None, {
            int(hz): (float(came), float(after)) for hz, came, after in first}

    def opened_devices(self):
        """The numbers of the devices that the recorder opened to record from them."""
        return {int(index) for index in re.findall(r"FAKE opens device (\d+)", "".join(self.stderr))}

    def ended(self, hz):
        """How many seconds a source played, once it handed over the last of them, else None."""
        found = re.search(rf"FAKE {hz} Hz ended after ([\d.]+)", "".join(self.stderr))
        return float(found[1]) if found else None

    def places(self):
        """Where the first sound of each source belongs in the saved file, in seconds by its frequency.

        Linux and macOS place a track by the arrival of its first block, and the file starts with the
        earlier one. After a hold, desktop audio on macOS starts at the opening. Windows counts from the
        opening, and what a block holds from before it is below zero.
        """
        if self.process.poll() is None:  # What a source said can be read later than what was saved of it.
            saved = {hz for hz, track in ((MIC_HZ, "mic"), (DESKTOP_HZ, "desktop")) if self.committed(track)}
            self.wait_until(lambda: saved <= set(self.times()[1]))
        opened, first = self.times()
        came = {hz: at for hz, (at, _after) in first.items()}
        if self.platform == "windows":
            return {hz: at - BLOCK / RATE - opened for hz, at in came.items()}
        if self.hold and self.platform == "macos" and DESKTOP_HZ in came:
            came[DESKTOP_HZ] = opened
        return {hz: at - min(came.values()) for hz, at in came.items()}

    def send(self, line):
        self.process.stdin.write(f"{line}\n")
        self.process.stdin.flush()

    def finish(self, timeout=TIMEOUT):
        """Wait for the recorder to end by itself and return the messages it sent."""
        try:
            self.process.wait(timeout)
        except subprocess.TimeoutExpired:
            self.kill()
            raise
        self._read_the_rest()
        self.process.stdin.close()
        return self.messages

    def kill(self):
        self.process.kill()
        self.process.wait(TIMEOUT)
        self._read_the_rest()

    def _read_the_rest(self):
        for reader in self.readers:
            reader.join(TIMEOUT)


def run_with_dead_app(platform, output, *extra):
    """Start a recorder through a parent that dies, which closes all three pipes at once."""
    parent = (
        "import sys, time; sys.path.insert(0, sys.argv[1]); from recorder_process import RecorderProcess;"
        "r = RecorderProcess(sys.argv[2], sys.argv[3], *sys.argv[4:]); r.wait_committed(1);"
        "print(r.process.pid, flush=True); import os; os._exit(0)"
    )
    done = subprocess.run(
        [sys.executable, "-c", parent, str(Path(__file__).parent), platform, str(output), *extra],
        capture_output=True, text=True, timeout=2 * TIMEOUT, check=True,
    )
    return int(done.stdout)


# --- the recorder side ---------------------------------------------------------------------------


class DeviceClock:
    """The time of the fake devices and of the recorder. It waits for whoever is late.

    Each source says when its next block is due. The time never passes that moment before the block is
    handed over, so on a busy computer a recording takes longer and nothing in it comes late. A block is
    handed over when its source says when the next one is due.
    """

    def __init__(self, *waited_for):
        self._real, self._lag = time.monotonic, 0.0
        self._wall = time.time() - time.monotonic()
        self._changed = threading.Condition()
        self._due = dict.fromkeys(waited_for, self._real())

    def _now(self):
        now = self._real() - self._lag
        limit = min(self._due.values(), default=now)
        if now > limit:
            self._lag += now - limit
        return min(now, limit)

    def now(self):
        with self._changed:
            return self._now()

    def wall(self):
        return self.now() + self._wall

    def set_wall_clock(self, step):
        """The user or a time server sets the system clock. Audio and monotonic time go on as before."""
        self._wall += step

    def expect(self, who, moment):
        with self._changed:
            self._due[who] = moment
            self._changed.notify_all()
        return moment

    def forget(self, who):
        with self._changed:
            self._due.pop(who, None)
            self._changed.notify_all()

    def wait(self, moment, running=lambda: True):
        with self._changed:
            while running() and (left := moment - self._now()) > 0:
                self._changed.wait(min(max(left, 0.001), 0.05))

    def stand_still(self, who):
        """Stop the time between two blocks, until ``forget``. Returns that moment."""
        with self._changed:
            while any(due <= self._now() for other, due in self._due.items() if other != who):
                self._changed.wait(0.05)
            return self.expect(who, self._now())


CLOCK = None
_opened, _told = [], set()


def _block_played(hz, blocks):
    if hz == MIC_HZ and blocks == 3 and float(os.environ["FAKE_CLOCK_STEP"]):
        CLOCK.set_wall_clock(float(os.environ["FAKE_CLOCK_STEP"]))


def _ended(hz, seconds):
    """The source delivers no more. Zero: it never ends. Below zero: it never starts."""
    limit = float(os.environ["FAKE_MIC_SECONDS" if hz == MIC_HZ else "FAKE_DESKTOP_SECONDS"])
    return bool(limit) and seconds >= limit


def _say(text):
    """For ``times()`` and ``ended()``. One write, so that no other thread gets between."""
    sys.stderr.write(f"FAKE {text}\n")


def _say_first(hz, sent, due):
    """The first block of a source, and once more the first one after the opening of a held capture."""
    if hz not in _told and (_opened or sent == 0):
        _say(f"{hz} Hz came {due} after {sent / RATE}")
    if _opened:
        _told.add(hz)


def _open_on_time(hold):
    """The capture opens at its moment and between two blocks. The time waits for the command."""
    ready, begin, end_command = hold.recorder_ready, hold.begin, hold.end_command

    def recorder_ready(self, *args):
        if self.held:
            moment = CLOCK.expect("opening", CLOCK.now() + float(os.environ["FAKE_OPEN_AFTER"]))
            threading.Thread(target=lambda: (CLOCK.wait(moment), _say("waits for the opening")), daemon=True).start()
        ready(self, *args)

    def begin_on_time(self):
        if not self.held or self._ended or self._recorder is None:
            return begin(self)
        now = CLOCK.stand_still("opening")
        begin(self)
        if not self.held:
            _opened.append(now)
            _say(f"opened {now}")
        CLOCK.forget("opening")

    def ending(self, command):
        CLOCK.forget("opening")
        return end_command(self, command)

    hold.recorder_ready, hold.begin, hold.end_command = recorder_ready, begin_on_time, ending


def _start_tone(hz, delay, deliver, running, at_its_end=lambda: None):
    """A source that calls ``deliver`` for each block. In a pause nothing plays, and the silence of that
    time comes at once with the sound that ends it, as from the macOS helper."""
    begin = CLOCK.now() + delay
    CLOCK.expect(hz, begin + BLOCK / RATE)
    pause = os.environ["FAKE_DESKTOP_PAUSE"].split(",") if hz == DESKTOP_HZ else (0, 0)
    pause_from, pause_to = (round(float(part) * RATE) for part in pause)

    def play():
        sent = 0
        while running() and not _ended(hz, sent / RATE):
            paused = pause_from <= sent < pause_to
            frames = pause_to - sent if paused else BLOCK
            due = CLOCK.expect(hz, begin + (sent + frames) / RATE)
            CLOCK.wait(due, running)
            if not running():
                break
            _block_played(hz, sent // BLOCK)
            if not paused:
                _say_first(hz, sent, due)
            deliver(tone(hz, frames, start=sent, level=0.0 if paused else 0.2))
            sent += frames
        CLOCK.forget(hz)
        _say(f"{hz} Hz ended after {sent / RATE}")
        if running():
            at_its_end()

    player = threading.Thread(target=play, daemon=True)
    player.start()
    return player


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
            self.started = CLOCK.expect(self.hz, CLOCK.now() + (delay if self.hz == DESKTOP_HZ else 0.0))
            CLOCK.wait(self.started)
            return self

        def __exit__(self, *_args):
            CLOCK.forget(self.hz)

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
                CLOCK.forget(self.hz)
                threading.Event().wait()
            self.blocks += 1
            due = CLOCK.expect(self.hz, self.started + (start + numframes) / RATE)
            CLOCK.wait(due)
            _say_first(self.hz, start, due)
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
        def __init__(self, callback, device, **_kwargs):
            self.callback, self.open = callback, True
            _say(f"opens device {device}")

        def __enter__(self):
            _start_tone(MIC_HZ, 0.0, lambda data: self.callback(data, len(data), None, None), lambda: self.open)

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
            _start_tone(DESKTOP_HZ, delay, self.deliver, lambda: self.open)
            return True

        def stop_recording(self):
            self.open = False

        cleanup = abandon = stop_recording

        def drain_warnings(self):
            return []

    class HelperProcess(module.SwiftAudioCapture):
        """The real class with a real process that plays what it is told, block by block.

        A block is handed over when the reader has given it to the recorder.
        """

        player, playing, sent, taken, stamped = None, False, 0, 0, False

        def __init__(self, **options):
            super().__init__(helper_path=Path(__file__).with_name("fake_audiocapture_helper.py"), **options)

        def start_recording(self):
            if not super().start_recording():
                return False
            gate = self.audio_filter

            def taking(chunk):
                kept = chunk if gate is None else gate(chunk)
                self.taken += len(chunk)
                return kept

            self.audio_filter, self.playing = taking, True
            self.player = _start_tone(
                DESKTOP_HZ, delay, self.play, lambda: self.playing, at_its_end=lambda: self.tell("die"))
            return True

        def tell(self, line):
            try:
                self.process.stdin.write(f"{line}\n".encode())
            except (AttributeError, OSError):
                self.playing = False  # The process is gone.

        def play(self, data):
            self.tell(f"{'sound' if data.any() else 'silence'} {len(data)} {time.time()}")
            self.sent += len(data)
            while (self.playing and not self.error_event.is_set()
                   and not (self.stamped and self.taken >= self.sent)):
                time.sleep(0.001)

        def _process_status_line(self, line):
            super()._process_status_line(line)
            self.stamped = self.stamped or "first_sample" in line

        def stop_recording(self):
            self.stop_playing()
            return super().stop_recording()

        def cleanup(self):
            self.stop_playing()
            super().cleanup()

        def stop_playing(self):
            self.playing = False
            if self.player is not None:
                self.player.join()

    devices = [{"name": name, "max_input_channels": 2} for name, _desktop in json.loads(os.environ["FAKE_DEVICES"])]
    module.sd = types.SimpleNamespace(InputStream=InputStream, query_devices=lambda: devices)
    module.SwiftAudioCapture = HelperProcess if os.environ["FAKE_HELPER_PROCESS"] else Helper
    module.SWIFT_CAPTURE_AVAILABLE = True


def _install_windows(module, delay):
    """FAKE_DESKTOP_END: "lost" (the stream ends), "silent" (it stays open and calls nobody)."""
    opened = []
    devices = json.loads(os.environ["FAKE_DEVICES"])

    class Stream:
        def __init__(self, index, callback):
            self.hz = DESKTOP_HZ if devices[index][1] else MIC_HZ
            self.callback, self.open = callback, True

        def start_stream(self):
            def deliver(data):
                pcm = (data * 32767).astype("<i2").tobytes()
                self.callback(pcm, len(data), None, 0)

            def at_its_end():
                if self.hz == DESKTOP_HZ and os.environ["FAKE_DESKTOP_END"] == "lost":
                    self.open = False

            _start_tone(self.hz, delay if self.hz == DESKTOP_HZ else 0.0, deliver, lambda: self.open, at_its_end)

        def is_active(self):
            return self.open

        def stop_stream(self):
            self.open = False

        close = stop_stream

    class PyAudio:
        def get_device_count(self):
            return len(devices)

        def get_device_info_by_index(self, index):
            name, desktop = devices[index]
            return {"name": name, "maxInputChannels": 2, "defaultSampleRate": RATE, "hostApi": 0,
                    "isLoopbackDevice": desktop}

        def get_host_api_info_by_index(self, _index):
            return {"name": "Windows WASAPI"}

        def open(self, input_device_index, stream_callback=None, **_kwargs):
            if ("mic", "desktop")[devices[input_device_index][1]] == os.environ["FAKE_UNOPENABLE"]:
                raise OSError(-9996, "Invalid input device")
            if stream_callback is not None:
                _say(f"opens device {input_device_index}")
            if stream_callback is not None and not opened:
                opened.append(True)
                _say(f"opened {CLOCK.now()}")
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


def _hinder_discard(how):
    """The disk has no room for the "discarded" mark. With ``file in use`` one audio file also stays."""
    from backend.audio import capture_discard, capture_manifest

    coordinator = capture_manifest.CaptureManifestCoordinator
    set_state, unlink = coordinator.set_state, os.unlink

    def full(self, state):
        if state == "discarded":
            raise OSError(errno.ENOSPC, "No space left on device")
        set_state(self, state)

    def in_use(path, *args, **kwargs):
        if Path(path).name == "mic_0000.pcm.part":
            raise PermissionError(errno.EACCES, "in use")
        unlink(path, *args, **kwargs)

    coordinator.set_state = full
    capture_discard._LOCKED_BACKOFF_S = ()
    if how == "file in use":
        os.unlink = in_use


def _break_encoder(how):
    """ffmpeg makes no Opus file. With ``disk full`` no copy of the audio fits either: half of it is written."""
    from backend.audio import compressor

    def run(cmd, *args, **kwargs):
        if "libopus" in cmd:
            raise subprocess.CalledProcessError(1, cmd, stderr=b"no Opus today")
        return subprocess.run(cmd, *args, **kwargs)

    compressor.subprocess = types.SimpleNamespace(**{**vars(subprocess), "run": run})
    if how == "disk full":
        shutil.copyfile = shutil.copy = shutil.copy2 = write_half


def write_half(source, target, **_kwargs):
    """A copy on a disk that is full half way."""
    audio = Path(source).read_bytes()
    Path(target).write_bytes(audio[: len(audio) // 2])
    raise OSError(errno.ENOSPC, "No space left on device")


def _set_clock(platform):
    """Before any part of the recorder is loaded, because some keep the clock they find then.

    Python's own modules are loaded already: their time-outs count real time.
    """
    global CLOCK
    waited_for = [DESKTOP_HZ] if "desktop-only" in sys.argv else [MIC_HZ, DESKTOP_HZ]
    CLOCK = DeviceClock(*waited_for, *(["opening"] if "--hold-capture" in sys.argv else []))
    time.monotonic, time.time, time.time_ns = CLOCK.now, CLOCK.wall, lambda: int(CLOCK.wall() * 1e9)
    if platform == "windows" and os.name == "nt":  # There the recorder asks the system itself.
        from backend.audio import track_placement

        track_placement.awake_seconds = CLOCK.now


def _take_backend(folder):
    """``backend`` is this folder and no other, so that a test of a package records with the code of the package.

    Not through the path: the Python of the Windows package does not read ``PYTHONPATH``.
    """
    backend = types.ModuleType("backend")
    backend.__path__ = [folder]
    sys.modules["backend"] = backend


def _main():
    platform = sys.argv.pop(1)
    if "FAKE_BACKEND" in os.environ:
        _take_backend(os.environ["FAKE_BACKEND"])
    _set_clock(platform)
    if os.environ["FAKE_FAILING_WRITER"]:
        _fail_writer(os.environ["FAKE_FAILING_WRITER"])
    if os.environ["FAKE_DISCARD"] != "works":
        _hinder_discard(os.environ["FAKE_DISCARD"])
    if os.environ["FAKE_ENCODER"] != "works":
        _break_encoder(os.environ["FAKE_ENCODER"])
    if platform == "windows":
        sys.modules["pyaudiowpatch"] = types.SimpleNamespace(paInt16=8, paContinue=0, paComplete=1)
    import importlib

    module = importlib.import_module(f"backend.audio.{platform}_recorder")
    from backend.audio import capture_hold

    from backend.audio import source_loss

    source_loss.MIC_NO_DATA_SECONDS = float(os.environ["FAKE_MIC_NO_DATA"])
    capture_hold.HOLD_TIMEOUT_SECONDS = float(os.environ["FAKE_HOLD_TIMEOUT"])
    _open_on_time(capture_hold.CaptureHold)
    globals()[f"_install_{platform}"](module, float(os.environ["FAKE_DESKTOP_DELAY"]))
    module.main()


if __name__ == "__main__":
    _main()
