'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SUMMARY_LANGUAGE_NAMES } = require('../../src/summary-language-policy');

const DATA_FILE = path.join(__dirname, '../../backend/summaries/language_label_data.py');

test('the weekday names of every summary language are the ones of Intl, Monday to Sunday', () => {
  const table = /^WEEKDAYS: [^{]*\{\r?\n([\s\S]*?)^\}/m.exec(fs.readFileSync(DATA_FILE, 'utf8'))[1];
  const rows = [...table.matchAll(/^ {4}"([a-z]+)": "([^"]+)",\r?$/gm)].map(([, code, names]) => [code, names.split(' | ')]);
  assert.deepEqual(rows.map(([code]) => code), Object.keys(SUMMARY_LANGUAGE_NAMES));
  for (const [code, names] of rows) {
    const format = new Intl.DateTimeFormat(code, { weekday: 'long', timeZone: 'UTC' });
    // A Node without this language would answer in English and prove nothing.
    assert.equal(format.resolvedOptions().locale, code);
    // 1 January 2024 was a Monday.
    assert.deepEqual(names, [1, 2, 3, 4, 5, 6, 7].map((day) => format.format(new Date(Date.UTC(2024, 0, day)))), code);
  }
});
