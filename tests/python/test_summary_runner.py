import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from backend.summaries.summary_pipeline import SummaryValidationError
from backend.summaries.summary_runner import (
    generate_summary_from_segments,
    hash_transcript_text,
    load_summary_segments,
    read_transcript_text,
    resolve_chunk_token_budget,
    save_summary_outputs,
    sidecar_paths,
    validate_summary_runtime,
)


def test_hash_transcript_text_is_stable_and_prefixed():
    digest = hash_transcript_text('hello')

    assert digest.startswith('sha256:')
    assert digest == hash_transcript_text('hello')
    assert digest != hash_transcript_text('hello!')


def test_json_repair_bounds_invalid_output_in_utf8_bytes():
    from backend.summaries.summary_runner import build_json_repair_prompt

    for raw in ['x' * 13000, '错' * 12000, '🙂' * 12000]:
        prompt = build_json_repair_prompt(raw, 'zh', 'Complete grounded source 讨论项目')
        quoted, reminder = prompt.split('Invalid model output (quoted data):\n\n', 1)[1].rsplit('\n\n', 1)
        assert reminder == 'End of the source. Write the summary in Chinese (zh).'
        assert len(quoted.encode('utf-8')) <= 12000
        assert quoted == raw[:len(quoted)]
        assert '\ufffd' not in quoted
        assert 'Complete grounded source 讨论项目' in prompt
    assert len(quoted) > 0


def test_load_summary_segments_prefers_speaker_sidecar(tmp_path):
    transcript_path = tmp_path / 'meeting.md'
    speakers_path = tmp_path / 'meeting.speakers.json'
    transcript_path.write_text('**[00:01 - 00:02]**\nPlain transcript', encoding='utf-8')
    speakers_path.write_text(json.dumps({'sourceTranscriptHash': hash_transcript_text(transcript_path.read_text()), 'segments': [{'start': 1, 'end': 2, 'speaker': 'Speaker 1', 'text': 'Labeled'}]}), encoding='utf-8')

    segments = load_summary_segments(str(transcript_path), str(speakers_path))

    assert segments == [{'start': 1, 'end': 2, 'speaker': 'Speaker 1', 'text': 'Labeled'}]


@pytest.mark.parametrize('damaged', [None, b'', b'{"segments": [{"start"', b'{"segments": "\xe9"}', b'[]', b'folder'])
def test_a_missing_or_damaged_speaker_file_leaves_the_transcript(tmp_path, damaged):
    transcript_path = tmp_path / 'meeting.md'
    transcript_path.write_text('**[00:01 - 00:02]** **Speaker 1:**\nPlain transcript', encoding='utf-8')
    speakers_path = tmp_path / 'meeting.speakers.json'
    if damaged == b'folder':
        speakers_path.mkdir()
    elif damaged is not None:
        speakers_path.write_bytes(damaged)

    segments = load_summary_segments(str(transcript_path), str(speakers_path), {'Speaker 1': 'Mina'})

    assert [segment['text'] for segment in segments] == ['Plain transcript']
    assert segments == load_summary_segments(str(transcript_path), None, {'Speaker 1': 'Mina'})


@pytest.mark.parametrize('broken', [None, {'start': 1, 'speaker': ['Speaker 1'], 'text': 'x'}, {'start': 1, 'speaker': 'Speaker 1'}])
def test_a_speaker_file_with_one_broken_part_is_not_used_at_all(tmp_path, broken):
    transcript_path = tmp_path / 'meeting.md'
    transcript_path.write_text('**[00:01 - 00:02]** **Speaker 1:**\nPlain transcript', encoding='utf-8')
    speakers_path = tmp_path / 'meeting.speakers.json'
    whole = {'start': 1, 'end': 2, 'speaker': 'Speaker 1', 'text': 'Labeled'}
    speakers_path.write_text(json.dumps(
        {'sourceTranscriptHash': hash_transcript_text(transcript_path.read_text()), 'segments': [whole, broken]}))

    assert [segment['text'] for segment in load_summary_segments(str(transcript_path), str(speakers_path))] == ['Plain transcript']


def test_read_transcript_text_replaces_invalid_utf8_bytes(tmp_path):
    transcript_path = tmp_path / 'meeting.md'
    transcript_path.write_bytes(b'# Meeting\n\nValid text \xe2 invalid tail')

    assert read_transcript_text(str(transcript_path)) == '# Meeting\n\nValid text \ufffd invalid tail'


def test_load_summary_segments_tolerates_invalid_utf8_bytes(tmp_path):
    transcript_path = tmp_path / 'meeting.md'
    transcript_path.write_bytes(b'**[00:01 - 00:02]**\nValid text \xe2 invalid tail')

    segments = load_summary_segments(str(transcript_path))

    assert segments[0]['text'] == 'Valid text \ufffd invalid tail'


def test_transcript_without_speech_is_refused_before_the_model(tmp_path, monkeypatch):
    import backend.summaries.summary_runner as runner

    transcript = tmp_path / 'meeting.md'
    transcript.write_text(
        '# Audio Transcript\n\n**File:** meeting.opus\n**Date:** 2026-11-25 10:00:00\n**Duration:** 0:00:42\n'
        '**Language:** Auto\n**Transcribed with:** Parakeet v3\n\n---\n\n## Transcript\n\nNo speech transcribed.\n',
        encoding='utf-8',
    )
    monkeypatch.setattr(runner, 'resolve_llama_runtime', lambda **_kwargs: pytest.fail('must not look for a runtime'))
    with pytest.raises(SummaryValidationError, match='^No speech was found in this recording'):
        runner.generate_summary(
            meeting_id='m1', transcript_path=str(transcript), runtime_dir='unused', model_path='unused',
            run_prompt=lambda *_args: pytest.fail('must not run the model'),
        )
    assert list(tmp_path.iterdir()) == [transcript]


def test_sidecar_paths_use_transcript_stem():
    paths = sidecar_paths('meeting_20260107_104555.md')

    assert paths == {
        'jsonPath': 'meeting_20260107_104555.summary.json',
        'markdownPath': 'meeting_20260107_104555.summary.md',
    }


def test_generate_summary_from_segments_runs_chunk_and_merge_prompts():
    calls = []

    def run_prompt(_runtime, prompt_path, max_tokens):
        calls.append((prompt_path, max_tokens))
        if 'final-merge' in prompt_path:
            return json.dumps({'summary': 'Final summary', 'topics': [{'title': 'Launch'}]})
        return json.dumps({'summary': 'Chunk summary', 'topics': [{'title': 'Launch'}]})

    summary, _check = generate_summary_from_segments(
        meeting_id='20260107_104555',
        segments=[
            {'start': 0, 'end': 60, 'speaker': 'Speaker 1', 'text': 'Launch approved. ' * 2000},
            {'start': 60, 'end': 120, 'speaker': 'Speaker 2', 'text': 'Rollout planning. ' * 2000},
        ],
        runtime={'runtime': 'llama.cpp', 'contextTokens': 7600},
        profile='concise',
        run_prompt=run_prompt,
    )

    assert summary['summary'] == 'Final summary'
    assert len(calls) == 3
    assert calls[0][1] == 900


