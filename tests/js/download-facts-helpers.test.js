'use strict';

/** What a `downloadFacts` object becomes before a person reads it. The facts here are made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  describeDownloadFacts,
  formatDownloadSize,
  formatDownloadSizeExact,
  formatDownloadTotal,
  licenseName,
} = require('../../src/renderer/download-facts-helpers');
const { facts, part, runtimePart, source } = require('./download-facts-fixtures');

test('a size is counted in thousands, trims zeros and is never rounded down to nothing', () => {
  const table = [
    [0, '0 bytes'], [1, '1 KB'], [499, '1 KB'], [1000, '1 KB'], [1499, '1 KB'], [1500, '2 KB'],
    [999499, '999 KB'], [999500, '1 MB'], [1000000, '1 MB'], [10014052, '10 MB'], [632169729, '632.2 MB'],
    [999949999, '999.9 MB'], [999950000, '1 GB'], [1006809760, '1.01 GB'], [1600000000, '1.6 GB'], [2000000000, '2 GB'],
  ];
  for (const [bytes, text] of table) assert.equal(formatDownloadSize(bytes), text, String(bytes));
  for (const notABytesCount of [null, undefined, -1, 1.5, '1000', NaN, Infinity]) {
    assert.equal(formatDownloadSize(notABytesCount), null, String(notABytesCount));
    assert.equal(formatDownloadSizeExact(notABytesCount), null, String(notABytesCount));
  }
});

test('the exact count stands beside the rounded size, grouped with commas', () => {
  assert.equal(formatDownloadSizeExact(1006809760), '1.01 GB (1,006,809,760 bytes)');
  assert.equal(formatDownloadSizeExact(632169729), '632.2 MB (632,169,729 bytes)');
  assert.equal(formatDownloadSizeExact(1), '1 KB (1 byte)');
  assert.equal(formatDownloadSizeExact(0), '0 bytes');
});

test('a total reads as a phrase for a sentence, with "up to" for an upper bound, and nothing when unknown', () => {
  assert.equal(formatDownloadTotal(facts()), '1.02 GB (1,016,823,812 bytes)');
  assert.equal(formatDownloadTotal(facts({ upperBound: true })), 'up to 1.02 GB (1,016,823,812 bytes)');
  for (const unknown of [null, undefined, facts({ totalBytes: null })]) assert.equal(formatDownloadTotal(unknown), null);
});

test('licence strings get their display names, and an unknown one is shown as it is', () => {
  const table = [
    ['CC-BY-4.0', 'CC BY 4.0'], ['Apache-2.0', 'Apache 2.0'], ['apache-2.0', 'Apache 2.0'], ['Apache 2.0', 'Apache 2.0'],
    ['MIT', 'MIT'], ['MIT License', 'MIT'], ['BSD-3-Clause', 'BSD 3-Clause'], ['BSD 3-Clause License', 'BSD 3-Clause'],
    ['3-Clause BSD License', 'BSD 3-Clause'], ['ISC License', 'ISC'],
    ['LicenseRef-NVIDIA-Proprietary', 'NVIDIA proprietary'],
    ['NVIDIA Software License Agreement (wheel LICENSE.txt)', 'NVIDIA Software License Agreement'],
    ['MIT + CC-BY-4.0 + Apache-2.0 (see pack ATTRIBUTION.md)', 'MIT, CC BY 4.0 and Apache 2.0'],
    ['MIT; LLVM OpenMP Apache-2.0 WITH LLVM-exception', 'MIT, Apache 2.0 with LLVM exception'],
    ['llama.cpp MIT; ai-dock build scripts MIT', 'MIT'],
    ['BSD', 'BSD'], ['BSD-2-Clause', 'BSD 2-Clause'],
    ['Apache-2.0 OR BSD-2-Clause', 'Apache-2.0 OR BSD-2-Clause'],
    ['BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0', 'BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0'],
    // A whole licence text never reaches the screen.
    [`Made-up terms.\n${'All rights reserved by nobody. '.repeat(12)}`, 'other terms'],
    ['Two lines\nof it', 'other terms'], ['x'.repeat(61), 'other terms'], ['x'.repeat(60), 'x'.repeat(60)],
    ['Some Future Licence 9', 'Some Future Licence 9'],
    ['NVIDIA proprietary', 'NVIDIA proprietary'],
  ];
  for (const [raw, shown] of table) assert.equal(licenseName(raw), shown, raw);
});

test('two parts: the total, what it is made of, and one line per host and licence', () => {
  const view = describeDownloadFacts(facts());
  assert.deepEqual(view.total, {
    text: 'Download 1.02 GB (1,016,823,812 bytes)', label: 'Download 1.02 GB', exact: '1,016,823,812 bytes',
  });
  assert.equal(view.breakdown, 'Model 1.01 GB · Runtime 10 MB');
  assert.deepEqual(view.sources, ['Model · huggingface.co · Apache 2.0', 'Runtime · github.com · MIT']);
  assert.deepEqual([view.detailsLabel, view.noticesLabel], ['Download details', 'Open third-party notices']);
});

test('the details name each part, its exact bytes, where it comes from and its licence', () => {
  const view = describeDownloadFacts(facts());
  assert.deepEqual(view.parts, [
    {
      heading: 'Model: 1,006,809,760 bytes, 1 file',
      lines: [
        { text: "From AvaNevis's copy · huggingface.co · avanevis/model · revision ", code: 'a'.repeat(40) },
        { text: 'Original: huggingface.co · maker/model · revision ', code: 'b'.repeat(40) },
        { text: 'License: Apache 2.0', code: '' },
      ],
    },
    {
      heading: 'Runtime: 10,014,052 bytes, 1 file',
      lines: [
        { text: 'From github.com · maker/runtime · version ', code: 'v0.8.61' },
        { text: 'License: MIT', code: '' },
      ],
    },
  ]);
});

test('one part has no breakdown line, three parts are named in order', () => {
  assert.equal(describeDownloadFacts(facts({ parts: [part()], totalBytes: 1006809760 })).breakdown, '');
  const three = facts({
    totalBytes: 1017444317,
    parts: [part(), part({ kind: 'vad', bytes: 620505, licenses: ['MIT'] }), part({ kind: 'runtime', bytes: 10014052 })],
  });
  assert.equal(describeDownloadFacts(three).breakdown, 'Model 1.01 GB · Voice detection 621 KB · Runtime 10 MB');
  // Model and voice detection come from one host, but not under one licence.
  assert.deepEqual(describeDownloadFacts(three).sources.slice(0, 2), ['Model, Runtime · huggingface.co · Apache 2.0', 'Voice detection · huggingface.co · MIT']);
});

test('parts with the same host and licences share one source line', () => {
  const view = describeDownloadFacts(facts({ parts: [part(), part({ kind: 'vad', bytes: 1000 })] }));
  assert.deepEqual(view.sources, ['huggingface.co · Apache 2.0']);
  // Beside another line, the shared one names every part it stands for.
  const mixed = describeDownloadFacts(facts({ parts: [part(), part({ kind: 'vad', bytes: 1000 }), runtimePart()] }));
  assert.deepEqual(mixed.sources, ['Model, Voice detection · huggingface.co · Apache 2.0', 'Runtime · github.com · MIT']);
});

test('a runtime of packages is counted, and many licences are summed up', () => {
  const packages = (licenses) => facts({
    parts: [part({
      kind: 'runtime', bytes: 5000000, fileCount: 18, licenses,
      sources: [source({ host: 'files.pythonhosted.org', repository: null, revision: null })],
    })],
    totalBytes: 5000000,
  });
  const two = describeDownloadFacts(packages(['MIT', 'Apache-2.0', 'MIT License']));
  assert.deepEqual(two.sources, ['files.pythonhosted.org · 18 packages · MIT, Apache 2.0']);
  assert.equal(two.parts[0].heading, 'Runtime: 5,000,000 bytes, 18 packages');
  assert.deepEqual(two.parts[0].lines[0], { text: 'From files.pythonhosted.org', code: '' });
  const five = describeDownloadFacts(packages(['MIT', 'Apache-2.0', 'BSD', 'ISC', 'PSF-2.0']));
  assert.deepEqual(five.sources, ['files.pythonhosted.org · 18 packages · several licenses']);
  assert.equal(five.parts[0].lines.at(-1).text, 'License: MIT, Apache 2.0, BSD, ISC, PSF-2.0');
});

test('a part without a recorded licence shows the host alone, and its details point to the notices', () => {
  const view = describeDownloadFacts(facts({ parts: [part({ licenses: [] })] }));
  assert.deepEqual(view.sources, ['huggingface.co']);
  assert.deepEqual(view.parts[0].lines.at(-1), { text: 'License: see third-party notices', code: '' });
});

test('the details list each licence once, eight at most, and a long one only as other terms', () => {
  const long = `Made-up terms.\n${'All rights reserved by nobody. '.repeat(12)}`;
  const names = ['MIT', 'MIT License', long, `${long} again`, 'BSD', 'ISC License', 'PSF-2.0', 'Zlib', 'CC0-1.0', '0BSD', 'MPL-2.0', 'Unlicense'];
  const view = describeDownloadFacts(facts({ parts: [part({ kind: 'runtime', fileCount: 18, licenses: names })] }));
  assert.equal(view.parts[0].lines.at(-1).text, 'License: MIT, other terms, BSD, ISC, PSF-2.0, Zlib, CC0-1.0, 0BSD, and 2 more');
  assert.deepEqual(view.sources, ['huggingface.co · 18 packages · several licenses']);
  assert.equal(JSON.stringify(view).includes('reserved'), false);
});

test('an unknown size is said, never a zero or a partial sum, and the sources still show', () => {
  const unknown = describeDownloadFacts(facts({
    totalBytes: null, parts: [part(), part({ kind: 'runtime', bytes: null, licenses: ['MIT'] })],
  }));
  assert.deepEqual(unknown.total, { text: 'Download size unavailable', label: 'Download size unavailable', exact: '' });
  assert.equal(unknown.breakdown, '', 'no sizes beside an unknown total');
  assert.deepEqual(unknown.sources, ['Model · huggingface.co · Apache 2.0', 'Runtime · huggingface.co · MIT']);
  assert.equal(unknown.parts[1].heading, 'Runtime: size unavailable, 1 file');
  for (const missing of [null, undefined]) {
    assert.deepEqual(describeDownloadFacts(missing), {
      total: { text: 'Download size unavailable', label: 'Download size unavailable', exact: '' },
      breakdown: '', sources: [], parts: [], rulesUrl: '', detailsLabel: 'Download details', noticesLabel: 'Open third-party notices',
    });
  }
});

test('an upper bound says "up to", and nothing left to transfer is a real zero', () => {
  assert.equal(describeDownloadFacts(facts({ upperBound: true })).total.text, 'Download up to 1.02 GB (1,016,823,812 bytes)');
  const nothing = describeDownloadFacts(facts({ totalBytes: 0, parts: [] }));
  assert.deepEqual(nothing.total, { text: 'Download 0 bytes', label: 'Download 0 bytes', exact: '' });
  assert.deepEqual([nothing.breakdown, nothing.sources, nothing.parts], ['', [], []]);
});

test('licence names show only for a part whose licences are confirmed', () => {
  const notices = { text: 'License: see third-party notices', code: '' };
  const view = (flag) => describeDownloadFacts(facts({ parts: [part({ licensesConfirmed: flag })] }));
  assert.deepEqual(view(true).sources, ['huggingface.co · Apache 2.0']);
  assert.deepEqual(view(true).parts[0].lines.at(-1), { text: 'License: Apache 2.0', code: '' });
  for (const flag of [false, undefined, 'true', 1]) {
    assert.deepEqual(view(flag).sources, ['huggingface.co'], String(flag));
    assert.deepEqual(view(flag).parts[0].lines.at(-1), notices, String(flag));
    assert.equal(JSON.stringify(view(flag)).includes('Apache'), false, String(flag));
  }
  const mixed = describeDownloadFacts(facts({ parts: [part({ licensesConfirmed: false }), runtimePart()] }));
  assert.deepEqual(mixed.sources, ['Model · huggingface.co', 'Runtime · github.com · MIT']);
  assert.deepEqual(mixed.parts.map((entry) => entry.lines.at(-1).text), [notices.text, 'License: MIT']);
  // Confirmed with nothing recorded (a runtime nobody wrote a licence down for) names nothing either.
  const none = describeDownloadFacts(facts({ parts: [runtimePart({ licenses: [], licensesConfirmed: true })] }));
  assert.deepEqual(none.sources, ['github.com']);
  assert.deepEqual(none.parts[0].lines.at(-1), notices);
});
