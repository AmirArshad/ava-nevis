const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ONBOARDING_VERSION,
  VALID_CAPTURE_MODES,
  VALID_DEFAULT_EXPORT_FORMATS,
  DEFAULT_SETTINGS_PREFERENCES,
  normalizeSettingsPreferences,
  buildPortableSettingsSnapshot,
  formatStorageBytes,
  buildStorageBreakdownRows,
  buildRetiredWhisperCacheRows,
} = require('../../src/renderer/settings-preferences-helpers');

test('exports expected capture modes, export formats, onboarding version, and defaults', () => {
  assert.equal(ONBOARDING_VERSION, 1);
  assert.deepEqual(VALID_CAPTURE_MODES, ['mic-and-desktop', 'mic-only', 'desktop-only']);
  assert.deepEqual(VALID_DEFAULT_EXPORT_FORMATS, ['md', 'txt', 'json', 'srt', 'vtt']);
  assert.deepEqual(DEFAULT_SETTINGS_PREFERENCES, {
    defaultCaptureMode: 'mic-and-desktop',
    language: 'en',
    model: 'small',
    defaultExportFormat: 'md',
    exportIncludeTimestamps: true,
    exportIncludeSpeakers: true,
    summaryLanguage: 'recording',
  });
});

test('normalizeSettingsPreferences fills defaults and preserves unrelated keys', () => {
  const normalized = normalizeSettingsPreferences({
    hasRecordedBefore: true,
    summaryProfile: 'detailed',
    activeEngine: 'whisper',
    whisper: { language: 'fr', modelSize: 'medium' },
    defaultCaptureMode: 'mic-only',
    defaultExportFormat: 'SRT',
    exportIncludeTimestamps: false,
    exportIncludeSpeakers: false,
  });

  assert.equal(normalized.defaultCaptureMode, 'mic-only');
  assert.equal(normalized.language, 'fr');
  assert.equal(normalized.model, 'medium');
  assert.equal(normalized.defaultExportFormat, 'srt');
  assert.equal(normalized.exportIncludeTimestamps, false);
  assert.equal(normalized.exportIncludeSpeakers, false);
  assert.equal(normalized.hasRecordedBefore, true);
  assert.equal(normalized.summaryProfile, 'detailed');
  assert.deepEqual(normalized.whisper, { language: 'fr', modelSize: 'medium' });
});

test('normalizeSettingsPreferences falls back safely on invalid values', () => {
  const normalized = normalizeSettingsPreferences({
    defaultCaptureMode: 'unknown-mode',
    language: '   ',
    model: 'tiny',
    defaultExportFormat: 'docx',
    exportIncludeTimestamps: 'yes',
    exportIncludeSpeakers: null,
  });

  assert.equal(normalized.defaultCaptureMode, 'mic-and-desktop');
  assert.equal(normalized.language, 'en');
  assert.equal(normalized.model, 'small');
  assert.equal(normalized.defaultExportFormat, 'md');
  assert.equal(normalized.exportIncludeTimestamps, true);
  assert.equal(normalized.exportIncludeSpeakers, true);
});

test('normalizeSettingsPreferences normalizes mic+desktop alias and large model', () => {
  const normalized = normalizeSettingsPreferences({
    defaultCaptureMode: 'mic+desktop',
    model: 'large',
    defaultExportFormat: '.vtt',
  });

  assert.equal(normalized.defaultCaptureMode, 'mic-and-desktop');
  assert.equal(normalized.model, 'large-v3');
  assert.equal(normalized.defaultExportFormat, 'vtt');

  assert.equal(normalizeSettingsPreferences({ defaultExportFormat: 'JSON' }).defaultExportFormat, 'json');
  assert.equal(normalizeSettingsPreferences({ defaultExportFormat: '.json' }).defaultExportFormat, 'json');
});

