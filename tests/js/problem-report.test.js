'use strict';

// The draft of an email about a summary or an answer: what stands in it, that the page can add nothing to it, and
// what the page hears when no mail program opens.

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerProblemReportIpc } = require('../../src/main/problem-report');
const { isTrustedExternalUrl } = require('../../src/main-process/url-and-legal-helpers');

const MODEL = 'gemma-4-12b';

function open({ platform = 'win32', mailProgram = 'Mail', openExternal = async () => {}, systemVersion = '10.0.26100', isTrusted = true } = {}) {
  const opened = [];
  let handler;
  registerProblemReportIpc({ handle: (channel, run) => { assert.equal(channel, 'open-problem-report'); handler = run; } }, {
    app: { getVersion: () => '0.5.7', getApplicationNameForProtocol: (url) => { assert.equal(url, 'mailto:support@avanevis.com'); return mailProgram; } },
    shell: { openExternal: async (url) => { opened.push(url); return openExternal(url); } },
    assertTrustedRendererSender: () => { if (!isTrusted) throw new Error('Untrusted IPC sender.'); },
    platform, arch: 'x64', getSystemVersion: () => systemVersion,
  });
  return { opened, ask: (request) => handler({}, request) };
}

const read = (address) => {
  const url = new URL(address);
  return { to: url.pathname, keys: [...url.searchParams.keys()], subject: url.searchParams.get('subject'), body: url.searchParams.get('body') };
};

test('the draft goes to the support address and holds the version, the system and the model, and nothing else', async () => {
  const { opened, ask } = open();
  assert.deepEqual(await ask({ modelId: MODEL }), { opened: true });
  assert.equal(opened.length, 1);
  assert.deepEqual(read(opened[0]), {
    to: 'support@avanevis.com', keys: ['subject', 'body'], subject: 'AvaNevis problem report',
    body: `What went wrong?\r\n\r\n\r\n\r\nAvaNevis: 0.5.7\r\nOperating system: Windows 10.0.26100 (x64)\r\nModel: Gemma 4 12B (${MODEL})`,
  });
  assert.ok(!/[+ ]/.test(opened[0]), 'a mail program would show a plus');
});

test('the page cannot put a text, a header or another address into the draft', async () => {
  const { opened, ask } = open();
  const without = (await ask({}), opened.pop());
  assert.match(read(without).body, /Model: Not recorded$/);
  for (const modelId of [
    'My secret recording', `${MODEL}&bcc=other@example.com`, `${MODEL}\r\nBcc: other@example.com`, `${MODEL} `, '__proto__', 7, null, {}, [MODEL], '../../etc/passwd',
  ]) {
    assert.deepEqual(await ask({ modelId, to: 'other@example.com', subject: 'x', body: 'My secret recording', url: 'https://example.com' }), { opened: true });
    assert.equal(opened.pop(), without, String(modelId));
  }
  await ask(null);
  assert.equal(opened.pop(), without);
  // The way of the ordinary links stays closed for a draft.
  assert.equal(isTrustedExternalUrl(without), false);
  await assert.rejects(open({ isTrusted: false }).ask({ modelId: MODEL }), /Untrusted/);
});

test('a retired model is named, and the system by its plain version', async () => {
  const { opened, ask } = open({ platform: 'linux', systemVersion: '7.4.0-6-maya-laptop' });
  await ask({ modelId: require('../../src/ai-addon/catalog/retired-summary-models').RETIRED_SUMMARY_MODELS[0].id });
  assert.match(read(opened[0]).body, /\r\nOperating system: Linux 7\.4\.0 \(x64\)\r\nModel: (?!Not recorded)/);
  const mac = open({ platform: 'darwin', systemVersion: '26.2' });
  await mac.ask({});
  assert.match(read(mac.opened[0]).body, /Operating system: macOS 26\.2 \(x64\)/);
});

test('without a mail program the answer says so', async () => {
  const refuses = async () => { throw new Error('No application found to open URL'); };
  assert.deepEqual(await open({ openExternal: refuses }).ask({ modelId: MODEL }), { opened: false });
  // On Linux the start of the helper program says nothing, so the system is asked first.
  const linux = open({ platform: 'linux', mailProgram: '' });
  assert.deepEqual(await linux.ask({ modelId: MODEL }), { opened: false });
  assert.deepEqual(linux.opened, []);
  // Elsewhere that name can be missing although a program is there.
  assert.deepEqual(await open({ mailProgram: '' }).ask({ modelId: MODEL }), { opened: true });
});
