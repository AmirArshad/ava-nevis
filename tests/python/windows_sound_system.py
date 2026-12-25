"""A made-up Windows sound system for the real recorder.

``SoundSystem`` follows PyAudioWPatch 0.2.12.9 and its PortAudio: a loopback gets audio only while a
stream plays on its output device, in packets of 10 ms. A callback gets full blocks, and the rest of
a block stays inside until it is full. An exception in a callback is thrown into the main thread.
A stream whose device is gone ends by itself and is not active any more.
"""

from __future__ import annotations

import signal
import sys
import threading
from types import SimpleNamespace
from unittest import mock

import numpy as np

sys.modules.setdefault("pyaudiowpatch", mock.MagicMock(paInt16=8, paContinue=0, paComplete=1))

import backend.audio.windows_recorder as windows_mod

RATE = 48000
PACKET = RATE // 100
BLOCK = 16384
CHANNELS = 2
STARTED = 5000.0
SPEAKERS, HEADSET, MIC = "Speakers (USB Audio)", "Headset (USB Audio)", "Microphone (USB Audio)"


def device(name, *, inputs=0, outputs=0, host_api=2, loopback=False):
    return {"name": name, "hostApi": host_api, "maxInputChannels": inputs, "maxOutputChannels": outputs,
            "defaultSampleRate": float(RATE), "isLoopbackDevice": loopback}


def device_list(*outputs):
    """The order of the library: the devices, then one loopback for each output, in the same order."""
    return [
        device(MIC, inputs=CHANNELS),
        device(SPEAKERS, outputs=CHANNELS, host_api=0),  # The same device through an older interface.
        *(device(name, outputs=CHANNELS) for name in outputs),
        *(device(f"{name} [Loopback]", inputs=CHANNELS, loopback=True) for name in outputs),
    ]


class Stream:
    def __init__(self, system, rate, channels, format, input=False, output=False, input_device_index=None,
                 output_device_index=None, frames_per_buffer=0, start=True, stream_callback=None):
        self.system, self.output, self.channels = system, output, channels
        self.index = output_device_index if output else input_device_index
        self.kind = "silence" if output else "mic" if self.index == 0 else "desktop"
        system.happens(self.kind, "open")
        info = system.devices[self.index]
        assert format == 8 and input != output
        if channels != info["maxOutputChannels" if output else "maxInputChannels"]:
            raise OSError(-9998, "Invalid number of channels")
        if rate != system.mix_rate:
            raise OSError(-9997, "Invalid sample rate")
        self.block, self.callback = frames_per_buffer, stream_callback
        self.held = np.zeros((0, channels), dtype=np.int16)
        self.active = False
        self.closed = False
        system.streams.append(self)
        if start:
            self.start_stream()

    def _call(self, data, frames):
        try:
            out, answer = self.callback(data, frames, {"current_time": 0.0}, 0)
            if self.output:
                assert isinstance(out, bytes)
                if len(out) < frames * self.channels * 2:
                    self.active = False
            if answer != 0:
                self.active = False
            return out
        except Exception as error:
            self.system.thrown_into_main_thread.append(error)
            self.active = False
            return b""

    def deliver(self, packet):
        if self.callback is None:
            return
        self.held = np.concatenate([self.held, packet])
        while self.active and len(self.held) >= self.block:
            block, self.held = self.held[:self.block], self.held[self.block:]
            self._call(block.tobytes(), self.block)

    def play(self, frames):
        while self.active and len(self.held) < frames:
            out = np.frombuffer(self._call(None, self.block), dtype=np.int16).reshape(-1, self.channels)
            self.held = np.concatenate([self.held, out])
        packet, self.held = self.held[:frames], self.held[frames:]
        return packet

    def start_stream(self):
        self.system.happens(self.kind, "start")
        self.active = True

    def is_active(self):
        assert not self.closed
        return self.active

    def stop_stream(self):
        assert not self.closed
        self.active = False

    def close(self):
        assert not self.closed
        self.active, self.closed = False, True
        self.system.streams.remove(self)
        self.system.happens(self.kind, "close")


