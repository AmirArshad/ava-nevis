"""Offline, bounded Parakeet transcription entry point."""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
import weakref
from datetime import datetime, timezone
from pathlib import Path

from .base_transcriber import BaseTranscriber
from .captions import (
    build_caption_cues,
    build_captions_payload,
    hash_transcript_text,
    write_captions_sidecar_atomic,
)
from .formatting import build_transcript_markdown
from .parakeet_segments import (SAMPLE_RATE, InvalidParakeetOutput, assemble,
                                build_caption_words, repair_seam, retain_owned, windows)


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

_CYRILLIC_STOPWORDS = {
    'ru': frozenset({
        'и', 'в', 'не', 'на', 'я', 'что', 'с', 'он', 'как', 'это',
        'по', 'но', 'они', 'к', 'мы', 'из', 'у', 'за', 'для', 'от',
    }),
    'uk': frozenset({
        'і', 'в', 'не', 'на', 'що', 'з', 'як', 'це', 'та', 'до',
        'по', 'але', 'вони', 'ми', 'за', 'для', 'від', 'він', 'вона', 'чи',
    }),
    'bg': frozenset({
        'и', 'в', 'на', 'да', 'за', 'от', 'с', 'се', 'че', 'не',
        'е', 'съм', 'това', 'какво', 'като', 'но', 'аз', 'ние', 'те', 'по',
    }),
}

