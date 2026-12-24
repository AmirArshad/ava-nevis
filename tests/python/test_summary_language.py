import json
import subprocess
from pathlib import Path

import pytest

from summaries.summary_language import (
    LANGUAGE_NAMES, LANGUAGE_POLICY_VERSION, OTHER_LANGUAGE, PASSED, UNSURE,
    SummaryLanguageError, build_language_check_prompt, check_output_language, language_instruction, summary_prose,
)
from summaries.summary_pipeline import build_chunk_summary_prompt, build_final_merge_prompt, render_summary_markdown
from summaries.summary_runner import generate_summary_from_segments, build_json_repair_prompt, generate_summary
from summaries.summary_pipeline import SummaryValidationError, assert_summary_grounded_in_transcript, transcript_chunk_has_speech
from summaries.summary_runner import run_summary_prompt_with_repair

SPANISH = 'El equipo aprobó una prueba piloto para el lunes. Mira preparará la lista de verificación antes del viernes. El presupuesto no cambia.'
LONG_SPANISH = '\n'.join([SPANISH] * 4)
REVIEW_FIXTURES = json.loads((Path(__file__).parents[1] / 'manual/summary-language-review-fixtures.json').read_text(encoding='utf-8'))


def test_combining_vowel_signs_do_not_disable_localized_grounding_guard():
    speech = 'मीरा सूची तैयार करेगी। मीरा सूची की समीक्षा करेगी।'
    assert transcript_chunk_has_speech(speech)
    with pytest.raises(SummaryValidationError, match='denied transcript'):
        assert_summary_grounded_in_transcript({'summary': REVIEW_FIXTURES['denials']['hi']}, speech)


@pytest.mark.parametrize('fixture_id,denial', REVIEW_FIXTURES['denials'].items())
def test_localized_denial_rejects_with_one_grounded_retry_before_language_check(tmp_path, fixture_id, denial):
    language = fixture_id.split('-')[0]
    calls = []
    prompt = tmp_path / 'chunk.prompt.txt'
    prompt.write_text(build_chunk_summary_prompt({'text': SPANISH}, language=language), encoding='utf-8')
    def run_prompt(_runtime, path, _tokens):
        calls.append(Path(path).name)
        if 'language.prompt' in path:
            return json.dumps({'language': language, 'certain': True})
        return json.dumps({'summary': denial}, ensure_ascii=False)
    with pytest.raises(SummaryValidationError, match='denied transcript content'):
        run_summary_prompt_with_repair(meeting_id='synthetic', runtime={}, prompt_path=prompt, max_tokens=900,
            run_prompt=run_prompt, work_path=tmp_path, repair_name='chunk', chunk_text=SPANISH, language=language)
    assert calls == ['chunk.prompt.txt', 'chunk.prompt.txt']


@pytest.mark.parametrize('fixture_id,overview', REVIEW_FIXTURES['affirmative'].items())
def test_localized_affirmative_transcript_mentions_are_not_denials(fixture_id, overview):
    assert assert_summary_grounded_in_transcript({'summary': overview}, SPANISH)['summary'] == overview


@pytest.mark.parametrize('fixture_id,denial', REVIEW_FIXTURES['denials'].items())
def test_localized_denial_failure_keeps_existing_sidecars(tmp_path, monkeypatch, fixture_id, denial):
    import summaries.summary_runner as runner
    transcript = tmp_path / 'meeting.md'
    transcript.write_text(SPANISH, encoding='utf-8')
    json_path = tmp_path / 'meeting.summary.json'
    markdown_path = tmp_path / 'meeting.summary.md'
    json_path.write_text('{"prior":"good"}', encoding='utf-8')
    markdown_path.write_text('Prior good summary', encoding='utf-8')
    monkeypatch.setattr(runner, 'resolve_llama_runtime', lambda **_: {})
    language = fixture_id.split('-')[0]
    def run_prompt(_runtime, path, _tokens):
        if 'language.prompt' in path:
            pytest.fail('Localized denial must be rejected before output-language classification')
        return json.dumps({'summary': denial}, ensure_ascii=False)
    with pytest.raises(SummaryValidationError, match='denied transcript content'):
        generate_summary(meeting_id='synthetic', transcript_path=str(transcript), runtime_dir='installed', model_path='installed',
            language=language, run_prompt=run_prompt)
    assert json_path.read_text(encoding='utf-8') == '{"prior":"good"}'
    assert markdown_path.read_text(encoding='utf-8') == 'Prior good summary'