def test_generate_summary_from_segments_skips_merge_for_single_chunk():
    calls = []

    def run_prompt(_runtime, prompt_path, max_tokens):
        calls.append((prompt_path, max_tokens))
        return json.dumps({'summary': 'Single chunk summary', 'topics': [{'title': 'Launch'}]})

    summary, _check = generate_summary_from_segments(
        meeting_id='20260107_104555',
        segments=[{'start': 0, 'end': 1, 'speaker': 'Speaker 1', 'text': 'Launch approved'}],
        runtime={'runtime': 'llama.cpp'},
        profile='balanced',
        run_prompt=run_prompt,
    )

    assert summary['summary'] == 'Single chunk summary'
    assert len(calls) == 1
    assert 'final-merge' not in calls[0][0]


def _summary_with_timestamps(text):
    return json.dumps({
        'summary': text,
        'topics': [{'title': 'Launch', 'timestamps': ['00:00', '00:30']}],
        'decisions': [{'decision': 'Ship it', 'timestamp': '02:15'}],
    })


def test_untimed_transcript_never_saves_model_invented_timestamps():
    prompts = []

    def run_prompt(_runtime, prompt_path, _max_tokens):
        prompts.append(Path(prompt_path).read_text(encoding='utf-8'))
        return _summary_with_timestamps('Final' if 'final-merge' in prompt_path else 'Chunk')

    for repeat, calls in ((1, 1), (2000, 3)):
        prompts.clear()
        summary, _check = generate_summary_from_segments(
            meeting_id='20260107_104555',
            segments=[
                {'speaker': 'Speaker 1', 'text': 'Launch approved. ' * repeat},
                {'speaker': 'Speaker 2', 'text': 'Rollout planning. ' * repeat},
            ],
            runtime={'runtime': 'llama.cpp', 'contextTokens': 7600},
            profile='concise',
            tag='meeting',
            run_prompt=run_prompt,
        )

        assert len(prompts) == calls
        assert summary['topics'][0]['title'] == 'Launch'
        assert summary['topics'][0]['timestamps'] == []
        assert summary['decisions'][0]['decision'] == 'Ship it'
        assert summary['decisions'][0]['timestamp'] is None
    # The merge prompt must not carry the chunks' invented times either.
    assert '02:15' not in prompts[-1]


def test_timed_transcript_keeps_summary_timestamps():
    summary, _check = generate_summary_from_segments(
        meeting_id='20260107_104555',
        segments=[
            {'start': 0, 'end': 140, 'speaker': 'Speaker 1', 'text': 'Launch approved'},
            {'speaker': 'Speaker 2', 'text': 'Untimed aside'},
        ],
        runtime={'runtime': 'llama.cpp'},
        profile='balanced',
        tag='meeting',
        run_prompt=lambda *_args: _summary_with_timestamps('Summary'),
    )

    assert summary['topics'][0]['timestamps'] == ['00:00', '00:30']
    assert summary['decisions'][0]['timestamp'] == '02:15'


def test_resolve_chunk_token_budget_uses_available_context_without_shrinking_profile():
    assert resolve_chunk_token_budget({'contextTokens': 32768}, {'chunk_tokens': 16000, 'max_output_tokens': 1600}) == 25168
    assert resolve_chunk_token_budget({'contextTokens': 8192}, {'chunk_tokens': 16000, 'max_output_tokens': 1600}) == 16000
    assert resolve_chunk_token_budget({'contextTokens': 7600}, {'chunk_tokens': 16000, 'max_output_tokens': 1600}) == 16000


def test_generate_summary_from_segments_retries_malformed_json_once():
    calls = []

    def run_prompt(_runtime, prompt_path, _max_tokens):
        calls.append(prompt_path)
        if 'repair' in prompt_path:
            return json.dumps({'summary': 'Repaired summary', 'topics': []})
        if 'final-merge' in prompt_path:
            return json.dumps({'summary': 'Final summary', 'topics': []})
        return 'not json'

    summary, _check = generate_summary_from_segments(
        meeting_id='20260107_104555',
        segments=[
            {'start': 0, 'end': 60, 'text': 'Discussed launch. ' * 2000},
            {'start': 60, 'end': 120, 'text': 'Discussed follow-up. ' * 2000},
        ],
        runtime={'runtime': 'llama.cpp'},
        profile='concise',
        run_prompt=run_prompt,
    )

    assert summary['summary'] == 'Final summary'
    assert any('repair' in call for call in calls)


def test_generate_summary_from_segments_regenerates_ungrounded_denial():
    calls = []
    responses = iter([
        json.dumps({
            'summary': 'No meeting content was provided; only system status and exit commands were observed.',
            'topics': [],
        }),
        json.dumps({
            'summary': 'Speakers tested audio and discussed a league win.',
            'topics': [{'title': 'Audio test'}],
        }),
    ])

    def run_prompt(_runtime, prompt_path, _max_tokens):
        calls.append(prompt_path)
        return next(responses)

    summary, _check = generate_summary_from_segments(
        meeting_id='20260710_165125',
        segments=[{
            'start': 3,
            'end': 10,
            'speaker': 'Speaker 1',
            'text': 'Hello, hello, this is another test of the speakers.',
        }],
        runtime={'runtime': 'llama.cpp'},
        profile='balanced',
        run_prompt=run_prompt,
    )

    assert summary['summary'] == 'Speakers tested audio and discussed a league win.'
    assert len(calls) == 2
    assert calls[0] == calls[1]
    assert all('repair' not in call for call in calls)


def test_generate_summary_from_segments_raises_after_second_ungrounded_denial():
    calls = []

    def run_prompt(_runtime, prompt_path, _max_tokens):
        calls.append(prompt_path)
        return json.dumps({
            'summary': 'No meeting content was provided; only system status and exit commands were observed.',
            'topics': [],
        })

    with pytest.raises(SummaryValidationError, match='denied transcript content'):
        generate_summary_from_segments(
            meeting_id='20260710_165125',
            segments=[{
                'start': 3,
                'end': 10,
                'speaker': 'Speaker 1',
                'text': 'Hello, hello, this is another test of the speakers.',
            }],
            runtime={'runtime': 'llama.cpp'},
            profile='balanced',
            run_prompt=run_prompt,
        )

    assert len(calls) == 2
    assert calls[0] == calls[1]


def test_save_summary_outputs_writes_json_and_markdown(tmp_path):
    json_path = tmp_path / 'meeting.summary.json'
    markdown_path = tmp_path / 'meeting.summary.md'
    save_summary_outputs(
        summary={'summary': 'Saved summary', 'topics': []},
        metadata={'profile': 'balanced', 'model': 'Qwen3.5-9B'},
        json_path=str(json_path),
        markdown_path=str(markdown_path),
    )

    payload = json.loads(json_path.read_text(encoding='utf-8'))
    assert payload['summary']['summary'] == 'Saved summary'
    assert payload['metadata']['profile'] == 'balanced'
    assert '# Summary' in markdown_path.read_text(encoding='utf-8')


