"""A copy of the int8 Parakeet model as ONNX Runtime optimized it, which loads faster on some computers.

The app runs this in short processes of its own (`src/main/transcription/start-copy-job.js`), decides what is
kept and checks the files. Here is what only the process with the runtime can do: name what the copy depends on,
make it, and measure both ways of starting. Nothing that was heard leaves the process, only a digest of it.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import platform
import re
import shutil
import sys
from pathlib import Path

# Raise this when the way the copy is made or loaded changes.
FORMAT = 1
GRAPHS = ('encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx')
# onnx-asr looks for these beside the graphs. They stay byte for byte the pinned ones.
BESIDE = ('config.json', 'vocab.txt')
EXACT_INT8 = 'session.x64quantprecision'
WINDOW_SECONDS = 18.0
_MATHS_FLAG = re.compile(r'^(?:s?sse|avx|amx|fma|f16c|bmi)')
_LIBRARY = re.compile(r'^(?:lib)?onnxruntime.*\.(?:dll|pyd|so(?:\.[0-9.]+)?)$', re.IGNORECASE)


def _processor() -> list:
    """Name, model and maths features of the processor. Raises when they cannot be read."""
    if sys.platform == 'win32':
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'HARDWARE\DESCRIPTION\System\CentralProcessor\0') as key:
            identity = [winreg.QueryValueEx(key, name)[0]
                        for name in ('VendorIdentifier', 'Identifier', 'ProcessorNameString')]
    else:
        first = Path('/proc/cpuinfo').read_text(encoding='utf-8', errors='replace').split('\n\n', 1)[0]
        facts = {name.strip(): value.strip() for name, _, value in
                 (line.partition(':') for line in first.splitlines())}
        identity = [facts[name] for name in ('vendor_id', 'cpu family', 'model', 'stepping', 'model name')]
        identity.append(sorted(flag for flag in facts['flags'].split() if _MATHS_FLAG.match(flag)))
    # NumPy asks the processor itself, on both systems.
    from numpy._core._multiarray_umath import __cpu_features__ as features
    return [identity, sorted(name for name, has in features.items() if has)]


def _libraries(ort) -> list:
    folder = Path(ort.__file__).resolve().parent / 'capi'
    found = []
    for path in sorted(folder.iterdir()):
        if _LIBRARY.match(path.name):
            with path.open('rb') as source:
                found.append([path.name, hashlib.file_digest(source, 'sha256').hexdigest()])
    if not found:
        raise RuntimeError('The ONNX Runtime library was not found.')
    return found


def machine_key(ort, options) -> str:
    """A digest of all that the optimized graph depends on besides the model files.

    `options` are those that the pinned files are opened with. Their number of threads is left out: it does not
    change the graph. Raises when anything cannot be read, and then there is no copy.
    """
    facts = {
        'format': FORMAT,
        'runtime': [ort.__version__, ort.get_build_info(), _libraries(ort)],
        'system': [sys.platform, platform.machine()],
        'processor': _processor(),
        'options': [str(options.graph_optimization_level), str(options.execution_mode),
                    bool(options.enable_cpu_mem_arena), bool(options.enable_mem_pattern),
                    int(options.inter_op_num_threads), _entry(options, EXACT_INT8)],
    }
    return hashlib.sha256(json.dumps(facts, sort_keys=True).encode('utf-8')).hexdigest()


def _entry(options, key: str) -> str:
    try:
        return options.get_session_config_entry(key)
    except RuntimeError:  # not set
        return ''


def options_for_copy(ort, options):
    """Turn the options of the pinned files into those of the copy, which is opened exactly as it was saved."""
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    return options


def make_copy(ort, build_options, model_dir: str, copy_dir: str) -> None:
    """Save both graphs as ONNX Runtime optimizes them when it opens the pinned files, one after the other."""
    source, target = Path(model_dir), Path(copy_dir)
    for name in GRAPHS:
        options = build_options()
        options.optimized_model_filepath = str(target / name)
        options.log_severity_level = 3  # it warns that the file fits only this computer, which is what we want
        ort.InferenceSession(str(source / name), sess_options=options, providers=['CPUExecutionProvider'])
    for name in BESIDE:
        shutil.copyfile(source / name, target / name)


def _read_through(folder: str) -> None:
    """Read the graphs once, so that what the system keeps of files in memory favours neither way."""
    for name in GRAPHS:
        with (Path(folder) / name).open('rb') as source:
            while source.read(1 << 22):
                pass


def _digest_of_speech(adapter, windows: list) -> tuple[int, str]:
    """Number of tokens, and a digest of every token with its exact time and probability."""
    from .parakeet_segments import SAMPLE_RATE

    heard = [[float(segment.start), float(segment.end), list(segment.tokens or []),
              [float(value) for value in segment.timestamps or []], [float(value) for value in segment.logprobs or []]]
             for audio in windows for segment in adapter.model.recognize(audio, sample_rate=SAMPLE_RATE)]
    return sum(len(segment[2]) for segment in heard), hashlib.sha256(json.dumps(heard).encode('utf-8')).hexdigest()


def _read_windows(file: str, starts: list[float], ffmpeg: str) -> list:
    import numpy as np

    from .parakeet_transcriber import ParakeetTranscriber

    reader = ParakeetTranscriber(model_dir='', adapter_id='', ffmpeg=ffmpeg)
    return [np.frombuffer(reader._decode_window_ffmpeg(file, start, start + WINDOW_SECONDS), dtype='<i2')
            .astype(np.float32) / 32768 for start in starts]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--action', required=True, choices=['key', 'make', 'measure'])
    parser.add_argument('--model-dir', required=True)
    parser.add_argument('--vad-dir', default='')
    parser.add_argument('--copy-dir', default='')
    parser.add_argument('--copy-key', default='')
    parser.add_argument('--file', default='')
    parser.add_argument('--start', type=float, action='append', default=[])
    parser.add_argument('--ffmpeg', default='ffmpeg')
    args = parser.parse_args(argv)

    import onnxruntime as ort

    from .parakeet_onnx import CpuParakeet, cpu_model_options

    if args.action == 'measure':
        try:
            windows = _read_windows(args.file, args.start, args.ffmpeg) if args.file else []
        except Exception as error:  # says nothing about the copy
            answer = {'ok': False, 'reason': 'audio', 'detail': type(error).__name__}
        else:
            _read_through(args.copy_dir or args.model_dir)
            adapter = CpuParakeet(args.model_dir, args.vad_dir, start_copy_dir=args.copy_dir, start_copy_key=args.copy_key)
            adapter.load_model()
            tokens, digest = _digest_of_speech(adapter, windows)
            answer = {'ok': True, 'startCopy': adapter.start_copy, 'seconds': adapter.load_seconds,
                      'tokens': tokens, 'digest': digest}
    else:
        key = machine_key(ort, cpu_model_options(ort))
        if args.action == 'make':
            make_copy(ort, lambda: cpu_model_options(ort), args.model_dir, args.copy_dir)
        answer = {'ok': True, 'key': key}
    sys.stdout.write(json.dumps(answer) + '\n')
    return 0
