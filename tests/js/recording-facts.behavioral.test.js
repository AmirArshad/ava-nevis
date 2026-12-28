'use strict';

/** The head of the open recording and its transcript, over the page's own scripts. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');
const { buildTranscriptionPlaceholderMarkdown } = require('../../src/main-process/transcription-placeholder');

const HEADER = '# Audio Transcript\n\n**File:** a_b.opus\n**Date:** 2026-12-14 15:15:02\n**Duration:** 1:02:03\n**Language:** English\n**Transcribed with:** Parakeet v3\n\n---\n\n## Transcript\n\n';
const RESULT = { engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v3', artifactRevision: null, device: 'cpu' };

function open(recordings) {
  const stored = recordings.map((recording, index) => ({
    id: `m${index + 1}`, title: 'Budget review', date: '2026-12-14T13:00:00', duration: '62:03', language: 'en',
    transcriptionStatus: 'completed', transcriptionResult: RESULT, ...recording,
  }));
  const copied = [];
  const view = loadRendererPage({
    electronAPI: { getMeeting: async (id) => stored.find((meeting) => meeting.id === id), buildFileUrl: String },
    globals: { Event: class { constructor(type) { this.type = type; } }, navigator: { platform: 'Win32', userAgent: '', clipboard: { writeText: async (text) => { copied.push(text); } } } },
  });
  view.document.dispatchEvent = () => true;
  Object.assign(view.byId('audio-player'), { load() {}, pause() {} });
  view.page.renderMarkdownInto = (element, markdown) => { element.textContent = markdown; };
  // The list does not carry the text.
  view.set({ meetings: stored.map(({ transcript, ...meeting }) => meeting) });
  const row = view.byId('meeting-facts');
  return {
    ...view, stored, copied, row,
    select: async (id) => { await view.page.selectMeeting(id); await settle(); },
    button: () => row.querySelector('.recording-engine-btn'),
    panel: () => row.querySelector('.recording-engine-facts'),
    moreButton: () => row.querySelector('.recording-more-btn'),
    more: () => row.querySelector('.recording-more-facts'),
    /** What the eye sees. */
    text: () => row.querySelector('.recording-facts-text').textContent.replace(row.querySelector('.recording-facts-text .sr-only')?.textContent ?? '', ''),
    lengths: () => row.querySelector('[data-fact="length"]').children.map((part) => [part.textContent, part.getAttribute('aria-hidden')]),
    speakers: () => view.byId('meeting-transcript').querySelectorAll('.history-transcript-speaker').map((speaker) => speaker.textContent),
    words: () => view.byId('meeting-transcript').querySelectorAll('.history-transcript-text').map((text) => text.textContent),
  };
}

test('no header line is drawn as a speaker, a spoken "Date:" stays in its place, and Copy keeps the file as it is', async () => {
  const transcript = `${HEADER}**[00:00 - 00:06]** **Speaker 1:**\nCan we start?\n\n**Date:** we said the 14th\n\n**[00:06 - 00:09]** **Mina:**\nYes.\n`;
  const view = open([{ transcript }]);
  await view.select('m1');
  assert.deepEqual(view.speakers(), ['Speaker 1', 'Date', 'Mina']);
  assert.deepEqual(view.words(), ['Can we start?', 'we said the 14th', 'Yes.']);
  assert.equal(view.byId('history-speaker-count').textContent, '1 speaker');
  assert.equal(view.byId('meeting-transcript').dataset.markdown, transcript);
  view.page.copyMeetingTranscript();
  await settle();
  assert.deepEqual(view.copied, [transcript]);
});

test('a transcript with no complete header at its top is drawn whole', async () => {
  const view = open([{ transcript: '**File:** a_b.opus\n**Date:** 2026-12-14\n\n**[00:00 - 00:06]**\nHello.\n' }]);
  await view.select('m1');
  assert.deepEqual(view.speakers(), ['File', 'Date']);
  assert.deepEqual(view.words(), ['a_b.opus', '2026-12-14', 'Hello.']);
});

test('a transcript without speech shows one sentence and not its header', async () => {
  const view = open([{ transcript: HEADER }, { transcript: `${HEADER}\nNo speech transcribed.\n` }, { transcript: `${HEADER}Only plain words.\n` }]);
  for (const [id, shown] of [['m1', 'No speech transcribed.'], ['m2', 'No speech transcribed.'], ['m3', 'Only plain words.']]) {
    await view.select(id);
    assert.deepEqual(view.speakers(), []);
    assert.equal(view.byId('meeting-transcript').textContent.trim(), shown);
  }
});

