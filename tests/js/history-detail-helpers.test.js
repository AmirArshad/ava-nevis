const test = require('node:test');
const assert = require('node:assert/strict');
const { readAppSource } = require('./renderer-source-helpers');
const { factsOf } = require('./download-facts-fixtures');

const {
  buildAiAddonControlState,
  canRunAiAddonControlAction,
  cleanMarkdownText,
  getUnsupportedAiAddonFootprintRows,
  getDiarizationHardwareRequirement,
  getDiarizationSetupMessage,
  getSummaryActionControlState,
  getSummaryGenerationButtonView,
  getSummarySetupMessage,
  buildHomeAiAddonPrompt,
  buildRecordingSpeakerSetupGuidance,
  hasDiarizationLocalState,
  normalizeHistoryDetailTab,
  parseTranscriptMarkdownSegments,
  shouldRestoreInlineEditorFocus,
  shouldSkipMeetingReselect,
  shouldShowHomeSpeakerPrompt,
  shouldShowSpeakerSetupPrompt,
} = require('../../src/renderer/history-detail-helpers');
const { extractSpeakerSamples } = require('../../src/renderer/speaker-label-helpers');
const {
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
} = require('../../src/ai-addon/speakrs-cli-integrity');
const {
  LINUX_DIARIZATION_UNAVAILABLE_REASON,
  LINUX_SUMMARY_UNAVAILABLE_REASON,
} = require('../../src/ai-addon-state');

// A Mac has sentences of its own, and these tests are about the others, wherever they run.
Object.defineProperty(globalThis.navigator, 'platform', { value: 'Linux x86_64', configurable: true });

/** What an add-on needs, for a computer without it. */
const needs = (name) => `${name} needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer) and a current driver.`;

test('parseTranscriptMarkdownSegments renders saved speaker labels from Markdown', () => {
  const segments = parseTranscriptMarkdownSegments(`# Meeting Transcription

## Transcript

**[00:00 - 00:08]** **Speaker 1:**
Hello from the first person.

**[00:08 - 00:16]**
**Speaker 2:** The second person responds.

**[00:16 - 00:20]**
No label here.
`);

  assert.deepEqual(segments, [
    {
      start: '00:00',
      end: '00:08',
      speaker: 'Speaker 1',
      text: 'Hello from the first person.',
    },
    {
      start: '00:08',
      end: '00:16',
      speaker: 'Speaker 2',
      text: 'The second person responds.',
    },
    {
      start: '00:16',
      end: '00:20',
      speaker: '',
      text: 'No label here.',
    },
  ]);
});

test('segments from 100 hours on keep their time and speaker', () => {
  assert.deepEqual(parseTranscriptMarkdownSegments('**[99:59:58 - 100:00:01]** **Speaker 1:**\nA.\n\n**[100:00:01 - 100:00:04]** **Speaker 2:**\nB.\n'), [
    { start: '99:59:58', end: '100:00:01', speaker: 'Speaker 1', text: 'A.' },
    { start: '100:00:01', end: '100:00:04', speaker: 'Speaker 2', text: 'B.' },
  ]);
});

test('normalizeHistoryDetailTab falls back to transcript', () => {
  assert.equal(normalizeHistoryDetailTab('summary'), 'summary');
  assert.equal(normalizeHistoryDetailTab('transcript'), 'transcript');
  assert.equal(normalizeHistoryDetailTab('notes'), 'transcript');
});

test('setup messages explain graceful degradation paths', () => {
  assert.match(
    getDiarizationSetupMessage({
      status: 'unsupported',
      availability: { reason: 'Speaker Identification on macOS requires Apple Silicon. Intel Macs are not supported.' },
    }),
    /needs a Mac with Apple Silicon\. This Mac can still record audio\./,
  );
  assert.equal(
    getDiarizationSetupMessage({
      status: 'unsupported',
      lastValidation: {
        status: 'ready',
        message: 'Speaker Identification setup is ready.',
      },
      availability: {
        reason: 'Speaker Identification on Linux requires the managed CUDA 12 runtime and a working NVIDIA GPU. CPU-only Speaker Identification is not supported.',
      },
    }),
    'Speaker Identification needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer) and a current driver.',
  );
  assert.match(
    getSummarySetupMessage({
      status: 'error',
      runtimeCache: { reason: 'llama.cpp runtime is not installed.' },
    }),
    /^Summaries & Chat files are missing or damaged\. Select Repair\.$/,
  );
  assert.doesNotMatch(
    getSummarySetupMessage({ status: 'error' }),
    /Open Settings/i,
  );
  assert.match(
    getSummarySetupMessage({ status: 'notConfigured' }),
    /^Set up Summaries & Chat to generate a summary\.$/,
  );
  // A model that was never downloaded is the ordinary state, not a failure to report.
  assert.equal(
    getSummarySetupMessage({ status: 'notConfigured', runtimeCache: { reason: 'Summary model artifact is not installed.' } }),
    'Set up Summaries & Chat to generate a summary.',
  );
  assert.match(
    getDiarizationSetupMessage({ status: 'notConfigured' }),
    /Adds speaker labels to new transcripts/,
  );
  const runtimeFailure = getDiarizationSetupMessage({
    status: 'error',
    error: 'Speakrs runtime dependency failed to load.',
  });
  assert.match(runtimeFailure, /select Set up Speaker Identification/i);
  assert.doesNotMatch(runtimeFailure, /Speakrs|dependency/);
  assert.doesNotMatch(runtimeFailure, /token.*model terms/i);
  const localCacheFailure = getDiarizationSetupMessage({
    status: 'error',
    error: 'Could not access local cache directory.',
  });
  assert.match(localCacheFailure, /Check setup/);
  assert.doesNotMatch(localCacheFailure, /token.*model terms/i);
});

