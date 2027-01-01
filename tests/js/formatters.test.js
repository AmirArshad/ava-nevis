'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  formatAiAddonProgressText,
  formatBytes,
  formatBytesRoundedUp,
  formatMemoryBytes,
  formatDate,
  formatDayMonthYear,
  formatDayMonthYearAndTime,
  formatRecordingDay,
  formatElapsedDuration,
  formatRecordingLength,
  formatRelativeDate,
  formatStatusLabel,
} = require('../../src/renderer/formatters');

test('formatElapsedDuration switches to hours after 60 minutes', () => {
  assert.equal(formatElapsedDuration(0), '00:00');
  assert.equal(formatElapsedDuration(3599), '59:59');
  assert.equal(formatElapsedDuration(3600), '1:00:00');
  assert.equal(formatElapsedDuration(33000), '9:10:00');
});

test('formatDayMonthYear always gives the year, and nothing for a date that cannot be read', () => {
  assert.equal(formatDayMonthYear(new Date(2026, 11, 14, 9).toISOString()), '14 Dec 2026');
  assert.equal(formatDayMonthYear(new Date(2025, 8, 3, 23, 59).toISOString()), '3 Sep 2025');
  for (const value of [undefined, null, '', 'not a date']) assert.equal(formatDayMonthYear(value), '');
});

test('formatRecordingLength shows hours from one hour on and leaves other texts alone', () => {
  for (const [stored, shown] of [
    ['0:05', '0:05'], ['42:10', '42:10'], ['59:59', '59:59'], ['60:00', '1:00:00'], ['62:03', '1:02:03'],
    ['600:07', '10:00:07'], ['1:02:03', '1:02:03'], ['about an hour', 'about an hour'], ['', ''], [undefined, ''],
  ]) assert.equal(formatRecordingLength(stored), shown);
});

test('formatRecordingLength says nothing for a length that is not known', () => {
  for (const stored of ['0:00', '00:00', '0:00:00', '0', 0, null, ' 0:00 ']) assert.equal(formatRecordingLength(stored), '', String(stored));
  for (const stored of ['0:01', '10:00', '1:00:00']) assert.equal(formatRecordingLength(stored), stored);
});

test('list dates read as the platform writes them with the day first, in the time zone of the moment', async (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const full = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  const thisYear = new Date().getFullYear();
  // Two years, summer and winter time, and times that fall on another day in another zone. Not the last year: around
  // New Year it is still the current one in one of the zones.
  const dates = [0, 1].flatMap((back) => [0, 2, 6, 10].flatMap((month) => ['00:05', '09:30', '12:00', '15:30', '23:59']
    .map((time) => `${thisYear - 2 - back}-${String(month + 1).padStart(2, '0')}-10T${time}:00.000Z`)));
  const seen = new Set();
  for (const name of ['UTC', 'Asia/Tokyo', 'America/New_York', 'UTC']) {
    process.env.TZ = name;
    await new Promise((resolve) => { setImmediate(resolve); });
    const written = dates.map((date) => formatDate(date));
    assert.deepEqual(written, dates.map((date) => new Date(date).toLocaleString('en-US', full)), name);
    assert.deepEqual(dates.map((date) => formatRelativeDate(date)), dates.map((date) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).replace(/^(\w+) (\d+), /, '$2 $1 ')), name);
    assert.deepEqual(dates.map((date) => formatDayMonthYear(date)), dates.map((date) => formatRelativeDate(date)), 'the facts row writes the same day');
    seen.add(written.join());
  }
  if (process.platform !== 'win32') assert.equal(seen.size, 3, 'the zones differ');

  for (const value of [undefined, '', 'not a date', NaN]) {
    assert.equal(formatDate(value), 'Invalid Date');
    assert.equal(formatRelativeDate(value), '');
  }
  assert.equal(formatDate(null), new Date(0).toLocaleString('en-US', full));
});

test('formatRelativeDate leaves the year out for the current year', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 22, 12) });
  assert.equal(formatRelativeDate(new Date(2026, 2, 4, 9)), '4 Mar');
  assert.equal(formatRelativeDate(new Date(2025, 2, 4, 9)), '4 Mar 2025');
  assert.equal(formatRelativeDate(new Date(2026, 2, 5, 9)), '5 Mar');
});

test('formatRelativeDate shows a date that lies ahead, and forgives a clock that is a little behind', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 22, 12) });
  assert.equal(formatRelativeDate(new Date(2026, 11, 22, 12, 0, 59)), 'just now');
  assert.equal(formatRelativeDate(new Date(2026, 11, 22, 12, 2)), '22 Dec');
  assert.equal(formatRelativeDate(new Date(2026, 11, 23, 12)), '23 Dec');
  assert.equal(formatRelativeDate(new Date(2027, 0, 2, 9)), '2 Jan 2027');
});

test('formatStatusLabel maps known statuses and falls back', () => {
  assert.equal(formatStatusLabel('ready'), 'Ready');
  assert.equal(formatStatusLabel('needsAccount'), 'Needs account');
  assert.equal(formatStatusLabel('needsRepair'), 'Needs repair');
  assert.equal(formatStatusLabel('nope'), 'Unknown');
});