def test_summary_files_are_on_disk_before_they_get_their_names(monkeypatch, tmp_path):
    """The old summary is removed next, so a power cut must not find the new one empty."""
    targets = [tmp_path / 'meeting.summary.json', tmp_path / 'meeting.summary.md']
    for target in targets:
        target.write_text('old', encoding='utf-8')
    steps = []
    real_fsync, real_replace = os.fsync, os.replace

    def fsync(descriptor):
        steps.append(('flushed', os.fstat(descriptor).st_ino, os.fstat(descriptor).st_size > 0))
        real_fsync(descriptor)

    def replace(source, target, *args, **kwargs):
        steps.append(('renamed', os.stat(source).st_ino, Path(target).name))
        assert Path(source).parent == tmp_path and Path(source).name.endswith('.tmp')
        real_replace(source, target, *args, **kwargs)

    monkeypatch.setattr(os, 'fsync', fsync)
    monkeypatch.setattr(os, 'replace', replace)
    save_summary_outputs(
        summary={'summary': 'Saved summary', 'topics': []},
        metadata={'profile': 'balanced', 'model': 'Qwen3.5-9B'},
        json_path=str(targets[0]),
        markdown_path=str(targets[1]),
    )

    files = [target.stat().st_ino for target in targets]
    assert steps == [('flushed', files[0], True), ('renamed', files[0], targets[0].name),
                     ('flushed', files[1], True), ('renamed', files[1], targets[1].name)]
    assert sorted(tmp_path.iterdir()) == targets


def test_validate_summary_runtime_smoke_tests_resolved_runtime(monkeypatch, tmp_path):
    runtime_dir = tmp_path / 'runtime'
    runtime_dir.mkdir()
    executable = runtime_dir / 'llama-cli.exe'
    executable.write_text('bin', encoding='utf-8')
    model_path = tmp_path / 'model.gguf'
    model_path.write_text('model', encoding='utf-8')
    calls = []

    monkeypatch.setattr('backend.summaries.summary_runner.smoke_test_llama_runtime', lambda runtime: calls.append(runtime))

    result = validate_summary_runtime(
        runtime_dir=str(runtime_dir),
        model_path=str(model_path),
        platform='win32',
        arch='x64',
    )

    assert result['status'] == 'ready'
    assert result['acceleration'] == 'cuda'
    assert result['executable'] == str(executable)
    assert calls[0]['modelPath'] == str(model_path)


def test_summary_runner_module_execution_has_no_preimport_warning(tmp_path):
    runtime_dir = tmp_path / 'runtime'
    runtime_dir.mkdir()
    model_path = tmp_path / 'model.gguf'
    model_path.write_text('model', encoding='utf-8')

    result = subprocess.run(
        [
            sys.executable,
            '-m',
            'summaries.summary_runner',
            '--validate-runtime',
            '--runtime-dir',
            str(runtime_dir),
            '--model-path',
            str(model_path),
            '--platform',
            'win32',
            '--arch',
            'x64',
        ],
        capture_output=True,
        text=True,
        check=False,
        env={
            **os.environ,
            'PYTHONPATH': str(Path(__file__).resolve().parents[2] / 'backend'),
        },
    )

    assert 'RuntimeWarning' not in result.stderr


def test_summary_runner_help_exits_successfully():
    result = subprocess.run(
        [sys.executable, '-m', 'summaries.summary_runner', '--help'],
        capture_output=True,
        text=True,
        check=False,
        env={
            **os.environ,
            'PYTHONPATH': str(Path(__file__).resolve().parents[2] / 'backend'),
        },
    )

    assert result.returncode == 0, result.stderr
    assert 'Generate a local AvaNevis meeting summary' in result.stdout


@pytest.mark.parametrize('binding', [None, hash_transcript_text('Superseded facts')])
def test_summary_ignores_unbound_or_superseded_speaker_text(tmp_path, binding):
    transcript = tmp_path / 'new.md'
    transcript.write_text('**[00:01 - 00:02]**\nCurrent facts', encoding='utf-8')
    speakers = tmp_path / 'old.speakers.json'
    speakers.write_text(json.dumps({'sourceTranscriptHash': binding, 'segments': [
        {'start': 1, 'end': 2, 'speaker': 'Speaker 1', 'text': 'Superseded facts'},
    ]}))
    segments = load_summary_segments(str(transcript), str(speakers))
    assert 'Current facts' in str(segments)
    assert 'Superseded facts' not in str(segments)


def test_summary_runner_persists_tag_template_metadata_and_defaults_untagged_to_other(tmp_path, monkeypatch):
    from backend.summaries.summary_runner import build_json_repair_prompt, generate_summary
    from backend.summaries.templates import TEMPLATE_VERSION

    # 1. Tagged segment generation uses matching template schema & validates fields
    seen_prompts = []

    def run_tagged(_runtime, prompt_path, _max_tokens):
        text = Path(prompt_path).read_text(encoding='utf-8')
        seen_prompts.append(text)
        return json.dumps({
            'summary': 'Product brainstorm session.',
            'problem_or_goal': [{'goal': 'Improve onboarding', 'timestamp': '00:05'}],
            'ideas_explored': [{'idea': 'Guided checklist', 'notes': 'Reduces drop-off', 'timestamp': '00:12'}],
        })

    res_tagged, _check = generate_summary_from_segments(
        meeting_id='m_tag_1',
        segments=[{'start': 0, 'end': 10, 'speaker': 'Speaker 1', 'text': 'Let us brainstorm onboarding ideas.'}],
        runtime={'modelName': 'Qwen-Test'},
        profile='balanced',
        tag='brainstorm',
        run_prompt=run_tagged,
    )
    assert 'ideas_explored' in seen_prompts[0]
    assert res_tagged['summary'] == 'Product brainstorm session.'
    assert res_tagged['problem_or_goal'][0]['goal'] == 'Improve onboarding'
    assert res_tagged['ideas_explored'][0]['idea'] == 'Guided checklist'

    # 2. Untagged new generation resolves template schema to 'other'
    def run_untagged(_runtime, prompt_path, _max_tokens):
        text = Path(prompt_path).read_text(encoding='utf-8')
        assert '"outcomes_and_takeaways"' in text
        return json.dumps({'summary': 'General recording overview.', 'key_points': []})

    res_untagged, _check = generate_summary_from_segments(
        meeting_id='m_untagged_1',
        segments=[{'start': 0, 'end': 8, 'speaker': 'Speaker 1', 'text': 'General note taking.'}],
        runtime={'modelName': 'Qwen-Test'},
        profile='balanced',
        tag=None,
        run_prompt=run_untagged,
    )
    assert res_untagged['summary'] == 'General recording overview.'
    assert res_untagged['key_points'] == []

    # 3. build_json_repair_prompt preserves --tag schema
    repair_prompt = build_json_repair_prompt('{bad json', 'en', 'Musical rehearsal notes.', tag='music')
    assert 'mix_and_arrangement' in repair_prompt
    assert 'lyrics_and_themes' in repair_prompt

    # 4. generate_summary untagged metadata defaults template='other' & tag=None
    untagged_md = tmp_path / 'untagged.md'
    untagged_md.write_text(
        '**[00:01 - 00:08]** **Speaker 1:**\nGeneral recording discussion covering architecture and release timeline milestones.\n',
        encoding='utf-8',
    )
    untagged_hash = hash_transcript_text(untagged_md.read_text(encoding='utf-8'))
    untagged_json = tmp_path / 'untagged.summary.json'
    untagged_out_md = tmp_path / 'untagged.summary.md'

    import backend.summaries.summary_runner as sr

    monkeypatch.setattr(sr, 'resolve_llama_runtime', lambda *_a, **_kw: {'modelName': 'MockModel', 'runtime': 'llama.cpp'})
    monkeypatch.setattr(
        sr,
        'run_llama_prompt',
        lambda _runtime, prompt_path, *_args, **_kwargs: (
            json.dumps({'language': 'en', 'certain': True, 'share': 1})
            if 'language.prompt' in str(prompt_path)
            else json.dumps({'summary': 'General recording overview covering architecture and release timeline milestones.', 'key_points': []})
        ),
    )

    gen_untagged = generate_summary(
        meeting_id='m_untagged_2',
        transcript_path=str(untagged_md),
        runtime_dir=str(tmp_path),
        model_path=str(tmp_path / 'model.gguf'),
        output_json=str(untagged_json),
        output_markdown=str(untagged_out_md),
        language='en',
        source_transcript_hash=untagged_hash,
        model_id='qwen-test',
        tag=None,
    )
    assert gen_untagged['metadata']['tag'] is None
    assert '**Tag:**' not in untagged_out_md.read_text(encoding='utf-8')
    assert gen_untagged['metadata']['template'] == 'other'
    assert gen_untagged['metadata']['templateVersion'] == TEMPLATE_VERSION

    # 5. --tag CLI end-to-end persistence to JSON and Markdown files
    transcript = tmp_path / 'clip.md'
    transcript.write_text(
        '**[00:01 - 00:09]** **Speaker 1:**\nAppointment follow-up scheduled for Tuesday morning with updated lab results.\n',
        encoding='utf-8',
    )
    tx_hash = hash_transcript_text(transcript.read_text(encoding='utf-8'))
    out_json = tmp_path / 'clip.summary.json'
    out_md = tmp_path / 'clip.summary.md'

    monkeypatch.setattr(
        sr,
        'run_llama_prompt',
        lambda _runtime, prompt_path, *_args, **_kwargs: (
            json.dumps({'language': 'en', 'certain': True, 'share': 1})
            if 'language.prompt' in str(prompt_path)
            else json.dumps({
                'summary': 'Routine follow-up appointment scheduled for Tuesday morning with updated lab results.',
                'key_findings': [{'finding': 'Metrics look stable across recent checkups', 'timestamp': '00:05'}],
            })
        ),
    )
    monkeypatch.setattr(
        sys,
        'argv',
        [
            'summary_runner.py',
            '--transcript', str(transcript),
            '--output-json', str(out_json),
            '--output-markdown', str(out_md),
            '--runtime-dir', str(tmp_path),
            '--model-path', str(tmp_path / 'model.gguf'),
            '--language', 'en',
            '--source-transcript-hash', tx_hash,
            '--model-id', 'qwen3.5-9b-q4-k-m',
            '--tag', 'appointment',
        ],
    )
    sr.main()
    saved = json.loads(out_json.read_text(encoding='utf-8'))
    assert saved['metadata']['tag'] == 'appointment'
    assert saved['metadata']['template'] == 'appointment'
    assert saved['metadata']['templateVersion'] == TEMPLATE_VERSION
    md_text = out_md.read_text(encoding='utf-8')
    assert '## Key Findings' in md_text
    assert '**Tag:** Appointment' in md_text