test('AI add-on validate and remove buttons require local setup state', () => {
  assert.deepEqual(
    buildAiAddonControlState({
      type: 'summary',
      feature: { status: 'notConfigured', availability: { supported: true }, cache: { installed: false }, runtimeCache: { installed: false } },
    }),
    {
      canConfigure: true,
      canValidate: false,
      canRemove: false,
      hasLocalState: false,
      isBusy: false,
      isUnsupported: false,
    },
  );

  const partialSummary = buildAiAddonControlState({
    type: 'summary',
    feature: { status: 'error', cache: { installed: false, partial: true }, runtimeCache: { installed: false } },
  });
  assert.equal(partialSummary.canConfigure, true);
  assert.equal(partialSummary.canValidate, true);
  assert.equal(partialSummary.canRemove, true);

  const readySummary = buildAiAddonControlState({
    type: 'summary',
    feature: { status: 'ready', setupComplete: true, cache: { installed: true }, runtimeCache: { installed: true } },
  });
  assert.equal(readySummary.canConfigure, false);
  assert.equal(readySummary.canValidate, true);
  assert.equal(readySummary.canRemove, true);

  const removedDiarization = buildAiAddonControlState({
    type: 'diarization',
    feature: { status: 'notConfigured', packCache: { installed: false }, runtimeCache: { installed: false } },
  });
  assert.equal(removedDiarization.canRemove, false);
  assert.equal(removedDiarization.canValidate, false);

  const partialDiarization = buildAiAddonControlState({
    type: 'diarization',
    feature: { status: 'notConfigured', packCache: { installed: false, partial: true } },
  });
  assert.equal(partialDiarization.canRemove, true);
  assert.equal(partialDiarization.canValidate, true);

  const removedSummary = buildAiAddonControlState({
    type: 'summary',
    feature: { status: 'notConfigured', cache: { installed: false, partial: false }, runtimeCache: { installed: false, partial: false } },
  });
  assert.equal(removedSummary.canRemove, false);
  assert.equal(removedSummary.canValidate, false);
});

test('AI add-on controls are disabled during active setup or unsupported state', () => {
  const downloadingSummary = buildAiAddonControlState({
    type: 'summary',
    setupActive: true,
    feature: { status: 'downloading', cache: { installed: true } },
  });
  assert.equal(downloadingSummary.hasLocalState, true);
  assert.equal(downloadingSummary.canConfigure, false);
  assert.equal(downloadingSummary.canValidate, false);
  assert.equal(downloadingSummary.canRemove, false);

  const unsupportedDiarization = buildAiAddonControlState({
    type: 'diarization',
    feature: { status: 'unsupported', packCache: { installed: true } },
  });
  assert.equal(unsupportedDiarization.hasLocalState, true);
  assert.equal(unsupportedDiarization.canConfigure, false);
  assert.equal(unsupportedDiarization.canValidate, false);
  assert.equal(unsupportedDiarization.canRemove, false);
});

test('AI add-on controls fail closed until setup status is known', () => {
  const unknownSummary = buildAiAddonControlState({
    type: 'summary',
    feature: null,
  });
  assert.equal(unknownSummary.canConfigure, false);
  assert.equal(unknownSummary.canValidate, false);
  assert.equal(unknownSummary.canRemove, false);
  assert.deepEqual(getSummaryActionControlState(null, { platformSupportsSummaries: false }), {
    enabled: false,
    title: 'The Summaries & Chat setup status is unavailable. Check it in Settings > AI Add-ons.',
  });
});

test('unknown summary status stays clickable where the platform supports summaries', () => {
  // A single failed getAiAddonStatus() call must not leave Generate Summary
  // permanently dead on Windows/macOS. Clicking re-fetches status and routes
  // the user into Settings, which beats an inert control.
  assert.deepEqual(getSummaryActionControlState(null, { platformSupportsSummaries: true }), {
    enabled: true,
    title: '',
  });
  assert.deepEqual(getSummaryActionControlState(undefined), {
    enabled: true,
    title: '',
  });
  // An authoritative unsupported verdict still wins over the optimistic default.
  const unsupported = getSummaryActionControlState(
    { status: 'unsupported', availability: { reason: LINUX_SUMMARY_UNAVAILABLE_REASON } },
    { platformSupportsSummaries: true },
  );
  assert.equal(unsupported.enabled, false);
  assert.equal(unsupported.title, needs('Summaries & Chat'));
});

test('AI add-on action guard follows the fail-closed control state', () => {
  assert.equal(canRunAiAddonControlAction({ type: 'summary', feature: null, action: 'configure' }), false);
  assert.equal(canRunAiAddonControlAction({
    type: 'summary',
    feature: { status: 'unsupported' },
    action: 'configure',
  }), false);
  assert.equal(canRunAiAddonControlAction({
    type: 'summary',
    feature: { status: 'notConfigured' },
    action: 'configure',
  }), true);
  assert.equal(canRunAiAddonControlAction({
    type: 'diarization',
    feature: { status: 'unsupported' },
    action: 'configure',
  }), false);
  assert.equal(canRunAiAddonControlAction({
    type: 'diarization',
    feature: { status: 'notConfigured' },
    action: 'configure',
  }), true);
  assert.equal(canRunAiAddonControlAction({
    type: 'summary',
    feature: { status: 'ready', setupComplete: true, cache: { installed: true } },
    action: 'validate',
  }), true);
  assert.equal(canRunAiAddonControlAction({
    type: 'summary',
    feature: { status: 'ready', setupComplete: true, cache: { installed: true } },
    action: 'remove',
  }), true);
});