test('a recording that the app ended by itself has no transcript, and says why it ended', async () => {
  const reason = 'Desktop audio was lost, so the recording ended early. The audio up to that moment was saved.';
  const transcript = `# Recording Ended Early\n\n**Date:** 2026-12-14T12:00:00.000Z\n**Duration:** 0:12\n\n${reason}\nOpen History to continue with this recording.\n`;
  const waiting = { transcript, transcriptionResult: undefined, transcriptionStatus: 'pending', transcriptionRequest: { engine: 'parakeet', language: 'en' } };
  const view = open([waiting, { ...waiting, transcriptionStatus: 'completed' }, { ...waiting, transcriptionStatus: 'failed', transcriptionError: 'boom' }]);
  view.set({ parakeetEngineStatus: { status: 'ready' } });
  for (const [id, said] of [['m1', /^Queued for transcription\.$/], ['m2', /^This recording has no transcript\.$/], ['m3', /^Transcription failed/]]) {
    await view.select(id);
    const text = view.byId('meeting-transcript').textContent;
    assert.ok(text.startsWith(`${reason} `), text);
    assert.match(text.slice(reason.length + 1), said);
    assert.equal(view.byId('meeting-transcript').dataset.markdown, undefined);
    assert.equal(view.byId('copy-transcript-btn').disabled, true, 'there is nothing to copy');
    assert.equal(view.button().hidden, true);
  }
  assert.equal(view.stored[0].transcript, transcript, 'the stored text stays');
});

test('a note that somebody wrote below is a transcript, and shows its sentences without speakers and without an engine', async () => {
  const sentences = 'Desktop audio was lost, so the recording ended early. The audio up to that moment was saved.\nOpen History to continue with this recording.\nThe budget was agreed.';
  const transcript = `# Recording Ended Early\n\n**Date:** 2026-12-14T12:00:00.000Z\n**Duration:** 0:12\n\n${sentences}\n`;
  const view = open([{ transcript, transcriptionResult: undefined }]);
  await view.select('m1');
  assert.deepEqual([view.speakers(), view.words()], [[], []]);
  assert.equal(view.byId('meeting-transcript').textContent.trim(), sentences);
  assert.equal(view.byId('meeting-transcript').dataset.markdown, transcript);
  assert.equal(view.button().hidden, true);
});

test('the note of a recording that waits for its transcript is never drawn', async () => {
  const notes = [{ status: 'pending' }, { status: 'failed', errorMessage: 'Out of memory.' }, { audioOnly: true }];
  const view = open(notes.map((note) => ({
    transcript: buildTranscriptionPlaceholderMarkdown({ audioPath: 'a.wav', duration: 12, ...note }), transcriptionStatus: 'failed', transcriptionResult: undefined,
  })));
  for (const { id } of view.stored) {
    await view.select(id);
    assert.deepEqual([view.speakers(), view.words()], [[], []]);
    assert.doesNotMatch(view.byId('meeting-transcript').textContent, /Status:|a\.wav|saved successfully/);
    assert.equal(view.button().hidden, true);
  }
});

test('the row reads the recording, and the engine opens in place', async () => {
  const view = open([{ transcript: `${HEADER}Hi.` }]);
  await view.select('m1');
  assert.equal(view.text(), '14 Dec 2026, 13:00·1:02:03·English');
  assert.deepEqual(view.lengths(), [['1:02:03', 'true'], ['1 hour 2 minutes 3 seconds', null]], 'a screen reader hears the units');
  const [button, panel] = [view.button(), view.panel()];
  assert.equal(button.textContent, 'Transcript Parakeet v3▾');
  assert.equal(button.getAttribute('aria-controls'), panel.id);
  assert.deepEqual([button.hidden, button.getAttribute('aria-expanded'), panel.hidden], [false, 'false', true]);

  button.click();
  assert.deepEqual([button.getAttribute('aria-expanded'), panel.hidden], ['true', false]);
  assert.deepEqual(panel.querySelectorAll('dt').map((term) => term.textContent), ['Engine', 'Model', 'Revision', 'Processor used']);
  assert.deepEqual(panel.querySelectorAll('dd').map((value) => value.textContent), ['Parakeet v3', 'parakeet-tdt-0.6b-v3', 'Not recorded', 'CPU']);
  assert.deepEqual(panel.querySelectorAll('.recording-fact-code').map((code) => code.textContent), ['parakeet-tdt-0.6b-v3']);
  assert.deepEqual(panel.querySelectorAll('.recording-fact-missing').map((value) => value.textContent), ['Not recorded']);
  button.click();
  assert.deepEqual([button.getAttribute('aria-expanded'), panel.hidden], ['false', true]);
});