class SoundSystem:
    def __init__(self, devices, rate=RATE, dither=False):
        # Real devices play float samples. PortAudio adds up to two steps of noise when it makes 16 bits of them.
        self.noise = np.random.default_rng(1) if dither else None
        self.devices = [dict(item, defaultSampleRate=float(rate)) for item in devices]
        self.mix_rate = rate
        self.packet = rate // 100
        self.frames = 0
        self.sounds, self.streams, self.log, self.thrown_into_main_thread = [], [], [], []
        self.failures = {}

    def happens(self, kind, what):
        self.log.append((kind, what))
        if (kind, what) in self.failures:
            raise self.failures[kind, what]

    def clock(self):
        return STARTED + self.frames / self.mix_rate

    def play(self, start, seconds, *, on=SPEAKERS, samples=None):
        """Another app plays numbered frames. No number is zero, so a lost frame shows up."""
        frames = np.arange(round(start * self.mix_rate), round((start + seconds) * self.mix_rate))
        numbers = (frames % 30000 + 1).astype(np.int16) if samples is None else samples(frames)
        self.sounds.append((on, frames[0], np.repeat(numbers[:, None], CHANNELS, axis=1)))

    def lose(self, name):
        for stream in self.streams:
            if self.devices[stream.index]["name"].startswith(name):
                stream.active = False

    def _mixed(self, name):
        """What the output device plays in the next packet. None: no stream plays on it."""
        mix, playing = np.zeros((self.packet, CHANNELS), dtype=np.int16), False
        for on, first, samples in self.sounds:
            begin, end = max(first, self.frames), min(first + len(samples), self.frames + self.packet)
            if on == name and begin < end:
                mix[begin - self.frames:end - self.frames] += samples[begin - first:end - first]
                playing = True
        for stream in list(self.streams):
            if stream.output and stream.active and self.devices[stream.index]["name"] == name:
                played = stream.play(self.packet)
                mix[:len(played)] += played
                playing = True
        return mix if playing else None

    def run(self, until):
        while self.frames < round(until * self.mix_rate):
            heard = {item["name"]: self._mixed(item["name"]) for item in self.devices if item["maxOutputChannels"]}
            self.frames += self.packet
            for stream in list(self.streams):
                if stream.output or not stream.active:
                    continue
                name = self.devices[stream.index]["name"]
                packet = (np.full((self.packet, CHANNELS), 7, dtype=np.int16) if name == MIC
                          else heard[name.removesuffix(" [Loopback]")])
                if packet is not None:
                    if self.noise is not None and name != MIC:
                        packet = packet + self.noise.integers(-2, 3, packet.shape, dtype=np.int16)
                    stream.deliver(packet)


class PyAudio:
    def __init__(self, system):
        self.system = system
        system.happens("list", "read")

    def get_device_count(self):
        return len(self.system.devices)

    def get_device_info_by_index(self, index):
        return dict(self.system.devices[index], index=index)

    def open(self, *args, **kwargs):
        return Stream(self.system, *args, **kwargs)

    def terminate(self):
        for stream in list(self.system.streams):
            stream.close()
        self.system.log.append(("library", "terminate"))


def install(monkeypatch, system, send_json):
    """Give the recorder these devices, their clock and a place for its messages."""
    monkeypatch.setattr(windows_mod.pyaudio, "PyAudio", lambda: PyAudio(system), raising=False)
    monkeypatch.setattr(windows_mod, "_send_json_message", send_json)
    monkeypatch.setattr(windows_mod, "WATCHDOG_CHECK_INTERVAL", 0.01)
    monkeypatch.setattr(windows_mod.AudioRecorder, "capture_clock", staticmethod(system.clock))


def run_main(monkeypatch, system, output, commands, *arguments, on_finalize=lambda _manifest: None):
    """Run the recorder's own main(). ``commands()`` yields the lines of the app.

    It starts once the recorder records. The answer and the saved file go into the log of the system.
    ``system.interrupt()`` is what Ctrl+C runs in the main thread.
    """
    recording_runs = threading.Event()
    handlers = {}

    def note(message):
        if message.get("type") == "levels":
            recording_runs.set()
        elif "success" in message:
            system.log.append(("answer", message["success"]))

    def lines():
        assert recording_runs.wait(20)
        yield from commands()

    def finalize(manifest, output_path, **_options):
        on_finalize(manifest)
        system.log.append(("file", "saved"))
        return SimpleNamespace(final_path=output_path, duration=2.0)

    install(monkeypatch, system, note)
    monkeypatch.setattr(windows_mod, "finalize_capture", finalize)
    monkeypatch.setattr(windows_mod, "log_recorder_ffmpeg_path", lambda: None)
    monkeypatch.setattr(signal, "signal", handlers.__setitem__)
    monkeypatch.setattr(sys, "stdin", lines())
    monkeypatch.setattr(sys, "argv", [
        "windows_recorder", "--mic", "0", "--loopback", "3", "--output", str(output), *arguments])
    system.interrupt = lambda: handlers[signal.SIGINT](signal.SIGINT, None)
    windows_mod.main()