test('unsupported add-on footprints advertise a disabled runtime', () => {
  assert.deepEqual(
    getUnsupportedAiAddonFootprintRows({ status: 'unsupported' }),
    [
      { label: 'Platform', value: 'unsupported' },
      { label: 'Runtime', value: 'disabled' },
    ],
  );
  assert.equal(getUnsupportedAiAddonFootprintRows({ status: 'ready' }), null);
});

test('summary generation button view says Cancel while a summary is written', () => {
  assert.deepEqual(getSummaryGenerationButtonView({ active: false }), {
    active: false,
    label: null,
    title: null,
    ariaBusy: false,
  });

  assert.deepEqual(getSummaryGenerationButtonView({ active: true }), {
    active: true,
    label: 'Cancel',
    title: 'Cancel summary',
    ariaBusy: true,
  });

  assert.deepEqual(getSummaryGenerationButtonView({ active: true, cancelling: true }), {
    active: true,
    label: 'Cancelling…',
    title: 'Cancelling summary…',
    ariaBusy: true,
  });
});

test('buildHomeAiAddonPrompt gates Windows speaker setup behind NVIDIA GPU, not managed CUDA', () => {
  const aiStatus = {
    features: {
      diarization: {
        status: 'notConfigured',
        setupComplete: false,
        availability: { supported: true },
      },
      summary: {
        status: 'notConfigured',
        setupComplete: false,
        availability: { supported: true },
      },
    },
  };

  assert.equal(buildHomeAiAddonPrompt({ aiStatus, platform: 'win32', hasNvidiaGpu: true, cudaInstalled: false }).feature, 'diarization');
  assert.equal(buildHomeAiAddonPrompt({ aiStatus, platform: 'win32', hasNvidiaGpu: false, cudaInstalled: false }), null);
});

test('buildHomeAiAddonPrompt hides unsupported Linux diarization and summary prompts', () => {
  const prompt = buildHomeAiAddonPrompt({
    platform: 'linux',
    aiStatus: {
      features: {
        diarization: {
          status: 'notConfigured',
          setupComplete: false,
          availability: { supported: false },
        },
        summary: {
          status: 'notConfigured',
          setupComplete: false,
          availability: { supported: false },
        },
      },
    },
  });

  assert.equal(prompt, null);
});

test('Linux add-on control state is fully disabled and shows future-version copy', () => {
  const diarization = {
    status: 'unsupported',
    availability: { supported: false, reason: LINUX_DIARIZATION_UNAVAILABLE_REASON },
  };
  const summary = {
    status: 'unsupported',
    availability: { supported: false, reason: LINUX_SUMMARY_UNAVAILABLE_REASON },
  };

  const diarizationControls = buildAiAddonControlState({
    type: 'diarization',
    feature: diarization,
    unsupported: true,
  });
  const summaryControls = buildAiAddonControlState({
    type: 'summary',
    feature: summary,
  });
  const summaryAction = getSummaryActionControlState(summary);

  assert.equal(diarizationControls.canConfigure, false);
  assert.equal(diarizationControls.canValidate, false);
  assert.equal(diarizationControls.canRemove, false);
  assert.equal(diarizationControls.isUnsupported, true);
  assert.equal(summaryControls.canConfigure, false);
  assert.equal(summaryControls.canValidate, false);
  assert.equal(summaryControls.canRemove, false);
  assert.equal(summaryAction.enabled, false);
  assert.equal(summaryAction.title, needs('Summaries & Chat'));
  assert.equal(getDiarizationSetupMessage(diarization), needs('Speaker Identification'));
  assert.equal(getSummarySetupMessage(summary), needs('Summaries & Chat'));
});

test('startup status refresh reapplies History summary availability', () => {
  const appSource = readAppSource();
  const refreshStart = appSource.indexOf('async function refreshHomeAiAddonPrompt()');
  const refreshEnd = appSource.indexOf('\n}', refreshStart);
  const refreshSource = appSource.slice(refreshStart, refreshEnd + 2);
  assert.match(refreshSource, /aiAddonStatusSnapshot\s*=\s*status/);
  assert.match(refreshSource, /updateSummaryGenerationButtons\(\)/);
});

test('buildHomeAiAddonPrompt hides unsupported macOS diarization prompt', () => {
  const prompt = buildHomeAiAddonPrompt({
    platform: 'darwin',
    aiStatus: {
      features: {
        diarization: {
          status: 'unsupported',
          setupComplete: false,
          availability: { supported: false },
        },
        summary: {
          status: 'notConfigured',
          setupComplete: false,
          availability: { supported: true },
        },
      },
    },
  });

  assert.equal(prompt.feature, 'summary');
});

test('shouldShowSpeakerSetupPrompt gates Windows on NVIDIA GPU without requiring managed CUDA', () => {
  const diarization = {
    status: 'notConfigured',
    setupComplete: false,
    availability: { supported: true },
  };
  assert.equal(shouldShowSpeakerSetupPrompt({
    diarization,
    platform: 'win32',
    hasNvidiaGpu: true,
    cudaInstalled: false,
  }), true);
  assert.equal(shouldShowSpeakerSetupPrompt({
    diarization,
    platform: 'win32',
    hasNvidiaGpu: false,
    cudaInstalled: true,
  }), false);
});