test('a length that is not known stays away until the player knows how long the audio is', async () => {
  const view = open([{ transcript: 'Hi.', duration: '0:00', audioPath: 'a.opus' }, { transcript: 'Ho.', duration: '', audioPath: 'b.opus' }, { transcript: 'Hu.', audioPath: 'c.opus' }]);
  const audio = view.byId('audio-player');
  audio.load = () => { audio.duration = NaN; };
  const loaded = (seconds) => { audio.duration = seconds; audio.fire('durationchange'); };
  view.page.setupCustomAudioPlayer();
  await view.select('m1');
  assert.equal(view.text(), '14 Dec 2026, 13:00·English');
  view.button().click();
  loaded(95.4);
  assert.equal(view.text(), '14 Dec 2026, 13:00·1:35·English');
  assert.equal(view.panel().hidden, false);
  await view.page.refreshMeetingDetails('m1');
  assert.equal(view.text(), '14 Dec 2026, 13:00·1:35·English', 'it stays when the recording is read again');

  const texts = [];
  const { renderRecordingFacts } = view.page;
  view.page.renderRecordingFacts = (meeting) => { renderRecordingFacts(meeting); texts.push(view.text()); };
  await view.select('m2');
  assert.deepEqual([...new Set(texts)], ['14 Dec 2026, 13:00·English'], 'the length of the recording before is never shown');
  loaded(Infinity);
  assert.equal(view.text(), '14 Dec 2026, 13:00·English');
  loaded(3723);
  assert.equal(view.text(), '14 Dec 2026, 13:00·1:02:03·English');

  await view.select('m3');
  loaded(9);
  assert.equal(view.text(), '14 Dec 2026, 13:00·1:02:03·English', 'a stored length is kept');
});

test('Escape closes the engine facts and gives the focus back, and does nothing while they are closed', async () => {
  const view = open([{ transcript: 'Hi.' }]);
  await view.select('m1');
  const [button, panel] = [view.button(), view.panel()];
  assert.equal(button.fire('keydown', { key: 'Escape' }).stopped, false);
  for (const target of [button, panel]) {
    button.click();
    view.document.activeElement = null;
    assert.equal(target.fire('keydown', { key: 'Enter' }).defaultPrevented, false);
    const event = target.fire('keydown', { key: 'Escape' });
    assert.deepEqual([event.defaultPrevented, event.stopped, panel.hidden], [true, true, true]);
    assert.equal(view.document.activeElement, button);
  }
});

test('the engine facts stay open when the same recording is read again, and close for another one', async () => {
  const view = open([{ transcript: 'Hi.' }, { transcript: 'Ho.', transcriptionResult: undefined }, { transcript: '', transcriptionResult: undefined, transcriptionStatus: 'failed' }]);
  await view.select('m1');
  const [button, panel] = [view.button(), view.panel()];
  button.click();
  await view.page.refreshMeetingDetails('m1');
  assert.equal(panel.hidden, false);
  assert.equal(view.button(), button);

  await view.select('m2');
  assert.deepEqual([panel.hidden, button.hidden, button.querySelector('.recording-engine-name').textContent], [true, false, 'Engine not recorded']);
  assert.equal(button.hasAttribute('aria-label'), false);
  await view.select('m3');
  assert.equal(button.hidden, true);
});

const DETAILED = { ...RESULT, computeType: 'int8', detectedLanguage: 'en' };

test('"More details" opens the further facts in place, and is not there when none is stored', async () => {
  const view = open([{ transcript: 'Hi.', transcriptionResult: DETAILED }, { transcript: 'Ho.' }]);
  await view.select('m1');
  view.button().click();
  const [button, more] = [view.moreButton(), view.more()];
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.type, 'button');
  assert.equal(button.getAttribute('aria-controls'), more.id);
  assert.equal(button.querySelector('span[aria-hidden="true"]').textContent, '▾');
  assert.deepEqual([button.parentElement.hidden, button.getAttribute('aria-expanded'), more.hidden], [false, 'false', true]);

  button.click();
  assert.deepEqual([button.getAttribute('aria-expanded'), more.hidden, view.panel().hidden], ['true', false, false]);
  assert.deepEqual(more.querySelectorAll('dt').map((term) => term.textContent), ['Detected language', 'Model precision']);
  assert.deepEqual(more.querySelectorAll('dd').map((value) => value.textContent), ['English', '8-bit integer (int8)']);
  assert.deepEqual(more.querySelectorAll('.recording-fact-code').map((code) => code.textContent), ['int8']);
  button.click();
  assert.deepEqual([button.getAttribute('aria-expanded'), more.hidden], ['false', true]);

  await view.select('m2');
  view.button().click();
  assert.equal(button.parentElement.hidden, true);
});

