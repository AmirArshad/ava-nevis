'use strict';

/* The line "This may not be Persian." in the open recording. It runs in the page beside the other journeys. */

const tools = {
  /** Gives stored transcripts a doubt, and writes down what a screen reader hears and which window a press opens. */
  doubtLanguage: function doubtLanguage(...ids) {
    for (const id of ids) Object.assign(window.__recordingView.library.get(id).transcriptionResult, { language: 'fa', languageDoubt: true });
    const seen = { heard: [], opened: [] };
    // The window itself has its own tests.
    window.openRetranscribeWindow = ({ id, transcript }) => { seen.opened.push([id, Boolean(transcript)]); };
    const region = document.querySelector('.language-doubt [role="status"]');
    new MutationObserver(() => { if (region.textContent) seen.heard.push(region.textContent); }).observe(region, { childList: true, characterData: true, subtree: true });
    return seen;
  },
  doubtLine: function doubtLine() {
    const box = document.querySelector('.language-doubt');
    const [ask, close] = box.querySelectorAll('button');
    return { box, ask, close, text: box.querySelector('p').textContent, isShown: ask.checkVisibility() && close.checkVisibility() };
  },
  doubtCalls: function doubtCalls() {
    return window.__recordingView.calls.filter(([name]) => name === 'updateMeeting').map(([, ...args]) => args);
  },
};

/** The line with one transcript and without another, on both pages, and drawn again without being read out again. */
async function languageDoubtIsShown() {
  const seen = doubtLanguage('r2');
  const empty = { ...doubtLine(), height: doubtLine().box.getBoundingClientRect().height };
  await openOnHome('r2');
  const home = doubtLine();
  const isAbove = home.box.nextElementSibling.id === 'meeting-transcript';
  const names = [home.ask.textContent, home.close.textContent];
  await refreshMeetingDetails('r2');
  const heardOnce = [...seen.heard];
  activateTab('history');
  const library = doubtLine();
  activateHistoryDetailTab('summary');
  const summary = doubtLine().isShown;
  activateHistoryDetailTab('transcript');
  await selectMeeting('r4');
  const other = doubtLine();
  await selectMeeting('r3');
  const without = doubtLine();
  const height = (box) => box.getBoundingClientRect().height;
  return {
    empty: [empty.text, empty.isShown, empty.height], home: [home.text, home.isShown], isAbove, names, heardOnce, library: [library.text, library.isShown], summary,
    other: [other.text, other.isShown, height(other.box)], without: [without.text, without.isShown], calls: doubtCalls(),
  };
}

/** Tab reaches both buttons behind each other, before the text, and a key works on each. */
async function languageDoubtByKeyboard() {
  const seen = doubtLanguage('r2');
  await openOnHome('r2');
  const { ask, close, box } = doubtLine();
  document.getElementById('recording-menu-btn').focus();
  await realKey('Tab');
  const first = document.activeElement === ask;
  await realKey('Enter');
  await realKey('Tab');
  const second = document.activeElement === close;
  await realKey('Enter');
  const after = { isShown: doubtLine().isShown, text: doubtLine().text, focus: document.activeElement.id, isInside: box.contains(document.activeElement) };
  await until(() => doubtCalls().length === 1, 'the change in the library');
  await pause(50);
  await selectMeeting('r4');
  await selectMeeting('r2');
  await loadMeetingHistory();
  await selectMeeting('r2');
  return { first, second, opened: seen.opened, after, calls: doubtCalls(), again: doubtLine().isShown, heard: seen.heard };
}

/** A refused change shows the line again and says so. One for a transcript that is not there any more shows the new one. */
async function languageDoubtNotClosed() {
  doubtLanguage('r2');
  await openOnHome('r2');
  const usual = answerWith({ updateMeeting: async () => { throw new Error('disk'); } });
  doubtLine().close.click();
  const meanwhile = doubtLine().isShown;
  await until(() => doubtLine().isShown, 'the line again');
  const said = document.querySelector('#app-toast [role="alert"]').textContent;
  answerWith({ updateMeeting: async (id) => {
    const { transcriptionResult } = window.__recordingView.library.get(id);
    transcriptionResult.attemptId = 'newer';
    delete transcriptionResult.languageDoubt;
    throw new Error('STALE_TRANSCRIPTION_ATTEMPT');
  }, getMeeting: usual.getMeeting });
  doubtLine().close.click();
  await until(() => document.getElementById('meeting-transcript').dataset.attempt === 'newer', 'the newer transcript');
  return { meanwhile, said, newer: doubtLine().isShown };
}

