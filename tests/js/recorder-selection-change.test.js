'use strict';

/** The language that is changed while a recording runs: what main sends, when it counts, and what is saved. */

const assert = require('node:assert/strict');
const test = require('node:test');
const { createStartHarness, flush } = require('./recorder-start-harness');

const EVENT = { sender: {} };
const FIRST = { engine: 'parakeet', language: 'de' };
const JAPANESE = { engine: 'tinyasr', modelId: 'tinyasr-ja', language: 'ja' };
const BOKMAL = { engine: 'tinyasr', modelId: 'tinyasr-nl-sv-no-da-is-af', language: 'nb' };

const change = (h, transcriptionSelection, sessionId = 1) => (
  h.handlers['set-recording-transcription-selection'](EVENT, { sessionId, transcriptionSelection }));
const answer = (h, saved) => h.write({ type: 'event', event: 'transcription_selection_changed', message: '', saved });
const sent = (h) => h.log.filter((line) => line.includes('set_transcription_selection'))
  .map((line) => line.slice(line.indexOf('{')));

test('a change counts once the recorder has written it, and a save that main makes itself uses it', async (t) => {
  const h = createStartHarness(t);
  await h.record({ transcriptionSelection: FIRST });
  const first = h.state().request;
  const pending = change(h, BOKMAL);
  await flush();
  const [line] = sent(h);
  assert.match(line, /^[\x20-\x7e]+$/, 'the recorder may read another code page');
  assert.equal(JSON.parse(line).variant.includes('Bokmål'), true);
  assert.deepEqual(h.state().request, first, 'a crash now would find the first one in the capture');
  await answer(h, true);
  const { success, transcriptionSelection } = await pending;
  assert.equal(success, true);
  assert.deepEqual(transcriptionSelection, JSON.parse(line));
  assert.deepEqual(h.state().request, transcriptionSelection);

  await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12, endReason: 'desktop_lost' });
  await h.close(0);
  await flush();
  assert.equal(h.meetings[0].transcriptionRequest.language, 'nb');
  assert.equal(h.meetings[0].language, 'nb');
});

test('two changes are answered in their order, and one that could not be written keeps the one before', async (t) => {
  const h = createStartHarness(t);
  await h.record({ transcriptionSelection: FIRST });
  const changes = [change(h, JAPANESE), change(h, BOKMAL)];
  await flush();
  await answer(h, true);
  await answer(h, false);
  const [one, two] = await Promise.all(changes);
  assert.deepEqual([one.transcriptionSelection.language, two.success, two.code], ['ja', false, 'RECORDING_LANGUAGE_NOT_SAVED']);
  assert.equal(h.state().request.language, 'ja');
  await answer(h, true);
  assert.equal(h.state().request.language, 'ja', 'an answer nobody waits for changes nothing');
});

test('a change just before Stop is in the result, also when its answer never came', async (t) => {
  const h = createStartHarness(t);
  await h.record({ transcriptionSelection: FIRST });
  const pending = change(h, JAPANESE);
  await flush();
  const stopping = h.handlers['stop-recording'](EVENT);
  await flush();
  assert.equal((await change(h, BOKMAL)).code, 'RECORDING_NOT_ACTIVE', 'Stop was pressed');
  assert.match(h.log.filter((line) => line.startsWith('stdin')).join('\n'), /set_transcription_selection .*\n.*stop$/);
  const [line] = sent(h);
  await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12, transcriptionSelection: JSON.parse(line) });
  await h.close(0);
  assert.equal((await stopping).transcriptionSelection.language, 'ja');
  assert.equal((await pending).code, 'RECORDING_NOT_ACTIVE');
});

test('only the running recording takes a change, and only one that this computer knows', async (t) => {
  const h = createStartHarness(t);
  assert.equal((await change(h, JAPANESE)).code, 'RECORDING_NOT_ACTIVE');
  await h.record({ transcriptionSelection: FIRST, audioOnly: true });
  assert.equal((await change(h, JAPANESE, 2)).code, 'RECORDING_SESSION_MISMATCH');
  assert.equal((await change(h, null)).success, false);
  assert.equal((await change(h, { engine: 'parakeet', language: 'fa' })).success, false);
  assert.deepEqual(sent(h), []);
  // Audio only is fixed at the start. The language is only kept for later.
  const pending = change(h, JAPANESE);
  await flush();
  await answer(h, true);
  assert.equal((await pending).success, true);
  assert.deepEqual([h.state().request.language, h.state().audioOnly], ['ja', true]);
});

test('a page that is not the app changes nothing', async (t) => {
  const refused = createStartHarness(t, { overrides: { assertTrustedRendererSender: (event) => { if (event.isStranger) throw new Error('Refused.'); } } });
  await refused.record({ transcriptionSelection: FIRST });
  const refusal = assert.rejects(async () => refused.handlers['set-recording-transcription-selection']({ isStranger: true }, { sessionId: 1, transcriptionSelection: JAPANESE }), /Refused/);
  await flush();
  assert.deepEqual(sent(refused), []);
  await refusal;
});

test('the state that a reloaded page reads names the language of the recording', async (t) => {
  const h = createStartHarness(t);
  await h.record({ transcriptionSelection: FIRST });
  const read = () => h.handlers['get-recording-state'](EVENT);
  assert.equal((await read()).transcriptionSelection.language, 'de');
  const pending = change(h, JAPANESE);
  await flush();
  assert.equal((await read()).transcriptionSelection.language, 'de', 'not written yet');
  await answer(h, true);
  await pending;
  assert.equal((await read()).transcriptionSelection.language, 'ja');
  await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
  await h.close(0);
  await flush();
  assert.equal((await read()).transcriptionSelection, null);
});

test('a killed process or closed stdin refuses a change without writing', async (t) => {
  for (const [label, mutate] of [
    ['killed', (proc) => { proc.killed = true; }],
    ['destroyed', (proc) => { proc.stdin.destroyed = true; }],
    ['writableEnded', (proc) => { proc.stdin.writableEnded = true; }],
  ]) {
    await t.test(label, async (st) => {
      const h = createStartHarness(st);
      await h.record({ transcriptionSelection: FIRST });
      mutate(h.procs[0]);
      const result = await change(h, JAPANESE);
      assert.equal(result.success, false);
      assert.equal(result.code, 'RECORDING_NOT_ACTIVE');
      assert.deepEqual(sent(h), []);
      assert.equal(h.state().request.language, 'de');
    });
  }
});

test('a synchronous stdin.write failure returns not active and drops the pending entry', async (t) => {
  const h = createStartHarness(t);
  await h.record({ transcriptionSelection: FIRST });
  const originalWrite = h.procs[0].stdin.write;
  h.procs[0].stdin.write = () => {
    throw new Error('EPIPE');
  };
  const failed = await change(h, JAPANESE);
  assert.equal(failed.success, false);
  assert.equal(failed.code, 'RECORDING_NOT_ACTIVE');
  assert.equal(h.state().request.language, 'de');
  // A later saved reply must not pick up the dropped failed entry.
  h.procs[0].stdin.write = originalWrite;
  await answer(h, true);
  assert.equal(h.state().request.language, 'de');
});
