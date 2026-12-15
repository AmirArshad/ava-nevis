import hashlib

import pytest

from backend.summaries import hf_model_downloader


def test_hugging_face_downloader_confines_destination_and_requires_checksum(tmp_path):
    with pytest.raises(ValueError, match='checksum'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='model.gguf',
            destination=str(tmp_path / 'model.gguf'),
            destination_root=str(tmp_path),
            expected_sha256='',
        )

    with pytest.raises(ValueError, match='outside'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='model.gguf',
            destination=str(tmp_path.parent / 'escape.gguf'),
            destination_root=str(tmp_path),
            expected_sha256='a' * 64,
        )

    with pytest.raises(ValueError, match='temporary download directory'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='model.gguf',
            destination=str(tmp_path / 'cache' / 'model.gguf'),
            destination_root=str(tmp_path / 'cache' / 'model.gguf'),
            expected_sha256='a' * 64,
        )


def test_hugging_face_downloader_rejects_unsafe_filename(tmp_path):
    with pytest.raises(ValueError, match='basename'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='../model.gguf',
            destination=str(tmp_path / 'model.gguf'),
            destination_root=str(tmp_path),
            expected_sha256='a' * 64,
        )

    with pytest.raises(ValueError, match='basename'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='..\\model.gguf',
            destination=str(tmp_path / 'model.gguf'),
            destination_root=str(tmp_path),
            expected_sha256='a' * 64,
        )

    for bad_path in ('/abs/model.gguf', 'sub/../model.gguf', 'sub//model.gguf', 'sub/'):
        with pytest.raises(ValueError, match='basename'):
            hf_model_downloader.download_hugging_face_file(
                repo='owner/model',
                revision='abc123',
                filename=bad_path,
                destination=str(tmp_path / 'model.gguf'),
                destination_root=str(tmp_path),
                expected_sha256='a' * 64,
            )


def test_hugging_face_downloader_supports_safe_repo_subfolder_path(tmp_path, monkeypatch):
    destination = tmp_path / 'cache' / 'Qwen4-00001-of-00002.gguf'
    shard_bytes = b'sharded gguf bytes'
    expected_sha = hashlib.sha256(shard_bytes).hexdigest()

    def fake_download(**kwargs):
        assert kwargs['filename'] == 'UD-IQ2_XXS/Qwen4-00001-of-00002.gguf'
        source = tmp_path / 'cache' / 'Qwen4-00001-of-00002.gguf.hf-download' / 'UD-IQ2_XXS' / 'Qwen4-00001-of-00002.gguf'
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_bytes(shard_bytes)
        return str(source)

    import types
    import sys
    monkeypatch.setitem(sys.modules, 'huggingface_hub', types.SimpleNamespace(hf_hub_download=fake_download))

    result = hf_model_downloader.download_hugging_face_file(
        repo='unsloth/Qwen4-35B-A3B-GGUF',
        revision='3260a77d6f04ad2a5b227b1915b6a1d148140fad',
        filename='UD-IQ2_XXS/Qwen4-00001-of-00002.gguf',
        destination=str(destination),
        destination_root=str(destination.parent),
        expected_size=len(shard_bytes),
        expected_sha256=expected_sha,
    )

    assert result['status'] == 'ok'
    assert destination.read_bytes() == shard_bytes
    assert not (tmp_path / 'cache' / 'Qwen4-00001-of-00002.gguf.hf-download').exists()


def test_hugging_face_downloader_verifies_checksum_before_move(tmp_path, monkeypatch):
    destination = tmp_path / 'cache' / 'model.gguf'
    expected_sha = hashlib.sha256(b'model bytes').hexdigest()

    def fake_download(**kwargs):
        source = tmp_path / 'cache' / 'model.gguf.hf-download' / 'model.gguf'
        assert kwargs['local_dir'] == str(source.parent)
        source.write_bytes(b'model bytes')
        return str(source)

    # The function imports hf_hub_download locally, so intercept import by
    # replacing the import target in sys.modules.
    import types
    import sys
    fake_module = types.SimpleNamespace(hf_hub_download=fake_download)
    monkeypatch.setitem(sys.modules, 'huggingface_hub', fake_module)

    result = hf_model_downloader.download_hugging_face_file(
        repo='owner/model',
        revision='abc123',
        filename='model.gguf',
        destination=str(destination),
        destination_root=str(destination.parent),
        expected_sha256=expected_sha,
    )

    assert result['status'] == 'ok'
    assert destination.read_bytes() == b'model bytes'


