"""Offline, bounded Parakeet transcription entry point."""
from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import wave
import weakref
from datetime import datetime, timezone
from pathlib import Path

from common.audio_decode import KEEP_TIMES, says_disk_full
from common.text_language import detect_text_language
from common.wav_extent import verify_riff_wav_data_extent

from .base_transcriber import BaseTranscriber
from .captions import (
    build_caption_cues,
    build_captions_payload,
    hash_transcript_text,
    write_captions_sidecar_atomic,
    write_text_atomic,
)
from .evened_engines import EVENED_OUT
from .formatting import build_transcript_markdown, read_recorded_at
from .parakeet_segments import (SAMPLE_RATE, InvalidParakeetOutput, assemble,
                                build_caption_words, join_shared, join_windows, windows)
from .readable_audio import count_seconds


_LOGGER = logging.getLogger(__name__)

_CPU_ADAPTER_IDS = frozenset({
    'parakeet-onnx-win-cpu-v1',
    'parakeet-onnx-linux-cpu-v1',
})
_LEGACY_MODEL_ID = 'parakeet-tdt-0.6b-v2'
_DEFAULT_MODEL_ID = 'parakeet-tdt-0.6b-v3'

_LANGUAGE_NAMES = {
    'bg': 'Bulgarian',
    'hr': 'Croatian',
    'cs': 'Czech',
    'da': 'Danish',
    'nl': 'Dutch',
    'en': 'English',
    'et': 'Estonian',
    'fi': 'Finnish',
    'fr': 'French',
    'de': 'German',
    'el': 'Greek',
    'hu': 'Hungarian',
    'it': 'Italian',
    'lv': 'Latvian',
    'lt': 'Lithuanian',
    'mt': 'Maltese',
    'pl': 'Polish',
    'pt': 'Portuguese',
    'ro': 'Romanian',
    'sk': 'Slovak',
    'sl': 'Slovenian',
    'es': 'Spanish',
    'sv': 'Swedish',
    'ru': 'Russian',
    'uk': 'Ukrainian',
}

def detect_parakeet_language(text: str) -> str | None:
    """Conservatively detect one of Parakeet v3's 25 European languages."""
    return detect_text_language(text, candidates=_LANGUAGE_NAMES)


def _language_label(code: str | None) -> str:
    if not code:
        return 'Auto-detected'
    return _LANGUAGE_NAMES.get(code, code.upper())


def _probe_wav_info(audio_path: str) -> dict | None:
    """Inspect a local WAV header and RIFF data chunk extent without spawning ffmpeg/ffprobe."""
    path = Path(audio_path)
    try:
        st = path.stat()
    except OSError:
        return None
    if not path.is_file() or st.st_size < 44:
        return None
    try:
        with path.open('rb') as header_file:
            riff = header_file.read(12)
            if len(riff) < 12 or riff[:4] != b'RIFF' or riff[8:12] != b'WAVE':
                return None
        with wave.open(str(path), 'rb') as handle:
            comptype = handle.getcomptype()
            nchannels = handle.getnchannels()
            sampwidth = handle.getsampwidth()
            framerate = handle.getframerate()
            nframes = handle.getnframes()
    except (wave.Error, OSError, EOFError):
        return None
    if comptype != 'NONE' or nchannels <= 0 or sampwidth <= 0 or framerate <= 0 or nframes < 0:
        return None
    expected_data_bytes = nframes * nchannels * sampwidth
    if not verify_riff_wav_data_extent(path, expected_data_bytes, st.st_size):
        return None
    duration = float(nframes) / float(framerate)
    if not math.isfinite(duration) or duration < 0:
        return None
    return {
        'resolved_path': str(path.resolve()),
        'size': st.st_size,
        'mtime_ns': st.st_mtime_ns,
        'nchannels': nchannels,
        'sampwidth': sampwidth,
        'framerate': framerate,
        'nframes': nframes,
        'duration': duration,
        'is_16k_mono_pcm16': (nchannels == 1 and sampwidth == 2 and framerate == SAMPLE_RATE),
    }