test('buildPortableSettingsSnapshot strips secrets, tokens, paths, and local device IDs', () => {
  const snapshot = buildPortableSettingsSnapshot({
    defaultCaptureMode: 'desktop-only',
    language: 'de',
    model: 'large-v3',
    defaultExportFormat: 'txt',
    exportIncludeTimestamps: false,
    exportIncludeSpeakers: true,
    summaryProfile: 'concise',
    micId: 'alsa_input.pci-0000',
    micDevice: { id: '3', name: 'Mina’s headset', hostApi: 'Core Audio' },
    desktopDevice: { id: '-1', name: 'System Audio' },
    desktopId: 'alsa_output.pci-0000.monitor',
    hfToken: 'hf_secret_123',
    apiSecret: 'top-secret',
    dataDir: '/Users/alice/Library/Application Support/AvaNevis',
    exportPath: '/tmp/out.zip',
    nested: {
      safeFlag: true,
      accessToken: 'abc',
      cacheFolder: '/var/tmp',
    },
  });

  assert.equal(snapshot.defaultCaptureMode, 'desktop-only');
  assert.equal(snapshot.language, 'de');
  assert.equal(snapshot.model, 'large-v3');
  assert.equal(snapshot.defaultExportFormat, 'txt');
  assert.equal(snapshot.exportIncludeTimestamps, false);
  assert.equal(snapshot.exportIncludeSpeakers, true);
  assert.equal(snapshot.summaryProfile, 'concise');
  assert.equal(snapshot.micId, undefined);
  assert.equal(snapshot.micDevice, undefined);
  assert.equal(snapshot.desktopDevice, undefined);
  assert.equal(snapshot.desktopId, undefined);
  assert.equal(snapshot.hfToken, undefined);
  assert.equal(snapshot.apiSecret, undefined);
  assert.equal(snapshot.dataDir, undefined);
  assert.equal(snapshot.exportPath, undefined);
  assert.deepEqual(snapshot.nested, { safeFlag: true });
});

test('normalizeSettingsPreferences normalizes onboardingCompleted and onboardingVersion safely', () => {
  const empty = normalizeSettingsPreferences({});
  assert.equal(empty.onboardingCompleted, false);
  assert.equal(empty.onboardingVersion, 0);

  const completed = normalizeSettingsPreferences({
    onboardingCompleted: true,
    onboardingVersion: 1,
  });
  assert.equal(completed.onboardingCompleted, true);
  assert.equal(completed.onboardingVersion, 1);

  const stringVersion = normalizeSettingsPreferences({
    onboardingCompleted: true,
    onboardingVersion: '2',
  });
  assert.equal(stringVersion.onboardingCompleted, true);
  assert.equal(stringVersion.onboardingVersion, 2);

  for (const invalid of [
    { onboardingCompleted: 'yes', onboardingVersion: -1 },
    { onboardingCompleted: 1, onboardingVersion: 1.5 },
    { onboardingCompleted: null, onboardingVersion: Number.NaN },
    { onboardingCompleted: undefined, onboardingVersion: 'abc' },
    { onboardingCompleted: false, onboardingVersion: true },
  ]) {
    const normalized = normalizeSettingsPreferences(invalid);
    assert.equal(normalized.onboardingCompleted, false);
    assert.equal(normalized.onboardingVersion, 0);
  }

  // Portable snapshot omits machine-local onboarding completion state so a new device can run setup.
  const snapshot = buildPortableSettingsSnapshot({
    defaultCaptureMode: 'mic-only',
    onboardingCompleted: true,
    onboardingVersion: 1,
  });
  assert.equal(snapshot.onboardingCompleted, undefined);
  assert.equal(snapshot.onboardingVersion, undefined);
});

test('the reminder before the first recording counts as seen only when it was stored as true, and stays on this computer', () => {
  // The settings of an earlier version do not have the key, and nothing else in them stands for it.
  for (const settings of [undefined, null, {}, { hasRecordedBefore: true, onboardingCompleted: true, onboardingVersion: 1 },
    { recordingReminderSeen: false }, { recordingReminderSeen: 'true' }, { recordingReminderSeen: 1 }, { recordingReminderSeen: null }]) {
    assert.equal(normalizeSettingsPreferences(settings).recordingReminderSeen, false, JSON.stringify(settings));
  }
  assert.equal(normalizeSettingsPreferences({ recordingReminderSeen: true }).recordingReminderSeen, true);
  for (const recordingReminderSeen of [true, false, 'yes']) {
    assert.equal('recordingReminderSeen' in buildPortableSettingsSnapshot({ recordingReminderSeen }), false);
  }
});

test('normalizeSettingsPreferences and portable snapshot prefer transcriptionLanguage over legacy whisper.language', () => {
  const normalized = normalizeSettingsPreferences({
    transcriptionLanguage: 'fr',
    whisper: { language: 'en', modelSize: 'small' },
  });
  assert.equal(normalized.language, 'fr');
  const snapshot = buildPortableSettingsSnapshot({
    transcriptionLanguage: 'auto',
    whisper: { language: 'en', modelSize: 'small' },
  });
  assert.equal(snapshot.language, 'auto');
});

