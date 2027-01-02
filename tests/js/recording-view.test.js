'use strict';

/**
 * The open recording in the real page: what it offers, and that going to another page and back loses nothing.
 * Single steps are tested in the files of their feature; only here everything is on one page with one player.
 */

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

let seen;

before(async () => {
  const launch = createElectronTestLaunch(path.join(__dirname, 'recording-view-fixture.js'), { prefix: 'avanevis-recording-view-' });
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
      // A hosted Mac under load needed more than 90 seconds. The kill then reads as ERR_FAILED of the page that loads.
      const timer = setTimeout(() => child.kill(), 240000);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        if (stdout.includes('RECORDING_VIEW_RESULT ')) resolve(stdout);
        else reject(new Error(`No result.\n${stderr}\n${stdout}`));
      });
    });
    seen = JSON.parse(output.split('RECORDING_VIEW_RESULT ')[1]);
  } finally {
    launch.cleanup();
  }
  assert.equal(seen.error, undefined);
});

function journey(name) {
  assert.equal(seen[name].error, undefined, seen[name].error);
  return seen[name];
}

test('an open recording offers everything that can be done with it, openly or in its menu, on Home as in History', () => {
  const all = journey('whatItOffers');
  const top = (tag) => ['Rename recording', tag, 'Transcript Parakeet'];
  const summaryFacts = 'Summary Model not recorded';
  const player = ['Previous segment', 'Play', 'Next segment', 'Playback position', 'Playback speed', 'Volume'];
  const line = (...speakers) => ['Transcript', 'Summary', ...speakers, 'Copy', 'Ask in Chat', 'More actions'];
  const tail = ['Export transcript…'];
  const onHome = (open) => [open[0], 'Open in Library', ...open.slice(1)];
  const same = (id, expected) => {
    for (const tab of ['transcript', 'summary']) {
      assert.deepEqual(all[id].inHistory[tab], expected[tab], `${id} ${tab} in History`);
      assert.deepEqual(all[id].onHome[tab], { open: onHome(expected[tab].open), menu: expected[tab].menu }, `${id} ${tab} on Home`);
    }
  };

  const withSummary = ['Rename', 'Add tag', ...tail, 'Save summary…', 'Regenerate summary', 'Delete recording'];
  const open = (...speakers) => [...top('Add tag'), ...player, ...line(...speakers)];
  const openWithSummary = (...speakers) => [...top('Add tag'), summaryFacts, ...player, ...line(...speakers)];
  same('r1', {
    transcript: { open: openWithSummary('Retranscribe', '2 speakers'), menu: withSummary },
    summary: { open: [...openWithSummary(), 'Report'], menu: withSummary },
  });
  const without = ['Rename', 'Add tag', ...tail, 'Delete recording'];
  same('r2', {
    transcript: { open: open('Retranscribe', '2 speakers'), menu: without },
    summary: { open: [...open(), 'Generate summary'], menu: without },
  });
  // No transcript: the way to one stands where it will be, and only there. Nothing to export.
  for (const where of ['inHistory', 'onHome']) {
    const { transcript, summary } = all.r3[where];
    assert.ok(transcript.open.includes('Retry transcription') || transcript.open.includes('Transcribe'), transcript.open.join());
    assert.ok(!summary.open.some((name) => /transcri(be|ption)$/i.test(name)), summary.open.join());
    assert.deepEqual(transcript.menu, ['Rename', 'Add tag', 'Delete recording']);
    assert.deepEqual(summary.menu, ['Rename', 'Add tag', 'Delete recording']);
  }
  // A kept transcript: transcribing again stands in the box over it, on both pages.
  assert.deepEqual(all.r4.inHistory.transcript.menu, ['Rename', 'Add tag', ...tail, 'Delete recording']);
  assert.deepEqual(all.r4.onHome.transcript.menu, ['Rename', 'Add tag', ...tail, 'Delete recording']);
  for (const where of ['inHistory', 'onHome']) {
    assert.equal(all.r4[where].transcript.open.filter((name) => /^Retry transcription/.test(name)).length, 1, `r4 ${where}`);
    assert.ok(!all.r4[where].summary.open.some((name) => /^Retry/.test(name)), `r4 ${where}`);
  }
});