test('new-user home speaker prompt always selects Speakrs', () => {
  const newUser = buildHomeAiAddonPrompt({
    platform: 'darwin',
    aiStatus: {
      features: {
        diarization: {
          status: 'notConfigured',
          setupComplete: false,
          availability: { supported: true },
        },
        summary: { status: 'ready', setupComplete: true },
      },
    },
  });
  assert.equal(newUser.feature, 'diarization');
  assert.equal(newUser.engine, 'speakrs');
});

test('packaged missing CLI status does not tell the user to re-run setup', () => {
  const message = getDiarizationSetupMessage({
    engine: 'speakrs',
    status: 'error',
    error: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
    cliPresent: false,
  });
  assert.equal(message, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);
  assert.doesNotMatch(message, /re-run speaker setup|validate again or remove and reinstall/i);
});

test('Speakrs pack or runtime local state enables Remove', () => {
  assert.equal(hasDiarizationLocalState({
    status: 'error',
    packCache: { installed: true },
  }), true);
  assert.equal(hasDiarizationLocalState({
    status: 'notConfigured',
    runtimeCache: { partial: true },
  }), true);
});

test('packaged missing Speakrs CLI Home prompt uses the exact reinstall copy', () => {
  const prompt = buildHomeAiAddonPrompt({
    platform: 'win32',
    hasNvidiaGpu: true,
    cudaInstalled: true,
    aiStatus: {
      features: {
        diarization: {
          engine: 'speakrs',
          status: 'error',
          cliPresent: false,
          cliMissingMessage: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
          error: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
          availability: { supported: true },
        },
      },
    },
  });
  assert.equal(prompt.feature, 'diarization');
  assert.equal(prompt.message, SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);
  assert.doesNotMatch(prompt.message, /Set up local Speaker Identification in Settings|re-run speaker setup/i);
});

test('dev-mode missing Speakrs CLI Home prompt keeps the dev copy', () => {
  const prompt = buildHomeAiAddonPrompt({
    platform: 'darwin',
    aiStatus: {
      features: {
        diarization: {
          engine: 'speakrs',
          status: 'error',
          cliPresent: false,
          cliMissingMessage: 'The program for Speaker Identification is missing.',
          error: 'The program for Speaker Identification is missing.',
          availability: { supported: true },
        },
      },
    },
  });
  assert.equal(prompt.message, 'The program for Speaker Identification is missing.');
  assert.doesNotMatch(prompt.message, /Reinstall AvaNevis|Set up local Speaker Identification in Settings/i);
});

test('packaged missing Speakrs CLI disables Set Up that cannot repair the bundled binary', () => {
  const feature = {
    engine: 'speakrs',
    status: 'error',
    cliPresent: false,
    cliMissingMessage: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
    error: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  };
  const speakrs = buildAiAddonControlState({
    type: 'diarization',
    feature,
  });
  assert.equal(speakrs.canConfigure, false);
});

test('inline rename restores focus only after Chromium steals it to the document', () => {
  const doc = { body: { id: 'body' }, documentElement: { id: 'html' } };
  const titleInput = { id: 'title-input' };
  const searchInput = { id: 'search' };

  assert.equal(shouldRestoreInlineEditorFocus({
    editorOpen: true,
    activeElement: doc.body,
    doc,
  }), true);
  assert.equal(shouldRestoreInlineEditorFocus({
    editorOpen: true,
    activeElement: titleInput,
    isEditorControl: true,
    doc,
  }), true);
  assert.equal(shouldRestoreInlineEditorFocus({
    editorOpen: true,
    activeElement: searchInput,
    doc,
  }), false);
  assert.equal(shouldRestoreInlineEditorFocus({
    editorOpen: false,
    activeElement: doc.body,
    doc,
  }), false);
});

test('re-clicking the selected History row does not close an in-progress title edit', () => {
  assert.equal(shouldSkipMeetingReselect({
    currentMeetingId: 'meeting_1',
    nextMeetingId: 'meeting_1',
    titleEditorOpen: true,
  }), true);
  assert.equal(shouldSkipMeetingReselect({
    currentMeetingId: 'meeting_1',
    nextMeetingId: 'meeting_2',
    titleEditorOpen: true,
  }), false);
  assert.equal(shouldSkipMeetingReselect({
    currentMeetingId: 'meeting_1',
    nextMeetingId: 'meeting_1',
    titleEditorOpen: false,
  }), false);
});

test('parses custom bold speaker headings and optionally resolves canonical labels', () => {
  const { parseTranscriptMarkdownSegments } = require('../../src/renderer/history-detail-helpers');
  const source = '**[00:01 - 00:02]**\n**Speaker 1:** Hello\n\n**[00:03 - 00:04]**\n**Dr. Lee:** Hi';
  const segments = parseTranscriptMarkdownSegments(source, { 'Speaker 1': 'Alice' });
  assert.deepEqual(segments.map(({ speaker, text }) => ({ speaker, text })), [{ speaker: 'Alice', text: 'Hello' }, { speaker: 'Dr. Lee', text: 'Hi' }]);
});

