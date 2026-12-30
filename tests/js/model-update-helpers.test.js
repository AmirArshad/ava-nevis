'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const updates = require('../../src/renderer/model-update-helpers');
const choices = require('../../src/renderer/language-choice-helpers');

const SMALL = 'qwen3-asr-0.6b';
const BIG = 'qwen3-asr-1.7b';
const PARAKEET = 'parakeet-tdt-0.6b-v3';
const direct = { isStoreBuild: false, installedQwenModels: [BIG] };
/** What v0.5.5 stores, as the first start of this version turns it into choices of languages. */
const fromOld = (settings, context = direct) => ({ ...settings, ...choices.convertEarlierChoices(settings, context) });
const oldPersian = (modelId = BIG, more = {}) => fromOld({
  activeEngine: 'qwen3-asr', qwen3Asr: { modelId }, recordingLanguages: ['fa'], transcriptionLanguage: 'fa', onboardingCompleted: true, ...more,
});
const view = (states = {}) => (modelId) => ({
  modelId, engine: '', name: modelId, state: 'not-installed', ready: states[modelId] === 'installed',
  installed: ['installed', 'needs-repair'].includes(states[modelId]), sizeBytes: 40e6, requiredFreeBytes: 60e6, ...(states[modelId] ? { state: states[modelId] } : {}),
});
const plan = (settings, states = {}, more = {}) => updates.planModelUpdate({
  settings, context: direct, getRow: view(states), candidates: Object.keys(states), parts: [], unticked: new Set(), ...more,
});

test('only another version than the one that ran last is an update', () => {
  const decide = (settings, usedBefore) => updates.decideUpdateReview({ settings, version: '0.5.6', usedBefore });
  assert.deepEqual(decide({}, false), { lastAppVersion: '0.5.6' }, 'a new install');
  assert.deepEqual(decide({ onboardingCompleted: true }, true), { lastAppVersion: '0.5.6', modelUpdateReview: 'waiting' }, 'v0.5.5 has no such field');
  assert.deepEqual(decide({ lastAppVersion: '0.5.5', modelUpdateReview: 'later' }, true), { lastAppVersion: '0.5.6', modelUpdateReview: 'waiting' });
  assert.equal(decide({ lastAppVersion: '0.5.6', modelUpdateReview: 'waiting' }, true), null, 'a second start changes nothing');
  assert.equal(updates.decideUpdateReview({ settings: {}, version: '', usedBefore: true }), null, 'a version that cannot be read is no update');
});

test('a better model for Persian is a row, for both sizes, and says what changes', () => {
  for (const size of [SMALL, BIG]) {
    const { rows, removals } = plan(oldPersian(size), { [size]: 'installed' });
    assert.deepEqual(rows.map((row) => [row.kind, row.modelId, row.languages]), [['better', 'tinyasr-fa', ['fa']]]);
    assert.equal(rows[0].reason, `Use TinyASR for Persian instead of ${size === BIG ? 'Qwen3-ASR 1.7B' : 'Qwen3-ASR 0.6B'}.`);
    assert.equal(rows[0].startNote, '', 'recordings start in Persian before and after');
    assert.deepEqual(removals.map((item) => [item.modelId, item.checked, item.locked]), [[size, true, false]]);
  }
});

test('the row that ends Auto-detect says so', () => {
  const auto = oldPersian(BIG, { transcriptionLanguage: 'auto' });
  assert.equal(auto.keptAuto, 'qwen3-asr');
  assert.equal(plan(auto).rows[0].startNote, 'Auto-detect ends. New recordings start in Persian.');
  assert.equal(plan(auto, {}, { unticked: new Set(['better:tinyasr-fa']) }).rows[0].startNote, '');
  // German and English go to Parakeet v3 together, which could detect the language. German was chosen, so it stays.
  const german = fromOld({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId: BIG }, recordingLanguages: ['de', 'en'], transcriptionLanguage: 'de' });
  const [row] = plan(german).rows;
  assert.deepEqual([row.modelId, row.languages], [PARAKEET, ['en', 'de']]);
  assert.equal(row.startNote, '');
  assert.equal(updates.changeToBetter(german, row, direct, []).transcriptionLanguage, 'de');
});

test('a row that leaves Qwen3-ASR says that its vocabulary is not used, when there is one', () => {
  const noteOf = (contextTerms, unticked = new Set()) => plan(oldPersian(BIG, { qwen3Asr: { modelId: BIG, contextTerms } }), {}, { unticked }).rows[0].vocabularyNote;
  assert.equal(noteOf('metformin, HbA1c'), 'Your custom vocabulary is not used with TinyASR.');
  assert.deepEqual([noteOf(''), noteOf(' '), noteOf('metformin', new Set(['better:tinyasr-fa']))], ['', '', '']);
  const smaller = { recordingLanguages: ['zh'], usualLanguage: 'zh', languageModels: { zh: BIG }, qwen3Asr: { modelId: SMALL, contextTerms: 'metformin' } };
  assert.deepEqual(plan(smaller).rows.map((row) => [row.modelId, row.vocabularyNote]), [[SMALL, '']], 'both sizes take it');
});

