"""Characterization tests for recorder stdout event contracts (Phase 0.4).

Asserts emitter-side final-result key spellings and structured stdout helpers
without launching hardware-dependent recording loops. Shared emitters live in
``backend/audio/recorder_stdout.py``; platform recorders keep thin ``_send_*``
wrappers so call sites and Electron contracts stay stable.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))

from audio import recorder_stdout  # noqa: E402

WINDOWS_RECORDER = ROOT / "backend" / "audio" / "windows_recorder.py"
MACOS_RECORDER = ROOT / "backend" / "audio" / "macos_recorder.py"
LINUX_RECORDER = ROOT / "backend" / "audio" / "linux_recorder.py"


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def test_linux_final_result_uses_output_path_key():
    source = _read(LINUX_RECORDER)
    assert '"outputPath"' in source or "'outputPath'" in source
    assert "result[\"outputPath\"] = recovered_path" in source or "result['outputPath'] = recovered_path" in source
    assert '"outputPath": recovered_path or args.output' in source or "'outputPath': recovered_path or args.output" in source


def test_windows_emits_result_json_before_cleanup():
    """Stop recovery requires success JSON before pa.terminate()-prone cleanup."""
    source = _read(WINDOWS_RECORDER)
    # Use the main() finally block (last occurrence), not an earlier stream finally.
    finally_block = source.rsplit("finally:", 1)[1]
    json_pos = finally_block.find("_send_json_message(recording_info)")
    cleanup_pos = finally_block.find("recorder.cleanup()")
    assert json_pos != -1, "finally must emit recording_info JSON"
    assert cleanup_pos != -1, "finally must still call cleanup"
    assert json_pos < cleanup_pos, "success JSON must be emitted before cleanup"


def test_linux_stop_path_guards_processing_exceptions():
    source = _read(LINUX_RECORDER)
    stop = source.split("def stop_recording", 1)[1].split("def is_recording", 1)[0]
    assert "except Exception as process_err" in stop
    assert "RECORDER_FAILED" in stop
    assert "_resolve_recoverable_output_path" in stop
    assert "_finalize_from_capture_spools" in stop


def test_linux_recoverable_path_promotes_temp_not_returns_pcm_tmp():
    source = _read(LINUX_RECORDER)
    resolve = source.split("def _resolve_recoverable_output_path", 1)[1].split(
        "def stop_recording", 1
    )[0]
    assert "promote_recorder_temp_to_wav" in resolve
    assert "build_stable_wav_path_for_output" in resolve
    assert "endswith('.pcm.tmp')" in resolve or 'endswith(".pcm.tmp")' in resolve
    assert "promote_recorder_temp_to_wav(temp_path" in resolve


def test_macos_generic_except_does_not_toast_before_best_effort_stop():
    source = _read(MACOS_RECORDER)
    # Use the recording-loop except (last in main), not the startup except.
    main_src = source.split("def main(", 1)[1]
    except_block = main_src.rsplit("except Exception as e:", 1)[1].split("emit_final_result()", 1)[0]
    # Error toast must come after best-effort stop, and only when recovery failed.
    stop_pos = except_block.find("recorder.stop_recording()")
    toast_pos = except_block.find('_send_error_message("RECORDER_FAILED"')
    assert stop_pos != -1
    assert toast_pos != -1
    assert stop_pos < toast_pos
    assert "Recovered recording after error" in except_block
    assert "no error toast" in except_block


def test_recorders_emit_structured_stop_stage_events():
    required_stages = (
        "post_processing_started",
        "audio_normalizing",
        "audio_mixing",
        "audio_encoding",
        "post_processing_complete",
    )
    # Bounded finalization owns the stage sequence; recorders forward via progress_callback.
    spp = _read(ROOT / "backend" / "audio" / "streaming_post_processor.py")
    positions = []
    for stage in required_stages:
        token = f'"{stage}"'
        pos = spp.find(token)
        assert pos != -1, f"streaming_post_processor missing stop stage {stage}"
        positions.append(pos)
    assert positions == sorted(positions), (
        "streaming_post_processor stop stages must appear in processing order"
    )
    for path in (WINDOWS_RECORDER, MACOS_RECORDER, LINUX_RECORDER):
        source = _read(path)
        assert "finalize_capture" in source
        assert "progress_callback" in source


def test_structured_message_helpers_emit_expected_stdout_shapes(capsys):
    recorder_stdout.send_event_message("recording_started", "Recording started")
    recorder_stdout.send_warning_message("DESKTOP_AUDIO_DEGRADED", "Desktop audio weak")
    recorder_stdout.send_error_message("RECORDER_FAILED", "Recorder failed")
    recorder_stdout.send_json_message({"type": "levels", "mic": 0.1, "desktop": 0.2})

    captured = capsys.readouterr()
    stdout_lines = [line for line in captured.out.splitlines() if line.strip()]
    assert len(stdout_lines) == 4

    event_msg, warning_msg, error_msg, levels_msg = [json.loads(line) for line in stdout_lines]
    assert event_msg == {
        "type": "event",
        "event": "recording_started",
        "message": "Recording started",
    }
    assert warning_msg == {
        "type": "warning",
        "code": "DESKTOP_AUDIO_DEGRADED",
        "message": "Desktop audio weak",
    }
    assert error_msg == {
        "type": "error",
        "code": "RECORDER_FAILED",
        "message": "Recorder failed",
    }
    assert levels_msg == {"type": "levels", "mic": 0.1, "desktop": 0.2}
    # Helpers must not write control JSON to stderr.
    assert captured.err == ""


def test_resolve_post_exception_capture_action_never_finalizes_on_cancel_intent():
    from audio.recorder_stdin import resolve_post_exception_capture_action

    # Cancel requested but not yet completed → discard path only.
    assert resolve_post_exception_capture_action(
        cancel_requested=True, recording_cancelled=False
    ) == "cancel"
    # Cancel already completed → do not finalize or re-cancel.
    assert resolve_post_exception_capture_action(
        cancel_requested=True, recording_cancelled=True
    ) == "noop"
    # No cancel intent → best-effort stop/finalize.
    assert resolve_post_exception_capture_action(
        cancel_requested=False, recording_cancelled=False
    ) == "stop"
    # recording_cancelled alone still means noop (cancel finished).
    assert resolve_post_exception_capture_action(
        cancel_requested=False, recording_cancelled=True
    ) == "noop"


def test_macos_duration_mode_shares_stdin_cancel_listener():
    source = _read(MACOS_RECORDER)
    # Stdin listener must be started before the duration/manual branch so
    # --duration recordings can still honor cancel.
    listener_pos = source.find("def input_listener")
    duration_pos = source.find("if args.duration > 0:")
    assert listener_pos != -1
    assert duration_pos != -1
    assert listener_pos < duration_pos
    finish_helper = source.split("def finish_capture_from_stdin_or_duration", 1)[1].split(
        "\n    try:", 1
    )[0]
    assert "RECORDER_STDIN_CANCEL" in finish_helper
    assert "cancel_recording" in finish_helper
    # Cancel intent must not fall through to stop_recording on exception.
    except_block = source.rsplit("except Exception as e:", 1)[1]
    assert "resolve_post_exception_capture_action" in except_block
    assert "cancel_recording()" in except_block


def test_linux_duration_mode_shares_stdin_cancel_listener():
    source = _read(LINUX_RECORDER)
    listener_pos = source.find("def input_listener")
    duration_pos = source.find("if args.duration > 0:")
    assert listener_pos != -1
    assert duration_pos != -1
    assert listener_pos < duration_pos
    finish_helper = source.split("def finish_capture_from_stdin_or_duration", 1)[1].split(
        "\n    try:", 1
    )[0]
    assert "RECORDER_STDIN_CANCEL" in finish_helper
    assert "cancel_recording" in finish_helper
    except_block = source.rsplit("except Exception as exc:", 1)[1]
    assert "resolve_post_exception_capture_action" in except_block
    assert "cancel_recording()" in except_block


def test_windows_outer_except_honors_cancel_intent():
    source = _read(WINDOWS_RECORDER)
    except_block = source.rsplit("except Exception as e:", 1)[1]
    assert "resolve_post_exception_capture_action" in except_block
    assert "cancel_recording()" in except_block
    assert "RECORDING_CANCEL_FAILED" in except_block