test('untimed canonical speaker paragraphs remain available alongside timed segments', () => {
  const { parseTranscriptMarkdownSegments } = require('../../src/renderer/history-detail-helpers');
  const segments = parseTranscriptMarkdownSegments('**[00:01 - 00:02]** **Speaker 1:** Timed\n\n**Speaker 2:** Untimed\ncontinues here\n\n**SPEAKER_03:** Another');
  assert.deepEqual(segments, [
    { start: '00:01', end: '00:02', speaker: 'Speaker 1', text: 'Timed' },
    { start: null, end: null, speaker: 'Speaker 2', text: 'Untimed continues here' },
    { start: null, end: null, speaker: 'SPEAKER_03', text: 'Another' },
  ]);
});


test('transcript parsing preserves custom names and filters empty headings safely', () => {
  const names = Object.assign(Object.create({ 'Speaker 1': 'Inherited' }), { 'SPEAKER_00': ' Alice* ' });
  assert.deepEqual(parseTranscriptMarkdownSegments('[00:01 - 00:03] **Speaker 1:**\n**SPEAKER_00:** Hello\n[00:04 - 00:05] **Alice_Marie_Smith:** Hi\n[00:06 - 00:07] **constructor:** Yes\n**Speaker 2:**', names), [
    { start: null, end: null, speaker: 'Alice', text: 'Hello' },
    { start: '00:04', end: '00:05', speaker: 'Alice_Marie_Smith', text: 'Hi' },
    { start: '00:06', end: '00:07', speaker: 'constructor', text: 'Yes' },
  ]);
  assert.equal(parseTranscriptMarkdownSegments('[00:01 - 00:02] **Speaker 1:** Hello', names)[0].speaker, 'Speaker 1');
  assert.deepEqual(parseTranscriptMarkdownSegments('[00:01 - 00:02] Speech\n**Speaker 2:** More'), [
    { start: '00:01', end: '00:02', speaker: '', text: 'Speech' },
    { start: null, end: null, speaker: 'Speaker 2', text: 'More' },
  ]);
});


test('mixes custom untimed speakers with plain paragraphs and skips empty speaker headings', () => {
  const { parseTranscriptMarkdownSegments } = require('../../src/renderer/history-detail-helpers');
  assert.deepEqual(parseTranscriptMarkdownSegments([
    '# Audio Transcript', '', 'Plain opening', '', '**Dr. Lee:** Hello',
    'Followed by more details', '', 'Plain closing', '', '**Morgan:**',
  ].join('\n')), [
    { start: null, end: null, speaker: '', text: 'Plain opening' },
    { start: null, end: null, speaker: 'Dr. Lee', text: 'Hello Followed by more details' },
    { start: null, end: null, speaker: '', text: 'Plain closing' },
  ]);
});

test('getDiarizationHardwareRequirement returns platform-accurate Speakrs prerequisites', () => {
  assert.equal(
    getDiarizationHardwareRequirement({ platform: 'win32', isStoreBuild: false }),
    'NVIDIA GPU and driver (no CUDA Toolkit required)',
  );
  assert.equal(
    getDiarizationHardwareRequirement({ platform: 'win32', isStoreBuild: true }),
    'NVIDIA GPU and driver (no CUDA Toolkit required)',
  );
  assert.equal(
    getDiarizationHardwareRequirement({ platform: 'darwin', arch: 'arm64' }),
    'Apple Silicon (CoreML)',
  );
  assert.equal(
    getDiarizationHardwareRequirement({ platform: 'darwin', acceleration: 'mps' }),
    'Apple Silicon (CoreML)',
  );
  assert.equal(
    getDiarizationHardwareRequirement({ platform: 'linux' }),
    'NVIDIA GPU and driver (no CUDA Toolkit required)',
  );
  assert.equal(
    getDiarizationHardwareRequirement({}),
    'Supported GPU required',
  );
});

test('the promise of speaker labels names the engine that adds none', () => {
  assert.equal(
    getDiarizationSetupMessage({ status: 'ready', setupComplete: true }),
    'Speaker labels are added automatically to new transcripts, except with Qwen3-ASR.',
  );
});

test('getDiarizationSetupMessage includes platform-aware notConfigured and error recovery copy', () => {
  const winNotConfigured = getDiarizationSetupMessage(
    { status: 'notConfigured', storage: { downloadFacts: factsOf(31855000) } },
    { platform: 'win32', isStoreBuild: false },
  );
  assert.match(winNotConfigured, /^Adds speaker labels to new transcripts\./);
  assert.doesNotMatch(winNotConfigured, /token-free/i);
  assert.match(winNotConfigured, / 31\.9 MB \(31,855,000 bytes\) · NVIDIA GPU/);
  assert.match(winNotConfigured, /no CUDA Toolkit required/);

  const storeDriverError = getDiarizationSetupMessage(
    { status: 'error', error: 'Speakrs did not validate on the required accelerator.' },
    { platform: 'win32', isStoreBuild: true },
  );
  assert.equal(storeDriverError, 'Speaker Identification could not use the GPU. Update the NVIDIA driver, restart the computer, then try again.');

  const linuxCudaError = getDiarizationSetupMessage(
    { status: 'error', error: 'NVIDIA driver 470.10 is too old for Speaker Identification. Update it to 525.60.13 or newer.' },
    { platform: 'linux' },
  );
  assert.match(linuxCudaError, /^The NVIDIA driver is too old\. Update it, restart/);
  assert.doesNotMatch(linuxCudaError, /CUDA/);

  const transientError = getDiarizationSetupMessage(
    { status: 'error', error: 'Download failed: could not verify the file. Try again.' },
    { platform: 'darwin' },
  );
  assert.equal(transientError, 'The downloaded files failed a check and weren’t used. Try again.');
});

