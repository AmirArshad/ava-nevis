#!/usr/bin/env python3
"""Compare CPU Silero VAD across ONNX Runtime versions; no network access.

Uses the Parakeet v3 Silero VAD the app pins (istupakov/silero-vad-onnx
@ b3e3ee3c, silero_vad.onnx). Fetch it once, check its SHA-256, then run:
  python scripts/qualify-onnx-vad.py --vad-model <silero_vad.onnx> \
      --baseline-site-packages <baseline>
Install ONNX Runtime 1.31.1 with --no-deps --target <baseline>; the active
interpreter must contain the candidate ONNX Runtime 1.32.0 and numpy. Workers
use separate native processes. (Until v0.5.0 H-3 this measured faster-whisper's
bundled VAD; that package no longer ships.)
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import wave

# Set before optional native imports, including when invoked outside Electron.
os.environ['ORT_DISABLE_TELEMETRY'] = '1'
ROOT = Path(__file__).resolve().parents[1]
# Pinned in build/shared/transcription-engine-catalog.js (VAD_FILES).
VAD_SHA256 = '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3'
VAD_SIZE = 2327524
SAMPLE_RATE = 16000
HOP, CONTEXT = 512, 64


def verified_vad_model(path):
    data = Path(path).read_bytes()
    if len(data) != VAD_SIZE or hashlib.sha256(data).hexdigest() != VAD_SHA256:
        raise SystemExit(f'{path} is not the pinned Parakeet Silero VAD')
    return str(Path(path).resolve())


def read_fixture(np):
    with wave.open(str(ROOT / 'tests/fixtures/speakrs-two-speaker-16k.wav'), 'rb') as handle:
        assert handle.getframerate() == SAMPLE_RATE and handle.getsampwidth() == 2
        frames = np.frombuffer(handle.readframes(handle.getnframes()), dtype='<i2')
        channels = handle.getnchannels()
    return (frames.reshape(-1, channels).mean(axis=1) / 32768.0).astype(np.float32)


def vad_probabilities(np, session, samples):
    # Same framing as onnx_asr's SileroVad: 512-sample hops with 64 samples of context.
    state = np.zeros((2, 1, 128), dtype=np.float32)
    sr = np.array([SAMPLE_RATE], dtype=np.int64)
    padded = np.pad(samples, (CONTEXT, (-len(samples)) % HOP))
    probabilities = []
    for start in range(0, len(padded) - CONTEXT, HOP):
        frame = padded[start:start + CONTEXT + HOP][None, :]
        output, state = session.run(['output', 'stateN'], {'input': frame, 'state': state, 'sr': sr})
        probabilities.append(float(output[0, 0]))
    return probabilities


def speech_segments(probabilities, threshold=0.5, neg_threshold=0.35):
    segments, speaking, start = [], False, 0
    for index, probability in enumerate([*probabilities, 0.0]):
        if not speaking and probability >= threshold:
            speaking, start = True, index * HOP
        elif speaking and probability < neg_threshold:
            speaking = False
            segments.append([start, index * HOP])
    return segments


def worker(site_packages, vad_model, windows_telemetry_guard=False, windows_telemetry_control=False):
    if windows_telemetry_control and not (
        sys.platform == 'win32'
        and os.environ.get('GITHUB_ACTIONS') == 'true'
        and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
        and os.environ.get('RUNNER_TEMP')
    ):
        raise RuntimeError('Windows ETW control requires a disposable GitHub Actions runner')
    # Exercise the app's opt-out instead of ORT's automatic CI suppression.
    for key in ('CI', 'TF_BUILD', 'GITHUB_ACTIONS', 'GITLAB_CI', 'CIRCLECI',
                'TRAVIS', 'JENKINS_URL', 'CODEBUILD_BUILD_ID', 'BUILDKITE',
                'TEAMCITY_VERSION', 'APPVEYOR', 'BITBUCKET_BUILD_NUMBER',
                'SYSTEM_TEAMFOUNDATIONCOLLECTIONURI', 'ORT_RUNNING_UNIT_TESTS'):
        os.environ[key] = '0'
    if windows_telemetry_control:
        os.environ.pop('ORT_DISABLE_TELEMETRY', None)
        os.environ.pop('ORT_RUNNING_UNIT_TESTS', None)
    if windows_telemetry_guard:
        assert sys.platform == 'win32', 'Windows telemetry qualification requires Windows'
        # Exercise the actual standalone application boundary after hostile
        # environment values, rather than duplicating its guard in this probe.
        sys.path.insert(0, str(ROOT / 'backend'))
        import transcription  # noqa: F401
        assert os.environ['ORT_RUNNING_UNIT_TESTS'] == '1'
    if site_packages:
        sys.path.insert(0, str(Path(site_packages).resolve()))
    import numpy as np
    import onnxruntime as ort

    audio = read_fixture(np)
    session = ort.InferenceSession(verified_vad_model(vad_model), providers=['CPUExecutionProvider'])
    assert session.get_providers() == ['CPUExecutionProvider']
    cases = {}
    for name, samples in [('speech', audio), ('silence', np.zeros(SAMPLE_RATE, dtype=np.float32))]:
        probabilities = vad_probabilities(np, session, samples)
        assert np.isfinite(probabilities).all()
        segments = speech_segments(probabilities)
        if name == 'speech':
            assert segments, 'Fixture speech must be detected'
        else:
            assert segments == [], 'Silence must remain empty'
        cases[name] = {'probabilities': probabilities, 'segments': segments}
    return {'version': ort.__version__, 'pid': os.getpid(),
            'telemetry_opt_out': os.environ.get('ORT_DISABLE_TELEMETRY'),
            'fixture_sha256': hashlib.sha256(audio.tobytes()).hexdigest(), 'cases': cases}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--vad-model', required=True,
                        help='Pinned Parakeet silero_vad.onnx (SHA-256 checked)')
    parser.add_argument('--baseline-site-packages')
    parser.add_argument('--candidate-site-packages')
    parser.add_argument('--baseline-version', default='1.31.1')
    parser.add_argument('--candidate-version', default='1.32.0')
    parser.add_argument('--check-network', action='store_true',
                        help='Require Linux strace and reject native network syscalls')
    windows_telemetry = parser.add_mutually_exclusive_group()
    windows_telemetry.add_argument('--windows-telemetry-guard', action='store_true',
                                   help='Exercise the pinned Windows pre-import ETW suppression')
    windows_telemetry.add_argument('--windows-telemetry-control', action='store_true',
                                   help='Disable both opt-outs in the hosted ETW control worker')
    parser.add_argument('--worker', action='store_true')
    parser.add_argument('--site-packages')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if args.windows_telemetry_control and not args.worker:
        parser.error('--windows-telemetry-control requires --worker')
    if args.worker:
        result = worker(args.site_packages, args.vad_model, args.windows_telemetry_guard, args.windows_telemetry_control)
        if args.output:
            args.output.write_text(json.dumps(result), encoding='utf-8')
        else:
            print(json.dumps(result))
        return
    if not args.baseline_site_packages:
        parser.error('--baseline-site-packages is required for comparison')
    if args.check_network and (not sys.platform.startswith('linux') or not shutil.which('strace')):
        parser.error('--check-network requires Linux with strace installed')
    import numpy as np

    results = []
    with tempfile.TemporaryDirectory(prefix='avanevis-vad-') as temp:
        for index, packages in enumerate([args.baseline_site_packages, args.candidate_site_packages]):
            output = Path(temp) / f'{index}.json'
            command = [sys.executable, str(Path(__file__).resolve()), '--worker', '--vad-model', args.vad_model,
                       '--output', str(output)]
            if packages:
                command += ['--site-packages', packages]
            if args.windows_telemetry_guard:
                command += ['--windows-telemetry-guard']
            trace = Path(temp) / f'{index}.network'
            if args.check_network:
                command = ['strace', '-f', '-e', 'trace=network', '-o', str(trace), *command]
            subprocess.run(command, check=True, timeout=120, env=dict(os.environ, ORT_DISABLE_TELEMETRY='1'))
            if args.check_network:
                trace_text = trace.read_text(encoding='utf-8')
                assert not any(marker in trace_text for marker in
                               ('AF_INET', 'AF_INET6', 'connect(', 'sendto(', 'sendmsg(')), trace_text
            results.append(json.loads(output.read_text(encoding='utf-8')))
    baseline, candidate = results
    assert baseline['version'] == args.baseline_version, baseline['version']
    assert candidate['version'] == args.candidate_version, candidate['version']
    assert baseline['fixture_sha256'] == candidate['fixture_sha256']
    for name in baseline['cases']:
        before, after = baseline['cases'][name], candidate['cases'][name]
        np.testing.assert_allclose(after['probabilities'], before['probabilities'], rtol=1e-5, atol=1e-6)
        assert after['segments'] == before['segments'], f'{name}: speech boundaries changed'
    print(json.dumps({'baseline': baseline['version'], 'candidate': candidate['version'],
                      'telemetry_opt_out': candidate['telemetry_opt_out'],
                      'speech_segments': len(candidate['cases']['speech']['segments']),
                      'network_checked': args.check_network,
                      'probabilities_match': True, 'boundaries_match': True, 'silence_empty': True}))


if __name__ == '__main__':
    main()
