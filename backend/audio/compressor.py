"""
Audio compression utilities using ffmpeg.

Provides high-quality Opus compression with fallback to WAV.
"""

import os
import sys
import subprocess
import shutil
import json
from pathlib import Path
from typing import NamedTuple

from .constants import OPUS_BITRATE, OPUS_COMPRESSION_LEVEL, OPUS_APPLICATION
from .whole_copy import copy_whole_wav


def compress_to_opus(
    input_path: str,
    output_path: str,
    sample_rate: int,
    bitrate: str | None = None,
    compression_level: int | None = None,
    application: str | None = None,
    *,
    ffmpeg_path: str | None = None,
) -> tuple[str, bool]:
    """
    Compress audio to Opus format using ffmpeg.

    Args:
        input_path: Path to input WAV file
        output_path: Desired output path (extension will be changed to .opus)
        sample_rate: Output sample rate to preserve
        bitrate: Opus bitrate (e.g., '128k'). Defaults to OPUS_BITRATE
        compression_level: 0-10, higher = better quality. Defaults to OPUS_COMPRESSION_LEVEL
        application: 'audio', 'voip', or 'lowdelay'. Defaults to OPUS_APPLICATION
        ffmpeg_path: Explicit ffmpeg executable. Defaults to ``ffmpeg`` on PATH.

    Returns:
        ``(output_path, decode_verified)``. ``decode_verified`` is true only when
        a full ffmpeg null-decode of the Opus output succeeded. ffprobe-only
        checks and WAV fallbacks are not decode-verified.
    """
    bitrate = bitrate or OPUS_BITRATE
    compression_level = compression_level if compression_level is not None else OPUS_COMPRESSION_LEVEL
    application = application or OPUS_APPLICATION
    ffmpeg_exe = ffmpeg_path or 'ffmpeg'

    # Change extension to .opus
    opus_path = str(Path(output_path).with_suffix('.opus'))
    wav_path = str(Path(output_path).with_suffix('.wav'))

    def _cleanup_bad_opus_file():
        opus_file = Path(opus_path)
        if opus_file.exists():
            try:
                opus_file.unlink()
            except OSError:
                pass

    # Recorder temps use a non-scanned .pcm.tmp extension; force WAV demux.
    input_format_args = []
    lowered = str(input_path).lower()
    if lowered.endswith('.pcm.tmp') or lowered.endswith('.tmp'):
        input_format_args = ['-f', 'wav']

    cmd = [
        ffmpeg_exe,
        *input_format_args,
        '-xerror',  # A read that fails is an error, not the end of the audio
        '-i', input_path,
        '-c:a', 'libopus',
        '-b:a', bitrate,
        '-vbr', 'on',
        '-compression_level', str(compression_level),
        '-application', application,
        '-ar', str(sample_rate),
        '-y',  # Overwrite output
        '-loglevel', 'error',
        opus_path
    ]

    try:
        subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True)

        # Provenance comes from this check. A later ffprobe lookup must not
        # turn a container probe into a claimed decode.
        checked = _check_recording_integrity(opus_path, ffmpeg_path=ffmpeg_exe)
        if not checked.ok:
            print(f"WARNING: Recording integrity check failed", file=sys.stderr)
            print(f"Falling back to WAV format...", file=sys.stderr)
            _cleanup_bad_opus_file()
            return copy_whole_wav(input_path, wav_path), False

        return opus_path, checked.decode_verified

    except FileNotFoundError:
        print(f"Warning: ffmpeg not found in PATH", file=sys.stderr)
        print(f"Falling back to WAV format (audio will be larger)...", file=sys.stderr)
        _cleanup_bad_opus_file()
        return copy_whole_wav(input_path, wav_path), False

    except subprocess.CalledProcessError as e:
        print(f"Warning: ffmpeg compression failed: {e.stderr.decode('utf-8', errors='replace')}", file=sys.stderr)
        print(f"Falling back to WAV format...", file=sys.stderr)
        _cleanup_bad_opus_file()
        return copy_whole_wav(input_path, wav_path), False