def test_language_policy_parity_and_prompt_stages():
    # Every language the app can transcribe, and Panjabi from the retired Whisper engine.
    from common.text_language import DETECTABLE_LANGUAGES
    from meetings.normalization import PARAKEET_SUPPORTED_LANGUAGES, QWEN3_ASR_SUPPORTED_LANGUAGES
    assert set(LANGUAGE_NAMES) == PARAKEET_SUPPORTED_LANGUAGES | QWEN3_ASR_SUPPORTED_LANGUAGES | {'pa'}
    assert len(LANGUAGE_NAMES) == 40
    # The words of a transcript can name every language a summary can be written in.
    assert set(LANGUAGE_NAMES) == DETECTABLE_LANGUAGES
    assert list(LANGUAGE_NAMES.values()) == sorted(LANGUAGE_NAMES.values())
    for language, name in LANGUAGE_NAMES.items():
        for prompt in (
            build_chunk_summary_prompt({'text': 'quoted speech'}, language=language),
            build_final_merge_prompt([{'summary': 'quoted overview'}], language=language),
            build_json_repair_prompt('invalid', language),
        ):
            assert f'{name} ({language})' in prompt
            assert 'quoted' in prompt
            assert '"action_items"' in prompt
    with pytest.raises(SummaryLanguageError):
        language_instruction('xx')


def test_javascript_and_python_policy_versions_and_languages_match():
    root = Path(__file__).parents[2]
    result = subprocess.run(['node', '-e', "process.stdout.write(JSON.stringify(require('./src/summary-language-policy')))"],
                            cwd=root, check=True, capture_output=True, text=True)
    policy = json.loads(result.stdout)
    assert policy['SUMMARY_LANGUAGE_POLICY_VERSION'] == LANGUAGE_POLICY_VERSION
    assert policy['SUMMARY_LANGUAGE_NAMES'] == LANGUAGE_NAMES


def test_classifier_reports_actual_language_without_a_supported_code_menu():
    prompt = build_language_check_prompt(SPANISH)
    assert 'actual ISO 639-1 code of any language' in prompt
    assert 'en/es/fr/de/zh/ja/it/pa/hi/ko/pt' not in prompt
    assert 'substantially mixed' in prompt


@pytest.mark.parametrize('neighbor', REVIEW_FIXTURES['neighbors'])
def test_out_of_list_neighbor_code_never_passes(tmp_path, neighbor):
    closest = {'mr': 'hi', 'ne': 'hi', 'ur': 'pa', 'ca': 'es', 'gl': 'pt'}[neighbor]
    assert check_output_language({'summary': REVIEW_FIXTURES['neighbors'][neighbor]}, closest, {},
        lambda *_: json.dumps({'language': neighbor, 'certain': True}), tmp_path, 'neighbor') == OTHER_LANGUAGE


def test_checker_excludes_keys_names_timestamps_and_fixed_labels():
    summary = {'summary': SPANISH, 'action_items': [{'task': 'Preparar la lista de verificación.', 'owner': 'English Person', 'due': 'Friday', 'timestamp': '01:02'}]}
    prose = summary_prose(summary)
    assert 'English Person' not in prose
    assert 'Friday' not in prose
    assert '01:02' not in prose
    assert 'action_items' not in prose
    prompt = build_language_check_prompt(prose)
    assert 'requested language' not in prompt


def test_detector_bounds_long_meetings_and_samples_across_them():
    prompt = build_language_check_prompt('HEAD ' + 'a' * 10000 + ' MIDDLE ' + 'b' * 10000 + ' TAIL')
    assert len(prompt) < 7200
    assert all(marker in prompt for marker in ('HEAD', 'MIDDLE', 'TAIL'))


def test_chunk_merge_and_json_repair_use_one_language_and_original_source(monkeypatch):
    import summaries.summary_runner as runner
    monkeypatch.setattr(runner, 'resolve_chunk_token_budget', lambda *_: 50)
    calls = []
    malformed = False

    def run_prompt(_runtime, path, _max_tokens):
        nonlocal malformed
        prompt = Path(path).read_text(encoding='utf-8')
        calls.append((Path(path).name, prompt))
        if 'language.prompt' in path:
            return '{"language":"es","certain":true}'
        assert 'Spanish (es)' in prompt
        if not malformed:
            malformed = True
            return '{invalid json'
        if '-repair-' in path:
            assert 'Original grounded instructions and source' in prompt
            assert SPANISH in prompt
        return json.dumps({'summary': SPANISH, 'topics': []})

    result, check = generate_summary_from_segments(
        meeting_id='synthetic', segments=[{'text': SPANISH}, {'text': SPANISH}],
        runtime={}, profile='concise', language='es', run_prompt=run_prompt,
    )
    assert result['summary'] == SPANISH
    assert check == PASSED
    assert any('final-merge.prompt.txt' == name for name, _ in calls)
    assert sum('-repair-' in name for name, _ in calls) == 1
    assert sum('language.prompt' in name for name, _ in calls) == 3