test('the menu works by keyboard, closes with whatever takes its place, and Escape then closes the recording on Home', () => {
  assert.deepEqual(journey('menuByKeyboard'), {
    opensWith: [[true, 'Rename', 'true'], [true, 'Rename', 'true'], [true, 'Rename', 'true']],
    moves: ['Add tag', 'Export transcript…', 'Delete recording', 'Rename', 'Delete recording', 'Rename', 'Delete recording'],
    escaped: { open: false, focus: true, prevented: true, reached: 0, recording: 'r2' },
    tabbed: { open: false, focus: true },
    clickedOutside: false, afterPage: false, afterRecording: false,
  });
});

test('Rename and Change tag in the menu use the title field and the tags of the facts row', () => {
  assert.deepEqual(journey('renameAndTagFromTheMenu'), {
    renaming: [true, 'Recording 2', false], focus: 'meeting-tag-btn', second: 'Change tag',
  });
});

test('in a narrow window "Generate summary" stands right under the sentence that there is none', () => {
  assert.deepEqual(journey('emptySummaryInANarrowWindow'), { underTheSentence: true });
});

test('the tag menu shows every name whole', () => {
  for (const name of ['tagNamesInTheMenu', 'tagNamesInANarrowWindow']) assert.deepEqual(journey(name), { names: 11, cut: [] }, name);
});

test('a delete question or an export window that is closed gives the focus back to the menu button', () => {
  assert.deepEqual(journey('closedQuestions'), { afterDelete: 'recording-menu-btn', afterExport: 'recording-menu-btn', kept: true });
});

test('there is one Copy, and it copies the text of the open tab', () => {
  assert.deepEqual(journey('copyingTheOpenTab'), { counts: [1, 1], summary: true, transcript: true });
});

test('"2 speakers" opens the names over the text, and Escape, a press beside them or another tab closes them', () => {
  assert.deepEqual(journey('openingTheNames'), {
    closed: [false, '2 speakers', 'false'], open: [true, '2 speakers', 'true'],
    escaped: [false, '2 speakers', 'false', 'history-speaker-toggle', 'r2'],
    byName: ['history-speaker-name-Speaker-2', true, true], pressedOutside: false, onSummary: [false, false],
  });
});

test('a name that is half typed when a transcription of the recording ends is stored and shown, and the field stays', () => {
  assert.deepEqual(journey('typingWhileATranscriptionEnds'), {
    names: [true, 'Maya', true, true], saved: [{ 'Speaker 1': 'Maya' }],
  });
});

test('a name that is typed on after its panel was drawn again is stored whole, and the cursor keeps its place', () => {
  assert.deepEqual(journey('typingOnAfterARedraw'), {
    redrawn: [true, 'Jon ', 2, 2, true], typed: 'John Smith', stored: 'John Smith', field: 'John Smith',
  });
});

test('a name that is typed as a new transcript comes goes to nobody there, and the person is told', () => {
  assert.deepEqual(journey('typingAsANewTranscriptComes'), {
    focus: 'history-speaker-bar', field: '', told: true, stored: {}, open: [false, 'r2'],
  });
});

test('"2 speakers…" in the menu moves the focus into the panel, and Escape closes the panel only', () => {
  const closed = [false, 'recording-menu-btn', 'r2'];
  assert.deepEqual(journey('speakersFromTheMenuByKeyboard'), {
    opened: [true, true], redrawn: [true, true], closed, tabbed: [true, 'history-speaker-name-Speaker-1'], closedAgain: closed,
  });
});

test('the speakers panel closes, and saves, when its button goes into the menu of a narrow window', () => {
  assert.deepEqual(journey('narrowingWithThePanelOpen'), { stays: [true, 4], open: false, focus: 'recording-menu-btn', recording: 'r2' });
});