def compress_and_report(
    input_path: str,
    output_path: str,
    sample_rate: int,
    *,
    verify_again: bool = False,
    progress_message: str = "Compressing with ffmpeg (Opus codec)...",
    ffmpeg_path: str | None = None,
) -> tuple[str, dict]:
    """
    Compress a WAV to Opus and return the final path plus size stats.

    Shared by Windows and macOS recorders after the temporary WAV is written.
    ``verify_again`` preserves the macOS post-compress integrity log when True.

    ``stats['decode_verified']`` is true only when the Opus output already
    passed a full ffmpeg decode. Callers that still need a decode gate must
    run one when this flag is false.
    """
    print(progress_message, file=sys.stderr)
    final_path, decode_verified = compress_to_opus(
        input_path,
        output_path,
        sample_rate,
        ffmpeg_path=ffmpeg_path,
    )

    input_size = Path(input_path).stat().st_size
    output_size = Path(final_path).stat().st_size
    # Intentional guard: a real WAV always has a header (≥44 bytes), so
    # zero-size input is unreachable in production. Master would ZeroDivisionError.
    ratio = (1 - output_size / input_size) * 100 if input_size else 0.0

    if verify_again and not verify_recording_integrity(final_path, ffmpeg_path=ffmpeg_path):
        print(f"WARNING: Recording integrity check failed", file=sys.stderr)
        decode_verified = False

    stats = {
        'input_path': input_path,
        'final_path': final_path,
        'input_size': input_size,
        'output_size': output_size,
        'ratio': ratio,
        'decode_verified': decode_verified,
    }

    return final_path, stats


def log_recorder_ffmpeg_path() -> str:
    """Log the ffmpeg this recorder process will use. stderr only."""
    ffmpeg_path = os.environ.get("AVANEVIS_FFMPEG") or "ffmpeg"
    print(f"Recorder ffmpeg: {ffmpeg_path}", file=sys.stderr, flush=True)
    return ffmpeg_path


class _IntegrityCheck(NamedTuple):
    """Result of one integrity operation.

    ``decode_verified`` is true only when that same call's ffmpeg null-decode
    succeeded. An ffprobe hit never sets it, even if ffprobe later disappears.
    """

    ok: bool
    decode_verified: bool


def resolve_ffprobe_path(ffmpeg_path: str | None = None) -> str | None:
    """Resolve ffprobe beside an explicit ffmpeg, then fall back to PATH."""
    if ffmpeg_path:
        candidate = Path(ffmpeg_path)
        sibling = candidate.with_name('ffprobe' + candidate.suffix)
        if sibling.is_file():
            return str(sibling)
    return shutil.which('ffprobe')


def verify_recording_integrity(file_path: str, *, ffmpeg_path: str | None = None) -> bool:
    """
    Verify the recording file is valid and playable.

    Prefers ffprobe when available. When ffprobe is missing (packaged apps only
    stage ffmpeg), fall back to an ffmpeg null-decode. Never treat "cannot
    check" as success when ffmpeg is also unavailable.
    """
    return _check_recording_integrity(file_path, ffmpeg_path=ffmpeg_path).ok


def find_decode_fault(file_path: str | os.PathLike, ffmpeg_path: str) -> str | None:
    """Decode the whole file. None when it is sound, otherwise what is wrong with it or with the check."""
    return _decode_whole_file(file_path, ffmpeg_path)[0]


def look_at_finished_file(file_path: str | os.PathLike, ffmpeg_path: str) -> str:
    """``sound``, ``damaged`` or ``unknown``: a check that could not be made says nothing about the file."""
    fault, is_named = _decode_whole_file(file_path, ffmpeg_path)
    if fault is None:
        return 'sound'
    print(f"{Path(file_path).name} cannot be decoded in full: {fault[-500:]}", file=sys.stderr)
    # FFmpeg names a file that it could not open or read, and a lack of memory, like damage. A file
    # that is held for a moment can be readable again by now, so its words count and not only a new try.
    could_not_open = 'Error opening input' in fault and 'Invalid data found' not in fault
    could_not_read = any(reason in fault for reason in ('Cannot allocate memory', 'Input/output error', 'Permission denied'))
    if not is_named or could_not_open or could_not_read or not _can_be_read(file_path):
        return 'unknown'
    return 'damaged'


def _can_be_read(file_path: str | os.PathLike) -> bool:
    try:
        with open(file_path, 'rb') as handle:
            while handle.read(1024 * 1024):
                pass
    except OSError:
        return False
    return True