def test_a_changed_transcript_fails_before_runtime_or_output(tmp_path):
    transcript = tmp_path / 'meeting.md'
    transcript.write_text(SPANISH, encoding='utf-8')
    with pytest.raises(SummaryLanguageError, match='The transcript has changed'):
        generate_summary(meeting_id='synthetic', transcript_path=str(transcript), runtime_dir='missing', model_path='missing', language='es', source_transcript_hash='sha256:' + '0' * 64)
    assert list(tmp_path.iterdir()) == [transcript]


def test_every_summary_language_has_headings_of_its_own():
    from summaries.language_label_data import FIELD_KEYS, LABELS, PAGE_KEYS, PROFILE_KEYS, SECTION_KEYS, TAG_KEYS
    from summaries.language_labels import get_localized_labels
    # The second script of a language is chosen from the text of the summary.
    assert set(LABELS) == set(LANGUAGE_NAMES) | {'zh-Hant', 'pa-Arab'}
    keys = {'page': PAGE_KEYS, 'profiles': PROFILE_KEYS, 'fields': FIELD_KEYS, 'tags': TAG_KEYS, 'sections': SECTION_KEYS}
    for language, groups in LABELS.items():
        assert set(groups) == set(keys), language
        for group, words in groups.items():
            words = words.split(' | ')
            assert len(words) == len(keys[group]), (language, group)
            assert all(word and word == word.strip() and '|' not in word for word in words), (language, group)
        if language != 'en':
            # Some short words are the same as in English, but never most of a page.
            same = sum(a == b for a, b in zip(groups['sections'].split(' | '), LABELS['en']['sections'].split(' | ')))
            assert same <= 2, language
    # A language that is not on the list, for example one saved by a later version.
    assert get_localized_labels('xx') == get_localized_labels('en')


def test_localized_markdown_preserves_schema_keys_and_legacy_output():
    from summaries.language_labels import get_localized_labels
    summary = {'summary': SPANISH, 'action_items': [{'task': 'Preparar la lista.', 'owner': 'Mira', 'timestamp': '01:02'}]}
    for language in LANGUAGE_NAMES:
        labels = get_localized_labels(language)
        markdown = render_summary_markdown(summary, {'language': language, 'profile': 'balanced'})
        assert 'Mira' in markdown and '01:02' in markdown
        assert f"# {labels['title']}\n" in markdown
        assert f"## {labels['sections']['action_items']}\n" in markdown
        assert f"**{labels['profile']}:**" in markdown
        assert f"({labels['fields']['owner']}: Mira" in markdown
        if language != 'en':
            assert '# Summary' not in markdown
            assert 'None captured.' not in markdown
    assert '# Summary' in render_summary_markdown(summary, {'language': 'xx'})
    assert '# Summary' in render_summary_markdown({'summary': 'Legacy overview'})


def test_a_missing_transcript_is_recognised_in_every_summary_language_and_nowhere_else():
    from summaries.summary_grounding import denies_transcript
    from summaries.summary_pipeline import UNGROUNDED_SUMMARY_RE
    fixtures = json.loads((Path(__file__).parents[1] / 'manual/summary-language-fixtures.json').read_text(encoding='utf-8'))
    for group in ('denials', 'affirmative'):
        assert {key.split('-')[0] for key in REVIEW_FIXTURES[group]} == set(LANGUAGE_NAMES)
    assert UNGROUNDED_SUMMARY_RE.search(REVIEW_FIXTURES['denials']['en'])
    assert all(denies_transcript(text) for language, text in REVIEW_FIXTURES['denials'].items() if language != 'en')
    assert not any(denies_transcript(text) for text in [*REVIEW_FIXTURES['affirmative'].values(), *fixtures.values()])