test('the menu of a row closes when the window changes its size or its row moves or changes, and gives the focus back', () => {
  assert.deepEqual(journey('rowMenuAsThePageChanges'), {
    opened: true, resized: [false, 'r5', true], stepOfAnother: true, pushedDown: [false, 'r5', true], changed: [false, 'r6', true], errors: [],
  });
});

test('Rename in a row opens the title before the text is read, and what is typed stays', () => {
  assert.deepEqual(journey('renamingWhileItIsRead'), { early: 0, value: 'Typed early', focus: true });
});

test('a press on a running row, or on its Cancel, is not lost when the percentage goes on meanwhile', () => {
  const pressed = ['r5', 'Transcribing 6%', true, '6%', ['r5']];
  assert.deepEqual(journey('pressingARunningRow'), { record: pressed, history: pressed, line: false });
});

test('a new recording that main ended and saved opens by itself too', () => {
  assert.deepEqual(journey('newRecordingThatMainSaved'), { open: 'r3', shown: true });
});

test('a jump from Home to a place in Settings leaves the top of the window where it is', () => {
  assert.deepEqual(journey('openingAPlaceInSettings'), { speakers: [0, 0], summary: [0, 0], transcription: [0, 0] });
});

test('Retry in the box over a kept transcript, on Home, says there that it runs, and the box is gone meanwhile', () => {
  assert.deepEqual(journey('retryingAKeptTranscript'), {
    before: [true, true, 'Retry'], during: [false, false],
    shown: [true, 'Transcribing…', '[Cancel]'], menu: ['Rename', 'Add tag', 'Export transcript…', 'Delete recording'], focus: 'Rename',
  });
});

test('a summary that is made again from the menu has its Cancel in the Summary tab while it runs', () => {
  assert.deepEqual(journey('regeneratingFromTheMenu'), {
    before: false,
    asked: [true, true, 'Cancel'],
    running: [true, 'Cancel', false],
    menu: ['Rename', 'Add tag', 'Export transcript…', 'Save summary…', 'Delete recording'],
    after: false, focus: 'history-summary-tab-btn',
  });
});

test('a row of Home opens its recording there, on the summary if it has one, and Escape closes what is open step by step', () => {
  assert.deepEqual(journey('openingOnHome'), {
    none: [false, false],
    opened: { page: 'record-tab', focus: 'meeting-title', summary: true, rowMarked: 1, withoutSummary: true },
    places: [30, 30, 30, 30], readAgain: 0, factsFirst: [false, true],
    closed: [false, false], focus: 'r2', inHistory: 0,
  });
});

test('who leaves a page before the place of the text stands finds the same place again, and who scrolled finds that one', () => {
  assert.deepEqual(journey('leavingBeforeThePlaceStands'), { places: [30, 30, 30], scrolled: 0 });
});

test('a place between two segments is kept too, on pages where the lines break elsewhere', () => {
  assert.deepEqual(journey('readingBetweenTwoSegments'), [30, 30, 30, 30, 30]);
});

test('closing or deleting a recording during a capture never puts the focus on "Stop"', () => {
  assert.deepEqual(journey('focusDuringACapture'), ['r3', 'r1']);
});

test('a key that is held on "Retry transcription" does not press the Cancel that follows', () => {
  assert.deepEqual(journey('pressingTwice'), { focus: 'history-transcript-tab-btn', cancel: ['Cancel'] });
});

test('a waiting recording that is not in the queue can be started where its transcript will be', () => {
  const { offered, says } = journey('waitingWithoutAJob');
  assert.equal(offered, true);
  assert.doesNotMatch(says, /will appear here/);
});

test('Escape closes the update window and leaves the recording open', () => {
  assert.equal(journey('escapeInTheUpdatePopover'), 'r2');
});

test('"Open in History" shows the same recording there and is not offered there', () => {
  assert.deepEqual(journey('linkToHistory'), { page: 'history-tab', open: 'r2', focus: 'meeting-title', link: false });
});

