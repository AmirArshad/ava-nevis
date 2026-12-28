'use strict';

/** The head of a stored summary. The texts in the fixture were written by `render_summary_markdown` of the app. */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { stripSummaryHeader } = require('../../src/renderer/summary-header-helpers');
const { loadRendererPage, settle } = require('./renderer-page-helpers');
const stored = require('../fixtures/summaries/made-by-the-app.json');

const BACKEND = path.join(__dirname, '..', '..', 'backend');
const python = [
  path.join(BACKEND, '..', '.venv', process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python3')), 'python3', 'python',
].find((command) => spawnSync(command, ['-c', 'import summaries'], { cwd: BACKEND, timeout: 30_000 }).status === 0);

const english = stored[0];

test('a summary made by the app starts with its text, in every form that the app writes', () => {
  for (const { name, stored: facts, markdown } of stored) {
    const drawn = stripSummaryHeader(markdown, facts);
    const [, , first] = markdown.split('\n');
    assert.equal(drawn.split('\n')[0], first, name);
    assert.doesNotMatch(drawn, /---|2026-12-18T|\*\*/, name);
    // Nothing else is gone.
    assert.ok(markdown.endsWith(drawn.slice(first.length + 1)), name);
    assert.equal(stripSummaryHeader(markdown.replaceAll('\n', '\r\n'), facts), drawn, `${name} with the line ends of Windows`);
  }
});

test('an edit in the text itself keeps the head away and every edited word there', () => {
  const edited = english.markdown.replace('Kestrel comes first', 'Kestrel comes first\n\n---\n\nand **Model:** is a word') + '\n## My notes\n\nMore.\n';
  const drawn = stripSummaryHeader(edited, english.stored);
  assert.equal(drawn, edited.replace('# Summary\n\n', '').replace(/---\n\n\*\*Tag:[^]*?Generated:.*\n\n/, ''));
  assert.match(drawn, /and \*\*Model:\*\* is a word[^]*My notes/);
});

test('a text whose head is not word for word the one of the app is drawn whole', () => {
  const { stored: facts, markdown } = english;
  const changes = {
    'another title': markdown.replace('# Summary', '# Plan for January'),
    'a title of another language': markdown.replace('# Summary', '# Samenvatting'),
    'a line added to the facts': markdown.replace('**Profile:**', '**Room:** 4\n**Profile:**'),
    'a line added after them': markdown.replace(/(\*\*Generated:.*)/, '$1\nChecked by Nadia'),
    'a fact with more words': markdown.replace('Gemma 4 E4B', 'Gemma 4 E4B, checked by Nadia'),
    'another tag': markdown.replace('Phone / Support Call', 'Budget'),
    'a line taken out': markdown.replace(/\*\*Format:.*\n/, ''),
    'words before the title': `Read this first.\n\n${markdown}`,
    'words right under the title': markdown.replace('# Summary\n', '# Summary\nfor Nadia\n'),
    'a rule of another kind': markdown.replace('---', '***'),
    'foreign text': '# Summary\n\nOnly my own words.\n\n---\n\n**Model:** T\n',
    'no text': '',
  };
  for (const [name, text] of Object.entries(changes)) assert.equal(stripSummaryHeader(text, facts), text, name);
  for (const facts2 of [null, undefined, {}, { ...facts, generatedAt: '' }, { ...facts, model: 'Other' }, { ...facts, tag: null }, { ...facts, generatedAt: '2026-12-18T11:02:34.120Z' }]) {
    assert.equal(stripSummaryHeader(markdown, facts2), markdown);
  }
});

test('the words are those that the backend writes, in every language, tag and profile', { skip: python ? false : 'no Python that can load the backend' }, () => {
  const code = `
import json, sys
from summaries.language_labels import LANGUAGE_LABELS, TAG_DISPLAY_LABELS
from summaries.summary_pipeline import render_summary_markdown
profiles = ["concise", "balanced", "detailed", "action-items"]
out = []
for language in LANGUAGE_LABELS:
    for index, tag in enumerate(TAG_DISPLAY_LABELS[language]):
        meta = {"language": language, "tag": tag, "template": "meeting", "profile": profiles[index % 4], "model": "M", "generatedAt": "2026-12-18T11:02:33.120Z"}
        text = render_summary_markdown({"summary": "Text."}, meta)
        out.append([{**meta, "modelProfile": meta["profile"]}, text])
sys.stdout.buffer.write(json.dumps(out).encode("ascii"))`;
  const result = spawnSync(python, ['-c', code], { cwd: BACKEND, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 26 });
  assert.equal(result.status, 0, result.stderr);
  const texts = JSON.parse(result.stdout);
  assert.ok(texts.length > 400);
  for (const [facts, markdown] of texts) assert.equal(stripSummaryHeader(markdown, facts).split('\n')[0], 'Text.', `${facts.language} ${facts.tag}`);
});

test('the page draws the short form, and copies and saves the file as it is', async () => {
  const meeting = {
    id: 'm1', title: 'Studio planning', date: '2026-12-18T10:30:00.000Z', duration: '24:16', transcript: 'Hi.', summary: english.markdown,
    ai: { summary: { ...english.stored, modelId: 'gemma', markdownPath: 'a.md' } },
  };
  const [copied, saved] = [[], []];
  const view = loadRendererPage({
    electronAPI: { getMeeting: async () => structuredClone(meeting), buildFileUrl: String, saveTranscriptAs: async (payload) => { saved.push(payload); } },
    globals: { Event: class { constructor(type) { this.type = type; } }, navigator: { platform: 'Win32', userAgent: '', clipboard: { writeText: async (text) => { copied.push(text); } } } },
  });
  view.document.dispatchEvent = () => true;
  Object.assign(view.byId('audio-player'), { load() {}, pause() {} });
  const { transcript, summary, ...listed } = meeting;
  view.set({ meetings: [listed] });
  await view.page.selectMeeting('m1');
  await settle();
  const drawn = view.byId('meeting-summary');
  assert.equal(drawn.children[0].textContent, 'The group agreed on the order for January. Kestrel comes first, then the forecast.');
  assert.doesNotMatch(drawn.textContent, /Generated|Profile/);
  assert.equal(drawn.dataset.markdown, english.markdown);
  view.page.copyMeetingSummary();
  await view.page.saveMeetingSummaryToFile();
  assert.deepEqual([copied, saved.map(({ content }) => content)], [[english.markdown], [english.markdown]]);
});
