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
  settings, context: direct, getRow: view(states), candidates: Object.keys(states), parts: [], unticked: new Set(), languageCheck: { status: 'ready' }, ...more,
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

test('the old model names each model that takes its languages once', () => {
  const noteFor = (...recordingLanguages) => plan(oldPersian(BIG, { recordingLanguages }), { [BIG]: 'installed' }).removals[0].note;
  assert.equal(noteFor('fa', 'cs'), 'Only removed once the TinyASR models are ready and set for their languages.');
  assert.equal(noteFor('fa', 'cs', 'en'), 'Only removed once Parakeet v3 and TinyASR are ready and set for their languages.');
});

test('a download that may keep files on the disk is "up to" its size, alone and in the total', () => {
  const facts = { totalBytes: 4e9, upperBound: true, parts: [{ kind: 'runtime', bytes: 4e9 }] };
  assert.equal(updates.countUpdate([{ sizeBytes: 4e9, facts }, { sizeBytes: 1e6 }]).isUpTo, true);
  assert.equal(updates.countUpdate([{ sizeBytes: 4e9, facts, ready: true }]).isUpTo, false, 'it is there already');
});

test('the row that ends Auto-detect says so', () => {
  const auto = oldPersian(BIG, { transcriptionLanguage: 'auto' });
  assert.equal(auto.keptAuto, 'qwen3-asr');
  assert.equal(plan(auto).rows[0].startNote, 'Auto-detect will be turned off. New recordings default to Persian.');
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
  assert.equal(kept[2].reason, 'Repair Parakeet v3. Not used by any of your selected languages.');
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
  assert.deepEqual(removalOf({ 'tinyasr-fa': 'needs-repair' }), [[false, true, 'Only removed once TinyASR Persian is ready.']]);
  // Auto-detect of Parakeet v3 needs a model too, and Qwen3-ASR can detect a language.
  const auto = { recordingLanguages: ['en'], usualLanguage: 'en', transcriptionLanguage: 'auto' };
  assert.deepEqual(removalOf({ [PARAKEET]: 'unknown' }, {}, auto), [[true, false, 'Kept until Parakeet v3 is ready.']]);
  assert.deepEqual(removalOf({ [PARAKEET]: 'installed' }, {}, auto), [[false, true, 'Not used by any of your selected languages anymore.']]);
  assert.deepEqual(updates.listNotReady({ ...settings, ...auto }, direct, 'tinyasr-fa', () => false), [], 'TinyASR Persian cannot help with English');
});