test('a recording that plays on Home can be deleted there, and its view goes with it', () => {
  assert.deepEqual(journey('deletingOnHome'), { page: 'record-tab', view: false, paused: true, row: false, focus: 'r3' });
});

test('after a delete from the open recording in History the focus is on the row that took its place', () => {
  const { focuses, order } = journey('deletingInHistory');
  assert.deepEqual([focuses, order[0]], [[['r3', true], ['r3', true]], 'r3']);
});

test('while Recently Deleted stands in History, Home shows and steps through the recording, and History is silent', () => {
  assert.deepEqual(journey('behindRecentlyDeleted'), { onHome: true, plays: true, behind: false, paused: true });
});

test('a summary that ends after its recording was closed opens nothing', () => {
  assert.deepEqual(journey('summaryAfterClosing'), { page: 'record-tab', open: null });
});

test('the sound, its speed and the marks go on while the person is on other pages, and nothing is read again', () => {
  assert.deepEqual(journey('playing'), {
    away: ['record', 'history', 'chat', 'record', 'settings', 'history'].map((tab) => [tab, false]),
    pauses: 0, rate: 2, sameText: true, marks: true, readOnce: 1,
  });
});

test('looking through both pages keeps the place and what was open, and changes nothing that is stored', () => {
  const { otherCalls, ...view } = journey('readingWithoutAnEdit');
  assert.deepEqual(view, { place: true, engineClosed: true, namesClosed: true, summaryOpen: true, same: true });
  assert.deepEqual(otherCalls.filter((name) => !/^(get|check|list)/.test(name)), []);
});

test('a title that is half typed when the person leaves is saved once', () => {
  assert.deepEqual(journey('renaming'), {
    saved: [['r2', { title: 'Hedge and beds' }]], title: 'Hedge and beds', row: 'Hedge and beds',
  });
});

test('a speaker name that is half typed when the person leaves is saved for the text that was shown, in the same colour', () => {
  assert.deepEqual(journey('namingSpeakers'), {
    saved: [['r2', { 'Speaker 1': 'Maya Chen' }]], checked: true, name: 'Maya Chen', sameColour: true, half: 'Maya Chen',
  });
});

test('a summary goes on while the person is on another page and stands there afterwards', () => {
  assert.deepEqual(journey('makingASummary'), { running: true, summary: 'The hedge comes first.AI-generated — verify important details against the recording.Report', summaryOpen: true });
});

test('where no transcript stands there is one sentence, at most one line under it, and after a failure a way to another model beside Retry, in both places alike', () => {
  const view = journey('noTranscriptYet');
  assert.deepEqual(view.r3, ['Not transcribed yet.', 'Transcribes on this computer.', '[Transcribe]']);
  assert.deepEqual(view.r5, ['This recording has no transcript.']);
  assert.match(view.r6[0], /^Couldn’t transcribe/);
  assert.deepEqual(view.r6.slice(1), ['Uses Parakeet v3.', '[Retry transcription]', '[Choose another model]']);
  assert.deepEqual(view.onHome, view.r6);
  assert.deepEqual(view.summary, ['To make a summary, transcribe this recording first.']);
});

test('a recording that waits for its text says so with Cancel, and cancels as its row does', () => {
  const view = journey('waitingForItsText');
  const waiting = ['Your transcript will appear here when it’s ready.', '[Cancel]'];
  assert.deepEqual(view.queued, waiting);
  assert.deepEqual(view.onHome, waiting);
  assert.deepEqual(view.summary, ['You can make a summary after transcription finishes.']);
  assert.deepEqual(view.cancelled, [{ meetingId: 'r3' }]);
  assert.deepEqual(view.after.slice(-2), ['[Retry transcription]', '[Choose another model]']);
  assert.equal(view.focus, 'Transcript');
});