test('buildHomeAiAddonPrompt includes prerequisite and download size for Speakrs', () => {
  const prompt = buildHomeAiAddonPrompt({
    platform: 'win32',
    hasNvidiaGpu: true,
    aiStatus: {
      features: {
        diarization: {
          status: 'notConfigured',
          setupComplete: false,
          availability: { supported: true, acceleration: 'cuda' },
          storage: { downloadFacts: factsOf(31855000) },
        },
      },
    },
  });
  assert.equal(prompt.feature, 'diarization');
  assert.equal(prompt.engine, 'speakrs');
  assert.equal(prompt.title, 'Label speakers automatically');
  assert.match(prompt.message, /^Adds speaker labels to new transcripts\./);
  assert.match(prompt.message, / 31\.9 MB \(31,855,000 bytes\) · NVIDIA GPU/);
  assert.doesNotMatch(prompt.message, /no account needed/i);
  assert.match(prompt.message, /NVIDIA GPU and driver/i);
});

test('shouldShowHomeSpeakerPrompt keeps prompt visible while active and hides on ready', () => {
  const downloading = {
    status: 'downloading',
    setupComplete: false,
    availability: { supported: true },
  };
  assert.equal(shouldShowSpeakerSetupPrompt({ diarization: downloading, platform: 'darwin' }), false);
  assert.equal(shouldShowHomeSpeakerPrompt({ diarization: downloading, platform: 'darwin', progressActive: true }), true);
  assert.equal(shouldShowHomeSpeakerPrompt({
    diarization: { status: 'validating', setupComplete: false, availability: { supported: true } },
    platform: 'win32',
    hasNvidiaGpu: true,
    progressActive: true,
  }), true);
  assert.equal(shouldShowHomeSpeakerPrompt({
    diarization: { status: 'ready', setupComplete: true, availability: { supported: true } },
    platform: 'win32',
    hasNvidiaGpu: true,
    progressActive: true,
  }), false);
});

test('buildRecordingSpeakerSetupGuidance handles error, setup-hint, and historical speaker preservation', () => {
  const plainTranscriptMeeting = {
    id: 'm1',
    transcriptionStatus: 'completed',
    transcript: '# Audio Transcript\n\n**[00:00 - 00:05]** Hello world.',
  };
  const notConfiguredSpeakrs = {
    status: 'notConfigured',
    setupComplete: false,
    availability: { supported: true, acceleration: 'mps' },
  };

  const hint = buildRecordingSpeakerSetupGuidance({
    meeting: plainTranscriptMeeting,
    diarization: notConfiguredSpeakrs,
    platform: 'darwin',
  });
  assert.equal(hint.kind, 'setup-hint');
  assert.equal(hint.actionLabel, 'Set up Speaker Identification');
  assert.equal(hint.message, 'Set up Speaker Identification to label speakers in new recordings.');

  // Windows without NVIDIA GPU does not suggest Speakrs setup
  assert.equal(buildRecordingSpeakerSetupGuidance({
    meeting: plainTranscriptMeeting,
    diarization: { status: 'notConfigured', availability: { supported: true } },
    platform: 'win32',
    hasNvidiaGpu: false,
  }), null);

  // Recording-level error without speaker labels shows recovery banner
  const failedRecording = {
    id: 'm2',
    transcriptionStatus: 'completed',
    transcript: '# Audio Transcript\n\n**[00:00 - 00:05]** Hello world.',
    ai: { diarization: { status: 'error', error: 'Driver reset during run.' } },
  };
  const errGuidance = buildRecordingSpeakerSetupGuidance({
    meeting: failedRecording,
    diarization: { status: 'error', error: 'No NVIDIA GPU was found.', availability: { supported: true } },
    platform: 'win32',
    hasNvidiaGpu: true,
    isStoreBuild: true,
  });
  assert.equal(errGuidance.kind, 'error');
  assert.equal(errGuidance.actionLabel, 'Open Speaker Identification');
  assert.equal(errGuidance.message, 'Speaker Identification failed for this recording. The transcript was saved without speaker labels.');
  assert.equal(errGuidance.details, 'Driver reset during run.', 'the stored text stands behind Details');
  assert.match(errGuidance.recoveryHint, /^No NVIDIA graphics card was found\. Speaker Identification needs/);

  // Legacy Pyannote or named speaker recording suppresses banner so #history-speaker-bar stays primary
  assert.equal(buildRecordingSpeakerSetupGuidance({
    meeting: {
      id: 'm3',
      transcriptionStatus: 'completed',
      transcript: '**[00:00 - 00:05]** **Speaker 1:** Legacy Pyannote transcript.',
      ai: { diarization: { engine: 'pyannote', status: 'ready', speakerNames: { 'Speaker 1': 'Alice' } } },
    },
    diarization: notConfiguredSpeakrs,
    platform: 'darwin',
  }), null);

  // Pending re-transcription suppresses stale diarization error banner
  assert.equal(buildRecordingSpeakerSetupGuidance({
    meeting: {
      id: 'm4',
      transcriptionStatus: 'pending',
      transcript: '',
      ai: { diarization: { status: 'error', error: 'Previous run failed.' } },
    },
    diarization: { status: 'ready', setupComplete: true, availability: { supported: true } },
    platform: 'win32',
    hasNvidiaGpu: true,
  }), null);

  // Recording-level diarization error while global Speakrs is ready shows targeted recovery hint
  const readyRecovery = buildRecordingSpeakerSetupGuidance({
    meeting: failedRecording,
    diarization: { status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'cuda' } },
    platform: 'win32',
    hasNvidiaGpu: true,
  });
  assert.equal(readyRecovery.kind, 'error');
  assert.equal(
    readyRecovery.recoveryHint,
    'Speaker Identification is ready now. Close apps that use the graphics card, then import this audio as a new recording to get speaker labels.',
  );
  assert.doesNotMatch(readyRecovery.recoveryHint, /added automatically to new transcripts/i);
});

