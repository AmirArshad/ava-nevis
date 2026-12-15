import hashlib
from pathlib import Path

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


CONNECT_FAILED = 'Download failed: could not connect to {host}. Check your connection and try again.'
INTERRUPTED = 'Download failed: the connection was interrupted. Check your connection and try again.'
NOT_SAVED = (
    'Download failed: could not save the file. Check free disk space and folder permissions, then try again.'
)
DISK_FULL = 'Download failed: not enough free disk space. Free up space and try again.'


def _raised(outer, cause=None, context=None):
    """``outer`` as Python leaves it after ``raise outer from cause`` or a raise inside ``except context``."""
    try:
        if cause is not None:
            raise outer from cause
        if context is not None:
            try:
                raise context
            except BaseException:
                raise outer
        raise outer
    except BaseException as exc:
        return exc


def _failure(exc, **kwargs):
    event = hf_model_downloader.download_failure_event(exc, **kwargs)
    return event.get('code'), event['message']


def test_network_failures_follow_the_node_rule_for_connect_and_interrupted(monkeypatch):
    import socket
    import ssl

    import httpx2

    monkeypatch.delenv('HF_ENDPOINT', raising=False)
    failures = [
        httpx2.ConnectError('[Errno 11001] getaddrinfo failed'),
        httpx2.ReadTimeout('The read operation timed out'),
        httpx2.ReadError('read failed'),
        httpx2.WriteError('write failed'),
        httpx2.ProxyError('407 Proxy Authentication Required'),
        httpx2.RemoteProtocolError('Server disconnected without sending a response.'),
        ssl.SSLCertVerificationError(1, 'certificate verify failed'),
        socket.gaierror(11001, 'getaddrinfo failed'),
        ConnectionRefusedError(111, 'Connection refused'),
        ConnectionResetError(104, 'Connection reset by peer'),
        TimeoutError('timed out'),
        OSError('Consistency check failed: file should be of size 10 but has size 4 (model.gguf).'),
    ]
    for error in failures:
        # Before the file starts to arrive the host was never reached; after that the transfer broke.
        assert _failure(error) == ('CONNECTION_FAILED', CONNECT_FAILED.format(host='huggingface.co')), repr(error)
        assert _failure(error, response_started=True) == ('CONNECTION_INTERRUPTED', INTERRUPTED), repr(error)


def test_hub_lookup_errors_are_never_reported_as_disk_errors(monkeypatch):
    import ssl

    import httpx2
    from huggingface_hub.errors import FileMetadataError, LocalEntryNotFoundError, OfflineModeIsEnabled

    monkeypatch.setenv('HF_ENDPOINT', 'https://user:secret@hf-mirror.example/')
    expected = ('CONNECTION_FAILED', CONNECT_FAILED.format(host='hf-mirror.example'))
    tls = _raised(
        httpx2.ConnectError('certificate verify failed'),
        cause=ssl.SSLCertVerificationError(1, 'certificate verify failed'),
    )
    for cause in (tls, FileMetadataError('missing X-Repo-Commit header'), OfflineModeIsEnabled('offline'), None):
        assert isinstance(LocalEntryNotFoundError('x'), OSError)
        assert _failure(_raised(LocalEntryNotFoundError('cannot find the files'), cause=cause)) == expected

    # The Hub answered with an error status: that is the more useful reason.
    request = httpx2.Request('GET', 'https://hf-mirror.example/model')
    from huggingface_hub.errors import HfHubHTTPError
    unavailable = HfHubHTTPError('503 Server Error', response=httpx2.Response(503, request=request))
    assert _failure(_raised(LocalEntryNotFoundError('cannot find the files'), cause=unavailable)) == (
        'HTTP_ERROR', 'Download failed: hf-mirror.example returned HTTP 503. Try again later.',
    )


def test_file_errors_win_over_an_earlier_network_error():
    import errno

    import httpx2

    reset = httpx2.ReadError('connection reset')
    denied = PermissionError(errno.EACCES, 'Permission denied')
    assert _failure(denied, response_started=True) == ('FILE_WRITE', NOT_SAVED)
    assert _failure(_raised(denied, context=reset), response_started=True) == ('FILE_WRITE', NOT_SAVED)
    assert _failure(OSError(errno.ENOSPC, 'No space left'), response_started=True) == ('DISK_SPACE', DISK_FULL)
    # The hub re-raises a failed move as a bare OSError; its context says why.
    wrapped = _raised(OSError('could not restore the file'), context=OSError(errno.ENOSPC, 'No space left'))
    assert _failure(wrapped, response_started=True) == ('DISK_SPACE', DISK_FULL)
    # "raise ... from None" hides the earlier error on purpose.
    hidden = ValueError('bad input')
    hidden.__context__ = reset
    hidden.__suppress_context__ = True
    assert _failure(hidden) == (None, 'bad input')