_LATIN_STOPWORDS = {
    'en': frozenset({
        'the', 'and', 'is', 'are', 'was', 'were', 'have', 'has', 'that', 'this',
        'with', 'for', 'you', 'not', 'from', 'they', 'would', 'there', 'their', 'what',
        'will', 'about', 'which', 'when', 'your', 'just', 'should', 'could', 'been',
        'to', 'of', 'at', 'we', 'it', 'our', 'but', 'all', 'today', 'everyone', 'morning',
    }),
    'fr': frozenset({
        'le', 'la', 'les', 'des', 'une', 'est', 'sont', 'dans', 'pour', 'avec',
        'sur', 'pas', 'que', 'qui', 'nous', 'vous', 'mais', 'cette', 'elle', 'être',
        'tout', 'monde', 'aujourd', 'hui', 'très', 'aussi', 'comme', 'plus', 'fait',
    }),
    'de': frozenset({
        'der', 'die', 'das', 'und', 'ist', 'sind', 'nicht', 'ein', 'eine', 'mit',
        'für', 'auf', 'ich', 'sie', 'wir', 'auch', 'sich', 'von', 'werden', 'haben',
        'heute', 'hallo', 'zusammen', 'oder', 'aber', 'kann', 'noch', 'nach', 'über',
    }),
    'es': frozenset({
        'el', 'la', 'los', 'las', 'una', 'con', 'por', 'para', 'como', 'pero',
        'más', 'este', 'esta', 'son', 'está', 'que', 'qué', 'del', 'todo', 'todos',
        'muy', 'sobre', 'hoy', 'pasó', 'hola', 'estamos', 'tiene', 'también', 'cuando',
    }),
    'pt': frozenset({
        'os', 'as', 'uma', 'com', 'por', 'para', 'não', 'mais', 'como', 'mas',
        'isso', 'está', 'são', 'que', 'dos', 'das', 'nos', 'muito', 'você', 'também',
        'hoje', 'bom', 'falar', 'tudo', 'sobre', 'onde', 'quando', 'ainda', 'pode',
    }),
    'it': frozenset({
        'il', 'gli', 'una', 'che', 'con', 'per', 'sono', 'della', 'delle', 'questo',
        'questa', 'anche', 'come', 'più', 'non', 'dal', 'nel', 'alla', 'essere', 'hanno',
        'siamo', 'città', 'molto', 'oggi', 'ciao', 'tutti', 'bene', 'dove', 'quando',
    }),
    'nl': frozenset({
        'de', 'het', 'een', 'van', 'en', 'dat', 'zijn', 'voor', 'met', 'niet',
        'aan', 'maar', 'ook', 'wordt', 'heeft', 'deze', 'dit', 'naar', 'bij', 'uit',
        'vandaag', 'wij', 'ons', 'jullie', 'waar', 'wanneer', 'alleen', 'moeten',
    }),
    'pl': frozenset({
        'nie', 'jest', 'się', 'jak', 'ale', 'czy', 'tak', 'dla', 'przez', 'tego',
        'być', 'może', 'bardzo', 'tylko', 'które', 'który', 'oraz', 'jako', 'wszystko', 'będzie',
        'ten', 'na', 'do', 'to', 'po', 'od', 'za', 'ze', 'musimy', 'jutro',
    }),
    'cs': frozenset({
        'jsou', 'není', 'jsem', 'jsme', 'který', 'která', 'které', 'také', 'ještě', 'pouze',
        'velmi', 'však', 'proto', 'nebo', 'jako', 'tento', 'tato', 'bude', 'může', 'při',
        'dobrý', 'den', 'jak', 'máte', 'dnes', 'ráno', 'ahoj', 'prosím', 'děkuji',
    }),
    'sk': frozenset({
        'nie', 'som', 'sme', 'ktorý', 'ktorá', 'ktoré', 'tiež', 'ešte', 'veľmi', 'však',
        'preto', 'alebo', 'ako', 'tento', 'táto', 'bude', 'môže', 'pri', 'ale', 'pre',
    }),
    'hu': frozenset({
        'hogy', 'nem', 'egy', 'van', 'volt', 'vagy', 'már', 'még', 'csak', 'mint',
        'ezért', 'nagyon', 'lesz', 'ezt', 'azt', 'minden', 'akkor', 'pedig', 'után',
        'kérem', 'következő', 'beszéljünk', 'köszönöm', 'szia', 'igen', 'kell', 'vagyok',
    }),
    'ro': frozenset({
        'este', 'sunt', 'care', 'pentru', 'sau', 'dar', 'mai', 'fost', 'foarte', 'acest',
        'această', 'când', 'dacă', 'după', 'doar', 'într', 'către', 'poate', 'toate', 'asupra',
    }),
    'sv': frozenset({
        'och', 'att', 'det', 'som', 'är', 'för', 'med', 'inte', 'har', 'till',
        'på', 'från', 'om', 'men', 'kan', 'var', 'jag', 'vi', 'också', 'skulle',
    }),
    'da': frozenset({
        'og', 'det', 'at', 'som', 'er', 'for', 'med', 'ikke', 'har', 'til',
        'på', 'fra', 'om', 'men', 'kan', 'var', 'jeg', 'vi', 'også', 'skulle',
    }),
    'fi': frozenset({
        'ja', 'on', 'ei', 'että', 'oli', 'olla', 'ole', 'mutta', 'kuin', 'kun',
        'niin', 'vain', 'myös', 'hän', 'sen', 'tämä', 'nämä', 'ovat', 'sekä', 'kanssa',
        'päivä', 'hyvä', 'sää', 'lämmin', 'kiitos', 'hei', 'tänään', 'meidän', 'voidaan',
    }),
    'et': frozenset({
        'ja', 'on', 'ei', 'et', 'oli', 'ole', 'kui', 'aga', 'või', 'ning',
        'ka', 'see', 'need', 'nad', 'oma', 'mis', 'kes', 'siis', 'väga', 'juba',
    }),
    'lv': frozenset({
        'un', 'ir', 'nav', 'ka', 'par', 'ar', 'no', 'uz', 'bet', 'vai',
        'arī', 'tas', 'šī', 'kas', 'kur', 'lai', 'tikai', 'ļoti', 'bija', 'būs',
    }),
    'lt': frozenset({
        'ir', 'yra', 'kad', 'su', 'iš', 'į', 'bet', 'taip', 'tai', 'tas',
        'šis', 'kas', 'kur', 'tik', 'labai', 'buvo', 'bus', 'tačiau',
    }),
    'hr': frozenset({
        'je', 'su', 'nije', 'sam', 'smo', 'ali', 'ili', 'kao', 'što', 'koji',
        'koja', 'koje', 'za', 'od', 'na', 'samo', 'vrlo', 'može', 'bude', 'također',
    }),
    'sl': frozenset({
        'in', 'je', 'so', 'ni', 'sem', 'smo', 'ali', 'kot', 'kaj', 'ki',
        'za', 'od', 'na', 'samo', 'zelo', 'lahko', 'bo', 'tudi', 'vendar', 'ker',
    }),
    'mt': frozenset({
        'li', 'fil', 'fuq', 'minn', 'għal', 'biex', 'mhux', 'huwa', 'hija', 'kif',
        'meta', 'jekk', 'iżda', 'wkoll', 'aktar', 'dan', 'din', 'kollha',
    }),
}

# Strictly language-unique or near-unique Latin diacritics/letters only.
# Pan-European vowels (é, è, à, ä, ö, ü, ó, etc.) are intentionally excluded
# so they never override stopword evidence across Spanish/Italian/Portuguese/
# Finnish/Hungarian/Czech/French/German.
_LATIN_CHAR_HINTS = {
    'mt': frozenset('ħġċ'),
    'pl': frozenset('łąęśźżń'),
    'ro': frozenset('ăîșțşţ'),
    'hu': frozenset('őű'),
    'cs': frozenset('ěřů'),
    'sk': frozenset('ľĺŕ'),
    'lv': frozenset('āēīūķļņģ'),
    'lt': frozenset('ėįų'),
    'et': frozenset('õ'),
    'da': frozenset('æø'),
    'de': frozenset('ß'),
    'fr': frozenset('œ'),
    'es': frozenset('ñ¿¡'),
    'pt': frozenset('ã'),
    'hr': frozenset('đ'),
}