def test_hugging_face_downloader_rejects_unexpected_external_download_path(tmp_path, monkeypatch):
    outside = tmp_path / 'model.gguf'
    outside.write_bytes(b'model bytes')
    expected_sha = hashlib.sha256(outside.read_bytes()).hexdigest()

    import types
    import sys
    monkeypatch.setitem(sys.modules, 'huggingface_hub', types.SimpleNamespace(hf_hub_download=lambda **_kwargs: str(outside)))

    destination = tmp_path / 'cache' / 'model.gguf'
    with pytest.raises(RuntimeError, match='temporary download directory'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='model.gguf',
            destination=str(destination),
            destination_root=str(destination.parent),
            expected_sha256=expected_sha,
        )


def test_hf_model_downloader_help_exits_successfully():
    import os
    import subprocess
    import sys
    from pathlib import Path

    result = subprocess.run(
        [sys.executable, '-m', 'summaries.hf_model_downloader', '--help'],
        capture_output=True,
        text=True,
        check=False,
        env={
            **os.environ,
            'PYTHONPATH': str(Path(__file__).resolve().parents[2] / 'backend'),
        },
    )

    assert result.returncode == 0, result.stderr
    assert 'Download a pinned Hugging Face summary model artifact' in result.stdout


def test_hugging_face_downloader_streams_tqdm_progress_and_validating_phase(tmp_path, monkeypatch, capsys):
    destination = tmp_path / 'cache' / 'model.gguf'
    payload = b'x' * 100
    expected_sha = hashlib.sha256(payload).hexdigest()

    def fake_download(**kwargs):
        tqdm_cls = kwargs.get('tqdm_class')
        assert tqdm_cls is not None
        bar = tqdm_cls(total=100, initial=0)
        with bar:
            bar.update(25)
            bar.update(25)
            # Negative rollback (e.g., Range 200 retry) must not break tracking.
            bar.update(-10)
            bar.update(60)
        source = tmp_path / 'cache' / 'model.gguf.hf-download' / 'model.gguf'
        assert kwargs['local_dir'] == str(source.parent)
        source.write_bytes(payload)
        return str(source)

    import sys
    import types
    monkeypatch.setitem(sys.modules, 'huggingface_hub', types.SimpleNamespace(hf_hub_download=fake_download))

    result = hf_model_downloader.download_hugging_face_file(
        repo='owner/model',
        revision='abc123',
        filename='model.gguf',
        destination=str(destination),
        destination_root=str(destination.parent),
        expected_size=100,
        expected_sha256=expected_sha,
    )

    assert result['status'] == 'ok'
    import json
    events = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    downloading = [e for e in events if e.get('phase') == 'downloading']
    assert any(e['downloadedBytes'] == 25 and e['percent'] == 25.0 for e in downloading)
    assert any(e['downloadedBytes'] == 100 and e['percent'] == 100.0 for e in downloading)
    assert any(e.get('phase') == 'validating' and e.get('percent') == 100 for e in events)
    assert events[-1]['phase'] == 'downloaded'


def test_progress_tracker_bypasses_hf_disable_progress_bars_in_create_progress_bar(monkeypatch):
    import importlib
    import logging
    hf_tqdm = importlib.import_module('huggingface_hub.utils.tqdm')

    monkeypatch.setenv('HF_HUB_DISABLE_PROGRESS_BARS', '1')
    tracker_cls = hf_model_downloader._build_progress_tracker(expected_size=200)
    assert not issubclass(tracker_cls, hf_tqdm.tqdm)
    bar = hf_tqdm._create_progress_bar(
        cls=tracker_cls,
        log_level=logging.INFO,
        name='huggingface_hub.http_get',
        total=200,
        initial=0,
        desc='model.gguf',
    )
    assert isinstance(bar, tracker_cls)
    assert bar.total == 200