test('an unticked better model keeps the old one, and is not offered again until the recommendation changes', () => {
  const settings = oldPersian();
  const { rows, removals } = plan(settings, { [BIG]: 'installed' }, { unticked: new Set(['better:tinyasr-fa']) });
  assert.deepEqual([rows[0].checked, rows[0].result], [false, 'Keep Qwen3-ASR 1.7B for Persian.']);
  assert.deepEqual([removals[0].checked, removals[0].locked, removals[0].note], [false, true, 'Still needed for Persian.']);
  const declined = { ...settings, ...updates.declineRows(settings, rows) };
  assert.deepEqual(declined.declinedLanguageModels, { fa: 'tinyasr-fa' });
  assert.deepEqual(plan(declined, { [BIG]: 'installed' }).rows, []);
  assert.equal(plan({ ...declined, declinedLanguageModels: { fa: 'an-earlier-model' } }).rows.length, 1);
  assert.equal(updates.declineRows(settings, [{ kind: 'repair', checked: false, languages: ['fa'] }]), null, 'a Repair is offered again');
});

test('a model that needs repair is a row, but not one that the update replaces', () => {
  const settings = oldPersian();
  const states = { [BIG]: 'needs-repair', [PARAKEET]: 'needs-repair' };
  assert.deepEqual(plan(settings, states).rows.map((row) => row.key), ['better:tinyasr-fa', `repair:${PARAKEET}`]);
  const kept = plan(settings, states, { unticked: new Set(['better:tinyasr-fa']) }).rows;
  assert.deepEqual(kept.map((row) => row.key), ['better:tinyasr-fa', `repair:${BIG}`, `repair:${PARAKEET}`], 'the old model stays, so it needs its Repair');
  assert.equal(kept[1].reason, 'Repair transcription for Persian.');
  assert.equal(kept[2].reason, 'Repair Parakeet v3. None of your languages uses it.');
});

test('a state that is not known is neither fine nor broken', () => {
  const settings = oldPersian();
  assert.equal(plan(settings, { [BIG]: 'checking' }).isChecking, true);
  assert.deepEqual([plan(settings, { [BIG]: 'unknown' }).unknown, plan(settings, { [BIG]: 'unknown' }).isChecking], [[BIG], false]);
  assert.equal(plan(settings, { [BIG]: 'installed', 'tinyasr-fa': 'not-installed' }).isChecking, false);
  for (const [id, states] of [['tinyasr-fa', { [BIG]: 'installed', 'tinyasr-fa': 'unknown' }], [BIG, { [BIG]: 'unknown' }]]) {
    const { rows, removals, unknown } = plan(settings, states);
    assert.deepEqual([rows, removals, unknown], [[], [], [id]], 'nothing is offered, and the review stays open');
  }
});

test('Store: Chinese goes to TinyASR where Qwen3-ASR cannot run', () => {
  const store = { isStoreBuild: true, installedQwenModels: [] };
  const settings = fromOld({ activeEngine: 'parakeet', recordingLanguages: ['en', 'zh'], transcriptionLanguage: 'en' }, store);
  assert.deepEqual(plan(settings, {}, { context: store }).rows, []);
});

test('the choice of a language changes in one write, together with what is then removed', () => {
  const settings = { ...oldPersian(BIG, { transcriptionLanguage: 'auto' }), modelUpdateRemovals: [SMALL] };
  const change = updates.changeToBetter(settings, { modelId: 'tinyasr-fa', uses: { fa: BIG }, from: [BIG] }, direct, [BIG]);
  const after = JSON.parse(JSON.stringify({ ...settings, ...change }));
  assert.deepEqual(after.modelUpdateRemovals, [SMALL, BIG]);
  assert.deepEqual([after.languageModels, after.transcriptionLanguage, after.keptAuto], [{}, 'fa', undefined]);
  assert.equal(updates.canRemoveOld(after, direct, BIG), true);
  assert.equal(updates.canRemoveOld(settings, direct, BIG), false);
  assert.equal(updates.changeToBetter(after, { modelId: 'tinyasr-fa', uses: { fa: BIG }, from: [BIG] }, direct, []), null, 'it was changed meanwhile');
  // The person chose another model for Persian while the download ran.
  const moved = { ...settings, languageModels: { fa: SMALL } };
  assert.equal(updates.changeToBetter(moved, { modelId: 'tinyasr-fa', uses: { fa: BIG }, from: [BIG] }, direct, [BIG]), null);
});

test('a language that a person moved during the update stays, also to a model that another language of the row had', () => {
  const settings = { recordingLanguages: ['en', 'de'], usualLanguage: 'en', transcriptionLanguage: 'en', languageModels: { en: SMALL, de: BIG } };
  const [row] = plan(settings, { [SMALL]: 'installed', [BIG]: 'installed' }).rows;
  assert.deepEqual([row.languages, row.from], [['en', 'de'], [SMALL, BIG]]);
  const moved = { ...settings, languageModels: { en: BIG, de: BIG } };
  const change = updates.changeToBetter(moved, row, direct, [SMALL, BIG]);
  assert.deepEqual(change.languageModels, { en: BIG });
  assert.equal(updates.canRemoveOld({ ...moved, ...change }, direct, BIG), false);
});