/** With a transcript from right to left, in a wide and in a narrow window, nothing is cut off and the line reads from the left. */
async function languageDoubtNarrowAndRightToLeft() {
  doubtLanguage('r2');
  const meeting = window.__recordingView.library.get('r2');
  meeting.transcript = meeting.transcript.replace(/Line (\d+) about.*$/gm, 'این جمله شماره $1 است.');
  await openOnHome('r2');
  const measure = () => {
    const { box, ask, close } = doubtLine();
    const [own, pane, text] = [box, document.querySelector('.meeting-details'), box.querySelector('p')].map((element) => element.getBoundingClientRect());
    const buttons = [ask, close].map((button) => button.getBoundingClientRect());
    return {
      isInside: own.left >= pane.left && own.right <= pane.right && buttons.every(({ left, right, bottom }) => left >= own.left && right <= own.right && bottom <= own.bottom),
      isWhole: [ask, close].every((button) => button.scrollWidth <= button.clientWidth),
      readsFromLeft: text.left - own.left < 20 && buttons[0].left <= buttons[1].left && getComputedStyle(box).direction === 'ltr',
      above: own.bottom <= document.getElementById('meeting-transcript').getBoundingClientRect().top + 1,
    };
  };
  const wide = measure();
  await resize(400, 800);
  return { wide, narrow: measure(), direction: getComputedStyle([...document.querySelectorAll('.history-transcript-segment [dir="auto"]')].at(-1)).direction };
}

/** The sentence over a transcript of a part of the recording, on both pages, and none over a whole or a missing one. */
async function missingWordsAreShown() {
  for (const id of ['r2', 'r3']) window.__recordingView.library.get(id).transcriptionResult.partlyReadable = true;
  await openOnHome('r2');
  const note = document.getElementById('missing-words-note');
  const look = () => [note.textContent, note.checkVisibility()];
  const home = look();
  const isAbove = note.getBoundingClientRect().bottom <= document.getElementById('meeting-transcript').getBoundingClientRect().top + 1;
  activateTab('history');
  const library = look()[1];
  await selectMeeting('r4');
  const whole = look()[1];
  await selectMeeting('r3');
  const missing = look()[1];
  await selectMeeting('r2');
  const again = look()[1];
  delete window.__recordingView.library.get('r2').transcriptionResult.partlyReadable;
  await refreshMeetingDetails('r2');
  return { home, isAbove, library, whole, missing, again, afterAWholeOne: look()[1] };
}

/** "Generate summary" over a kept transcript: while the new transcription waits and runs, and after it failed. */
async function summaryOfAKeptTranscript() {
  await openOnHome('r2');
  activateHistoryDetailTab('summary');
  const button = document.getElementById('generate-summary-btn');
  const look = () => [button.checkVisibility() && !button.disabled, document.getElementById('meeting-summary').textContent.trim(), document.getElementById('ask-meeting-in-chat-btn').disabled];
  const before = look();
  const job = (status) => ({ meetingId: 'r2', title: 'Recording 2', status, percent: null });
  Object.assign(window.__recordingView.library.get('r2'), { transcriptionStatus: 'pending' });
  queue([job('queued')]);
  await pause(80);
  const waits = look();
  queue([job('active')]);
  await pause(80);
  const runs = look();
  Object.assign(window.__recordingView.library.get('r2'), { transcriptionStatus: 'failed', transcriptionError: 'boom' });
  queue([job('failed')]);
  await until(() => look()[0], 'the button after the failure');
  return { before, waits, runs, after: look() };
}

/** The note of the Microsoft Store version stands over the open recording, or over the list, and takes no room when it is closed. */
async function libraryCopyNoteStandsAbove() {
  const box = document.querySelector('.library-copy-note');
  const place = (selector) => document.querySelector(selector).getBoundingClientRect();
  const without = place('.home-nothing-open').top - place('.home-recent').top;
  libraryCopyNote.isOffered = true;
  drawLibraryCopyNote();
  const looks = {};
  const look = (name, below) => {
    const own = box.getBoundingClientRect();
    const target = place(below);
    looks[name] = [box.checkVisibility(), own.bottom <= target.top + 1, own.left >= target.left && own.right <= target.right, box.scrollWidth <= box.clientWidth];
  };
  look('nothingOpen', '.home-nothing-open');
  await openOnHome('r2');
  look('open', '.home-recording');
  const listStartsAtTheTop = place('.home-list').top === place('.home-recent').top;
  await resize(800, 600);
  look('openNarrow', '.home-recording');
  await closeRecording();
  look('listNarrow', '.home-list');
  await resize(1280, 900);
  [...box.querySelectorAll('button')].at(-1).click();
  return { without, looks, listStartsAtTheTop, closed: [box.checkVisibility(), place('.home-nothing-open').top - place('.home-recent').top] };
}

module.exports = { summaryOfAKeptTranscript, libraryCopyNoteStandsAbove, missingWordsAreShown, languageDoubtIsShown, languageDoubtByKeyboard, languageDoubtNotClosed, languageDoubtNarrowAndRightToLeft };
Object.defineProperty(module.exports, 'tools', { value: tools });