def test_progress_tracker_resume_initial_and_unknown_total_and_post_close(capsys):
    import json

    tracker_cls = hf_model_downloader._build_progress_tracker(expected_size=200, interval_seconds=0.0)
    bar = tracker_cls(total=200, initial=50)
    assert bar.n == 50
    with bar:
        bar.update(50)
    # Post-close update must be a no-op.
    bar.update(25)
    assert bar.n == 100

    out_events = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    assert len(out_events) == 1
    assert out_events[0]['downloadedBytes'] == 100
    assert out_events[0]['totalBytes'] == 200
    assert out_events[0]['percent'] == 50.0

    # total=None with expected_size=0 must emit percent=None without ZeroDivisionError.
    unknown_cls = hf_model_downloader._build_progress_tracker(expected_size=0, interval_seconds=0.0)
    unknown_bar = unknown_cls(total=None, initial=0)
    with unknown_bar:
        unknown_bar.update(64)
    unknown_events = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    assert len(unknown_events) == 1
    assert unknown_events[0]['downloadedBytes'] == 64
    assert unknown_events[0]['totalBytes'] is None
    assert unknown_events[0]['percent'] is None


def test_progress_tracker_xet_single_bar_compatibility(capsys):
    import json
    import logging
    import types
    from huggingface_hub.utils._xet_progress_reporting import XetDownloadProgressReporter

    tracker_cls = hf_model_downloader._build_progress_tracker(expected_size=100, interval_seconds=0.0)
    reporter = XetDownloadProgressReporter(
        reconstruction_desc='model.gguf',
        total=100,
        log_level=logging.INFO,
        tqdm_class=tracker_cls,
    )
    assert reporter.transfer_bar is reporter.reconstruction_bar
    assert reporter._owns_transfer_bar is False

    reporter.update_progress(types.SimpleNamespace(
        total_bytes=100,
        total_bytes_completed=40,
        total_transfer_bytes_completed=40,
        total_bytes_completion_rate=1024.0,
        total_transfer_bytes_completion_rate=1024.0,
    ))
    reporter.close()

    events = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    assert any(e['downloadedBytes'] == 40 and e['percent'] == 40.0 for e in events)


def test_main_sets_hf_hub_disable_xet_before_download(tmp_path, monkeypatch):
    import os
    import sys

    destination = tmp_path / 'cache' / 'model.gguf'
    monkeypatch.delenv('HF_HUB_DISABLE_XET', raising=False)
    monkeypatch.setattr(
        hf_model_downloader,
        'download_hugging_face_file',
        lambda **_kwargs: {'status': 'ok', 'path': str(destination), 'sizeBytes': 10},
    )
    monkeypatch.setattr(
        sys,
        'argv',
        [
            'hf_model_downloader.py',
            '--repo', 'owner/model',
            '--revision', 'abc123',
            '--filename', 'model.gguf',
            '--destination', str(destination),
            '--destination-root', str(destination.parent),
            '--expected-sha256', 'a' * 64,
        ],
    )

    hf_model_downloader.main()
    assert os.environ.get('HF_HUB_DISABLE_XET') == '1'


def test_progress_tracker_emits_smoothed_speed_and_eta_without_resume_spike(capsys):
    import json

    now = [100.0]
    tracker_cls = hf_model_downloader._build_progress_tracker(
        expected_size=10_000_000,
        interval_seconds=0.0,
        clock=lambda: now[0],
    )
    # Resuming from 5 MB already downloaded must not count as transferred speed.
    bar = tracker_cls(total=10_000_000, initial=5_000_000)
    with bar:
        now[0] += 1.0
        bar.update(1_000_000)  # 1 MB in 1s -> 1_000_000 B/s, 4 MB left -> 4s ETA
        now[0] += 1.0
        bar.update(2_000_000)  # 2 MB in 1s -> EMA 1_250_000 B/s, 2 MB left -> 2s ETA
        now[0] += 0.5
        bar.update(-1_000_000)  # rollback resets speed cleanly

    events = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    assert len(events) >= 3
    assert events[0]['downloadedBytes'] == 6_000_000
    assert events[0]['speedBytesPerSec'] == 1_000_000
    assert events[0]['etaSeconds'] == 4
    assert events[1]['downloadedBytes'] == 8_000_000
    assert events[1]['speedBytesPerSec'] == 1_250_000
    assert events[1]['etaSeconds'] == 2
    assert 'speedBytesPerSec' not in events[2]
    assert 'etaSeconds' not in events[2]