def test_plain_and_mixed_transcripts_chunk_without_losing_text(tmp_path):
    from backend.summaries.summary_pipeline import chunk_transcript, estimate_token_count

    transcript = tmp_path / "meeting.md"
    sentences = ["Approved calibration today.", "The group agreed to test it tomorrow."]
    oversized_word = "驗證" * 45
    transcript.write_text(
        "# Audio Transcript\n\n" + "\n\n".join([" ".join(sentences * 8), oversized_word]),
        encoding="utf-8",
    )
    segments = load_summary_segments(str(transcript))
    assert len(segments) == 2
    assert all(segment["start"] is None and segment["end"] is None for segment in segments)
    chunks = chunk_transcript(segments, max_tokens=22, prefer_topic_boundaries=False)
    assert len(chunks) > 2
    assert all(estimate_token_count(chunk["text"]) == chunk["estimatedTokens"] <= 22 for chunk in chunks)
    parts = [segment["text"] for chunk in chunks for segment in chunk["segments"]]
    assert all(part.endswith(".") for part in parts if part.isascii())
    assert " ".join(part for part in parts if part.isascii()) == " ".join(sentences * 8)
    assert "".join(part for part in parts if not part.isascii()) == oversized_word

    transcript.write_text(
        "# Audio Transcript\n\nOpening remarks.\n\n**Dr. Lee:** Discussed quotas.\n"
        "Followed up on training.\n\nUnattributed next steps.\n\n**Morgan:**",
        encoding="utf-8",
    )
    segments = load_summary_segments(str(transcript))
    assert [(segment["speaker"], segment["text"]) for segment in segments] == [
        ("Unknown", "Opening remarks."),
        ("Dr. Lee", "Discussed quotas. Followed up on training."),
        ("Unknown", "Unattributed next steps."),
    ]