def detect_parakeet_language(text: str) -> str | None:
    """Conservatively detect one of Parakeet v3's 25 European languages."""
    raw = str(text or '').strip()
    if not raw:
        return None
    words = re.findall(r"[^\W\d_]+", raw.lower(), flags=re.UNICODE)
    alpha_count = sum(len(w) for w in words)
    if len(words) < 2 or alpha_count < 8:
        return None

    greek_chars = sum(1 for ch in raw if '\u0370' <= ch <= '\u03ff' or '\u1f00' <= ch <= '\u1fff')
    cyrillic_chars = sum(1 for ch in raw if '\u0400' <= ch <= '\u04ff')
    latin_chars = sum(1 for ch in raw if ('a' <= ch.lower() <= 'z') or ('\u00c0' <= ch <= '\u024f') or ('\u1e00' <= ch <= '\u1eff'))

    if greek_chars > max(cyrillic_chars, latin_chars) and greek_chars >= 4:
        return 'el'

    if cyrillic_chars > max(greek_chars, latin_chars) and cyrillic_chars >= 4:
        scores = {lang: 0 for lang in _CYRILLIC_STOPWORDS}
        lowered = raw.lower()
        for ch in lowered:
            if ch in 'іїєґ':
                scores['uk'] += 4
            elif ch in 'ыэё':
                scores['ru'] += 4
            elif ch == 'ъ':
                scores['bg'] += 2
                scores['ru'] += 1
        for word in words:
            for lang, sw in _CYRILLIC_STOPWORDS.items():
                if word in sw:
                    scores[lang] += 2
        ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
        best_lang, best_score = ranked[0]
        second_score = ranked[1][1] if len(ranked) > 1 else 0
        return best_lang if best_score > 0 and best_score > second_score else None

    if latin_chars >= 4:
        scores = {lang: 0 for lang in _LATIN_STOPWORDS}
        char_bonus = {lang: 0 for lang in _LATIN_STOPWORDS}
        lowered = raw.lower()
        for ch in lowered:
            for lang, hints in _LATIN_CHAR_HINTS.items():
                if ch in hints and char_bonus[lang] < 2:
                    char_bonus[lang] += 1
                    scores[lang] += 1
        for word in words:
            for lang, sw in _LATIN_STOPWORDS.items():
                if word in sw:
                    scores[lang] += 3
        ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
        best_lang, best_score = ranked[0]
        second_score = ranked[1][1] if len(ranked) > 1 else 0
        if best_score >= 3 and best_score > second_score:
            return best_lang
        return None

    return None


def _language_label(code: str | None) -> str:
    if not code:
        return 'Auto-detected'
    return _LANGUAGE_NAMES.get(code, code.upper())


def _verify_riff_wav_data_extent(path: Path, expected_data_bytes: int, file_size: int) -> bool:
    """Walk RIFF chunks and confirm the actual ``data`` payload covers ``expected_data_bytes``."""
    if file_size < 44 or expected_data_bytes < 0:
        return False
    try:
        with path.open('rb') as handle:
            riff = handle.read(12)
            if len(riff) < 12 or riff[:4] != b'RIFF' or riff[8:12] != b'WAVE':
                return False
            offset = 12
            chunks_seen = 0
            while offset + 8 <= file_size and chunks_seen < 1024:
                handle.seek(offset)
                chunk_hdr = handle.read(8)
                if len(chunk_hdr) < 8:
                    return False
                chunk_id, chunk_size = struct.unpack('<4sI', chunk_hdr)
                payload_offset = offset + 8
                if chunk_id == b'data':
                    available = file_size - payload_offset
                    return chunk_size >= expected_data_bytes and available >= expected_data_bytes
                next_offset = payload_offset + chunk_size + (chunk_size & 1)
                if next_offset <= offset or next_offset > file_size:
                    return False
                offset = next_offset
                chunks_seen += 1
    except OSError:
        return False
    return False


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
    if not _verify_riff_wav_data_extent(path, expected_data_bytes, st.st_size):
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
        if self._handle is None:
            self._handle = wave.open(self.wav_path, 'rb')
        start_frame = max(0, int(round(start * SAMPLE_RATE)))
        target_frames = max(0, int(round(length * SAMPLE_RATE)))
        available = max(0, self.nframes - start_frame)
        frame_count = min(target_frames, available)
        if frame_count <= 0:
            return b''
        self._handle.setpos(start_frame)
        pcm = self._handle.readframes(frame_count)
        expected_bytes = frame_count * 2
        if len(pcm) != expected_bytes:
            raise InvalidParakeetOutput('Decoded WAV window is truncated or malformed.')
        if len(pcm) > math.ceil(length * SAMPLE_RATE + 2) * 2:
            raise InvalidParakeetOutput('Decoded window exceeds its sample bound.')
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
        lower = err_text.lower()
        return any(
            marker in lower
            for marker in (
                'no space left on device',
                'enospc',
                'disk full',
                'not enough space',
                'there is not enough space on the disk',
                'quota exceeded',
            )
        )
    return False