def test_integrity_errors_keep_the_code_the_node_side_cleans_up_on():
    error = hf_model_downloader._ArtifactIntegrityError
    assert _failure(error('Hugging Face download checksum does not match the pinned checksum.')) == (
        'CHECKSUM_MISMATCH',
        'Download failed: the file checksum does not match the expected value. Try again.',
    )
    assert _failure(error('Hugging Face download is larger than the pinned expected size.')) == (
        'CHECKSUM_MISMATCH', 'Download failed: the file is larger than expected. Try again later.',
    )


def test_unknown_failures_keep_the_redacted_raw_error():
    assert hf_model_downloader.download_failure_event(ValueError('bad token=abc123')) == {
        'type': 'error', 'message': 'bad token=[redacted-token]',
    }


# Runs the real module and the pinned huggingface_hub against a loopback server.
# Retry sleeps are skipped; nothing else is replaced.
_RUN_DOWNLOADER = (
    'import time; time.sleep = lambda *_: None; '
    'from summaries import hf_model_downloader; hf_model_downloader.main()'
)


def _run_downloader(tmp_path, endpoint, **extra_env):
    import json
    import os
    import subprocess
    import sys

    destination = tmp_path / 'cache' / 'model.gguf'
    env = {
        key: value for key, value in os.environ.items()
        if not key.upper().startswith('HF_') and key.upper() not in {'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'}
    }
    env.update({
        'HF_ENDPOINT': endpoint,
        'NO_PROXY': '127.0.0.1',
        'PYTHONPATH': str(Path(hf_model_downloader.__file__).resolve().parents[1]),
        **extra_env,
    })
    result = subprocess.run(
        [
            sys.executable, '-c', _RUN_DOWNLOADER,
            '--repo', 'owner/model', '--revision', 'a' * 40, '--filename', 'model.gguf',
            '--destination', str(destination), '--destination-root', str(destination.parent),
            '--expected-sha256', 'a' * 64, '--cache-root', str(tmp_path / 'hf-cache'),
        ],
        capture_output=True, text=True, encoding='utf-8', env=env, timeout=120,
    )
    assert result.returncode == 1, result.stderr
    events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    log_lines = [line for line in result.stderr.splitlines() if line.startswith('ERROR: ')]
    assert len(log_lines) == 1
    return events[-1], log_lines[0]


@pytest.fixture
def loopback_server():
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    servers = []

    def start(respond):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_HEAD(self):
                respond(self)

            def do_GET(self):
                respond(self)

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True).start()
        servers.append(server)
        return server.server_address[1]

    yield start
    for server in servers:
        server.shutdown()
        server.server_close()


def _reply(handler, *, length, body=b'', hub=True):
    handler.send_response(200)
    handler.send_header('Content-Length', str(length))
    if hub:
        handler.send_header('ETag', '"abc"')
        handler.send_header('X-Repo-Commit', 'a' * 40)
    handler.end_headers()
    if handler.command == 'GET':
        handler.wfile.write(body)


def test_real_hub_reports_an_unreachable_host(tmp_path, loopback_server):
    expected = {'type': 'error', 'code': 'CONNECTION_FAILED', 'message': CONNECT_FAILED.format(host='127.0.0.1')}

    # TLS failure: an HTTPS request to a plain HTTP port.
    port = loopback_server(lambda handler: _reply(handler, length=0))
    event, log_line = _run_downloader(tmp_path / 'tls', f'https://127.0.0.1:{port}')
    assert event == expected
    assert 'ConnectError' in log_line and 'SSL' in log_line, 'the log names the real reason'

    # A captive portal answers 200 with its own page.
    port = loopback_server(lambda handler: _reply(handler, length=5, body=b'login', hub=False))
    event, log_line = _run_downloader(tmp_path / 'portal', f'http://127.0.0.1:{port}')
    assert event == expected
    assert 'FileMetadataError' in log_line

    # The server hangs up without answering.
    port = loopback_server(lambda handler: setattr(handler, 'close_connection', True))
    event, _log_line = _run_downloader(tmp_path / 'hangup', f'http://127.0.0.1:{port}')
    assert event == expected

    event, _log_line = _run_downloader(tmp_path / 'offline', f'http://127.0.0.1:{port}', HF_HUB_OFFLINE='1')
    assert event == expected


def test_real_hub_reports_a_transfer_that_breaks_as_interrupted(tmp_path, loopback_server):
    def cut_off(handler):
        _reply(handler, length=200_000, body=b'x' * 1000)
        handler.close_connection = True

    port = loopback_server(cut_off)
    event, log_line = _run_downloader(tmp_path, f'http://127.0.0.1:{port}')
    assert event == {'type': 'error', 'code': 'CONNECTION_INTERRUPTED', 'message': INTERRUPTED}
    assert 'RemoteProtocolError' in log_line