test('a language whose old model was chosen again by hand during the update stays with it', () => {
  const settings = oldPersian();
  const [row] = plan(settings, { [BIG]: 'installed' }).rows;
  const away = { ...settings, ...choices.setLanguageModel(settings, 'fa', 'tinyasr-fa', direct) };
  const back = { ...away, ...choices.setLanguageModel(away, 'fa', BIG, direct) };
  assert.equal(updates.changeToBetter(back, row, direct, [BIG]), null);
});

test('a removal that was cut off is listed again, as long as nothing uses the model', () => {
  const settings = { ...oldPersian(), languageModels: {}, modelUpdateRemovals: [BIG] };
  const next = plan(settings, { [BIG]: 'installed', 'tinyasr-fa': 'installed' });
  assert.deepEqual([next.rows, next.removals.map((item) => [item.modelId, item.checked])], [[], [[BIG, true]]]);
  assert.deepEqual(plan(settings, { [BIG]: 'not-installed' }).removals, []);
  assert.deepEqual(plan({ ...settings, languageModels: { fa: BIG } }, { [BIG]: 'installed' }).removals.map((item) => item.locked), [false], 'only by the better model');
  assert.deepEqual(plan({ ...settings, languageModels: { fa: BIG }, declinedLanguageModels: { fa: 'tinyasr-fa' } }, { [BIG]: 'installed' }).removals, []);
  assert.deepEqual(updates.describeUpdateButton({ rows: [], removals: next.removals }), { label: 'Remove selected', disabled: false });
});

test('an old model is locked while a model in use that it could stand in for is not ready', () => {
  const settings = { ...oldPersian(), languageModels: {}, modelUpdateRemovals: [BIG] };
  const removalOf = (states, more = {}, change = {}) => plan({ ...settings, ...change }, { [BIG]: 'installed', ...states }, more).removals.map((item) => [item.locked, item.checked, item.note]);
  const waits = [[true, false, 'Kept until TinyASR Persian is ready.']];
  assert.deepEqual(removalOf({ 'tinyasr-fa': 'unknown' }), waits, 'no row can bring it now');
  assert.deepEqual(removalOf({ 'tinyasr-fa': 'needs-repair' }, { unticked: new Set(['repair:tinyasr-fa']) }), waits);
  assert.deepEqual(removalOf({ 'tinyasr-fa': 'needs-repair' }), [[false, true, 'Only removed after TinyASR Persian is ready.']]);
  // Auto-detect of Parakeet v3 needs a model too, and Qwen3-ASR can detect a language.
  const auto = { recordingLanguages: ['en'], usualLanguage: 'en', transcriptionLanguage: 'auto' };
  assert.deepEqual(removalOf({ [PARAKEET]: 'unknown' }, {}, auto), [[true, false, 'Kept until Parakeet v3 is ready.']]);
  assert.deepEqual(removalOf({ [PARAKEET]: 'installed' }, {}, auto), [[false, true, 'None of your languages uses it anymore.']]);
  assert.deepEqual(updates.listNotReady({ ...settings, ...auto }, direct, 'tinyasr-fa', () => false), [], 'TinyASR Persian cannot help with English');
});

test('shared software is counted once, and the needed space is more than the download', () => {
  const runtime = { kind: 'runtime', bytes: 200e6, sources: ['a'] };
  const part = (id) => ({ key: id, kind: 'repair', engine: 'summary', id, name: id, reason: '', sizeBytes: 200e6, requiredFreeBytes: 500e6, facts: { parts: [runtime] } });
  const { rows } = plan({ ...oldPersian(), languageModels: {} }, {}, { parts: [part('one'), part('two')] });
  assert.deepEqual(rows.map((row) => row.countedBytes), [200e6, 0]);
  assert.deepEqual(updates.countUpdate(rows), { downloadBytes: 200e6, neededBytes: 500e6 });
  assert.deepEqual(updates.countUpdate([]), { downloadBytes: 0, neededBytes: 0 });
});

test('the button says what a press does', () => {
  const button = (checked) => updates.describeUpdateButton({ rows: checked.map((on) => ({ checked: on })), removals: [] });
  assert.deepEqual([button([true, true]).label, button([true, false]).label], ['Update all', 'Update 1 selected']);
  assert.deepEqual(button([false]), { label: 'Update selected', disabled: true });
});

test('an export of the settings leaves out what is about this device, and keeps what was turned down', () => {
  const { buildPortableSettingsSnapshot } = require('../../src/renderer/settings-preferences-helpers');
  const snapshot = buildPortableSettingsSnapshot({
    lastAppVersion: '0.5.6', modelUpdateReview: 'later', modelUpdateRemovals: [BIG], declinedLanguageModels: { fa: 'tinyasr-fa' },
  });
  assert.deepEqual(['lastAppVersion', 'modelUpdateReview', 'modelUpdateRemovals'].filter((key) => key in snapshot), []);
  assert.deepEqual(snapshot.declinedLanguageModels, { fa: 'tinyasr-fa' });
});