def test_hugging_face_downloader_preserves_staging_on_network_drop_and_wipes_on_checksum_mismatch(tmp_path, monkeypatch):
    import sys
    import types

    destination = tmp_path / 'cache' / 'model.gguf'
    download_dir = tmp_path / 'cache' / 'model.gguf.hf-download'

    def fake_network_drop(**kwargs):
        partial_blob = download_dir / '.cache' / 'huggingface' / 'download' / 'blob.incomplete'
        partial_blob.parent.mkdir(parents=True, exist_ok=True)
        partial_blob.write_bytes(b'partial-bytes')
        raise ConnectionError('simulated network reset')

    monkeypatch.setitem(sys.modules, 'huggingface_hub', types.SimpleNamespace(hf_hub_download=fake_network_drop))
    with pytest.raises(ConnectionError, match='simulated network reset'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='model.gguf',
            destination=str(destination),
            destination_root=str(destination.parent),
            expected_sha256='a' * 64,
        )

    # Staging directory and incomplete blob must survive network drops for resume.
    assert (download_dir / '.cache' / 'huggingface' / 'download' / 'blob.incomplete').exists()
    assert not destination.exists()

    # Checksum mismatch must wipe staging directory and fail closed.
    def fake_corrupt_download(**kwargs):
        source = download_dir / 'model.gguf'
        source.write_bytes(b'corrupt-bytes')
        return str(source)

    monkeypatch.setitem(sys.modules, 'huggingface_hub', types.SimpleNamespace(hf_hub_download=fake_corrupt_download))
    with pytest.raises(RuntimeError, match='checksum'):
        hf_model_downloader.download_hugging_face_file(
            repo='owner/model',
            revision='abc123',
            filename='model.gguf',
            destination=str(destination),
            destination_root=str(destination.parent),
            expected_sha256='a' * 64,
        )

    assert not download_dir.exists()
    assert not destination.exists()


def test_parse_safe_hf_repo_path_rejects_null_and_drive_colon():
    with pytest.raises(ValueError):
        hf_model_downloader._parse_safe_hf_repo_path("UD-IQ2_XXS/model\x00.gguf")
    with pytest.raises(ValueError):
        hf_model_downloader._parse_safe_hf_repo_path("C:model.gguf")


def test_hf_downloader_main_emits_checksum_mismatch_code_on_integrity_error(tmp_path, monkeypatch, capsys):
    import json
    import sys

    destination = tmp_path / "cache" / "model.gguf"

    def raise_integrity(**kwargs):
        raise hf_model_downloader._ArtifactIntegrityError("Hugging Face download checksum does not match.")

    monkeypatch.setattr(hf_model_downloader, "download_hugging_face_file", raise_integrity)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "hf_model_downloader",
            "--repo", "owner/model",
            "--revision", "abc123",
            "--filename", "model.gguf",
            "--destination", str(destination),
            "--destination-root", str(destination.parent),
            "--expected-sha256", "a" * 64,
        ],
    )
    with pytest.raises(SystemExit) as exc_info:
        hf_model_downloader.main()
    assert exc_info.value.code == 1
    out_lines = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines() if line.strip()]
    assert out_lines[-1]["type"] == "error"
    assert out_lines[-1]["code"] == "CHECKSUM_MISMATCH"



def _failure_message(exc):
    return hf_model_downloader.download_failure_event(exc)["message"]