def test_summary_prose_extracts_content_and_excludes_metadata_across_all_tags():
    from backend.meetings.normalization import VALID_RECORDING_TAGS
    from backend.summaries.templates import get_template

    for tag in VALID_RECORDING_TAGS:
        tmpl = get_template(tag)
        payload = {'summary': f'Overview prose for {tag}.'}
        expected_prose = [f'Overview prose for {tag}.']
        for idx, field in enumerate(tmpl['array_fields']):
            spec = tmpl['field_schemas'][field]
            item = {}
            for pkey in spec['prose_keys']:
                token = f'prose-{tag}-{field}-{pkey}-{idx}'
                item[pkey] = token
                expected_prose.append(token)
            for mkey in spec['metadata_keys']:
                item[mkey] = ['00:42'] if mkey == 'timestamps' else 'METADATA_SENTINEL_XYZ'
            payload[field] = [item]

        extracted = summary_prose(payload, tag=tag)
        for token in expected_prose:
            assert token in extracted
        assert 'METADATA_SENTINEL_XYZ' not in extracted
        assert '00:42' not in extracted


def test_model_language_policy_unlocks_chat_models_and_rejects_unknown():
    from backend.summaries.summary_language import is_model_language_supported
    for model in ('qwen3.5-9b-q4-k-m', 'qwen3.5-4b-q4-k-m', 'gemma-4-e4b', 'gemma-4-12b', 'bonsai-2.5-27b-q2-0', 'qwen4-35b-a3b', 'inkling-2-mini'):
        assert is_model_language_supported(model, 'en')
        assert is_model_language_supported(model, 'es', 'darwin', 'arm64')
        assert is_model_language_supported(model, 'en', 'linux', 'x64')
        assert is_model_language_supported(model, 'en', 'win32', 'x64')
        assert not is_model_language_supported(model, 'en', 'darwin', 'x64')
    assert is_model_language_supported('qwen3.5-9b-q4-k-m', 'fa')
    assert not is_model_language_supported('qwen3.5-9b-q4-k-m', 'xx')
    assert not is_model_language_supported('unknown-model', 'en')


def test_language_check_adds_bounded_reasoning_budget_headroom(tmp_path):
    budgets = []

    def run_prompt(_runtime, _path, max_tokens):
        budgets.append(max_tokens)
        return '{"language":"es","certain":true}'

    for runtime in (
        {},
        {'inference': {'disableThinking': False, 'reasoningBudget': 256}},
        {'inference': {'disableThinking': False, 'reasoningBudget': 4096}},
    ):
        assert check_output_language({'summary': SPANISH}, 'es', runtime, run_prompt, tmp_path, 'out') == PASSED
    assert budgets == [96, 352, 608]


def _characters(messages):
    return sum(len(message['content']) for message in messages)


def test_language_check_shrinks_a_sample_that_does_not_fit(tmp_path):
    from summaries.summary_language import build_language_check_messages
    limit = _characters(build_language_check_messages('')) + 600
    seen = []

    def run_prompt(_rt, path, _max_tokens):
        seen.append(Path(path).read_text(encoding='utf-8'))
        return '{"language":"es","certain":true}'

    assert check_output_language({'summary': (SPANISH + ' ') * 60}, 'es', {}, run_prompt, tmp_path, 'out',
                                 count_tokens=_characters, max_prompt_tokens=limit) == PASSED
    assert len(seen) == 1 and len(seen[0]) <= limit


def test_language_check_does_not_judge_a_sample_shrunk_below_the_evidence_floor(tmp_path):
    from summaries.summary_language import build_language_check_messages
    # 105 letters: above the floor before any shrinking. Only a prompt with almost no prose fits, and
    # a confident answer about an empty sample must never be accepted.
    assert check_output_language(
        {'summary': 'palabra ' * 15}, 'es', {}, lambda *_: pytest.fail('must not ask'), tmp_path, 'out',
        count_tokens=_characters, max_prompt_tokens=_characters(build_language_check_messages('')) + 20,
    ) == UNSURE


def test_language_check_writes_json_schema_sidecar(tmp_path):
    from summaries.summary_language import build_language_check_json_schema
    seen = {}

    def capture(_rt, path, _max_tokens):
        p = Path(path)
        seen['schema'] = json.loads(p.with_name(f'{p.name}.schema.json').read_text(encoding='utf-8'))
        return '{"language":"es","certain":true}'

    check_output_language({'summary': SPANISH}, 'es', {}, capture, tmp_path, 'out')
    assert seen['schema'] == build_language_check_json_schema()
    assert seen['schema']['type'] == 'json_schema'
    schema = seen['schema']['json_schema']['schema']
    assert set(schema['required']) == set(schema['properties']) == {'language', 'certain'}
    assert schema['additionalProperties'] is False


def test_the_manual_check_script_can_be_imported():
    import importlib.util
    path = Path(__file__).parents[2] / 'scripts/check-summary-languages.py'
    spec = importlib.util.spec_from_file_location('check_summary_languages', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert callable(module.main)