test('cleanMarkdownText keeps intraword underscores while stripping real emphasis', () => {
  // The transcript File line: a file name must survive display cleanup intact.
  assert.equal(
    cleanMarkdownText('**File:** meeting_2026_12_15_notes.md'),
    'File: meeting_2026_12_15_notes.md',
  );
  assert.equal(cleanMarkdownText('audio_import_2026.wav'), 'audio_import_2026.wav');
  assert.equal(cleanMarkdownText('SPEAKER_00: hello'), 'SPEAKER_00: hello');
  assert.equal(cleanMarkdownText('snake_case and __dunder__ mixed'), 'snake_case and dunder mixed');

  // Real emphasis is still stripped.
  assert.equal(cleanMarkdownText('_emphasis_ here'), 'emphasis here');
  assert.equal(cleanMarkdownText('__strong__ here'), 'strong here');
  assert.equal(cleanMarkdownText('a _mid sentence_ note'), 'a mid sentence note');
  assert.equal(cleanMarkdownText('(_parenthesised_)'), '(parenthesised)');
  assert.equal(cleanMarkdownText('_one_ and _two_'), 'one and two');
  assert.equal(cleanMarkdownText('**bold** and *star* and `code`'), 'bold and star and code');
  assert.equal(cleanMarkdownText('[link](https://example.test/a_b)'), 'link');

  // A run that only looks like emphasis is left alone.
  assert.equal(cleanMarkdownText('_ not emphasis _'), '_ not emphasis _');
  assert.equal(cleanMarkdownText('leading_ and _trailing'), 'leading_ and _trailing');

  // Emphasis around text that has intraword underscores of its own, and nested runs.
  assert.equal(cleanMarkdownText('_see foo_bar.md_ first'), 'see foo_bar.md first');
  assert.equal(cleanMarkdownText('__foo_bar.md__'), 'foo_bar.md');
  assert.equal(cleanMarkdownText('___both___'), 'both');
  assert.equal(cleanMarkdownText('__a _b_ c__ and _d_'), 'a b c and d');
  assert.equal(cleanMarkdownText('_día_ y año_nuevo_é'), 'día y año_nuevo_é');
});

test('cleanMarkdownText stays fast on long underscore runs', () => {
  const started = process.hrtime.bigint();
  for (const text of ['_a '.repeat(40_000), '_a_b'.repeat(40_000), '_'.repeat(80_000), `_${'a_b '.repeat(40_000)}`]) {
    cleanMarkdownText(text);
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 3000, `expected linear time, took ${elapsedMs} ms`);
});

test('the transcript File line shows the file name exactly', () => {
  for (const name of ['__init__.py', '2*3*4.wav', '_draft_.opus', 'a`b`.wav', '[mix](1).wav']) {
    const [segment] = parseTranscriptMarkdownSegments(`**File:** ${name}\n**Language:** _en_\n`);
    assert.deepEqual([segment.speaker, segment.text], ['File', name]);
  }
});

test('transcript segments keep underscores in file names and speaker keys', () => {
  const segments = parseTranscriptMarkdownSegments([
    '# Audio Transcript',
    '',
    '**File:** meeting_2026_12_15_notes.md',
    '',
    '## Transcript',
    '',
    '**[00:00 - 00:04]** **SPEAKER_00:** opened budget_2026_q1.xlsx',
  ].join('\n'));
  const fileLine = segments.find((segment) => segment.speaker === 'File');
  assert.equal(fileLine.text, 'meeting_2026_12_15_notes.md');
  const spoken = segments.find((segment) => segment.speaker === 'SPEAKER_00');
  assert.equal(spoken.text, 'opened budget_2026_q1.xlsx');
});

test('the header is left out of the segments only on request, and only when it is the whole one at the top', () => {
  const header = '# Audio Transcript\n\n**File:** a_b.wav\n**Date:** 2026-12-14 15:15:02\n**Duration:** 0:01:02\n**Language:** English\n\n---\n\n## Transcript\n\n';
  const spoken = '**[00:00 - 00:04]** **Speaker 1:** Hello.\n\n**Date:** we said the 14th\n';
  const speakers = (text, options) => parseTranscriptMarkdownSegments(text, {}, options).map((segment) => segment.speaker);
  const withoutHeader = { withoutHeader: true };
  assert.deepEqual(speakers(header + spoken), ['File', 'Date', 'Duration', 'Language', 'Speaker 1', 'Date']);
  assert.deepEqual(speakers(header + spoken, withoutHeader), ['Speaker 1', 'Date']);
  assert.deepEqual(parseTranscriptMarkdownSegments(header, {}, withoutHeader), []);
  assert.deepEqual(speakers(`**File:** a_b.wav\n${spoken}`, withoutHeader), ['File', 'Speaker 1', 'Date']);
  // The samples of a summary are read from the whole file. The header never was a speaker there.
  assert.deepEqual(extractSpeakerSamples(parseTranscriptMarkdownSegments(header + spoken)),
    extractSpeakerSamples(parseTranscriptMarkdownSegments(header + spoken, {}, withoutHeader)));
});