def test_download_failure_messages_match_the_node_downloader(monkeypatch):
    monkeypatch.delenv('HF_ENDPOINT', raising=False)

    # DNS / offline: never reached the host.
    import socket
    dns = ConnectionError('HTTPSConnectionPool(host=huggingface.co, port=443)')
    dns.__cause__ = socket.gaierror(-2, 'Name or service not known')
    assert hf_model_downloader.describe_download_failure(dns) == (
        'CONNECTION_FAILED',
        'could not connect to huggingface.co. Check your connection and try again.',
    )
    assert _failure_message(dns) == (
        'Download failed: could not connect to huggingface.co. '
        'Check your connection and try again.'
    )
    assert _failure_message(ConnectionRefusedError(111, 'Connection refused')) == (
        'Download failed: could not connect to huggingface.co. '
        'Check your connection and try again.'
    )

    # Timeout and connection reset: the transfer broke mid-flight.
    interrupted = (
        'Download failed: the connection was interrupted. Check your connection and try again.'
    )
    assert _failure_message(TimeoutError('timed out')) == interrupted
    assert _failure_message(ConnectionResetError(104, 'Connection reset by peer')) == interrupted
    assert _failure_message(ConnectionError('Connection broken: IncompleteRead')) == interrupted

    class ReadTimeout(Exception):
        pass

    assert hf_model_downloader.describe_download_failure(ReadTimeout('read timed out'))[0] == (
        'CONNECTION_INTERRUPTED'
    )

    # Disk space and other write failures.
    import errno as errno_module
    assert _failure_message(OSError(errno_module.ENOSPC, 'No space left on device')) == (
        'Download failed: not enough free disk space. Free up space and try again.'
    )
    assert _failure_message(PermissionError(errno_module.EACCES, 'Permission denied')) == (
        'Download failed: could not save the file. '
        'Check free disk space and folder permissions, then try again.'
    )

    # Checksum mismatch keeps the code the Node side keys cleanup off.
    mismatch = hf_model_downloader._ArtifactIntegrityError(
        'Hugging Face download checksum does not match the pinned checksum.'
    )
    assert hf_model_downloader.describe_download_failure(mismatch) == (
        'CHECKSUM_MISMATCH',
        'the file checksum does not match the expected value. Try again.',
    )
    oversize = hf_model_downloader._ArtifactIntegrityError(
        'Hugging Face download is larger than the pinned expected size.'
    )
    assert hf_model_downloader.describe_download_failure(oversize) == (
        'CHECKSUM_MISMATCH',
        'the file is larger than expected. Try again later.',
    )


def test_download_failure_maps_http_status_and_custom_endpoint_host(monkeypatch):
    monkeypatch.setenv('HF_ENDPOINT', 'https://hf-mirror.example/')

    class _Response:
        status_code = 503

    class HfHubHTTPError(Exception):
        response = _Response()

    assert hf_model_downloader.describe_download_failure(HfHubHTTPError('503 Server Error: ...')) == (
        'HTTP_ERROR',
        'hf-mirror.example returned HTTP 503. Try again later.',
    )
    assert _failure_message(ConnectionRefusedError(111, 'Connection refused')) == (
        'Download failed: could not connect to hf-mirror.example. '
        'Check your connection and try again.'
    )


def test_download_failure_keeps_the_redacted_raw_error_for_unknown_failures():
    event = hf_model_downloader.download_failure_event(ValueError('Pinned checksum is required.'))
    assert event == {'type': 'error', 'message': 'Pinned checksum is required.'}
    assert 'code' not in event


def test_hf_downloader_main_emits_a_plain_connection_message_and_logs_the_raw_error(
    tmp_path, monkeypatch, capsys
):
    import json
    import socket
    import sys

    destination = tmp_path / 'cache' / 'model.gguf'

    def raise_dns_failure(**kwargs):
        raise ConnectionError(
            'HTTPSConnectionPool(host=huggingface.co, port=443): Max retries exceeded'
        ) from socket.gaierror(-2, 'Name or service not known')

    monkeypatch.delenv('HF_ENDPOINT', raising=False)
    monkeypatch.setattr(hf_model_downloader, 'download_hugging_face_file', raise_dns_failure)
    monkeypatch.setattr(
        sys,
        'argv',
        [
            'hf_model_downloader',
            '--repo', 'owner/model',
            '--revision', 'abc123',
            '--filename', 'model.gguf',
            '--destination', str(destination),
            '--destination-root', str(destination.parent),
            '--expected-sha256', 'a' * 64,
        ],
    )
    with pytest.raises(SystemExit) as exc_info:
        hf_model_downloader.main()
    assert exc_info.value.code == 1

    captured = capsys.readouterr()
    event = [json.loads(line) for line in captured.out.strip().splitlines() if line.strip()][-1]
    assert event == {
        'type': 'error',
        'message': (
            'Download failed: could not connect to huggingface.co. '
            'Check your connection and try again.'
        ),
        'code': 'CONNECTION_FAILED',
    }
    assert 'Max retries exceeded' not in event['message']
    assert 'Max retries exceeded' in captured.err