test('the words typed for Qwen3-ASR stand last, as plain text in their own writing direction', async () => {
  const contextTerms = '<img src=x onerror=alert(1)>, کسترل';
  const view = open([{
    transcript: 'Hi.',
    transcriptionResult: { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', attemptId: 'a1' },
    transcriptionRequest: { engine: 'qwen3-asr', language: 'fa', attemptId: 'a1', contextTerms },
  }]);
  await view.select('m1');
  assert.deepEqual(view.more().querySelectorAll('dt').map((term) => term.textContent), ['Language asked for', 'Custom vocabulary']);
  const [language, words] = view.more().querySelectorAll('dd');
  assert.deepEqual([words.textContent, words.children.length, words.dir, words.parentElement.className], [contextTerms, 0, 'auto', 'recording-fact-typed']);
  assert.notEqual(language.parentElement.className, 'recording-fact-typed');
});

test('"More details" closes with the panel, by its button and by Escape', async () => {
  const view = open([{ transcript: 'Hi.', transcriptionResult: DETAILED }]);
  await view.select('m1');
  const [button, panel, moreButton, more] = [view.button(), view.panel(), view.moreButton(), view.more()];
  for (const close of [() => button.click(), () => panel.fire('keydown', { key: 'Escape' })]) {
    button.click();
    moreButton.click();
    assert.equal(more.hidden, false);
    view.document.activeElement = moreButton;
    close();
    assert.deepEqual([panel.hidden, more.hidden, moreButton.getAttribute('aria-expanded')], [true, true, 'false']);
  }
  assert.equal(view.document.activeElement, button, 'Escape gives the focus back to the engine button');
});

test('"More details" stays open when the same recording is read again, and is closed for another one', async () => {
  const view = open([{ transcript: 'Hi.', transcriptionResult: DETAILED }, { transcript: 'Ho.', transcriptionResult: DETAILED }]);
  await view.select('m1');
  view.button().click();
  view.moreButton().click();
  await view.page.refreshMeetingDetails('m1');
  assert.deepEqual([view.panel().hidden, view.more().hidden], [false, false]);

  await view.select('m2');
  view.button().click();
  assert.deepEqual([view.panel().hidden, view.more().hidden, view.moreButton().getAttribute('aria-expanded')], [false, true, 'false']);
});

test('"More details" is closed when it comes back after the same recording had nothing more to show', async () => {
  const view = open([{ transcript: 'Hi.', transcriptionResult: DETAILED }]);
  await view.select('m1');
  view.button().click();
  view.moreButton().click();
  view.stored[0].transcriptionResult = RESULT;
  await view.page.refreshMeetingDetails('m1');
  assert.deepEqual([view.moreButton().parentElement.hidden, view.panel().hidden], [true, false]);
  view.stored[0].transcriptionResult = DETAILED;
  await view.page.refreshMeetingDetails('m1');
  assert.deepEqual([view.moreButton().parentElement.hidden, view.more().hidden], [false, true]);
});

test('a summary has a button of its own beside the one of the transcript, and none is there without a summary', async () => {
  const summary = { modelId: 'gemma', model: 'Gemma 4 E4B', markdownPath: 'a.md', modelProfile: 'balanced', language: 'en', generatedAt: '2026-12-18T11:02:33' };
  const view = open([{ transcript: 'Hi.', summary: 'Short.', ai: { summary } }, { transcript: 'Ho.' }]);
  await view.select('m1');
  const [button, panel] = [view.row.querySelector('.recording-summary-btn'), view.row.querySelector('.recording-summary-facts')];
  assert.deepEqual([button.hidden, button.textContent, panel.hidden], [false, 'Summary Gemma 4 E4B▾', true]);
  button.click();
  assert.deepEqual([button.getAttribute('aria-expanded'), panel.hidden, view.panel().hidden], ['true', false, true]);
  await view.page.refreshMeetingDetails('m1');
  assert.equal(panel.hidden, false, 'it stays open when the recording is read again');
  view.page.updateSummaryFacts({ id: 'm2' });
  assert.equal(button.textContent, 'Summary Gemma 4 E4B▾', 'a late answer for another recording changes nothing');
  assert.equal(panel.fire('keydown', { key: 'Escape' }).stopped, true);
  assert.deepEqual([panel.hidden, view.document.activeElement === button], [true, true]);
  button.click();
  await view.select('m2');
  assert.deepEqual([button.hidden, panel.hidden, view.button().hidden], [true, true, false]);
});