test('while a kept transcript is transcribed again, its text stays and the line above it has Cancel', () => {
  const view = journey('transcribingAgain');
  assert.deepEqual(view.inHistory, ['Transcribing…', '[Cancel]']);
  assert.deepEqual(view.onHome, view.inHistory);
  assert.equal(view.text, 60);
});

test('a recording that could not be read says so, and "Try again" reads it again', () => {
  assert.deepEqual(journey('unreadableRecording'), {
    failed: ['Couldn’t load this recording.', '[Try again]'], summary: ['Summary unavailable because this recording couldn’t load.'],
    after: [], focus: 'history-transcript-tab-btn',
  });
});

test('the place of a summary says what it needs or what runs, with Cancel for this recording only', () => {
  const view = journey('summaryPlaces');
  const none = ['No summary yet.', '[Generate summary]'];
  const running = ['Making summary in English…', '[Cancel]'];
  assert.deepEqual(view.none, none);
  assert.deepEqual(view.running, running);
  assert.deepEqual(view.other, none);
  assert.equal(view.otherDisabled, true);
  assert.deepEqual(view.back, running);
  assert.equal(view.focusable, true);
  assert.deepEqual(view.cancelled, [{ meetingId: 'r2' }]);
});

test('a text that is finished while its recording is open appears, and tab, focus and menu stay', () => {
  assert.deepEqual(journey('finishingWhileOpen'), { tab: 'transcript', menuOpen: true, focusKept: true, open: 'r3', says: [] });
});

test('during a capture a finished text waits for a click, or for the end of the capture', () => {
  assert.deepEqual(journey('finishingDuringACapture'), {
    held: { says: ['Transcript ready.', '[Show transcript]'], reads: 0, summary: 'To make a summary, select Show transcript first.' }, shown: [],
  });
});

test('starting, stopping and discarding a capture leave the open recording alone', () => {
  assert.deepEqual(journey('captureLeavesItAlone'), {
    open: 'r2', shown: true, sameText: true, place: true, focus: 'recording-menu-btn', reads: 0,
  });
});

test('a step of progress changes nothing in the open recording and asks for nothing', () => {
  const nothing = { changes: [], calls: 0 };
  assert.deepEqual(journey('progressCostsNothing'), { waiting: nothing, again: nothing });
});

test('the end of a job is said once, never a step of it', () => {
  assert.deepEqual(journey('outcomesAreSaid').heard, ['Recording 2: transcript ready.', 'Recording 3: transcription failed.', 'Recording 4: transcription needs attention.']);
});

test('in a low and narrow window the open recording can be read, the recorder stays where it is and Back takes the heading line', () => {
  assert.deepEqual(journey('lowAndNarrow'), { controlsStay: true, high: true, header: false, back: true, overflow: [0, 0] });
});

test('in a narrow window the menu has the speakers and "Open in History", is never cut, and gives the focus back', () => {
  assert.deepEqual(journey('menuInANarrowWindow'), {
    beside: [false, false],
    items: ['2 speakers…', 'Open in Library', 'Retranscribe', 'Rename', 'Add tag', 'Export transcript…', 'Delete recording'], whole: true,
    opened: [true, 'true', true], closed: [false, 'recording-menu-btn', 'r2'],
    onSummary: 'Open in Library', page: 'history-tab', open: 'r2',
  });
});

test('a change between Transcript and Summary moves neither tab', () => {
  const { transcript, summary } = journey('changingTheTab');
  assert.deepEqual(summary, transcript);
});

test('a new recording opens by itself on Home when its transcript is ready, once, and the focus stays', () => {
  assert.deepEqual(journey('newRecordingOpens'), { open: 'r3', shown: true, focusStays: true, seenThen: [true, 'transcript', true], again: null });
});