def _window_samples(start: float, end: float, total: int) -> tuple[int, int]:
    """The first sample of a window and the one after its last, inside `total` samples."""
    first = max(0, int(round(start * SAMPLE_RATE)))
    return first, min(first + max(0, int(round((end - start) * SAMPLE_RATE))), max(first, total))


class _CachedPcmWavSource:
    """Seekable 16 kHz mono PCM S16LE WAV reader with optional owned temp dir."""

    def __init__(self, *, source_key: tuple[str, int, int], wav_path: str, nframes: int,
                 temp_dir: str | None = None, owned_wav_path: str | None = None):
        self.source_key = source_key
        self.wav_path = wav_path
        self.nframes = nframes
        self.temp_dir = temp_dir
        self.owned_wav_path = owned_wav_path
        self._handle: wave.Wave_read | None = None

    def read_window(self, start: float, end: float) -> bytes:
        length = end - start
        if length > 18.701 or length <= 0:
            raise InvalidParakeetOutput('Audio window exceeds the bounded input.')
        pcm = self.read_samples(*_window_samples(start, end, self.nframes))
        if len(pcm) > math.ceil(length * SAMPLE_RATE + 2) * 2:
            raise InvalidParakeetOutput('Decoded window exceeds its sample bound.')
        return pcm

    def read_samples(self, first: int, last: int) -> bytes:
        if last <= first:
            return b''
        if self._handle is None:
            self._handle = wave.open(self.wav_path, 'rb')
        self._handle.setpos(first)
        pcm = self._handle.readframes(last - first)
        if len(pcm) != (last - first) * 2:
            raise InvalidParakeetOutput('Decoded WAV window is truncated or malformed.')
        return pcm

    def close(self) -> None:
        handle = self._handle
        self._handle = None
        if handle is not None:
            try:
                handle.close()
            except Exception:
                pass
        owned_wav = self.owned_wav_path
        self.owned_wav_path = None
        if owned_wav:
            try:
                Path(owned_wav).unlink(missing_ok=True)
            except OSError:
                pass
        temp_dir = self.temp_dir
        self.temp_dir = None
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)


def _cleanup_pcm_source(source: _CachedPcmWavSource) -> None:
    source.close()


_WHOLE_FILE_DECODE_MIN_TIMEOUT_S = 300.0
_WHOLE_FILE_DECODE_MAX_TIMEOUT_S = 1800.0
_WHOLE_FILE_DECODE_HEADROOM_BYTES = 64 * 1024 * 1024


def _compute_whole_file_decode_timeout(duration_seconds: float | None) -> float:
    if duration_seconds is None or not math.isfinite(duration_seconds) or duration_seconds <= 0:
        return _WHOLE_FILE_DECODE_MIN_TIMEOUT_S
    scaled = 120.0 + float(duration_seconds) * 0.25
    return max(_WHOLE_FILE_DECODE_MIN_TIMEOUT_S, min(_WHOLE_FILE_DECODE_MAX_TIMEOUT_S, scaled))


def _is_disk_space_ffmpeg_error(exc: Exception) -> bool:
    if isinstance(exc, OSError):
        return True
    if isinstance(exc, subprocess.TimeoutExpired):
        return True
    if isinstance(exc, subprocess.CalledProcessError):
        raw_err = exc.stderr
        if isinstance(raw_err, bytes):
            err_text = raw_err.decode('utf-8', errors='replace')
        else:
            err_text = str(raw_err or '')
        return says_disk_full(err_text)
    return False


