'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findBrokenDocLinks } = require('../../scripts/check-doc-links');

test('links to missing files of the repo are found, with their line, and nothing else is', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-doc-links-'));
  try {
    fs.mkdirSync(path.join(root, 'docs', 'guides'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'guides', 'A (1).md'), '# A\n');
    fs.writeFileSync(path.join(root, 'docs', 'start.md'), [
      '[web](https://example.invalid/x.md) [mail](mailto:a@example.invalid) [here](#part) [outside](../../other/x.md)',
      '[file](guides/A%20(1).md#part) [same](<guides/A (1).md>) [folder](guides/) [root](/README.md "title")',
      '`[code](gone.md)`',
      '```md',
      '[example](gone.md)',
      '```',
      '<!-- [comment](gone.md) -->',
      '[gone](gone.md#part) and ![picture](img/none.png "title")',
      '[wrong capital](../readme.md)',
      '<img src="../none.svg" width="1">',
      '[named]: ./none.md',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'README.md'), '[ok](docs/start.md)\n');
    const tracked = ['README.md', 'docs/start.md', 'docs/guides/A (1).md'];
    assert.deepEqual(findBrokenDocLinks(root, tracked).sort(), [
      'docs/start.md:10 ../none.svg',
      'docs/start.md:11 ./none.md',
      'docs/start.md:8 gone.md#part',
      'docs/start.md:8 img/none.png',
      'docs/start.md:9 ../readme.md',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