test('a new recording does not open over another one, during a capture, in a narrow window, on another page or in front of a menu', () => {
  const nothing = { open: null, shown: false, focusStays: true };
  assert.deepEqual(journey('newRecordingWhileOneIsOpen'), { open: 'r1', shown: true, focusStays: true });
  assert.deepEqual(journey('newRecordingDuringACapture'), { ...nothing, after: null });
  assert.deepEqual(journey('newRecordingInANarrowWindow'), nothing);
  assert.deepEqual(journey('newRecordingOnAnotherPage'), nothing);
  assert.deepEqual(journey('newRecordingWhileATagIsChosen'), { ...nothing, menu: true });
  assert.deepEqual(journey('newRecordingThatFails'), nothing);
  assert.deepEqual(journey('oldRecordingIsTranscribed'), nothing);
});

test('an imported file opens by itself under the same conditions as a new recording, and of several the first that is ready', () => {
  assert.deepEqual(journey('importedFilesOpen'), { opened: ['r5', 'r5'], shown: true, focus: 'record-btn' });
  assert.deepEqual(journey('importedFileBehindItsWindow'), { open: 'r3', shown: true, focusStays: true });
  const nothing = { open: null, shown: false, focusStays: true };
  assert.deepEqual(journey('importedFileWhileOneIsOpen'), { open: 'r1', shown: true, focusStays: true });
  assert.deepEqual(journey('importedFileDuringACapture'), nothing);
  assert.deepEqual(journey('importedFileInANarrowWindow'), nothing);
  assert.equal(journey('importedFileOnAnotherPage').open, null);
});

test('a capture that starts, or a click on another row, while the new recording is read keeps it closed', () => {
  assert.deepEqual(journey('newRecordingAsACaptureStarts'), { open: null, shown: false, focusStays: true });
  assert.equal(journey('newRecordingAsAnotherIsOpened').open, 'r2');
});

test('recorder, list and Recorder & Transcriber Log are three cards to the bottom of the page, and only list and text scroll', () => {
  const gaps = [12, 12, 0];
  assert.deepEqual(journey('threeCards'), {
    full: gaps, open: { gaps, scrolls: [], text: true, list: true, row: 42 }, withLines: { gaps, scrolls: [] }, menuOnTop: true, moved: [], empty: gaps, inside: true,
  });
});

test('a held Enter does not press what takes the place of the button: in a row of Home and at the menu', () => {
  assert.deepEqual(journey('holdingEnterInARow'), { name: 'Retry', focus: true, row: 'r3' });
  assert.deepEqual(journey('holdingEnterInTheMenu'), { open: false, renaming: false });
});

test('a text that is finished while its recording is still read during a capture is offered, and comes with the end of the capture', () => {
  assert.deepEqual(journey('finishingWhileItIsRead'), { held: ['Transcript ready.', '[Show transcript]'], after: [] });
});

test('a retry that answers after its text was shown leaves the text alone, and Summary waits while it runs', () => {
  assert.deepEqual(journey('answerAfterTheText'), {
    summary: 'You can make a summary after transcription finishes.', says: [], sameText: true,
  });
});

test('a speaker name that could not be stored is said when its recording is left', () => {
  const closed = journey('losingANameByClosing');
  const other = journey('losingANameByOpeningAnother');
  assert.deepEqual([closed.open, other.open], [null, 'r1']);
  for (const { message } of [closed, other]) assert.match(message, /Maya.*Recording 2/);
});

test('closing a recording closes its title field, and nothing can be copied before the text is there', () => {
  assert.deepEqual(journey('closingAfterAFailedTitle'), { open: null, editor: false });
  assert.deepEqual(journey('copyingWhileItIsRead'), { during: true, after: false });
});