test('shared software is counted once, and the needed space is more than the download', () => {
  const runtime = { kind: 'runtime', bytes: 200e6, sources: ['a'] };
  const part = (id) => ({ key: id, kind: 'repair', engine: 'summary', id, name: id, reason: '', sizeBytes: 200e6, requiredFreeBytes: 500e6, facts: { parts: [runtime] } });
  const { rows } = plan({ ...oldPersian(), languageModels: {} }, {}, { parts: [part('one'), part('two')] });
  assert.deepEqual(rows.map((row) => row.countedBytes), [200e6, 0]);
  assert.deepEqual(updates.countUpdate(rows), { downloadBytes: 200e6, neededBytes: 500e6, isUpTo: false });
  assert.deepEqual(updates.countUpdate([]), { downloadBytes: 0, neededBytes: 0, isUpTo: false });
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

const { describeDownload, joinDownloadFacts } = require('../../src/ai-addon/download-facts');
const factsOf = (kind, bytes) => describeDownload(() => [{ kind, sizeBytes: bytes, urls: [`https://huggingface.co/x/${kind}`], repository: 'x', revision: '1', license: 'MIT' }]);
const CHECK_FACTS = factsOf('language', 5.8e6);
const english = { onboardingCompleted: true, recordingLanguages: ['en'], transcriptionLanguage: 'en' };
const needed = (status = 'not-installed') => ({ status, downloadFacts: CHECK_FACTS, requiredFreeBytes: 15e6 });
const CHECK = 'language-check';

test('the language check has a row of its own when a model is fine and its files are not there', () => {
  const { rows, removals, unknown } = plan(english, { [PARAKEET]: 'installed' }, { languageCheck: needed() });
  assert.deepEqual([rows.length, removals, unknown], [1, [], []]);
  const [row] = rows;
  assert.deepEqual([row.key, row.name, row.checked, row.canRemove, row.operation, row.countedBytes], [CHECK, 'Language check', true, false, 'install', 5.8e6]);
  assert.equal(row.reason, 'Warns you if a recording doesn’t match the selected language.');
  assert.deepEqual(updates.countUpdate(rows), { downloadBytes: 5.8e6, neededBytes: 15e6, isUpTo: false });
  assert.equal(plan(english, { [PARAKEET]: 'installed' }, { languageCheck: needed('repair-required') }).rows[0].operation, 'repair');
});

test('no row for the language check without a model that is fine, or while its state is good or not known', () => {
  const listed = (states, languageCheck) => plan(english, states, { languageCheck }).rows.map((row) => row.key);
  assert.deepEqual(listed({}, needed()), []);
  assert.deepEqual(listed({ [PARAKEET]: 'needs-repair' }, needed()), [`repair:${PARAKEET}`]);
  for (const status of ['ready', 'unsupported', 'unknown']) assert.deepEqual(listed({ [PARAKEET]: 'installed' }, { ...needed(status), downloadFacts: null }), [], status);
  assert.deepEqual(listed({ [PARAKEET]: 'installed' }, null), []);
  // What is not known keeps the review open, but only for somebody who has a use for it.
  const unknownOf = (states, languageCheck) => plan(english, states, { languageCheck }).unknown;
  assert.deepEqual([unknownOf({ [PARAKEET]: 'installed' }, { status: 'unknown' }), unknownOf({ [PARAKEET]: 'installed' }, null), unknownOf({}, null)], [[CHECK], [CHECK], []]);
  // A version of Parakeet v3 beside a chosen one that is not set up is a model too.
  assert.deepEqual(plan(english, {}, { languageCheck: needed(), hasOtherModel: true }).rows.map((row) => row.key), [CHECK]);
});

test('the row of the language check comes and goes with the tick of a row that brings its files, and nothing counts twice', () => {
  const both = joinDownloadFacts(factsOf('model', 40e6), CHECK_FACTS);
  const states = { [PARAKEET]: 'installed', [BIG]: 'needs-repair' };
  const at = (unticked, more = {}) => plan({ ...english, recordingLanguages: ['en'] }, states, {
    languageCheck: needed(), unticked: new Set(unticked), getFacts: () => both,
    getRow: (id) => ({ ...view(states)(id), sizeBytes: both.totalBytes, requiredFreeBytes: 60e6 }), ...more,
  }).rows;
  const total = (rows) => updates.countUpdate(rows.filter((row) => row.checked)).downloadBytes;
  assert.deepEqual([at([]).map((row) => row.key), total(at([]))], [[`repair:${BIG}`], 45.8e6]);
  const alone = at([`repair:${BIG}`]);
  assert.deepEqual([alone.map((row) => row.key), total(alone), alone.map((row) => row.countedBytes)], [[`repair:${BIG}`, CHECK], 5.8e6, [45.8e6, 5.8e6]]);
  const none = at([`repair:${BIG}`, CHECK]);
  assert.deepEqual([none[1].checked, none[1].result, total(none)], [false, 'Won’t be offered again. It will be included the next time you download or repair a model.', 0]);
  assert.deepEqual(updates.declineRows(english, none), { declinedLanguageCheck: true }, 'the unticked Repair is not stored');
  // Speaker Identification does not bring them, and a better model that is there already brings nothing.
  const speakers = { key: 'speakers', engine: 'speakers', kind: 'repair', name: 'Speaker Identification', sizeBytes: 1e6 };
  assert.deepEqual(plan(english, { [PARAKEET]: 'installed' }, { languageCheck: needed(), parts: [speakers] }).rows.map((row) => row.key), ['speakers', CHECK]);
  const persian = plan(oldPersian(), { [BIG]: 'installed', 'tinyasr-fa': 'installed' }, { languageCheck: needed() });
  assert.deepEqual(persian.rows.map((row) => row.key), ['better:tinyasr-fa', CHECK]);
  assert.deepEqual(plan(oldPersian(), { [BIG]: 'installed' }, { languageCheck: needed() }).rows.map((row) => row.key), ['better:tinyasr-fa']);
});

test('a language check that was unticked is turned down for good, but not the repair of damaged files', () => {
  const at = (settings, status, unticked = []) => plan(settings, { [PARAKEET]: 'installed' }, { languageCheck: needed(status), unticked: new Set(unticked) });
  assert.equal(updates.declineRows(english, at(english, 'not-installed').rows), null, '"Later" with the tick turns nothing down');
  const declined = { ...english, ...updates.declineRows(english, at(english, 'not-installed', [CHECK]).rows) };
  assert.deepEqual([at(declined, 'not-installed').rows, at(declined, 'unknown').unknown], [[], []]);
  const [damaged] = at(declined, 'repair-required', [CHECK]).rows;
  assert.deepEqual([damaged.operation, damaged.result], ['repair', 'The download will be offered again.']);
  assert.equal(updates.declineRows(english, [damaged]), null);
  // Together with a better model that is turned down, both are stored.
  const persian = plan(oldPersian(), { [BIG]: 'installed' }, { languageCheck: needed(), unticked: new Set(['better:tinyasr-fa', CHECK]) });
  assert.deepEqual(updates.declineRows(oldPersian(), persian.rows), { declinedLanguageCheck: true, declinedLanguageModels: { fa: 'tinyasr-fa' } });
});

test('the line on Home says what is wrong with a model only when something is', () => {
  const line = (rows, removals = []) => updates.describeHomeLine({ rows, removals });
  const model = { key: 'speakers' };
  assert.equal(line([{ key: CHECK }]), 'Language check update available.');
  assert.equal(line([model, { key: CHECK }]), 'Transcription or Summaries & Chat needs attention.');
  assert.equal(line([], [{ key: 'old' }]), 'Transcription or Summaries & Chat needs attention.');
  assert.equal(line([{ key: CHECK }], [{ key: 'old', locked: true }]), 'Language check update available.', 'an old model that has to wait is no news');
  assert.equal(line([], [{ key: 'old', locked: true }]), 'Transcription or Summaries & Chat needs attention.');
  assert.equal(line([model, model]), 'Transcription or Summaries & Chat needs attention.');
});