class ParakeetTranscriber(BaseTranscriber):
    def __init__(self, *, model_dir: str, adapter_id: str, ffmpeg: str,
                 ffprobe: str = '', runtime_lock_id: str = '', artifact_revision: str = '',
                 vad_dir: str = '', model_id: str = _DEFAULT_MODEL_ID,
                 decode_temp_dir: str | None = None, start_copy_dir: str = '', start_copy_key: str = ''):
        self.model_dir = model_dir
        self.adapter_id = adapter_id
        self.ffmpeg = ffmpeg
        self.ffprobe = ffprobe or str(Path(ffmpeg).with_name('ffprobe'))
        self.runtime_lock_id = runtime_lock_id
        self.artifact_revision = artifact_revision
        self.vad_dir = vad_dir
        self.model_id = model_id or _DEFAULT_MODEL_ID
        self.decode_temp_dir = str(decode_temp_dir).strip() if decode_temp_dir else None
        self._start_copy = {'start_copy_dir': start_copy_dir, 'start_copy_key': start_copy_key}
        self.adapter = None
        self._pcm_source: _CachedPcmWavSource | None = None
        self._pcm_finalizer: weakref.finalize | None = None
        self._per_window_fallback_keys: set[tuple[str, int, int]] = set()
        self._active_duration: float | None = None

    def _close_audio_cache(self) -> None:
        finalizer = self._pcm_finalizer
        self._pcm_finalizer = None
        source = self._pcm_source
        self._pcm_source = None
        if finalizer is not None:
            finalizer.detach()
        if source is not None:
            source.close()

    def close(self) -> None:
        self._close_audio_cache()

    def _ensure_pcm_source(
        self,
        audio_path: str,
        *,
        duration: float | None = None,
    ) -> _CachedPcmWavSource | None:
        path = Path(audio_path)
        st = path.stat()
        source_key = (str(path.resolve()), st.st_size, st.st_mtime_ns)
        if source_key in self._per_window_fallback_keys:
            return None
        if self._pcm_source is not None and self._pcm_source.source_key == source_key:
            return self._pcm_source

        self._close_audio_cache()
        wav_info = _probe_wav_info(audio_path)
        if wav_info is not None and wav_info['is_16k_mono_pcm16']:
            source = _CachedPcmWavSource(
                source_key=source_key,
                wav_path=wav_info['resolved_path'],
                nframes=wav_info['nframes'],
                temp_dir=None,
            )
        else:
            caller_temp_dir = self.decode_temp_dir
            temp_dir: str | None = None
            if caller_temp_dir:
                decode_dir_path = Path(caller_temp_dir)
                if decode_dir_path.is_symlink() or not decode_dir_path.is_dir():
                    raise InvalidParakeetOutput('Invalid decode temporary directory.')
                space_check_dir = str(decode_dir_path)
            else:
                space_check_dir = tempfile.gettempdir()

            if duration is not None and math.isfinite(duration) and duration > 0:
                estimated_wav_bytes = int(math.ceil(duration * SAMPLE_RATE * 2)) + 4096
                try:
                    free_bytes = shutil.disk_usage(space_check_dir).free
                    if free_bytes < estimated_wav_bytes + _WHOLE_FILE_DECODE_HEADROOM_BYTES:
                        self._per_window_fallback_keys.add(source_key)
                        return None
                except OSError:
                    pass

            try:
                if caller_temp_dir:
                    temp_wav = str(Path(caller_temp_dir) / 'decoded_16k_mono.wav')
                else:
                    temp_dir = tempfile.mkdtemp(prefix='avanevis-parakeet-decode-')
                    temp_wav = str(Path(temp_dir) / 'decoded_16k_mono.wav')
            except OSError:
                self._per_window_fallback_keys.add(source_key)
                return None

            decode_timeout = _compute_whole_file_decode_timeout(duration)
            try:
                subprocess.run(
                    [
                        self.ffmpeg, '-nostdin', '-v', 'error', '-y',
                        '-i', audio_path, *KEEP_TIMES,
                        '-ac', '1', '-ar', str(SAMPLE_RATE),
                        '-f', 'wav', '-acodec', 'pcm_s16le',
                        temp_wav,
                    ],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    check=True,
                    timeout=decode_timeout,
                )
                decoded_info = _probe_wav_info(temp_wav)
                if decoded_info is None or not decoded_info['is_16k_mono_pcm16']:
                    raise InvalidParakeetOutput('Decoded audio is not a valid 16 kHz mono WAV.')
            except Exception as exc:
                if temp_dir:
                    shutil.rmtree(temp_dir, ignore_errors=True)
                else:
                    try:
                        Path(temp_wav).unlink(missing_ok=True)
                    except OSError:
                        pass
                if _is_disk_space_ffmpeg_error(exc):
                    self._per_window_fallback_keys.add(source_key)
                    return None
                raise
            source = _CachedPcmWavSource(
                source_key=source_key,
                wav_path=temp_wav,
                nframes=decoded_info['nframes'],
                temp_dir=temp_dir,
                owned_wav_path=None if temp_dir else temp_wav,
            )

        self._pcm_source = source
        self._pcm_finalizer = weakref.finalize(self, _cleanup_pcm_source, source)
        return source

    def load_model(self):
        if self.adapter_id in _CPU_ADAPTER_IDS:
            from .parakeet_onnx import CpuParakeet
            self.adapter = CpuParakeet(self.model_dir, self.vad_dir, model_id=self.model_id, **self._start_copy)
        elif self.adapter_id != 'parakeet-mlx-metal-v1':
            from .parakeet_onnx import CudaParakeet
            self.adapter = CudaParakeet(self.model_dir, self.vad_dir, model_id=self.model_id)
        else:
            from .parakeet_mlx import MetalParakeet
            self.adapter = MetalParakeet(self.model_dir)
        self.adapter.load_model()

    def _duration(self, audio_path: str) -> float:
        wav_info = _probe_wav_info(audio_path)
        if wav_info is not None:
            return wav_info['duration']
        # Installers contain FFmpeg but do not promise an FFprobe binary.
        probe = self.ffprobe if Path(self.ffprobe).is_file() else shutil.which(self.ffprobe)
        if probe:
            proc = subprocess.run([probe, '-v', 'error', '-show_entries',
                                   'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1',
                                   audio_path], stdin=subprocess.DEVNULL, capture_output=True,
                                  encoding='utf-8', errors='replace', timeout=60)
            if proc.returncode == 0:
                try:
                    duration = float(proc.stdout.strip())
                except ValueError:
                    duration = math.nan
                if math.isfinite(duration) and duration >= 0:
                    return duration
        proc = subprocess.run([self.ffmpeg, '-hide_banner', '-nostdin', '-i', audio_path],
                              stdin=subprocess.DEVNULL, capture_output=True,
                              # FFmpeg also prints the path and the tags of the file, in any encoding.
                              encoding='utf-8', errors='replace', timeout=60)
        match = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', proc.stderr)
        if not match:
            # A damaged Opus file can state none. Its sound is counted as it is decoded below, with the gaps filled.
            seconds, exit_code, _ = count_seconds(audio_path, self.ffmpeg, KEEP_TIMES)
            if exit_code != 0 or seconds <= 0:
                raise InvalidParakeetOutput('Audio duration is unavailable.')
            return seconds
        duration = int(match[1]) * 3600 + int(match[2]) * 60 + float(match[3])
        if not math.isfinite(duration) or duration < 0:
            raise InvalidParakeetOutput('Audio duration is invalid.')
        return duration

    def _decode_window_ffmpeg(self, audio_path: str, start: float, end: float) -> bytes:
        length = end - start
        proc = subprocess.run(
            [
                self.ffmpeg, '-nostdin', '-v', 'error',
                '-ss', f'{start:.6f}',
                '-i', audio_path, *KEEP_TIMES,
                '-t', f'{length:.6f}',
                '-ac', '1', '-ar', str(SAMPLE_RATE),
                '-f', 's16le', '-acodec', 'pcm_s16le', '-',
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            timeout=120,
        )
        pcm = proc.stdout
        if len(pcm) > math.ceil(length * SAMPLE_RATE + 2) * 2:
            raise InvalidParakeetOutput('Decoded window exceeds its sample bound.')
        return pcm

    def _decode(self, audio_path: str, start: float, end: float) -> bytes:
        length = end - start
        if length > 18.701 or length <= 0:
            raise InvalidParakeetOutput('Audio window exceeds the bounded input.')
        source = self._ensure_pcm_source(audio_path, duration=self._active_duration)
        if self._raises_quiet_speech():
            try:
                return self._decode_evened(source, audio_path, start, end)
            except Exception as error:      # a transcript of the sound as it was recorded is better than none
                _LOGGER.warning('Quiet speech is not raised in this window: %s', type(error).__name__)
        if source is None:
            return self._decode_window_ffmpeg(audio_path, start, end)
        return source.read_window(start, end)

    def _raises_quiet_speech(self) -> bool:
        # The old v2 model was not measured.
        return self.model_id != _LEGACY_MODEL_ID and any(
            EVENED_OUT[f'parakeet-{kind}'] for kind in ('cpu', 'cuda', 'mlx') if f'-{kind}-' in self.adapter_id)

    def _decode_evened(self, source: _CachedPcmWavSource | None, audio_path: str, start: float, end: float) -> bytes:
        """The window with quiet speech raised, in memory only.

        The engine, its voice detection, the second reading of silent speech and `loud_parts` all hear this sound, so
        speech that is found quiet is also read raised. The borders of the windows do not depend on the sound.
        """
        # Not at the top: the runtime of the graphics card brings its own numpy.
        import numpy as np

        from .evened_sound import AROUND_SAMPLES, FRAME, evened
        if source is not None:
            total = source.nframes
            read = source.read_samples
            offset = 0
        else:
            offset = max(0, int(start * SAMPLE_RATE) - AROUND_SAMPLES) // FRAME * FRAME
            piece = self._decode_window_ffmpeg(
                audio_path, offset / SAMPLE_RATE, end + AROUND_SAMPLES / SAMPLE_RATE)
            total = len(piece) // 2

            def read(first: int, last: int) -> bytes:
                return piece[first * 2:last * 2]
        first, last = _window_samples(start - offset / SAMPLE_RATE, end - offset / SAMPLE_RATE, total)
        if first >= last:
            raise InvalidParakeetOutput('The sound around a window does not reach it.')
        return evened(lambda a, b: np.frombuffer(read(a, b), dtype='<i2'), total, first, last).astype('<i2').tobytes()

    def transcribe_file(self, audio_path: str, output_path: str | None = None,
                        save_markdown: bool = True, guided_turns: dict | None = None,
                        captions_output_path: str | None = None,
                        prepared_audio_path: str | None = None,
                        recorded_at: str | None = None):
        decode_audio_path = audio_path
        if prepared_audio_path:
            prepared_info = _probe_wav_info(prepared_audio_path)
            if prepared_info is not None and prepared_info['is_16k_mono_pcm16']:
                decode_audio_path = prepared_audio_path
        try:
            duration = self._duration(decode_audio_path)
            self._active_duration = duration
            retained = []
            diarization = None
            guided_windows = None
            speaker_segments = None
            if guided_turns is not None:
                from diarization.guided_transcription import build_diarization_guided_windows

                if not isinstance(guided_turns, dict) or not isinstance(guided_turns.get('speakerSegments'), list):
                    raise InvalidParakeetOutput('Guided speaker turns are invalid.')
                speaker_segments = guided_turns['speakerSegments']
                guided_windows = build_diarization_guided_windows(
                    speaker_segments,
                    audio_duration=duration,
                    padding_seconds=.35,
                    max_window_seconds=18.0,
                    merge_gap_seconds=.6,
                    min_turn_seconds=.5,
                )
                if not guided_windows:
                    raise RuntimeError('PARAKEET_GUIDED_NO_WINDOWS')

            if self.adapter is None:
                self.load_model()

            if guided_turns is None:
                heard = []
                for window in windows(duration):
                    pcm = self._decode(
                        decode_audio_path,
                        window.input_start,
                        window.input_end,
                    )
                    words = self.adapter.transcribe_window(pcm, input_start=window.input_start,
                                                           input_end=window.input_end)
                    heard.append((window, words))
                retained = join_windows(heard)
            else:
                from diarization.guided_transcription import (
                    assign_words_to_speaker_turns,
                )

                parts = []
                for window in guided_windows:
                    pcm = self._decode(
                        decode_audio_path,
                        window['audioStart'],
                        window['audioEnd'],
                    )
                    heard = self.adapter.transcribe_window(
                        pcm,
                        input_start=window['audioStart'],
                        input_end=window['audioEnd'],
                    )
                    # Two windows of one long turn meet inside its speech, like those of the path without speakers.
                    if parts and window['speaker'] == parts[-1][0]['speaker'] and window['start'] == parts[-1][0]['end']:
                        joined = join_shared(parts[-1][1], heard, window['start'])
                        if joined is not None:
                            parts[-1] = (parts[-1][0], joined[0])
                            heard = joined[1]
                    parts.append((window, heard))
                words = [{**word, '_window': window} for window, heard in parts for word in heard]
                retained = assign_words_to_speaker_turns(
                    words, [*speaker_segments, *(guided_turns.get('briefSpeakerSegments') or [])])
                diarization = {
                    'status': 'completed',
                    'model': str(guided_turns.get('modelRef') or ''),
                    'completedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                    'audioPath': audio_path,
                    'speakerCount': int(guided_turns.get('speakerCount') or len({
                        str(turn.get('speaker') or '') for turn in speaker_segments
                        if isinstance(turn, dict)
                    })),
                    'annotationSource': str(guided_turns.get('annotationSource') or ''),
                    'device': str(guided_turns.get('device') or ''),
                    'speakerSegments': speaker_segments,
                }
        finally:
            self._active_duration = None
            self._close_audio_cache()
            clear_cache = getattr(self.adapter, 'clear_cache', None)
            if callable(clear_cache):
                clear_cache()
        segments = assemble(retained, duration)
        names = {}
        if diarization is not None:
            raw_speakers = sorted({
                str(segment.get('speaker') or '') for segment in segments
                if segment.get('speaker')
            })
            names = {speaker: f'Speaker {index + 1}' for index, speaker in enumerate(raw_speakers)}
            for segment in segments:
                if segment.get('speaker') in names:
                    segment['speaker'] = names[segment['speaker']]
            diarization['segments'] = segments
        caption_words = build_caption_words(
            retained,
            speaker_names=names if diarization is not None else None,
        )
        speaker_runs: list[dict] = []
        for word in caption_words:
            speaker = word.get('speaker')
            if speaker_runs and speaker_runs[-1].get('speaker') == speaker:
                speaker_runs[-1]['words'].append(word)
                speaker_runs[-1]['end'] = max(speaker_runs[-1]['end'], word['end'])
                speaker_runs[-1]['text'] += ' ' + word['text']
            else:
                run = {
                    'start': word['start'],
                    'end': word['end'],
                    'text': word['text'],
                    'words': [word],
                }
                if speaker:
                    run['speaker'] = speaker
                speaker_runs.append(run)
        caption_cues, caption_precision = build_caption_cues(speaker_runs, audio_duration=duration)
        text = ' '.join(segment['text'] for segment in segments)
        is_legacy_v2 = self.model_id == _LEGACY_MODEL_ID
        detected_language = 'en' if is_legacy_v2 else detect_parakeet_language(text)
        language = detected_language or 'auto'
        language_source = 'parakeet-v2-en' if is_legacy_v2 else 'parakeet-v3-auto'
        engine_label = 'Parakeet v2' if is_legacy_v2 else 'Parakeet v3'
        compute_type = getattr(self.adapter, 'compute_type', None) or (
            'int8' if self.adapter.device == 'cpu' else 'float32'
        )
        if save_markdown and output_path:
            markdown = build_transcript_markdown(audio_path=audio_path,
                                                 language_label=_language_label(detected_language),
                                                 duration=duration, segments=segments,
                                                 engine_label=engine_label,
                                                 include_speakers=diarization is not None,
                                                 dated_at=read_recorded_at(recorded_at))
            if not segments:
                markdown += '\nNo speech transcribed.\n'
            write_text_atomic(output_path, markdown)
            if captions_output_path:
                payload = build_captions_payload(
                    source_transcript_hash=hash_transcript_text(markdown),
                    engine='parakeet',
                    cues=caption_cues,
                    timing_precision=caption_precision,
                )
                write_captions_sidecar_atomic(captions_output_path, payload)
        result = {
            'text': text, 'segments': segments,
            'captionCues': caption_cues,
            'captionEngine': 'parakeet',
            'captionTimingPrecision': caption_precision,
            'language': language,
            'detectedLanguage': detected_language,
            'languageSource': language_source,
            'duration': duration,
            'output_file': output_path if save_markdown else None,
            'device': self.adapter.device, 'computeType': compute_type,
            'engine': 'parakeet', 'modelId': self.model_id,
            'artifactRevision': self.artifact_revision, 'adapterId': self.adapter_id,
            'runtimeLockId': self.runtime_lock_id,
            'boundaryPolicy': 'parakeet-boundaries-v1',
        }
        if save_markdown and output_path and captions_output_path:
            result['captions_file'] = captions_output_path
        if diarization is not None:
            result['diarization'] = diarization
        if self.adapter_id in _CPU_ADAPTER_IDS:
            # For the app, which takes it out again: see src/main/transcription/start-copy-job.js.
            result['modelStart'] = {'startCopy': getattr(self.adapter, 'start_copy', 'none'),
                                    'seconds': getattr(self.adapter, 'load_seconds', None)}
        return result

    def get_model_info(self):
        compute_type = None
        if self.adapter is not None:
            compute_type = getattr(self.adapter, 'compute_type', None) or (
                'int8' if self.adapter.device == 'cpu' else 'float32'
            )
        return {'engine': 'parakeet', 'modelId': self.model_id,
                'adapterId': self.adapter_id, 'device': self.adapter.device if self.adapter else None,
                'computeType': compute_type}


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--file', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--model-dir', required=True)
    parser.add_argument('--vad-dir', default='')
    parser.add_argument('--adapter-id', required=True)
    parser.add_argument('--artifact-revision', required=True)
    parser.add_argument('--runtime-lock-id', required=True)
    parser.add_argument('--model-id', default=_DEFAULT_MODEL_ID)
    parser.add_argument('--ffmpeg', required=True)
    parser.add_argument('--ffprobe', default='')
    parser.add_argument('--speaker-turns-json', default='')
    parser.add_argument('--prepared-audio', default='')
    parser.add_argument('--decode-temp-dir', default='')
    parser.add_argument('--start-copy-dir', default='')
    parser.add_argument('--start-copy-key', default='')
    parser.add_argument('--captions-output', default='')
    parser.add_argument('--recorded-at', default='')
    args = parser.parse_args(argv)
    guided_turns = None
    if args.speaker_turns_json:
        with Path(args.speaker_turns_json).open(encoding='utf-8') as source:
            guided_turns = json.load(source)
    transcriber = ParakeetTranscriber(model_dir=args.model_dir, adapter_id=args.adapter_id,
                                     ffmpeg=args.ffmpeg, ffprobe=args.ffprobe,
                                     runtime_lock_id=args.runtime_lock_id,
                                     artifact_revision=args.artifact_revision, vad_dir=args.vad_dir,
                                     model_id=args.model_id,
                                     decode_temp_dir=args.decode_temp_dir or None,
                                     start_copy_dir=args.start_copy_dir, start_copy_key=args.start_copy_key)
    result = transcriber.transcribe_file(
        args.file,
        args.output,
        guided_turns=guided_turns,
        captions_output_path=args.captions_output or None,
        prepared_audio_path=args.prepared_audio or None,
        recorded_at=args.recorded_at,
    )
    sys.stdout.write(json.dumps(result, allow_nan=False) + '\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