test('the Record card: state and tag stand above, the bars beside the timer, and a start moves nothing', () => {
  for (const name of ['recordCard', 'recordCardNarrow']) {
    const { ready, recording, muted, full } = journey(name);
    for (const [when, card] of [['ready', ready], ['recording', recording], ['muted', muted.card], ['full', full.card]]) {
      assert.ok(card.stateAbove && card.sameLine && card.inside, `${name} ${when}`);
      // A small screen makes the wide window smaller, and most of that comes off the bars.
      const narrowest = 80 + Math.max(0, card.window - 820) * 0.9;
      if (when !== 'ready') assert.ok(card.stacked && card.besideTheTimer && card.barWidth >= narrowest, `${name} ${when} ${JSON.stringify(card)}`);
    }
    assert.deepEqual(recording.places, ready.places, `${name}: a start moves nothing`);
    assert.deepEqual(muted.card.places, ready.places, `${name}: a mute moves nothing`);
    assert.deepEqual(muted.mic, ['Unmute mic', 'Unmute microphone', 'true', false, true]);
    assert.deepEqual(muted.desktop, ['Mute desktop', 'Mute desktop audio', 'false', true, false]);
    assert.match(muted.state, /Mic muted/);
    assert.deepEqual(muted.cutOff, [], 'both names can be read whole');
    // An hour, a lost source, almost no storage and the open console, all at once.
    assert.deepEqual([full.lines, full.apart, full.timer], [2, true, '1:02:']);
  }
});

test('the sign at the top right is not seen on Home, where the card says it, but a screen reader still hears it', () => {
  const { ready, recording, muted, elsewhere } = journey('recordCard');
  assert.equal(ready.presence.shown, false);
  assert.deepEqual(recording.presence, { shown: true, width: 1, label: 'Recording' });
  assert.deepEqual([muted.card.presence.width, muted.card.presence.label], [1, 'Recording · Mic muted']);
  assert.ok(elsewhere.shown && elsewhere.width > 80);
});

test('the engine and the model of a retry stand in the hint of a row, in its touch menu and in the open recording, once each', () => {
  const uses = 'Uses Parakeet v3.';
  assert.deepEqual(journey('retryNamesItsEngine'), { record: [uses, uses], history: [uses, uses], touch: ['Retry', uses], open: [uses] });
});

test('at twice the size in a small window the facts can be read to their end by the keyboard', () => {
  assert.deepEqual(journey('factsInASmallWindow'), {
    atOnce: true, reached: true, ring: true, last: true, closed: [false, true], tabIndexWhenWhole: -1,
  });
});

test('at twice the size in a small window every tag that has the focus is in sight, on Record and in the open recording', () => {
  const whole = { inside: true, hidden: [], open: true, closed: [false, true] };
  assert.deepEqual(journey('tagsInASmallWindow'), { record: whole, recording: whole });
});

test('at twice the size in a small window every menu and panel is whole, shows what has the focus, and gives it back', () => {
  const whole = { hidden: [], inside: true, closed: true, focus: true };
  assert.deepEqual(journey('menusInASmallWindow'), { mode: whole, row: whole, menu: whole, speakers: whole, engine: whole });
  assert.deepEqual(journey('scopeInASmallWindow'), { ...whole, down: [], last: true });
  assert.deepEqual(journey('speakersFromTheText'), { seenThere: [true, true], back: true });
});

test('in forced colours, which take every shadow away, everything that has the focus has an outline', () => {
  assert.deepEqual(journey('ringsInForcedColors'), { record: [true, true], history: [true, true], vocabulary: [true, true], bare: [] });
});

test('an open menu of the recording follows the buttons that it stands for, and keeps the focus', () => {
  const rest = ['Open in Library', 'Retranscribe', 'Rename', 'Add tag', 'Export transcript…', 'Delete recording'];
  assert.deepEqual(journey('menuFollowsItsButtons'), {
    early: rest, late: { items: ['2 speakers…', ...rest], focus: true, whole: true }, tagged: true,
    onSpeakers: '2 speakers…', summary: { items: rest.slice(0, 2), open: true, inside: true },
  });
});

test('a running or waiting recording offers only Cancel, by mouse, touch and keyboard, and its menu can always be left', () => {
  const only = [['Cancel'], ['Cancel']];
  assert.deepEqual(journey('runningRowOffersOnlyCancel'), {
    'record queued': only, 'record active': only, 'history queued': only, 'history active': only,
    cancelling: [['Canceling…'], true], closed: [false, true],
  });
});