class ParakeetTranscriber(BaseTranscriber):
    def __init__(self, *, model_dir: str, adapter_id: str, ffmpeg: str,
                 ffprobe: str = '', runtime_lock_id: str = '', artifact_revision: str = '',
                 vad_dir: str = '', model_id: str = _DEFAULT_MODEL_ID,
                 decode_temp_dir: str | None = None):
        self.model_dir = model_dir
        self.adapter_id = adapter_id
        self.ffmpeg = ffmpeg
        self.ffprobe = ffprobe or str(Path(ffmpeg).with_name('ffprobe'))
        self.runtime_lock_id = runtime_lock_id
        self.artifact_revision = artifact_revision
        self.vad_dir = vad_dir
        self.model_id = model_id or _DEFAULT_MODEL_ID
        self.decode_temp_dir = str(decode_temp_dir).strip() if decode_temp_dir else None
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
                        '-i', audio_path,
                        '-ac', '1', '-ar', str(SAMPLE_RATE),
                        '-f', 'wav', '-acodec', 'pcm_s16le',
                        temp_wav,
                    ],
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
            self.adapter = CpuParakeet(self.model_dir, self.vad_dir, model_id=self.model_id)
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
                                   audio_path], capture_output=True, text=True, timeout=60)
            if proc.returncode == 0:
                try:
                    duration = float(proc.stdout.strip())
                except ValueError:
                    duration = math.nan
                if math.isfinite(duration) and duration >= 0:
                    return duration
        proc = subprocess.run([self.ffmpeg, '-hide_banner', '-nostdin', '-i', audio_path],
                              capture_output=True, text=True, timeout=60)
        match = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', proc.stderr)
        if not match:
            raise InvalidParakeetOutput('Audio duration is unavailable.')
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
                '-i', audio_path,
                '-t', f'{length:.6f}',
                '-ac', '1', '-ar', str(SAMPLE_RATE),
                '-f', 's16le', '-acodec', 'pcm_s16le', '-',
            ],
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
        if source is None:
            return self._decode_window_ffmpeg(audio_path, start, end)
        return source.read_window(start, end)

    def transcribe_file(self, audio_path: str, output_path: str | None = None,
                        save_markdown: bool = True, guided_turns: dict | None = None,
                        captions_output_path: str | None = None,
                        prepared_audio_path: str | None = None):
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
                for window in windows(duration):
                    pcm = self._decode(
                        decode_audio_path,
                        window.input_start,
                        window.input_end,
                    )
                    words = self.adapter.transcribe_window(pcm, input_start=window.input_start,
                                                           input_end=window.input_end)
                    owned = retain_owned(words, window)
                    if retained:
                        owned = repair_seam(retained, owned, window.ownership_start)
                    retained.extend(owned)
            else:
                from diarization.guided_transcription import (
                    assign_words_to_speaker_turns,
                )

                words = []
                for window in guided_windows:
                    pcm = self._decode(
                        decode_audio_path,
                        window['audioStart'],
                        window['audioEnd'],
                    )
                    words.extend(self.adapter.transcribe_window(
                        pcm,
                        input_start=window['audioStart'],
                        input_end=window['audioEnd'],
                    ))
                retained = assign_words_to_speaker_turns(words, speaker_segments)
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
                                                 include_speakers=diarization is not None)
            if not segments:
                markdown += '\nNo speech transcribed.\n'
            Path(output_path).write_text(markdown, encoding='utf-8')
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
    parser.add_argument('--captions-output', default='')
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
                                     decode_temp_dir=args.decode_temp_dir or None)
    result = transcriber.transcribe_file(
        args.file,
        args.output,
        guided_turns=guided_turns,
        captions_output_path=args.captions_output or None,
        prepared_audio_path=args.prepared_audio or None,
    )
    sys.stdout.write(json.dumps(result, allow_nan=False) + '\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