test('formatStorageBytes formats bytes across units accurately', () => {
  assert.equal(formatStorageBytes(0), '0 B');
  assert.equal(formatStorageBytes(-10), '0 B');
  assert.equal(formatStorageBytes(Number.NaN), '0 B');
  assert.equal(formatStorageBytes(512), '512 B');
  assert.equal(formatStorageBytes(Math.round(12.4 * 1000)), '12.4 KB');
  assert.equal(formatStorageBytes(Math.round(340.2 * 1000 * 1000)), '340.2 MB');
  assert.equal(formatStorageBytes(Math.round(2.15 * 1000 * 1000 * 1000)), '2.15 GB');
  assert.equal(formatStorageBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatStorageBytes(1024 ** 3), '1.07 GB');
  // A number that rounds to 1,000 belongs to the next unit.
  assert.deepEqual([999, 999.6, 1000, 999_949, 999_999, 999_949_999, 999_999_999, 999_994_999_999, 999_999_999_999, 5e15].map(formatStorageBytes),
    ['999 B', '1.0 KB', '1.0 KB', '999.9 KB', '1.0 MB', '999.9 MB', '1.00 GB', '999.99 GB', '1.00 TB', '5000.00 TB']);
});

test('buildStorageBreakdownRows builds structured display rows for all categories', () => {
  const rows = buildStorageBreakdownRows({
    recordings: 1000 * 1000 * 50,
    chat: 1000 * 24,
    searchIndex: 1000 * 512,
    aiModels: 1000 * 1000 * 1000 * 2,
    transientCaches: 0,
  });

  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((r) => [r.id, r.label, r.formattedBytes]),
    [
      ['recordings', 'Recordings', '50.0 MB'],
      ['chat', 'Chat history', '24.0 KB'],
      ['searchIndex', 'Search index', '512.0 KB'],
      ['aiModels', 'AI models & runtimes', '2.00 GB'],
      ['transientCaches', 'Transient caches', '0 B'],
    ],
  );
});

test('buildRetiredWhisperCacheRows lists only exact retired Whisper repo folders', () => {
  assert.deepEqual(buildRetiredWhisperCacheRows(null), []);
  assert.deepEqual(buildRetiredWhisperCacheRows({}), []);
  const rows = buildRetiredWhisperCacheRows({
    retiredWhisperCaches: [
      { id: 'models--Systran--faster-whisper-small', path: '/h/.cache/huggingface/hub/models--Systran--faster-whisper-small', bytes: 1000 * 1000 * 484 },
      { id: 'models--guillaumekln--faster-whisper-large-v3', path: '/x', bytes: 0 },
      { id: 'models--other--tool', path: '/y', bytes: 5 },
      { id: '../models--Systran--faster-whisper-small', path: '/z', bytes: 5 },
      null,
    ],
  });
  assert.deepEqual(rows.map((row) => [row.id, row.label, row.formattedBytes]), [
    ['models--Systran--faster-whisper-small', 'Whisper small (Systran)', '484.0 MB'],
    ['models--guillaumekln--faster-whisper-large-v3', 'Whisper large-v3 (guillaumekln)', '0 B'],
  ]);
});

test('"Your languages": a missing list stays missing, an emptied one stays empty, and codes are cleaned', () => {
  assert.equal('recordingLanguages' in normalizeSettingsPreferences({}), false, 'never filled in');
  assert.equal('recordingLanguages' in normalizeSettingsPreferences({ recordingLanguages: 'it' }), false);
  assert.deepEqual(normalizeSettingsPreferences({ recordingLanguages: [] }).recordingLanguages, []);
  assert.deepEqual(
    normalizeSettingsPreferences({ recordingLanguages: [' IT ', 'fil', 'it', '', null, 'not a code'] }).recordingLanguages,
    ['it', 'fil'],
  );
});

test('the summary language follows the recording unless a language is chosen', () => {
  for (const value of [undefined, null, '', 7, 'same as before']) {
    assert.equal(normalizeSettingsPreferences({ summaryLanguage: value }).summaryLanguage, 'recording');
  }
  // 'recording' is no language code, so the check of the code also keeps it.
  assert.equal(normalizeSettingsPreferences({ summaryLanguage: 'recording' }).summaryLanguage, 'recording');
  assert.equal(normalizeSettingsPreferences({ summaryLanguage: ' EN ' }).summaryLanguage, 'en');
});