test('small grey text stands out at least 4.5 to 1 from its ground', () => {
  const contrast = journey('contrastOfGreyText');
  assert.equal(Object.keys(contrast).length, 12);
  assert.deepEqual(Object.entries(contrast).filter(([, value]) => value < 4.5), []);
});

test('in a wide window the open recording is one column in the middle, and a missing text is said in the middle of the pane', () => {
  for (const [where, seen] of Object.entries(journey('oneColumn'))) {
    const column = (seen.width - 701) / 2;
    for (const part of ['transcript', 'summary']) {
      for (const left of seen[part]) assert.ok(Math.abs(left - column) <= 2, `${where} ${part}: ${seen[part]} against ${column}`);
    }
    for (const part of ['noSummary', 'noTranscript']) {
      for (const off of seen[part]) assert.ok(Math.abs(off) <= 16, `${where} ${part}: ${seen[part]}`);
    }
  }
});

test('a transcript that may be in another language says so over the text, on Home as in the Library, and is heard once', () => {
  const line = 'This may not be Persian.';
  assert.deepEqual(journey('languageDoubtIsShown'), {
    empty: ['', false, 0], home: [line, true], isAbove: true, names: ['Retranscribe…', 'Dismiss'], heardOnce: [line],
    library: [line, true], summary: false, other: ['', false, 0], without: ['', false], calls: [],
  });
});

test('the line about the language works by keyboard, and once closed it does not come back', () => {
  assert.deepEqual(journey('languageDoubtByKeyboard'), {
    first: true, second: true, opened: [['r2', true]],
    after: { isShown: false, text: '', focus: 'history-transcript-tab-btn', isInside: false },
    calls: [['r2', { languageDoubt: false, expectedTranscriptionAttemptId: 'attempt-2' }]], again: false, heard: ['This may not be Persian.'],
  });
});

test('a line about the language that could not be closed is there again, unless the transcript is another one', () => {
  assert.deepEqual(journey('languageDoubtNotClosed'), { meanwhile: false, said: 'Couldn’t dismiss this notice permanently. Try again.', newer: false });
});

test('the line about the language is whole over a transcript from right to left, wide and narrow', () => {
  const right = { isInside: true, isWhole: true, readsFromLeft: true, above: true };
  assert.deepEqual(journey('languageDoubtNarrowAndRightToLeft'), { wide: right, narrow: right, direction: 'rtl' });
});

test('a transcript of a part of the recording says over the text that words may be missing, until a whole one comes', () => {
  assert.deepEqual(journey('missingWordsAreShown'), {
    home: ['AvaNevis couldn’t read part of the recording, so some words may be missing. Play the recording to check what was said.', true],
    isAbove: true, library: true, whole: false, missing: false, again: true, afterAWholeOne: false,
  });
});

test('the note about an uninstall stands over the open recording or the list, wide and narrow, and leaves no gap', () => {
  const right = [true, true, true, true];
  assert.deepEqual(journey('libraryCopyNoteStandsAbove'), {
    without: 0, looks: { nothingOpen: right, open: right, openNarrow: right, listNarrow: right }, listStartsAtTheTop: true, closed: [false, 0],
  });
});

test('a kept transcript can be summarized once the new transcription has failed, and not while it waits or runs', () => {
  const { before, waits, runs, after } = journey('summaryOfAKeptTranscript');
  const blocked = [false, 'You can make a summary after transcription finishes.', false];
  assert.deepEqual([before[0], waits, runs, after], [true, blocked, blocked, before]);
});

test('a time in a summary plays its moment by key and by click, and tab, scroll and focus stay', () => {
  const { names, scrolled, heard, selected } = journey('playingFromTheSummary');
  assert.deepEqual(names, ['Play from 00:20', 'Play from 00:40', 'Play from 00:30']);
  assert.equal(scrolled, true);
  assert.deepEqual(heard, [[20, '00:20', true], [40, '00:40', true], [30, '00:30', true]]);
  assert.equal(selected, 'Two. (Timestamps: 00:20, 00:40, 05:00)');
});