test('formatBytes formats decimal byte sizes and formatMemoryBytes keeps binary units', () => {
  assert.equal(formatBytes(0), '0 MB');
  assert.equal(formatBytes(1000), '1 KB');
  assert.equal(formatBytes(1000000), '1 MB');
  assert.equal(formatBytes(1048576), '1 MB');
  assert.equal(formatBytes(5 * 1000 * 1000), '5 MB');
  assert.equal(formatBytes(1000 ** 3), '1 GB');
  assert.equal(formatBytes(1024 ** 3), '1.07 GB');
  assert.equal(formatMemoryBytes(8 * 1024 ** 3), '8.0 GB');
  assert.equal(formatMemoryBytes(16 * 1024 ** 3), '16.0 GB');
});

test('formatBytesRoundedUp never names less than the shortfall ', () => {
  const base = formatBytes(1000) === '1 KB' ? 1000 : 1024;
  const parse = (label) => {
    const [, amount, unit] = label.match(/^(\d+(?:\.\d+)?)\s+(B|KB|MB|GB|TB)$/);
    return Number(amount) * (base ** ['B', 'KB', 'MB', 'GB', 'TB'].indexOf(unit));
  };
  assert.equal(formatBytesRoundedUp(0), '0 MB');
  assert.equal(formatBytesRoundedUp(1), '1 B');
  for (const shortfall of [
    1,
    1024 ** 2 + 1,
    1000 ** 2 + 1,
    1.04e9,
    9.96e9,
    23.4e9,
    23.4e9 + 1,
    5_004_999_999,
    999_950_001,
    1024 ** 3 + 1,
    1000 ** 3 + 1,
  ]) {
    const shown = formatBytesRoundedUp(shortfall);
    assert.ok(parse(shown) >= shortfall, `${shortfall} rounded to ${shown}, which is too small for base ${base}`);
  }
});

test('one download has the same number in its facts, its progress, the downloads list and the storage list', () => {
  const { formatDownloadSize } = require('../../src/renderer/download-facts-helpers');
  const { formatTransferStats } = require('../../src/renderer/ai-addon-ui-helpers');
  const { formatStorageBytes } = require('../../src/renderer/settings-preferences-helpers');
  const { formatUpdateBytes } = require('../../src/renderer/update-notification-helpers');
  const { formatParakeetTransferStats } = require('../../src/renderer/transcription-engine-helpers');
  for (const [bytes, text] of [[670_619_803, '670.6 MB'], [1_006_809_760, '1.01 GB'], [999_960_000, '1 GB'], [8_190_000, '8.2 MB']]) {
    assert.deepEqual([formatBytes, formatDownloadSize, formatStorageBytes, formatUpdateBytes].map((format) => format(bytes)), Array(4).fill(text));
    const stats = { downloadedBytes: 0, totalBytes: bytes };
    assert.deepEqual([formatTransferStats(stats), formatParakeetTransferStats?.(stats) ?? `0 B / ${text}`], Array(2).fill(`0 B / ${text}`));
  }
});

test('formatAiAddonProgressText includes percent and byte progress', () => {
  assert.equal(
    formatAiAddonProgressText({ message: 'Downloading', percent: 42 }),
    'Downloading 42%',
  );
  assert.match(
    formatAiAddonProgressText({
      message: 'Downloading',
      downloadedBytes: 1024,
      totalBytes: 2048,
      percent: 50,
    }),
    /Downloading 1 KB of 2 KB \(50%\)/,
  );
  assert.equal(formatAiAddonProgressText({}), 'Working…');
});

test('formatAiAddonProgressText surfaces speed and ETA when provided', () => {
  const MB = 1024 * 1024;
  assert.equal(
    formatAiAddonProgressText({
      message: 'Downloading model',
      downloadedBytes: 142 * MB,
      totalBytes: 480 * MB,
      speedBytesPerSec: 12.4 * MB,
      etaSeconds: 27,
      percent: 30,
    }),
    'Downloading model · 148.9 MB / 503.3 MB · 13.0 MB/s · 27s left (30%)',
  );
  assert.equal(
    formatAiAddonProgressText({
      message: 'Downloading model',
      downloadedBytes: 142 * MB,
      speedBytesPerSec: 12.4 * MB,
    }),
    'Downloading model · 148.9 MB · 13.0 MB/s',
  );
});

test('formatRecordingDay says today, yesterday or the day, with the year only for another one', () => {
  const now = new Date(2026, 0, 1, 9, 0);
  assert.equal(formatRecordingDay(new Date(2026, 0, 1, 0, 5), now), 'Today · 00:05');
  assert.equal(formatRecordingDay(new Date(2025, 11, 31, 16, 20).toISOString(), now), 'Yesterday · 16:20');
  assert.equal(formatRecordingDay(new Date(2025, 11, 14, 10, 15), now), '14 Dec 2025 · 10:15');
  assert.equal(formatRecordingDay(new Date(2026, 11, 14, 10, 15), new Date(2026, 11, 26)), '14 Dec · 10:15');
  for (const bad of ['', undefined, 'not a date']) assert.equal(formatRecordingDay(bad, now), '');
});

test('formatDayMonthYearAndTime writes the day first, then the time of day, and nothing for no date', () => {
  assert.equal(formatDayMonthYearAndTime(new Date(2026, 11, 29, 10, 0).toISOString()), '29 Dec 2026, 10:00');
  for (const value of [undefined, '', 'not a date']) assert.equal(formatDayMonthYearAndTime(value), '');
});