def test_generate_summary_multi_chunk_uses_loopback_llama_server_with_stable_prefix(monkeypatch, tmp_path):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import backend.summaries.summary_runner as sr

    runtime_dir = tmp_path / "runtime"
    (runtime_dir / "extract").mkdir(parents=True)
    cli_name = "llama-cli.exe" if sys.platform.startswith("win") else "llama-cli"
    (runtime_dir / "extract" / cli_name).write_text("cli", encoding="utf-8")
    model_path = tmp_path / "model.gguf"
    model_path.write_text("gguf", encoding="utf-8")

    # Build a transcript large enough to split into 2 chunks under a tight chunk budget.
    lines = ["# Review", ""]
    for idx in range(20):
        lines.append(f"**[00:{idx:02d} - 00:{idx + 1:02d}] Alice:** Discussing Orion milestone {idx + 1} and local summary caching.")
    transcript = tmp_path / "meeting.md"
    transcript.write_text("\n".join(lines), encoding="utf-8")
    tx_hash = sr.hash_transcript_text(transcript.read_text(encoding="utf-8"))

    monkeypatch.setattr(sr, "resolve_chunk_token_budget", lambda _rt, _prof: 180)
    monkeypatch.setattr("backend.summaries.llama_runtime.run_llama_process", lambda *a, **k: pytest.fail("must not spawn llama-cli"))

    seen_requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/props":
                body = json.dumps({"default_generation_settings": {"n_ctx": 2800}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            if self.path == "/apply-template":
                prompt = "\n".join(m["content"] for m in req["messages"])
                body = json.dumps({"prompt": prompt}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/tokenize":
                text = req["content"]
                tokens = list(range(max(1, len(text) // 4)))
                body = json.dumps({"tokens": tokens}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            seen_requests.append(req)
            user_msg = req["messages"][-1]["content"]
            if user_msg.startswith("Quoted prose data:"):
                reply = json.dumps({"language": "en", "certain": True, "share": 1.0})
            else:
                reply = json.dumps({
                    "summary": "Alice reviewed the Orion milestones and confirmed local summary caching across chunks.",
                    "topics": [{"topic": "Orion milestones", "details": "Local summary caching confirmed."}],
                })
            body = json.dumps({"choices": [{"message": {"content": reply}}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        result = sr.generate_summary(
            meeting_id="m-multi",
            transcript_path=str(transcript),
            runtime_dir=str(runtime_dir),
            model_path=str(model_path),
            output_json=str(tmp_path / "out.summary.json"),
            output_markdown=str(tmp_path / "out.summary.md"),
            language="en",
            tag="meeting",
            model_id="qwen3.5-9b-q4-k-m",
            source_transcript_hash=tx_hash,
            server_url=f"http://127.0.0.1:{port}",
            server_token="multi-chunk-token",
        )
        assert result["status"] == "completed"
        chunk_calls = [r for r in seen_requests if r["messages"][-1]["content"].startswith("Chunk ")]
        assert len(chunk_calls) >= 2
        # All chunk calls share the exact same static system prefix with cache_prompt=True.
        assert len({r["messages"][0]["content"] for r in chunk_calls}) == 1
        assert all(r["cache_prompt"] is True for r in seen_requests)
        assert all(r["response_format"]["type"] == "json_schema" for r in chunk_calls)
        lang_calls = [r for r in seen_requests if r["messages"][-1]["content"].startswith("Quoted prose data:")]
        assert lang_calls
        assert all(r["response_format"]["type"] == "json_schema" for r in lang_calls)
    finally:
        server.shutdown()
        server.server_close()


def test_summary_runner_regenerates_concisely_on_truncation_without_quoting_runaway_output(tmp_path):
    from backend.summaries.summary_pipeline import SummaryOutputTruncatedError
    from backend.summaries.summary_runner import generate_summary_from_segments

    seen_prompts = []

    def fake_run_prompt(_runtime, prompt_path, _max_tokens):
        p = Path(prompt_path)
        msgs = json.loads(p.with_name(f"{p.name}.messages.json").read_text(encoding="utf-8"))
        schema = json.loads(p.with_name(f"{p.name}.schema.json").read_text(encoding="utf-8"))
        seen_prompts.append((p.name, msgs, schema))
        if len(seen_prompts) == 1:
            raise SummaryOutputTruncatedError("Local summary output reached the token limit before finishing.")
        return json.dumps({
            "summary": "Concise regenerated summary.",
            "topics": [{"title": "Topic 1", "summary": "Short detail.", "timestamps": ["00:05"]}],
            "decisions": [],
            "action_items": [],
            "risks": [],
            "open_questions": [],
        })

    result, _check = generate_summary_from_segments(
        meeting_id="m-trunc",
        segments=[{"start": 5.0, "end": 12.0, "speaker": "Alex", "text": "We reviewed the rollout plan and next steps."}],
        runtime={"contextTokens": 32768},
        profile="balanced",
        tag="meeting",
        run_prompt=fake_run_prompt,
    )

    assert result["summary"] == "Concise regenerated summary."
    assert len(seen_prompts) == 2
    first_name, first_msgs, first_schema = seen_prompts[0]
    retry_name, retry_msgs, retry_schema = seen_prompts[1]
    assert first_name == "chunk-1.prompt.txt"
    assert retry_name == "chunk-1-retry-1.prompt.txt"
    assert retry_msgs[0]["role"] == "system"
    assert "reached the output token limit" in retry_msgs[0]["content"]
    assert "Invalid model output" not in retry_msgs[-1]["content"]
    assert retry_msgs[-1] == first_msgs[-1]
    assert first_schema["json_schema"]["schema"]["properties"]["topics"]["items"]["properties"]["timestamps"]["maxItems"] == 3
    assert "maxItems" not in first_schema["json_schema"]["schema"]["properties"]["topics"]
    assert retry_schema["json_schema"]["schema"]["properties"]["topics"]["items"]["properties"]["timestamps"]["maxItems"] == 2
    assert retry_schema["json_schema"]["schema"]["properties"]["topics"]["maxItems"] == 6

    # When both attempts are truncated (e.g. llama-cli returning cut-off JSON with
    # a closed inner topic), it must fail closed rather than salvaging topics[0].
    truncated_cli_output = (
        '{"summary":"Main","topics":[{"title":"T1","summary":"Inner topic","timestamps":["00:05"]}],'
        '"decisions":[],"action_items":[{"task":"Cut off'
    )
    with pytest.raises(SummaryOutputTruncatedError):
        generate_summary_from_segments(
            meeting_id="m-trunc-fail",
            segments=[{"start": 5.0, "end": 12.0, "speaker": "Alex", "text": "We reviewed the rollout plan and next steps."}],
            runtime={"contextTokens": 32768},
            profile="balanced",
            tag="meeting",
            run_prompt=lambda _rt, _pp, _mt: truncated_cli_output,
        )


def test_a_cut_off_part_and_a_cut_off_merge_are_written_again_with_few_points(monkeypatch):
    """Long recordings reach the output limit most often, in their parts and in the merge."""
    import backend.summaries.summary_runner as sr
    from backend.summaries.summary_pipeline import SummaryOutputTruncatedError

    monkeypatch.setattr(sr, "resolve_chunk_token_budget", lambda *_: 20)
    reply = {"summary": "Short.", "topics": [], "decisions": [], "action_items": [], "risks": [], "open_questions": []}
    seen = {}

    def fake_run_prompt(_runtime, prompt_path, _max_tokens):
        p = Path(prompt_path)
        schema = json.loads(p.with_name(f"{p.name}.schema.json").read_text(encoding="utf-8"))["json_schema"]["schema"]
        seen[p.name] = (p.read_text(encoding="utf-8"), schema["properties"])
        if "-retry-" not in p.name:
            raise SummaryOutputTruncatedError("Local summary output reached the token limit before finishing.")
        return json.dumps(reply)

    result, _check = sr.generate_summary_from_segments(
        meeting_id="m-long",
        segments=[{"start": n, "end": n + 1, "text": f"We reviewed rollout plan number {n} and the next steps for it."} for n in range(2)],
        runtime={"contextTokens": 32768},
        tag="meeting",
        run_prompt=fake_run_prompt,
    )

    assert result["summary"] == "Short."
    retries = {name: value for name, value in seen.items() if "-retry-" in name}
    assert list(retries) == ["chunk-1-retry-1.prompt.txt", "chunk-2-retry-1.prompt.txt", "final-merge-retry-1.prompt.txt"]
    for name, (prompt, sections) in retries.items():
        assert "at most 6 items per section" in prompt, name
        assert {sections[field]["maxItems"] for field in reply if field != "summary"} == {6}, name


def _second_try(reply):
    """The summary when the first reply is cut off and the second one is `reply`, and the schema of the second."""
    from backend.summaries.summary_pipeline import SummaryOutputTruncatedError
    from backend.summaries.summary_runner import generate_summary_from_segments

    schemas = []

    def fake_run_prompt(_runtime, prompt_path, _max_tokens):
        p = Path(prompt_path)
        schemas.append(json.loads(p.with_name(f"{p.name}.schema.json").read_text(encoding="utf-8"))["json_schema"]["schema"])
        if len(schemas) == 1:
            raise SummaryOutputTruncatedError("Local summary output reached the token limit before finishing.")
        return json.dumps({"decisions": [], "action_items": [], "risks": [], "open_questions": [], **reply})

    result, _check = generate_summary_from_segments(
        meeting_id="m-loop",
        segments=[{"start": 5.0, "end": 12.0, "text": "We reviewed the rollout plan and next steps."}],
        runtime={"contextTokens": 32768},
        tag="meeting",
        run_prompt=fake_run_prompt,
    )
    return result, schemas


def test_the_second_try_limits_every_text_because_a_model_can_repeat_itself_without_end():
    _result, (first, second) = _second_try({"summary": "Short.", "topics": []})
    assert "maxLength" not in json.dumps(first)
    sections = second["properties"]
    assert sections["summary"]["maxLength"] == 1200
    topic, task = (sections[name]["items"]["properties"] for name in ("topics", "action_items"))
    assert topic["title"]["maxLength"] == topic["summary"]["maxLength"] == task["owner"]["maxLength"] == task["due"]["maxLength"] == 400
    assert topic["timestamps"]["items"]["maxLength"] == task["timestamp"]["maxLength"] == 32


def test_a_text_that_was_stopped_by_its_limit_ends_with_a_whole_sentence():
    loop = "The plan was reviewed. The price stays at 3.5 percent. " * 40
    times = "40:37-40:44, 46:14-46:18, 50:01-50:09"
    topic = {"title": "x" * 400, "summary": "Nobody objected. " * 30, "timestamps": [times[:32], "01:05:17 - 01:08:18"]}
    result, _schemas = _second_try({"summary": loop[:1200], "topics": [topic]})
    assert result["summary"].endswith(("reviewed.", "percent.")) and 1100 < len(result["summary"]) < 1200
    assert result["topics"][0]["title"] == "x" * 399 + "…"
    assert result["topics"][0]["summary"].endswith("Nobody objected.")
    assert result["topics"][0]["timestamps"] == ["40:37-40:44", "01:05:17 - 01:08:18"]

    # A text below its limit is never touched, also without a full stop.
    result, _schemas = _second_try({"summary": "One sentence. And a half", "topics": []})
    assert result["summary"] == "One sentence. And a half"


def test_summary_runner_main_emits_error_code_and_details_without_leaking_body(monkeypatch, capsys, tmp_path):
    import backend.summaries.summary_runner as sr
    from backend.summaries.llama_runtime import LlamaServerHttpError

    transcript = tmp_path / "meeting.md"
    transcript.write_text("**[00:01 - 00:05]** **Alice:** Hello world.\n", encoding="utf-8")
    tx_hash = sr.hash_transcript_text(transcript.read_text(encoding="utf-8"))

    def fail_overflow(**_kwargs):
        raise LlamaServerHttpError(
            "Local summary prompt (35000 tokens) exceeds the model context (32768 tokens).",
            code="SUMMARY_CONTEXT_OVERFLOW",
            details={"promptTokens": 35000, "contextTokens": 32768},
        )

    monkeypatch.setattr(sr, "generate_summary", fail_overflow)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "summary_runner.py",
            "--meeting-id", "m-err-code",
            "--transcript", str(transcript),
            "--runtime-dir", str(tmp_path),
            "--model-path", str(tmp_path / "model.gguf"),
            "--language", "en",
            "--source-transcript-hash", tx_hash,
            "--model-id", "qwen3.5-9b-q4-k-m",
        ],
    )
    with pytest.raises(SystemExit) as exit_info:
        sr.main()
    assert exit_info.value.code == 1
    lines = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    event = json.loads(lines[0])
    assert event == {
        "type": "progress",
        "feature": "summary",
        "meetingId": "m-err-code",
        "phase": "error",
        "message": "Local summary generation failed.",
        "errorCode": "SUMMARY_CONTEXT_OVERFLOW",
        "errorDetails": {"promptTokens": 35000, "contextTokens": 32768},
    }
    assert lines[1] == "ERROR: Local summary prompt (35000 tokens) exceeds the model context (32768 tokens)."

    # Plain errors without a code omit errorCode / errorDetails completely.
    monkeypatch.setattr(sr, "generate_summary", lambda **_kwargs: (_ for _ in ()).throw(RuntimeError("plain failure")))
    with pytest.raises(SystemExit) as exit_info2:
        sr.main()
    assert exit_info2.value.code == 1
    lines2 = [line for line in capsys.readouterr().err.splitlines() if line.strip()]
    event2 = json.loads(lines2[0])
    assert "errorCode" not in event2
    assert "errorDetails" not in event2
    assert lines2[1] == "ERROR: plain failure"


def _make_fake_llama_server(
    *,
    effective_n_ctx: int,
    tokenize_fn,
    on_completion=None,
):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    completions = []

    class FakeServerHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/props":
                body = json.dumps({
                    "default_generation_settings": {"n_ctx": effective_n_ctx},
                    "total_slots": 1,
                    "build_info": "b13171-fake",
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            if self.path == "/apply-template":
                prompt = "\n".join(f"<{m['role']}>{m['content']}" for m in req["messages"])
                body = json.dumps({"prompt": prompt}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/tokenize":
                count = int(tokenize_fn(req["content"]))
                body = json.dumps({"tokens": [0] * count}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/v1/chat/completions":
                rendered = "\n".join(f"<{m['role']}>{m['content']}" for m in req["messages"])
                prompt_tokens = int(tokenize_fn(rendered))
                completions.append({"prompt_tokens": prompt_tokens, "req": req})
                if prompt_tokens > effective_n_ctx:
                    err = json.dumps({
                        "error": {
                            "code": 400,
                            "message": f"request ({prompt_tokens} tokens) exceeds context ({effective_n_ctx} tokens)",
                            "type": "exceed_context_size_error",
                            "n_prompt_tokens": prompt_tokens,
                            "n_ctx": effective_n_ctx,
                        }
                    }).encode("utf-8")
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err)))
                    self.end_headers()
                    self.wfile.write(err)
                    return
                if on_completion is not None:
                    override = on_completion(req, prompt_tokens, len(completions))
                    if isinstance(override, tuple):
                        status, payload = override
                        body = json.dumps(payload).encode("utf-8")
                        self.send_response(status)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    reply = override
                else:
                    reply = json.dumps({"summary": "Chunk summary ok.", "topics": []})
                body = json.dumps({"choices": [{"message": {"content": reply}}]}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeServerHandler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return server, completions


def _diarised_digit_tokenizer(text: str) -> int:
    # Emulates Gemma/Qwen digit-by-digit tokenization on timestamped speaker prefixes:
    # every char in "[HH:MM:SS - HH:MM:SS] Speaker N: " costs ~1 token; prose ~1 per 4 bytes.
    import re
    total = 0
    for line in text.splitlines():
        m = re.match(r"^\[[0-9: -]+\]\s+Speaker\s+\d+:\s*", line)
        if m:
            total += len(m.group(0)) + (len(line[m.end():].encode("utf-8")) + 3) // 4
        else:
            total += (len(line.encode("utf-8")) + 3) // 4
    return max(1, total)


def test_diarised_transcript_never_exceeds_fake_server_context_and_respects_shrunk_n_ctx(tmp_path):
    import backend.summaries.summary_runner as sr

    # 80 short timestamped speaker lines -> tiny in bytes, huge in digit-by-digit tokens.
    lines = ["# Standup", ""]
    for i in range(80):
        mins, secs = divmod(i * 6, 60)
        lines.append(f"**[00:{mins:02d}:{secs:02d} - 00:{mins:02d}:{(secs + 5) % 60:02d}] Speaker 2:** Okay.")
    transcript = tmp_path / "diarised.md"
    transcript.write_text("\n".join(lines), encoding="utf-8")
    tx_hash = sr.hash_transcript_text(transcript.read_text(encoding="utf-8"))

    # Server reports smaller n_ctx (2500) than requested runtime contextTokens (32768).
    server, completions = _make_fake_llama_server(
        effective_n_ctx=2500,
        tokenize_fn=_diarised_digit_tokenizer,
        on_completion=lambda req, _pt, _n: (
            json.dumps({"language": "en", "certain": True, "share": 1.0})
            if req["messages"][-1]["content"].startswith("Quoted prose data:")
            else json.dumps({"summary": "Speakers confirmed status updates across the short diarised standup recording.", "topics": []})
        ),
    )
    runtime_dir = tmp_path / "rt"
    (runtime_dir / "extract").mkdir(parents=True)
    cli_name = "llama-cli.exe" if sys.platform.startswith("win") else "llama-cli"
    (runtime_dir / "extract" / cli_name).write_text("cli", encoding="utf-8")
    model_path = tmp_path / "model.gguf"
    model_path.write_text("gguf", encoding="utf-8")

    try:
        result = sr.generate_summary(
            meeting_id="m-diarised",
            transcript_path=str(transcript),
            runtime_dir=str(runtime_dir),
            model_path=str(model_path),
            output_json=str(tmp_path / "out.summary.json"),
            output_markdown=str(tmp_path / "out.summary.md"),
            profile="concise",
            language="en",
            tag="meeting",
            model_id="gemma-4-12b",
            source_transcript_hash=tx_hash,
            server_url=f"http://127.0.0.1:{server.server_address[1]}",
            server_token="tok-d",
        )
        assert result["status"] == "completed"
        assert len(completions) >= 2
        assert all(c["prompt_tokens"] <= 2500 for c in completions)
    finally:
        server.shutdown()
        server.server_close()


def test_forced_overflow_splits_and_retries_bounded_then_raises_code(tmp_path):
    import backend.summaries.summary_runner as sr
    from backend.summaries.llama_runtime import LlamaServerHttpError

    def always_overflow(_req, _pt, _n):
        return (
            400,
            {
                "error": {
                    "code": 400,
                    "message": "request (5000 tokens) exceeds context (4000 tokens)",
                    "type": "exceed_context_size_error",
                    "n_prompt_tokens": 5000,
                    "n_ctx": 4000,
                }
            },
        )

    server, completions = _make_fake_llama_server(
        effective_n_ctx=8192,
        tokenize_fn=lambda text: max(1, len(text) // 4),
        on_completion=always_overflow,
    )
    runtime_dir = tmp_path / "rt"
    (runtime_dir / "extract").mkdir(parents=True)
    cli_name = "llama-cli.exe" if sys.platform.startswith("win") else "llama-cli"
    (runtime_dir / "extract" / cli_name).write_text("cli", encoding="utf-8")
    model_path = tmp_path / "model.gguf"
    model_path.write_text("gguf", encoding="utf-8")
    segments = [
        {"start": i * 10, "end": i * 10 + 9, "speaker": "Speaker 1", "text": f"Sentence number {i} discussing release plans."}
        for i in range(16)
    ]

    try:
        with pytest.raises(LlamaServerHttpError) as exc_info:
            sr.generate_summary_from_segments(
                meeting_id="m-ovf",
                segments=segments,
                runtime={
                    "runtime": "llama.cpp",
                    "contextTokens": 8192,
                    "serverUrl": f"http://127.0.0.1:{server.server_address[1]}",
                    "serverToken": "tok-ovf",
                },
                profile="concise",
                tag="meeting",
                run_prompt=lambda rt, pp, mt: sr.run_llama_prompt(rt, prompt_path=pp, max_tokens=mt),
            )
        assert exc_info.value.code == "SUMMARY_CONTEXT_OVERFLOW"
        assert exc_info.value.details == {"promptTokens": 5000, "contextTokens": 4000}
        # Bounded retry count: 1 initial + 3 splits along the left-most lineage = 4 calls.
        assert 2 <= len(completions) <= 5
    finally:
        server.shutdown()
        server.server_close()


def _fake_runtime_files(tmp_path):
    runtime_dir = tmp_path / "rt"
    (runtime_dir / "extract").mkdir(parents=True)
    cli_name = "llama-cli.exe" if sys.platform.startswith("win") else "llama-cli"
    (runtime_dir / "extract" / cli_name).write_text("cli", encoding="utf-8")
    model_path = tmp_path / "model.gguf"
    model_path.write_text("gguf", encoding="utf-8")


def _untimed_prose_segments(count):
    return [
        {
            "start": None,
            "end": None,
            "speaker": "Unknown",
            "text": f"Sentence number {i} covers the release plan, the test results and the next review in plain words.",
        }
        for i in range(count)
    ]


def test_prose_that_the_estimate_undercounts_is_repacked_not_halved(tmp_path):
    """A slightly dense tokenizer must not leave every chunk half empty."""
    import backend.summaries.summary_runner as sr

    n_ctx = 6000
    # About 5% more tokens than the bytes/4 estimate expects.
    server, completions = _make_fake_llama_server(
        effective_n_ctx=n_ctx,
        tokenize_fn=lambda text: max(1, int(len(text) / 3.8)),
    )
    _fake_runtime_files(tmp_path)
    profile_config = sr.get_summary_profile("concise")
    max_prompt_tokens = n_ctx - int(profile_config["max_output_tokens"]) - sr._context_safety_margin(n_ctx)
    try:
        sr.generate_summary_from_segments(
            meeting_id="m-prose",
            segments=_untimed_prose_segments(600),
            runtime={
                "runtime": "llama.cpp",
                "contextTokens": n_ctx,
                "serverUrl": f"http://127.0.0.1:{server.server_address[1]}",
                "serverToken": "tok-prose",
            },
            profile="concise",
            tag="meeting",
            run_prompt=lambda rt, pp, mt: sr.run_llama_prompt(rt, prompt_path=pp, max_tokens=mt),
        )
    finally:
        server.shutdown()
        server.server_close()

    chunk_prompts = [
        c["prompt_tokens"]
        for c in completions
        if "Sentence number" in c["req"]["messages"][-1]["content"]
    ]
    assert len(chunk_prompts) >= 3
    assert all(tokens <= max_prompt_tokens for tokens in chunk_prompts)
    # Every chunk but the last fills most of the budget. Halving each oversized
    # chunk would leave them near 50% and almost double the model calls.
    assert all(tokens >= 0.8 * max_prompt_tokens for tokens in chunk_prompts[:-1])


def test_one_failed_token_count_does_not_stop_measuring_for_the_job(tmp_path):
    import backend.summaries.summary_runner as sr

    n_ctx = 6000
    calls = {"n": 0}

    def tokenize(text):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("tokenizer hiccup")  # drops the connection once
        return max(1, len(text))  # four times denser than the estimate

    server, completions = _make_fake_llama_server(effective_n_ctx=n_ctx, tokenize_fn=tokenize)
    _fake_runtime_files(tmp_path)
    try:
        sr.generate_summary_from_segments(
            meeting_id="m-recover",
            segments=_untimed_prose_segments(200),
            runtime={
                "runtime": "llama.cpp",
                "contextTokens": n_ctx,
                "serverUrl": f"http://127.0.0.1:{server.server_address[1]}",
                "serverToken": "tok-recover",
            },
            profile="concise",
            tag="meeting",
            run_prompt=lambda rt, pp, mt: sr.run_llama_prompt(rt, prompt_path=pp, max_tokens=mt),
        )
    finally:
        server.shutdown()
        server.server_close()

    # Later prompts were measured again, so none was sent over the context.
    assert completions
    assert all(c["prompt_tokens"] <= n_ctx for c in completions)


def test_split_and_retried_chunk_never_reports_an_index_above_the_total(tmp_path, capsys):
    import backend.summaries.summary_runner as sr

    def overflow_once(_req, _pt, n):
        if n == 1:
            return (
                400,
                {"error": {"code": 400, "type": "exceed_context_size_error", "n_prompt_tokens": 9000, "n_ctx": 8192}},
            )
        return json.dumps({"summary": "Chunk summary ok.", "topics": []})

    server, _completions = _make_fake_llama_server(
        effective_n_ctx=8192,
        tokenize_fn=lambda text: max(1, len(text) // 4),
        on_completion=overflow_once,
    )
    _fake_runtime_files(tmp_path)
    try:
        sr.generate_summary_from_segments(
            meeting_id="m-numbering",
            segments=_untimed_prose_segments(2),
            runtime={
                "runtime": "llama.cpp",
                "contextTokens": 8192,
                "serverUrl": f"http://127.0.0.1:{server.server_address[1]}",
                "serverToken": "tok-num",
            },
            profile="concise",
            tag="meeting",
            run_prompt=lambda rt, pp, mt: sr.run_llama_prompt(rt, prompt_path=pp, max_tokens=mt),
        )
    finally:
        server.shutdown()
        server.server_close()

    numbered = []
    for line in capsys.readouterr().err.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and "chunkIndex" in event and "chunkTotal" in event:
            numbered.append((event["chunkIndex"], event["chunkTotal"]))
    assert len(numbered) >= 3  # first attempt, then the two halves
    assert all(index <= total for index, total in numbered)
    assert numbered[-1] == (2, 2)


def test_final_merge_batches_when_chunk_summaries_exceed_server_context(tmp_path):
    import backend.summaries.summary_runner as sr

    # Each chunk summary is ~250 chars (~63 tokens), and 20 of them exceed n_ctx=2200
    # once system prompt + max_output_tokens (900) + safety margin are reserved.
    long_chunk_summary = "Detailed discussion covering release planning, testing, and deployment readiness. " * 4

    def on_completion(req, _pt, _n):
        user_msg = req["messages"][-1]["content"]
        if user_msg.startswith("Validated chunk summaries JSON:"):
            return json.dumps({
                "summary": "Merged batch summary covering release planning and readiness.",
                "topics": [{"title": "Release"}],
            })
        return json.dumps({
            "summary": long_chunk_summary,
            "topics": [{"title": "Readiness"}],
        })

    server, completions = _make_fake_llama_server(
        effective_n_ctx=2200,
        tokenize_fn=lambda text: max(1, len(text) // 4),
        on_completion=on_completion,
    )
    segments = [
        {"start": i * 30, "end": i * 30 + 25, "speaker": "Speaker 1", "text": ("Orion update sentence. " * 90)}
        for i in range(12)
    ]

    try:
        summary, _check = sr.generate_summary_from_segments(
            meeting_id="m-batch-merge",
            segments=segments,
            runtime={
                "runtime": "llama.cpp",
                "contextTokens": 2200,
                "serverUrl": f"http://127.0.0.1:{server.server_address[1]}",
                "serverToken": "tok-merge",
            },
            profile="concise",
            tag="meeting",
            run_prompt=lambda rt, pp, mt: sr.run_llama_prompt(rt, prompt_path=pp, max_tokens=mt),
        )
        assert summary["summary"].startswith("Merged batch summary")
        merge_calls = [
            c for c in completions
            if c["req"]["messages"][-1]["content"].startswith("Validated chunk summaries JSON:")
        ]
        assert len(merge_calls) >= 2
        assert all(c["prompt_tokens"] <= 2200 for c in completions)
    finally:
        server.shutdown()
        server.server_close()


def test_json_repair_shrinks_quoted_output_when_over_budget(tmp_path):
    import backend.summaries.summary_runner as sr

    prompt_path = tmp_path / "chunk-1.prompt.txt"
    sr.write_prompt(
        prompt_path,
        "sys\n\nChunk 1 transcript:\n\nshort speech",
        messages=[
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "Chunk 1 transcript:\n\nshort speech"},
        ],
    )
    seen = []

    def fake_run(_rt, path, _mt):
        text = Path(path).read_text(encoding="utf-8")
        seen.append((Path(path).name, text))
        if len(seen) == 1:
            return "not-json " + ("x" * 10000)
        return json.dumps({"summary": "Repaired cleanly.", "topics": []})

    result, _check = sr.run_summary_prompt_with_repair(
        meeting_id="m-repair-fit",
        runtime={},
        prompt_path=prompt_path,
        max_tokens=256,
        run_prompt=fake_run,
        work_path=tmp_path,
        repair_name="chunk-1",
        chunk_text="short speech",
        tag="meeting",
        count_tokens=lambda msgs: sum(len(m["content"]) for m in msgs),
        max_prompt_tokens=1500,
    )
    assert result["summary"] == "Repaired cleanly."
    assert len(seen) == 2
    assert "repair" in seen[1][0]
    assert len(seen[1][1]) <= 1500


def test_the_runner_reads_the_speaker_names_from_their_file(monkeypatch, capsys, tmp_path):
    import backend.summaries.summary_runner as sr

    got = []
    monkeypatch.setattr(sr, "generate_summary", lambda **kwargs: got.append(kwargs["speaker_names"]) or {})
    names_file = tmp_path / "speaker-names.json"
    argv = [
        "summary_runner.py", "--transcript", "meeting.md", "--runtime-dir", str(tmp_path), "--model-path", "model.gguf",
        "--language", "en", "--source-transcript-hash", "sha256:x", "--model-id", "qwen3.5-9b-q4-k-m",
    ]
    monkeypatch.setattr(sys, "argv", argv)
    sr.main()
    monkeypatch.setattr(sys, "argv", [*argv, "--speaker-names-file", str(names_file)])
    names = {"SPEAKER_00": "Mina", "SPEAKER_01": "مینا\u200cجان"}
    names_file.write_bytes(json.dumps(names, ensure_ascii=False).encode("utf-8"))
    sr.main()
    assert got == [{}, names]
    capsys.readouterr()

    # A cut file, a wrong shape and a missing file end the job, and the error does not quote a name.
    for content in (b'{"SPEAKER_00": "Mina', b'["Mina"]', b'{"Mina": 1}', None):
        names_file.unlink(missing_ok=True)
        if content is not None:
            names_file.write_bytes(content)
        with pytest.raises(SystemExit) as stopped:
            sr.main()
        assert stopped.value.code == 1
        printed = capsys.readouterr()
        assert "ERROR:" in printed.err
        assert "Mina" not in printed.err + printed.out
    assert len(got) == 2