test('the lines of the transcript header do not pass for speakers when the speaker setup is offered', () => {
  const header = '# Audio Transcript\n\n**File:** a_b.wav\n**Date:** 2026-12-14 15:15:02\n**Duration:** 0:01:02\n**Language:** English\n\n---\n\n## Transcript\n\n';
  const guidance = (transcript, diarization) => buildRecordingSpeakerSetupGuidance({
    meeting: { transcriptionStatus: 'completed', transcript, ai: { diarization } },
    diarization: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
    platform: 'win32', hasNvidiaGpu: true,
  });
  assert.equal(guidance(`${header}**[00:00 - 00:04]**\nHello.\n`)?.kind, 'setup-hint');
  assert.equal(guidance(`${header}**[00:00 - 00:04]**\nHello.\n`, { status: 'error', error: 'Out of memory.' })?.kind, 'error');
  assert.equal(guidance(`${header}**[00:00 - 00:04]** **Speaker 1:**\nHello.\n`), null);
});

test('History tells a recording without speakers from a failed Speaker Identification', () => {
  const header = '# Audio Transcript\n\n**File:** a_b.wav\n**Date:** 2026-12-14 15:15:02\n**Duration:** 0:01:02\n**Language:** Auto\n\n---\n\n## Transcript\n\n';
  const silent = `${header}\nNo speech transcribed.\n`;
  const spoken = `${header}**[00:00 - 00:04]**\nHello.\n`;
  const guidance = (transcript, diarization, meeting = {}) => buildRecordingSpeakerSetupGuidance({
    meeting: { transcriptionStatus: 'completed', transcript, ai: { diarization }, ...meeting },
    diarization: { status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'cuda' } },
    platform: 'win32', hasNvidiaGpu: true,
  });
  const none = { status: 'completed', speakerCount: 0, error: null };
  // Stored by v0.5.5 and earlier for the same result.
  const stored = { status: 'error', error: 'Speaker Identification produced no usable transcription windows.' };
  for (const diarization of [none, stored]) {
    assert.deepEqual(guidance(silent, diarization), { kind: 'notice', message: 'No speech found.' });
    assert.deepEqual(guidance(silent.replaceAll('\n', '\r\n'), diarization).message, 'No speech found.');
    assert.deepEqual(guidance(spoken, diarization), { kind: 'notice', message: 'No speakers were found.' });
    // Without the transcript nothing says that it is empty.
    assert.equal(guidance('', diarization).message, 'No speakers were found.');
  }
  // A real failure stays one, also with an empty transcript.
  for (const transcript of [silent, spoken]) assert.equal(guidance(transcript, { status: 'error', error: 'speakrs-cli exited with code 1.' }).kind, 'error');
  assert.equal(guidance(silent, { status: 'completed' }), null, 'a number that is not known is not 0');
  assert.equal(guidance(silent, undefined), null);
  assert.equal(guidance(spoken, none, { transcriptionStatus: 'pending' }), null);
});

test('History says that Qwen3-ASR adds no speaker names, and offers no setup for its transcripts', () => {
  const guidance = (engine, { status = 'notConfigured', ...meeting } = {}) => buildRecordingSpeakerSetupGuidance({
    meeting: { transcriptionStatus: 'completed', transcript: '**[00:00 - 00:04]** Hello.', transcriptionResult: engine && { engine }, ...meeting },
    diarization: { status, setupComplete: status === 'ready', availability: { supported: true, acceleration: 'cuda' } },
    platform: 'win32', hasNvidiaGpu: true,
  });
  for (const status of ['ready', 'notConfigured']) {
    assert.deepEqual(guidance('qwen3-asr', { status }), { kind: 'notice', message: 'Speaker names can’t be added to this transcript. Transcribe again with another model to get them.' }, status);
  }
  for (const engine of ['parakeet', 'unknown', undefined]) {
    assert.equal(guidance(engine)?.kind, 'setup-hint', String(engine));
    assert.equal(guidance(engine, { status: 'ready' }), null, String(engine));
  }
  assert.equal(guidance('qwen3-asr', { transcriptionStatus: 'pending' }), null);
  assert.equal(guidance('qwen3-asr', { transcript: '' }), null);
  assert.equal(guidance('qwen3-asr', { transcript: '**[00:00 - 00:04]** **Speaker 1:** Hello.' }), null, 'names that a person wrote in');
});

test('the Speaker Identification size comes from the download facts and is never a typed estimate', () => {
  const { getDiarizationDownloadSizeLabel } = require('../../src/renderer/history-detail-helpers');
  const label = (storage, options) => getDiarizationDownloadSizeLabel({ storage }, { platform: 'darwin', ...options });
  assert.equal(label({ downloadFacts: factsOf(31855000) }), '31.9 MB (31,855,000 bytes)');
  assert.equal(label({ downloadFacts: factsOf(31855000, { upperBound: true }) }), 'up to 31.9 MB (31,855,000 bytes)');
  assert.equal(label({ estimatedDownloadBytes: 31855000 }), '');
  assert.equal(label({ downloadFacts: factsOf(null) }, { fallbackDefault: true }), 'download size unavailable');
});