def _decode_whole_file(file_path: str | os.PathLike, ffmpeg_path: str) -> tuple[str | None, bool]:
    """What is wrong, or None, and whether FFmpeg itself named it.

    FFmpeg steps over a damaged part and still ends with 0, also with ``-xerror``, so its messages
    count too. Only its own, marked ``[error]``: the system may write to stderr as well.
    """
    try:
        result = subprocess.run(
            [
                str(ffmpeg_path),
                '-v', 'level+error',
                '-xerror',
                '-i', str(file_path),
                '-f', 'null',
                '-',
            ],
            # A shared stdin takes the recorder's commands, and on Windows it can block.
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=600,
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        return str(exc) or type(exc).__name__, False
    said = (result.stderr or b'').decode('utf-8', errors='replace').strip()
    is_named = '[error]' in said or '[fatal]' in said
    if result.returncode != 0 or is_named:
        return said or f"ffmpeg ended with {result.returncode}", is_named
    return None, False


def _check_recording_integrity(file_path: str, *, ffmpeg_path: str | None = None) -> _IntegrityCheck:
    """Run one integrity check and report whether that call decoded the file."""
    ffprobe_path = resolve_ffprobe_path(ffmpeg_path)
    if ffprobe_path:
        try:
            cmd = [
                ffprobe_path,
                '-v', 'error',
                '-show_format',
                '-show_streams',
                '-of', 'json',
                file_path
            ]

            result = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding='utf-8',  # Not the code page of Windows
                errors='replace',
                timeout=30
            )

            if result.returncode != 0:
                print(f"  Integrity check FAILED: {result.stderr}", file=sys.stderr)
                return _IntegrityCheck(False, False)

            probe_data = json.loads(result.stdout)

            # Check for valid format
            if 'format' not in probe_data:
                print(f"  Integrity check FAILED: No format info", file=sys.stderr)
                return _IntegrityCheck(False, False)

            # Check for audio stream
            streams = probe_data.get('streams', [])
            audio_streams = [s for s in streams if s.get('codec_type') == 'audio']

            if not audio_streams:
                print(f"  Integrity check FAILED: No audio streams", file=sys.stderr)
                return _IntegrityCheck(False, False)

            # Check duration is positive
            duration = float(probe_data['format'].get('duration', 0))
            if duration <= 0:
                print(f"  Integrity check FAILED: Invalid duration ({duration}s)", file=sys.stderr)
                return _IntegrityCheck(False, False)

            print(f"  Integrity check: OK ({duration:.1f}s, {audio_streams[0].get('codec_name', 'unknown')})", file=sys.stderr)
            return _IntegrityCheck(True, False)

        except subprocess.TimeoutExpired:
            print(f"  Integrity check TIMEOUT", file=sys.stderr)
            return _IntegrityCheck(False, False)
        except Exception as e:
            print(f"  Integrity check ERROR: {e}", file=sys.stderr)
            return _IntegrityCheck(False, False)

    ffmpeg_exe = ffmpeg_path or shutil.which('ffmpeg')
    if not ffmpeg_exe:
        print(f"  Integrity check FAILED: ffprobe and ffmpeg unavailable", file=sys.stderr)
        return _IntegrityCheck(False, False)

    fault = find_decode_fault(file_path, ffmpeg_exe)
    if fault is not None:
        print(f"  Integrity check FAILED (ffmpeg decode): {fault}", file=sys.stderr)
        return _IntegrityCheck(False, False)

    print(f"  Integrity check: OK (ffmpeg decode)", file=sys.stderr)
    return _IntegrityCheck(True, True)


def get_file_info(file_path: str, *, ffmpeg_path: str | None = None) -> dict:
    """
    Get audio file information using ffprobe.

    Args:
        file_path: Path to audio file
        ffmpeg_path: Optional ffmpeg path used to locate a sibling ffprobe

    Returns:
        Dict with 'duration', 'codec', 'sample_rate', 'channels', or empty dict on error
    """
    ffprobe_path = resolve_ffprobe_path(ffmpeg_path)
    if not ffprobe_path:
        return {}

    try:
        cmd = [
            ffprobe_path,
            '-v', 'error',
            '-show_format',
            '-show_streams',
            '-of', 'json',
            file_path
        ]

        result = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True,
            encoding='utf-8', errors='replace', timeout=30
        )

        if result.returncode != 0:
            return {}

        probe_data = json.loads(result.stdout)

        info = {}
        if 'format' in probe_data:
            info['duration'] = float(probe_data['format'].get('duration', 0))

        if 'streams' in probe_data:
            for stream in probe_data['streams']:
                if stream.get('codec_type') == 'audio':
                    info['codec'] = stream.get('codec_name', 'unknown')
                    info['sample_rate'] = int(stream.get('sample_rate', 0))
                    info['channels'] = int(stream.get('channels', 0))
                    break

        return info

    except Exception:
        return {}
