'use strict';

/* Journeys through the real page. Each function runs in the page, after `startPage`, and gives back what it saw. */

const tools = {
  until: async function until(check, what, ms = 5000) {
    const end = performance.now() + ms;
    for (;;) {
      const value = check();
      if (value) return value;
      if (performance.now() > end) throw new Error(`Waited in vain for ${what}`);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
  },
  pause: function pause(ms) { return new Promise((resolve) => { setTimeout(resolve, ms); }); },
  /** The browser tells of a scroll or a new size with its next picture, however long that takes on a busy computer. */
  nextPictures: function nextPictures() { return new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }); },
  startPage: async function startPage() {
    // Later than the page's own listeners, so that the player already shows the sound when this says it is there.
    const audio = document.getElementById('audio-player');
    audio.addEventListener('loadstart', () => { window.__recordingView.sound = false; });
    audio.addEventListener('loadedmetadata', () => { window.__recordingView.sound = true; });
    document.getElementById('loading-screen')?.remove();
    await until(() => document.querySelectorAll('.meeting-item').length > 0, 'the list');
    await until(() => !isInitializing, 'the end of the start');
    // What the browser still has to tell about the new window, such as its size, closes an open menu.
    await nextPictures();
  },
  /** As a person does it: the button of the rail takes the focus and is pressed. */
  goTo: async function goTo(tab) {
    const button = document.querySelector(`.rail-btn[data-tab="${tab}"]`);
    button.focus();
    button.click();
    await pause(60);
  },
  openRecording: async function openRecording(id) {
    document.querySelector(`.meeting-item[data-id="${id}"] .meeting-info`).click();
    await until(() => String(currentMeetingId) === id
      && document.querySelectorAll('.history-transcript-segment').length > 0, `the text of ${id}`);
  },
  /** For a recording that has no transcript, or has one and waits for another. */
  openWithoutSegments: async function openWithoutSegments(id) {
    document.querySelector(`.meeting-item[data-id="${id}"] .meeting-info`).click();
    await until(() => String(currentMeetingId) === id
      && !document.getElementById('meeting-transcript').textContent.includes('Loading'), `the pane of ${id}`);
    await pause(60);
  },
  /** Presses the row of Home the way a keyboard does. */
  openOnHome: async function openOnHome(id) {
    const row = document.querySelector(`.activity-row[data-meeting-id="${id}"] .activity-row-open`);
    row.focus();
    row.click();
    await until(() => String(currentMeetingId) === id
      && document.querySelectorAll('.history-transcript-segment').length > 0, `the text of ${id} on Home`);
  },
  press: function press(key, options = {}) {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
  },
  /** The number of the segment that stands at the top of the text. */
  topSegment: function topSegment() {
    const { top } = document.getElementById('meeting-transcript').getBoundingClientRect();
    return [...document.querySelectorAll('.history-transcript-segment')]
      .findIndex((segment) => segment.getBoundingClientRect().bottom > top + 1);
  },
  seen: function seen(id) {
    const element = document.getElementById(id);
    return Boolean(element?.checkVisibility({ visibilityProperty: true }));
  },
  /** What the open recording offers right now, by the name that a screen reader says. */
  offered: function offered() {
    return [...document.querySelectorAll('#meeting-details :is(button, select, input, [role="slider"])')]
      .filter((element) => element.checkVisibility({ visibilityProperty: true }) && !element.closest('#meeting-transcript, .speaker-row'))
      .map((element) => (element.getAttribute('aria-label') || element.textContent).replace(/\s+/g, ' ').trim());
  },
  /** Opens the tag menu of a recording: its names that are cut off or do not stand on one line. */
  tagNames: async function tagNames() {
    await openRecording('r1');
    document.getElementById('meeting-tag-btn').click();
    await until(() => seen('meeting-tag-popover'), 'the tags');
    const labels = [...document.querySelectorAll('#meeting-tag-popover .recording-tag-option-label')];
    return {
      names: labels.length,
      cut: labels.filter((label) => label.scrollWidth > label.clientWidth
        || label.offsetHeight > 1.8 * parseFloat(getComputedStyle(label).fontSize)).map((label) => label.textContent),
    };
  },
  menuButton: function menuButton() { return document.getElementById('recording-menu-btn'); },
  /** The names of what the open menu offers. */
  menuItems: function menuItems() {
    return [...document.querySelectorAll('#recording-menu [role="menuitem"]')]
      .filter((element) => element.checkVisibility({ visibilityProperty: true }))
      .map((element) => element.textContent.trim());
  },
  chooseFromMenu: function chooseFromMenu(name) {
    menuButton().focus();
    menuButton().click();
    const item = [...document.querySelectorAll('#recording-menu [role="menuitem"]')]
      .find((element) => element.textContent.trim() === name && element.checkVisibility());
    if (!item) throw new Error(`Not in the menu: ${name} (${menuItems().join(', ')})`);
    item.click();
  },
  /** What the open recording offers on each tab: what stands openly, and what is in the menu. */
  lookAtBothTabs: function lookAtBothTabs() {
    return Object.fromEntries(['transcript', 'summary'].map((tab) => {
      document.getElementById(`history-${tab}-tab-btn`).click();
      const open = offered();
      menuButton().click();
      const menu = menuItems();
      menuButton().click();
      return [tab, { open, menu }];
    }));
  },
  /** What the open tab says in the place of its text, or above it: each visible sentence and button, in order. */
  says: function says(tab = 'transcript') {
    const panel = document.getElementById(`history-${tab}-panel`);
    return [...panel.querySelectorAll('p, button, li')]
      .filter((element) => element.checkVisibility({ visibilityProperty: true }) && element.textContent.trim()
        && !element.closest('.history-transcript-segment, #history-speaker-bar, .error-details')
        && !(tab === 'summary' && element.closest('#meeting-summary:not(.is-empty)')))
      .sort((a, b) => {
        const [first, second] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
        // Side by side, when their heights overlap.
        return first.bottom > second.top && second.bottom > first.top ? first.left - second.left : first.top - second.top;
      })
      .map((element) => (element.tagName === 'BUTTON' ? `[${element.textContent.trim()}]` : element.textContent.trim()));
  },
  /** What the main process tells about its queue. */
  queue: function queue(jobs, waitingForUser = []) {
    window.__recordingView.seq = (window.__recordingView.seq || 0) + 1;
    window.__recordingView.listeners.onTranscriptionQueueState({
      jobs, waitingForUser, busyCount: jobs.filter((job) => job.status === 'queued' || job.status === 'active').length,
      activeMeetingId: jobs.find((job) => job.status === 'active')?.meetingId || null, seq: window.__recordingView.seq,
    });
  },
  /** Changes a stored recording and lets the page read the list again. */
  change: async function change(id, fields) {
    Object.assign(window.__recordingView.library.get(id), fields);
    invalidateMeetingDetailCache(id);
    await loadMeetingHistory();
  },
  pressNamed: function pressNamed(name) {
    const button = [...document.querySelectorAll('#meeting-details button')]
      .find((element) => element.textContent.trim() === name && element.checkVisibility());
    if (!button) throw new Error(`No button ${name}: ${says().join(' | ')}`);
    button.focus();
    button.click();
  },
  /** Answers of the main process that differ from the usual ones. */
  answerWith: function answerWith(answers) {
    const usual = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: new Proxy({}, { get: (_, name) => answers[name] || usual[name] }) });
    return usual;
  },
  /** One repeat of a held Enter: the keydown, and the click that the browser makes of it on a button. */
  repeatEnter: function repeatEnter() {
    const { activeElement } = document;
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: true });
    if (activeElement.dispatchEvent(event) && activeElement.tagName === 'BUTTON' && !activeElement.disabled) activeElement.click();
  },
  /** Types a name that cannot be stored, and leaves the recording. */
  closingAfterAFailedName: async function closingAfterAFailedName(leave) {
    await openOnHome('r2');
    answerWith({ updateMeeting: async () => { throw new Error('EACCES'); } });
    document.getElementById('history-transcript-tab-btn').click();
    if (document.getElementById('history-speaker-toggle').getAttribute('aria-expanded') !== 'true') document.getElementById('history-speaker-toggle').click();
    const field = document.querySelector('#history-speaker-rows input');
    field.focus();
    field.value = 'Maya';
    await leave();
    await pause(100);
    return { open: currentMeetingId, message: document.getElementById('app-toast')?.textContent || '' };
  },
  /** The sound of the open recording is there, and the player shows how long it is. */
  soundLoaded: function soundLoaded() {
    return until(() => window.__recordingView.sound && document.getElementById('audio-player').readyState > 0, 'the sound');
  },
  /** The page corrects the place of a text over a few frames, however long they take. */
  placeStands: function placeStands() {
    return until(() => recordingView.restoring !== transcriptJump, 'the end of the correction');
  },
  /** Puts a segment at the top of the text, as exactly as the page does it. */
  scrollToSegment: async function scrollToSegment(index) {
    const segment = document.querySelectorAll('.history-transcript-segment')[index];
    jumpInTranscript(() => segment.scrollIntoView());
    const jump = transcriptJump;
    await until(() => transcriptJump !== jump, 'the end of the jump');
  },
  reads: function reads(id) { return callsOf('getMeeting').filter(([, asked]) => asked === id).length; },
  callsOf: function callsOf(...names) {
    return window.__recordingView.calls.filter(([name]) => names.includes(name));
  },
};

/** The places a person goes to and comes back from while something is going on. */
async function playing() {
  await goTo('history');
  await openRecording('r1');
  const audio = document.getElementById('audio-player');
  const box = document.getElementById('meeting-transcript');
  document.getElementById('cap-speed').value = '2';
  document.getElementById('cap-speed').dispatchEvent(new Event('change'));
  document.getElementById('cap-play-btn').click();
  await until(() => audio.currentTime > 2, 'two seconds of sound');
  box.scrollTop = 400;
  const first = box.querySelector('.history-transcript-segment');
  let pauses = 0;
  audio.addEventListener('pause', () => { pauses += 1; });
  const away = [];
  for (const tab of ['record', 'history', 'chat', 'record', 'settings', 'history']) {
    const before = audio.currentTime;
    await goTo(tab);
    await until(() => audio.currentTime > before + 0.1, `the sound going on in ${tab}`);
    away.push([tab, audio.paused]);
  }
  return {
    away, pauses, rate: audio.playbackRate,
    sameText: first === box.querySelector('.history-transcript-segment'),
    marks: box.querySelectorAll('.is-played').length > 0 && box.querySelectorAll('[aria-current="true"]').length === 1,
    readOnce: callsOf('getMeeting').length,
  };
}

async function readingWithoutAnEdit() {
  const stored = () => JSON.stringify([...window.__recordingView.library]);
  const before = stored();
  await goTo('history');
  await openRecording('r1');
  const box = document.getElementById('meeting-transcript');
  await until(() => box.scrollHeight > box.clientHeight, 'a text that scrolls');
  await scrollToSegment(5);
  const place = box.scrollTop;
  document.querySelector('.recording-engine-btn').click();
  document.querySelector('.recording-more-btn')?.click();
  document.getElementById('history-speaker-toggle').click();
  await goTo('record');
  await placeStands();
  await goTo('history');
  await placeStands();
  const back = {
    place: Math.abs(box.scrollTop - place) < 2,
    engineClosed: !seen('recording-engine-facts'), namesClosed: !seen('history-speaker-rows'),
  };
  document.getElementById('history-summary-tab-btn').click();
  await goTo('record');
  await goTo('history');
  back.summaryOpen = seen('history-summary-panel');
  await openRecording('r2');
  await goTo('record');
  const reads = ['getMeeting', 'listMeetings', 'scanRecordings', 'getPlatform', 'getRecordingState', 'warmUpAudioSystem', 'getAiAddonStatus'];
  return {
    ...back, same: stored() === before,
    otherCalls: window.__recordingView.calls.map(([name]) => name).filter((name) => !reads.includes(name)),
  };
}

async function renaming() {
  await goTo('history');
  await openRecording('r2');
  document.getElementById('meeting-title-edit').click();
  const input = document.getElementById('meeting-title-input');
  await until(() => document.activeElement === input, 'the focus in the title');
  input.value = 'Hedge and beds';
  await goTo('record');
  await goTo('history');
  const title = () => document.getElementById('meeting-title').textContent;
  const row = () => document.querySelector('.meeting-item[data-id="r2"] .meeting-item-title').textContent;
  await until(() => title() !== 'Recording 2' && row() !== 'Recording 2', 'the new title');
  return { saved: callsOf('updateMeeting').map(([, id, change]) => [id, change]), title: title(), row: row() };
}

async function namingSpeakers() {
  await goTo('history');
  await openRecording('r2');
  document.getElementById('history-speaker-toggle').click();
  const field = document.getElementById('history-speaker-name-Speaker-1');
  const toneBefore = document.querySelector('#meeting-transcript [data-speaker-key="Speaker 1"]').className;
  field.focus();
  field.value = 'Maya Chen';
  await goTo('record');
  await goTo('history');
  const badge = await until(() => {
    const found = document.querySelector('#meeting-transcript [data-speaker-key="Speaker 1"]');
    return found?.textContent !== 'Speaker 1' && found;
  }, 'the new name');
  return {
    saved: callsOf('updateMeeting').map(([, id, change]) => [id, change.speakerNames]),
    checked: Boolean(callsOf('updateMeeting')[0][2].expectedSourceTranscriptHash),
    name: badge.textContent, sameColour: badge.className === toneBefore,
    half: field.isConnected && field.value,
  };
}

async function makingASummary() {
  await goTo('history');
  await openRecording('r2');
  document.getElementById('generate-summary-btn').click();
  const modal = await until(() => [...document.querySelectorAll('.modal-overlay:not(.hidden)')]
    .find((element) => element.querySelector('form, button[type="submit"]')), 'the question before a summary');
  modal.querySelector('button[type="submit"]').click();
  await until(() => window.__recordingView.summary, 'the start of the summary');
  await goTo('record');
  await goTo('history');
  const running = document.querySelector('.summary-generation-active') !== null;
  await goTo('record');
  window.__recordingView.summary('The hedge comes first.');
  await until(() => !document.querySelector('.summary-generation-active'), 'the end of the summary');
  await goTo('history');
  return { running, summary: document.getElementById('meeting-summary').textContent.trim(), summaryOpen: seen('history-summary-panel') };
}

async function whatItOffers() {
  // A recording that kept its transcript when the next transcription of it failed.
  Object.assign(window.__recordingView.library.get('r4'), { transcriptionStatus: 'failed', transcriptionError: 'boom' });
  await loadMeetingHistory();
  const seenBy = {};
  for (const id of ['r1', 'r2', 'r3', 'r4']) {
    await goTo('history');
    await openWithoutSegments(id);
    const inHistory = lookAtBothTabs();
    await goTo('record');
    seenBy[id] = { inHistory, onHome: lookAtBothTabs() };
  }
  return seenBy;
}

/** The menu without a pointer: open, move, leave; and on Home the next Escape closes the recording. */
async function menuByKeyboard() {
  await openOnHome('r2');
  const button = menuButton();
  const list = document.getElementById('recording-menu');
  const open = () => list.matches(':popover-open');
  const focused = () => document.activeElement.textContent.trim();
  const opensWith = ['Enter', ' ', 'ArrowDown'].map((key) => {
    button.focus();
    press(key);
    const result = [open(), focused(), button.getAttribute('aria-expanded')];
    press('Escape');
    return result;
  });
  button.focus();
  press('Enter');
  const moves = ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'Home', 'End']
    .map((key) => { press(key); return focused(); });
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  let reached = 0;
  const count = () => { reached += 1; };
  document.addEventListener('keydown', count);
  document.activeElement.dispatchEvent(escape);
  document.removeEventListener('keydown', count);
  const escaped = {
    open: open(), focus: document.activeElement === button, prevented: escape.defaultPrevented, reached, recording: currentMeetingId,
  };
  button.click();
  press('Tab');
  const tabbed = { open: open(), focus: document.activeElement === button };
  button.click();
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  const clickedOutside = open();
  button.click();
  await goTo('history');
  const afterPage = open();
  button.click();
  await openRecording('r1');
  const afterRecording = open();
  await goTo('record');
  button.focus();
  press('Escape');
  await until(() => currentMeetingId === null, 'the end of the recording');
  return { opensWith, moves, escaped, tabbed, clickedOutside, afterPage, afterRecording };
}

async function renameAndTagFromTheMenu() {
  await openOnHome('r2');
  chooseFromMenu('Rename');
  const input = document.getElementById('meeting-title-input');
  await until(() => document.activeElement === input, 'the focus in the title');
  const renaming = [seen('meeting-title-input'), input.value, document.getElementById('recording-menu').matches(':popover-open')];
  document.getElementById('meeting-title-cancel').click();
  chooseFromMenu('Add tag');
  const popover = document.getElementById('meeting-tag-popover');
  await until(() => !popover.hidden && popover.contains(document.activeElement), 'the tags');
  document.activeElement.click();
  await until(() => !document.getElementById('meeting-tag-btn-label').textContent.startsWith('Add tag'), 'the tag');
  await pause(60);
  const focus = document.activeElement.id;
  menuButton().click();
  const items = menuItems();
  return { renaming, focus, second: items[1] };
}

/** A question or a window that is closed without an answer gives the focus back to the menu button. */
async function closedQuestions() {
  await openOnHome('r2');
  chooseFromMenu('Delete recording');
  const question = await until(() => document.querySelector('.question-dialog'), 'the question');
  question.querySelector('button').click();
  await pause(60);
  const afterDelete = document.activeElement.id;
  chooseFromMenu('Export transcript…');
  const cancel = () => document.getElementById('transcript-export-cancel');
  await until(() => seen('transcript-export-cancel'), 'the export window');
  cancel().click();
  await pause(60);
  return { afterDelete, afterExport: document.activeElement.id, kept: window.__recordingView.library.has('r2') };
}

async function copyingTheOpenTab() {
  const copied = [];
  navigator.clipboard.writeText = async (text) => { copied.push(text); };
  await openOnHome('r1');
  const press1 = () => [...document.querySelectorAll('#meeting-details button')]
    .filter((button) => button.textContent.trim() === 'Copy' && button.checkVisibility());
  const counts = [];
  for (const tab of ['summary', 'transcript']) {
    document.getElementById(`history-${tab}-tab-btn`).click();
    counts.push(press1().length);
    press1()[0].click();
    await pause(30);
  }
  return { counts, summary: copied[0].includes('Plant the hedge'), transcript: copied[1].includes('Line 1 about the garden') };
}

async function openingTheNames() {
  await openOnHome('r2');
  const toggle = document.getElementById('history-speaker-toggle');
  const look = () => [seen('history-speaker-rows'), toggle.textContent.trim(), toggle.getAttribute('aria-expanded')];
  const on = () => document.activeElement.id || document.activeElement.className.split(' ')[0];
  const closed = look();
  toggle.focus();
  toggle.click();
  const open = look();
  press('Escape');
  const escaped = [...look(), on(), currentMeetingId];
  // A name in the text opens the panel at its own field, and gets the focus back.
  const badge = document.querySelector('#meeting-transcript [data-speaker-key="Speaker 2"]');
  badge.focus();
  badge.click();
  const byName = [on(), seen('history-speaker-rows')];
  press('Escape');
  byName.push(document.activeElement === badge);
  toggle.click();
  document.getElementById('meeting-transcript').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  const pressedOutside = look()[0];
  toggle.click();
  document.getElementById('history-summary-tab-btn').click();
  document.getElementById('history-summary-tab-btn').focus();
  return { closed, open, escaped, byName, pressedOutside, onSummary: [seen('history-speaker-toggle'), seen('history-speaker-rows')] };
}

/** The transcription of the recording ends while a name is typed: a retry that failed, or a new transcript. */
async function typingWhileATranscriptionEnds() {
  await openOnHome('r2');
  const recording = window.__recordingView.library.get('r2');
  const type = async (name) => {
    document.getElementById('history-speaker-toggle').click();
    const field = document.getElementById('history-speaker-name-Speaker-1');
    field.focus();
    field.value = name;
    recording.transcriptionStatus = 'failed';
    await showFinishedTranscription('r2', 'failed');
    await until(() => document.querySelector('#meeting-transcript [data-speaker-key="Speaker 1"]').textContent === name, 'the new name in the text');
    const now = document.getElementById('history-speaker-name-Speaker-1');
    return [now !== field, now.value, document.activeElement === now, seen('history-speaker-rows')];
  };
  return { names: await type('Maya'), saved: callsOf('updateMeeting').map(([, , change]) => change.speakerNames) };
}

async function retryingAKeptTranscript() {
  Object.assign(window.__recordingView.library.get('r4'), { transcriptionStatus: 'failed', transcriptionError: 'boom' });
  await loadMeetingHistory();
  await goTo('history');
  await openWithoutSegments('r4');
  await goTo('record');
  const retry = document.getElementById('retry-transcription-btn');
  const before = [seen('transcript-retry'), seen('meeting-transcript'), retry.textContent];
  retry.click();
  await until(() => callsOf('retryTranscription').length, 'the retry');
  const shown = [seen('history-transcript-panel'), ...says()];
  menuButton().click();
  return { before, during: [seen('transcript-retry'), seen('retry-transcription-btn')], shown, menu: menuItems(), focus: document.activeElement.textContent.trim() };
}

/** While an old summary is made again, the Summary tab has a Cancel. */
async function regeneratingFromTheMenu() {
  await goTo('history');
  await openRecording('r1');
  const generate = document.getElementById('generate-summary-btn');
  const before = seen('generate-summary-btn');
  chooseFromMenu('Regenerate summary');
  const modal = await until(() => [...document.querySelectorAll('.modal-overlay:not(.hidden)')]
    .find((element) => element.querySelector('form, button[type="submit"]')), 'the question before a summary');
  const asked = [seen('history-summary-panel'), seen('generate-summary-btn'), generate.textContent];
  modal.querySelector('button[type="submit"]').click();
  await until(() => window.__recordingView.summary, 'the start of the summary');
  const running = [seen('generate-summary-btn'), generate.textContent, generate.disabled];
  menuButton().click();
  const menu = menuItems();
  menuButton().click();
  generate.focus();
  window.__recordingView.summary('The beds come first.');
  await until(() => !document.querySelector('.summary-generation-active'), 'the end of the summary');
  return { before, asked, running, menu, after: seen('generate-summary-btn'), focus: document.activeElement.id };
}

/** Opens from the list of Home, goes to History and back, and closes again. */
async function openingOnHome() {
  const none = [seen('meeting-details'), document.querySelector('.home-recording').checkVisibility()];
  await openOnHome('r1');
  const opened = {
    page: document.querySelector('.tab-pane.active').id, focus: document.activeElement.id,
    summary: seen('history-summary-panel'), rowMarked: document.querySelectorAll('.activity-row [aria-current="true"], .activity-row[aria-current="true"]').length,
  };
  await openOnHome('r2');
  opened.withoutSummary = seen('history-transcript-panel');
  const reads = callsOf('getMeeting').length;
  await scrollToSegment(30);
  const places = [topSegment()];
  for (const tab of ['history', 'record', 'chat', 'history']) {
    await goTo(tab);
    await placeStands();
    if (tab !== 'chat') places.push(topSegment());
  }
  await goTo('record');
  document.querySelector('.recording-engine-btn').click();
  document.querySelector('.recording-engine-btn').focus();
  press('Escape');
  const factsFirst = [seen('recording-engine-facts'), seen('meeting-details')];
  press('Escape');
  await until(() => currentMeetingId === null, 'the end of the recording');
  await pause(60);
  return {
    none, opened, places, readAgain: callsOf('getMeeting').length - reads, factsFirst,
    closed: [seen('meeting-details'), document.getElementById('audio-player').hasAttribute('src')],
    focus: document.activeElement.closest('.activity-row')?.dataset.meetingId,
    inHistory: document.querySelectorAll('.meeting-item.selected').length,
  };
}

/**
 * On a slow computer a person can be faster than the frames in which the page corrects the place of the text. Until
 * then the layout has moved it, and that is not where the person was reading.
 */
async function leavingBeforeThePlaceStands() {
  await openOnHome('r2');
  await scrollToSegment(30);
  const usual = window.requestAnimationFrame;
  const places = [];
  for (const way of [['history', 'record'], ['history', 'chat', 'history'], ['record', 'chat', 'record']]) {
    const frames = [];
    window.requestAnimationFrame = (callback) => frames.push(callback);
    for (const tab of way) {
      await goTo(tab);
      if (tab !== 'chat') findReading().box.scrollTop += 300;
      // The last page gets its frames, the others only after they were left.
      if (tab === 'chat') while (frames.length) frames.shift()(performance.now());
    }
    window.requestAnimationFrame = usual;
    while (frames.length) frames.shift()(performance.now());
    await placeStands();
    places.push(topSegment());
  }
  // Somebody who scrolls meanwhile is reading there.
  await goTo('history');
  window.requestAnimationFrame = () => 0;
  await goTo('record');
  document.getElementById('meeting-transcript').dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true }));
  findReading().box.scrollTop = 0;
  window.requestAnimationFrame = usual;
  await goTo('history');
  await placeStands();
  return { places, scrolled: topSegment() };
}

/** The top of the text can stand in the room between two segments, and the lines break elsewhere on the other page. */
async function readingBetweenTwoSegments() {
  await openOnHome('r2');
  document.querySelectorAll('.history-transcript-text').forEach((text, index) => { if (index % 2) text.textContent = 'word '.repeat(28); });
  await scrollToSegment(30);
  document.getElementById('meeting-transcript').scrollTop -= 10;
  await pause(100);
  const places = [topSegment()];
  for (const tab of ['history', 'record', 'chat', 'history', 'record']) {
    await goTo(tab);
    await placeStands();
    if (tab !== 'chat') places.push(topSegment());
  }
  return places;
}
readingBetweenTwoSegments.size = [1000, 900];

async function linkToHistory() {
  await openOnHome('r2');
  document.querySelector('.open-in-history').click();
  await pause(60);
  return {
    page: document.querySelector('.tab-pane.active').id, open: currentMeetingId, focus: document.activeElement.id,
    link: document.querySelector('.open-in-history').checkVisibility(),
  };
}

async function deletingOnHome() {
  await openOnHome('r2');
  const audio = document.getElementById('audio-player');
  document.getElementById('cap-play-btn').click();
  await until(() => audio.currentTime > 0.3, 'the sound');
  chooseFromMenu('Delete recording');
  const ask = await until(() => document.querySelector('.question-dialog'), 'the question');
  [...ask.querySelectorAll('button')].at(-1).click();
  await until(() => !window.__recordingView.library.has('r2'), 'the delete');
  await until(() => currentMeetingId === null, 'the end of the view');
  await pause(60);
  await pause(60);
  return {
    focus: document.activeElement.closest('.activity-row')?.dataset.meetingId,
    page: document.querySelector('.tab-pane.active').id, view: seen('meeting-details'), paused: audio.paused,
    row: document.querySelector('.activity-row[data-meeting-id="r2"]') !== null,
  };
}

/** The delete button goes out of sight with the recording. The focus goes to the row that takes its place in the list. */
async function deletingInHistory() {
  await goTo('history');
  const focuses = [];
  for (const id of ['r2', 'r1']) {
    await openRecording(id);
    chooseFromMenu('Delete recording');
    const ask = await until(() => document.querySelector('.question-dialog'), 'the question');
    [...ask.querySelectorAll('button')].at(-1).click();
    await until(() => !window.__recordingView.library.has(id), 'the delete');
    await until(() => currentMeetingId === null, 'the end of the view');
    await pause(120);
    const { activeElement } = document;
    focuses.push([activeElement.closest('.meeting-item')?.dataset.id, activeElement.matches('.meeting-info')]);
  }
  return { focuses, order: [...document.querySelectorAll('.meeting-item')].map((row) => row.dataset.id) };
}

/** Recently Deleted stands in front of the recording in History, so its player must not run there. */
async function behindRecentlyDeleted() {
  await goTo('history');
  await openRecording('r2');
  await openRecentlyDeleted();
  await goTo('record');
  const audio = document.getElementById('audio-player');
  const onHome = seen('meeting-details');
  document.getElementById('cap-play-btn').click();
  await until(() => audio.currentTime > 0.3, 'the sound on Home');
  const before = audio.currentTime;
  press('ArrowDown', { altKey: true });
  await until(() => audio.currentTime > before + 0.5, 'the next segment');
  const plays = !audio.paused;
  await goTo('history');
  return { onHome, plays, behind: seen('meeting-details'), paused: audio.paused };
}

async function summaryAfterClosing() {
  await openOnHome('r2');
  document.getElementById('generate-summary-btn').click();
  const modal = await until(() => [...document.querySelectorAll('.modal-overlay:not(.hidden)')]
    .find((element) => element.querySelector('form, button[type="submit"]')), 'the question before a summary');
  modal.querySelector('button[type="submit"]').click();
  await until(() => window.__recordingView.summary, 'the start of the summary');
  document.getElementById('cap-play-btn').focus();
  press('Escape');
  await until(() => currentMeetingId === null, 'the end of the recording');
  window.__recordingView.summary('The hedge comes first.');
  await until(() => summaryGenerationMeetingId === null, 'the end of the summary');
  await pause(60);
  return { page: document.querySelector('.tab-pane.active').id, open: currentMeetingId };
}

async function noTranscriptYet() {
  await change('r3', { transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' });
  await change('r4', { transcriptionStatus: 'pending', transcript: '', ai: undefined, transcriptionResult: undefined });
  await change('r5', { transcript: '' });
  await change('r6', { transcriptionStatus: 'failed', transcript: '', transcriptionError: 'boom', ai: undefined });
  await goTo('history');
  const seenHere = {};
  for (const id of ['r3', 'r6', 'r5']) {
    await openWithoutSegments(id);
    seenHere[id] = says();
  }
  await goTo('record');
  await openWithoutSegments('r6');
  seenHere.onHome = says();
  document.getElementById('history-summary-tab-btn').click();
  seenHere.summary = says('summary');
  return seenHere;
}

async function waitingForItsText() {
  await change('r3', { transcriptionStatus: 'pending', transcript: '', ai: undefined, transcriptionError: undefined });
  await goTo('history');
  await openWithoutSegments('r3');
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'queued' }]);
  await pause(60);
  const queued = says();
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active', phase: 'transcribing' }]);
  await goTo('record');
  const onHome = says();
  document.getElementById('history-summary-tab-btn').click();
  const summary = says('summary');
  document.getElementById('history-transcript-tab-btn').click();
  pressNamed('Cancel');
  await until(() => callsOf('cancelPendingTranscription').length, 'the cancel');
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'cancelled' }]);
  await until(() => says().includes('[Retry transcription]'), 'the pane after the cancel');
  return {
    queued, onHome, summary, cancelled: callsOf('cancelPendingTranscription').map(([, options]) => options),
    after: says(), focus: document.activeElement.textContent.trim(),
  };
}

async function transcribingAgain() {
  await goTo('history');
  await openRecording('r2');
  queue([{ meetingId: 'r2', title: 'Recording 2', status: 'active' }]);
  await pause(60);
  const inHistory = says();
  await goTo('record');
  return { inHistory, onHome: says(), text: document.querySelectorAll('.history-transcript-segment').length };
}

async function unreadableRecording() {
  const { getMeeting } = window.electronAPI;
  let fails = true;
  Object.defineProperty(window, 'electronAPI', {
    value: new Proxy(window.electronAPI, {
      get: (target, key) => (key === 'getMeeting' && fails ? async () => { throw new Error('EIO'); } : target[key]),
    }),
  });
  await goTo('history');
  await openWithoutSegments('r2');
  const failed = says();
  document.getElementById('history-summary-tab-btn').click();
  const summary = says('summary');
  document.getElementById('history-transcript-tab-btn').click();
  fails = false;
  pressNamed('Try again');
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text after all');
  return { failed, summary, after: says(), focus: document.activeElement.id };
}

async function summaryPlaces() {
  await goTo('history');
  await openRecording('r2');
  document.getElementById('history-summary-tab-btn').click();
  const none = says('summary');
  pressNamed('Generate summary');
  const modal = await until(() => [...document.querySelectorAll('.modal-overlay:not(.hidden)')]
    .find((element) => element.querySelector('button[type="submit"]')), 'the question before a summary');
  modal.querySelector('button[type="submit"]').click();
  await until(() => window.__recordingView.summary, 'the start of the summary');
  const running = says('summary');
  await openRecording('r4');
  const other = says('summary');
  const otherDisabled = document.getElementById('generate-summary-btn').disabled;
  await goTo('record');
  await openOnHome('r2');
  document.getElementById('history-summary-tab-btn').click();
  const back = says('summary');
  const cancel = document.getElementById('generate-summary-btn');
  cancel.focus();
  const focusable = document.activeElement === cancel && !cancel.classList.contains('btn-primary');
  cancel.click();
  await until(() => callsOf('cancelSummaryGeneration').length, 'the cancel of the summary');
  return { none, running, other, otherDisabled, back, focusable, cancelled: callsOf('cancelSummaryGeneration').map(([, options]) => options) };
}

async function finishingWhileOpen() {
  const text = window.__recordingView.library.get('r3');
  const { transcript } = window.__recordingView.library.get('r2');
  Object.assign(text, { transcriptionStatus: 'pending', transcriptionError: undefined });
  await loadMeetingHistory();
  await openOnHome('r2');
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'queued' }]);
  document.querySelector('.activity-row[data-meeting-id="r3"] .activity-row-open').click();
  await until(() => String(currentMeetingId) === 'r3' && says().includes('[Cancel]'), 'the waiting recording');
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  menuButton().focus();
  menuButton().click();
  const focused = document.activeElement;
  Object.assign(text, { transcriptionStatus: 'completed', transcript });
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text by itself');
  await pause(60);
  return {
    tab: activeHistoryDetailTab, menuOpen: recordingMenu.open, focusKept: document.activeElement === focused,
    open: currentMeetingId, says: says(),
  };
}

/** Imports a file through the window, which becomes the recording `id`, and closes the window unless it `stays`. */
async function importFile(id, { stays = false } = {}) {
  answerWith({
    selectImportAudio: async () => ({ success: true, name: 'talk.mp3', kind: 'audio' }),
    startImportAudio: async () => ({ success: true, enqueued: true, meeting: structuredClone(window.__recordingView.library.get(id)) }),
    getTranscriptionEngineStatus: async () => ({ engine: 'parakeet', status: 'ready' }),
  });
  parakeetEngineStatus = { status: 'ready' };
  const part = (name) => document.getElementById(`import-audio-${name}`);
  triggerAudioImportFromUi(document.getElementById('record-btn'));
  await until(() => part('modal').checkVisibility() && !part('submit').disabled, 'the import window');
  part('submit').click();
  await until(() => part('open').checkVisibility(), 'the end of the import');
  if (!stays) part('cancel').click();
}

/**
 * A recording that was made just now is transcribed. `before` runs before its transcript is ready, `meanwhile` while the
 * page reads the finished one. Gives back which recording is open then.
 */
async function finishingANewRecording({ before = async () => {}, meanwhile = null, made = true, status = 'ready' } = {}) {
  const { library } = window.__recordingView;
  const stored = library.get('r3');
  const { transcript } = library.get('r2');
  Object.assign(stored, { transcriptionStatus: 'pending', transcriptionError: undefined, transcript: '' });
  let slow = false;
  const usual = answerWith({
    finalizeRecordingTranscription: async () => ({ success: true, enqueued: true, meeting: structuredClone(stored) }),
    getMeeting: async (id) => {
      if (slow) {
        slow = false;
        // It was decided to open it, and only its text is missing.
        await until(() => recordingView.fresh.size === 0, 'the decision');
        meanwhile();
        await pause(60);
      }
      return usual.getMeeting(id);
    },
  });
  await loadMeetingHistory();
  await goTo('record');
  if (made === 'import') {
    await importFile('r3');
  } else if (made) {
    currentAudioFile = '/made-up/new.wav';
    await transcribeAudio();
  }
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  await before();
  const focus = document.activeElement;
  Object.assign(stored, { transcriptionStatus: status === 'ready' ? 'completed' : status, transcript: status === 'ready' ? transcript : '' });
  slow = Boolean(meanwhile);
  queue([{ meetingId: 'r3', title: 'Recording 3', status }]);
  await pause(300);
  return { open: currentMeetingId, shown: isRecordingViewShown() && meetingDetails.checkVisibility(), focusStays: document.activeElement === focus };
}

/** The new recording opens by itself, with its text, and only this once. */
async function newRecordingOpens() {
  const first = await finishingANewRecording({ before: async () => document.getElementById('record-btn').focus() });
  const seenThen = [document.querySelectorAll('.history-transcript-segment').length > 0, activeHistoryDetailTab, document.querySelectorAll('.activity-row.is-open, .activity-row [aria-current="true"]').length > 0];
  await closeRecording();
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await pause(200);
  return { ...first, seenThen, again: currentMeetingId };
}
const newRecordingWhileOneIsOpen = async () => finishingANewRecording({ before: () => openRecording('r1') });
const newRecordingDuringACapture = async () => {
  const during = await finishingANewRecording({ before: async () => setRecordingState('recording') });
  setRecordingState('stopping');
  setRecordingState('idle');
  await pause(150);
  return { ...during, after: currentMeetingId };
};
const newRecordingAsACaptureStarts = async () => finishingANewRecording({ meanwhile: () => setRecordingState('starting') });
const newRecordingAsAnotherIsOpened = async () => finishingANewRecording({
  meanwhile: () => document.querySelector('.activity-row[data-meeting-id="r2"] .activity-row-open').click(),
});
const newRecordingInANarrowWindow = async () => finishingANewRecording();
newRecordingInANarrowWindow.size = [820, 900];
const newRecordingOnAnotherPage = async () => finishingANewRecording({ before: () => goTo('settings') });
const newRecordingWhileATagIsChosen = async () => {
  const seenThen = await finishingANewRecording({ before: async () => {
    document.getElementById('recording-tag-btn').click();
    await until(() => document.getElementById('recording-tag-popover').contains(document.activeElement), 'the focus among the tags');
  } });
  return { ...seenThen, menu: activeOpenTagPopover !== null };
};
/** The room between "No summary yet." and the button under it. */
async function emptySummaryInANarrowWindow() {
  await openRecording('r2');
  document.getElementById('history-summary-tab-btn').click();
  await until(() => seen('generate-summary-btn'), 'the button');
  const range = document.createRange();
  range.selectNodeContents(document.getElementById('meeting-summary'));
  const gap = document.getElementById('generate-summary-btn').getBoundingClientRect().top - range.getBoundingClientRect().bottom;
  return { underTheSentence: gap >= 0 && gap <= 40 };
}
emptySummaryInANarrowWindow.size = [820, 900];
const tagNamesInTheMenu = async () => tagNames();
const tagNamesInANarrowWindow = async () => tagNames();
tagNamesInANarrowWindow.size = [820, 900];
/** Two files are imported and the second is ready first. */
async function importedFilesOpen() {
  const { library } = window.__recordingView;
  const text = library.get('r2').transcript;
  const waiting = { transcriptionStatus: 'pending', transcriptionError: undefined, transcript: '' };
  for (const id of ['r3', 'r5']) Object.assign(library.get(id), waiting);
  await loadMeetingHistory();
  await goTo('record');
  await importFile('r3');
  await importFile('r5');
  document.getElementById('record-btn').focus();
  const opened = [];
  for (const id of ['r5', 'r3']) {
    Object.assign(library.get(id), { transcriptionStatus: 'completed', transcript: text });
    queue([{ meetingId: id, title: id, status: 'ready' }]);
    await pause(300);
    opened.push(currentMeetingId);
  }
  return { opened, shown: isRecordingViewShown(), focus: document.activeElement.id };
}
/** The same file, and the window of the import still says that it is done. */
const importedFileBehindItsWindow = async () => finishingANewRecording({ made: false, before: async () => {
  await importFile('r3', { stays: true });
} });
const importedFileWhileOneIsOpen = async () => finishingANewRecording({ made: 'import', before: () => openRecording('r1') });
const importedFileDuringACapture = async () => finishingANewRecording({ made: 'import', before: async () => setRecordingState('recording') });
const importedFileInANarrowWindow = async () => finishingANewRecording({ made: 'import' });
importedFileInANarrowWindow.size = [820, 900];
const importedFileOnAnotherPage = async () => finishingANewRecording({ made: 'import', before: () => goTo('history') });
const newRecordingThatFails = async () => finishingANewRecording({ status: 'failed' });
const oldRecordingIsTranscribed = async () => finishingANewRecording({ made: false });

async function finishingDuringACapture() {
  const stored = window.__recordingView.library.get('r3');
  const { transcript } = window.__recordingView.library.get('r2');
  Object.assign(stored, { transcriptionStatus: 'pending', transcriptionError: undefined });
  await loadMeetingHistory();
  await goTo('record');
  const open = async () => {
    queue([{ meetingId: 'r3', title: 'Recording 3', status: 'queued' }]);
    document.querySelector('.activity-row[data-meeting-id="r3"] .activity-row-open').click();
    await until(() => String(currentMeetingId) === 'r3' && says().includes('[Cancel]'), 'the waiting recording');
  };
  setRecordingState('recording');
  // A click opens it during a capture as at any other time.
  await open();
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  const before = reads('r3');
  Object.assign(stored, { transcriptionStatus: 'completed', transcript });
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await pause(150);
  const held = { says: says(), reads: reads('r3') - before, summary: document.getElementById('meeting-summary').textContent.trim() };
  setRecordingState('stopping');
  setRecordingState('idle');
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text after the capture');

  // And with the button, while the capture goes on.
  Object.assign(stored, { transcriptionStatus: 'pending', transcript: '' });
  await loadMeetingHistory();
  await closeRecording();
  setRecordingState('recording');
  await open();
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  Object.assign(stored, { transcriptionStatus: 'completed', transcript });
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await pause(150);
  pressNamed('Show transcript');
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text on request');
  const shown = says();
  setRecordingState('idle');
  return { held, shown };
}

async function captureLeavesItAlone() {
  await openOnHome('r2');
  const box = document.getElementById('meeting-transcript').closest('.home-recording');
  const scroller = findReading().box;
  await scrollToSegment(5);
  menuButton().focus();
  const first = document.querySelector('.history-transcript-segment');
  const place = scroller.scrollTop;
  const before = callsOf('getMeeting').length;
  for (const state of ['starting', 'recording', 'cancelling', 'idle', 'recording', 'stopping', 'idle']) {
    setRecordingState(state);
    await pause(30);
  }
  return {
    open: currentMeetingId, shown: Boolean(box) || seen('meeting-details'), sameText: first === document.querySelector('.history-transcript-segment'),
    place: Math.abs(scroller.scrollTop - place) < 2, focus: document.activeElement.id, reads: callsOf('getMeeting').length - before,
  };
}

async function progressCostsNothing() {
  await change('r3', { transcriptionStatus: 'pending', transcript: '', ai: undefined, transcriptionError: undefined });
  await goTo('record');
  await openWithoutSegments('r2').catch(() => {});
  const look = async (id) => {
    await openWithoutSegments(id);
    await soundLoaded();
    const job = { meetingId: id, title: `Recording ${id.slice(1)}`, status: 'active', phase: 'transcribing', percent: 1 };
    queue([job]);
    await pause(150);
    const changes = [];
    const observer = new MutationObserver((records) => changes.push(...records.map((record) => (
      `${record.type} ${record.target.id || record.target.parentElement?.id} ${record.attributeName || ''}`))));
    observer.observe(document.getElementById('meeting-details'), { subtree: true, childList: true, attributes: true, characterData: true });
    const calls = window.__recordingView.calls.length;
    for (const step of [{ percent: 20 }, { phase: 'identifying_speakers', percent: 60 }, { phase: 'persisting', percent: null }]) {
      queue([{ ...job, ...step }]);
      await pause(40);
    }
    observer.disconnect();
    queue([]);
    return { changes, calls: window.__recordingView.calls.length - calls };
  };
  return { waiting: await look('r3'), again: await look('r2') };
}

async function outcomesAreSaid() {
  const heard = [];
  new MutationObserver((records) => {
    for (const record of records) {
      const region = (record.target.nodeType === 1 ? record.target : record.target.parentElement)?.closest('[role="status"], [aria-live]');
      const text = region?.textContent.trim();
      if (text && /ready|failed|attention/.test(text) && !region.closest('#meeting-details')) heard.push(text);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
  await goTo('record');
  const job = (id, status, extra) => ({ meetingId: id, title: `Recording ${id.slice(1)}`, status, ...extra });
  for (const percent of [10, 20]) queue([job('r2', 'active', { percent }), job('r3', 'queued'), job('r4', 'queued')]);
  queue([job('r2', 'ready'), job('r3', 'active'), job('r4', 'queued')]);
  await pause(60);
  queue([job('r2', 'ready'), job('r3', 'failed'), job('r4', 'queued')]);
  await pause(60);
  queue([job('r2', 'ready'), job('r3', 'failed')], ['r4']);
  queue([job('r2', 'ready'), job('r3', 'failed')], ['r4']);
  await pause(60);
  return { heard };
}

async function lowAndNarrow() {
  await change('r2', { title: 'x'.repeat(120) });
  const box = () => document.getElementById('home-activity').getBoundingClientRect();
  const controls = () => {
    const { left, top, width } = document.getElementById('record-btn').getBoundingClientRect();
    return [left, top, width].map(Math.round).join();
  };
  const before = controls();
  await openOnHome('r2');
  await pause(60);
  const wide = (element) => element.scrollWidth - element.clientWidth;
  return {
    controlsStay: controls() === before, high: document.getElementById('meeting-transcript').getBoundingClientRect().height >= 100,
    header: document.querySelector('.activity-header').checkVisibility(), back: document.querySelector('.home-recording-back').checkVisibility(),
    overflow: [wide(document.querySelector('.home-recording')), wide(document.querySelector('.app-content'))],
  };
}
lowAndNarrow.size = [900, 700];

/** A narrow window: the menu has what has no room beside the tabs and the title, is never cut, and its panel works. */
async function menuInANarrowWindow() {
  await openOnHome('r2');
  const speakers = document.getElementById('history-speaker-toggle');
  const beside = [seen('history-speaker-toggle'), document.querySelector('.open-in-history').checkVisibility()];
  menuButton().click();
  const list = document.getElementById('recording-menu');
  const { top, bottom } = list.getBoundingClientRect();
  const items = menuItems();
  press('End');
  const last = document.activeElement.getBoundingClientRect();
  const whole = top >= 0 && bottom <= window.innerHeight && last.top >= top && last.bottom <= bottom;
  press('Escape');
  chooseFromMenu('2 speakers…');
  const panel = document.getElementById('history-speaker-bar');
  const box = panel.getBoundingClientRect();
  const opened = [panel.matches(':popover-open'), speakers.getAttribute('aria-expanded'), box.right <= window.innerWidth && box.bottom <= window.innerHeight];
  press('Escape');
  const closed = [panel.matches(':popover-open'), document.activeElement.id, currentMeetingId];
  document.getElementById('history-summary-tab-btn').click();
  menuButton().click();
  const onSummary = menuItems()[0];
  menuButton().click();
  chooseFromMenu('Open in Library');
  await pause(60);
  return { beside, items, whole, opened, closed, onSummary, page: document.querySelector('.tab-pane.active').id, open: currentMeetingId };
}
menuInANarrowWindow.size = [820, 420];

/** The word of the open tab is bolder. Neither tab may move for it. */
async function changingTheTab() {
  await openOnHome('r1');
  const places = (tab) => {
    document.getElementById(`history-${tab}-tab-btn`).click();
    return ['transcript', 'summary'].map((name) => {
      const { left, width } = document.getElementById(`history-${name}-tab-btn`).getBoundingClientRect();
      return [left, width];
    });
  };
  return { transcript: places('transcript'), summary: places('summary') };
}

/**
 * Recorder, list and Recorder & Transcriber Log are three cards, one under the other to the bottom of the page. Only the list
 * and the text of a recording scroll, in the window the app opens with and with every line of the recorder filled.
 */
async function threeCards() {
  const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
  const look = () => {
    const [recorder, box, drawer, page] = ['.recording-section', '#home-activity', '.dev-console', '#record-tab'].map(rect);
    return [box.top - recorder.bottom, drawer.top - box.bottom, page.bottom - drawer.bottom].map(Math.round);
  };
  const scrolls = () => ['.app-content', '#record-tab', '.recording-section', '#home-activity', '.home-recording'].filter((selector) => {
    const element = document.querySelector(selector);
    return /auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight;
  });
  const full = look();
  await openOnHome('r2');
  const open = { gaps: look(), scrolls: scrolls(), text: rect('#meeting-transcript').height >= 140, list: rect('.home-list').width <= 341, row: rect('.activity-row').height };
  setRecordCardLine('storage', 'The disk is almost full.');
  setRecordCardLine('result', 'The last recording was saved.');
  const withLines = { gaps: look(), scrolls: scrolls() };
  document.getElementById('record-mode-toggle').click();
  const last = document.querySelector('#record-mode-menu button:last-child');
  const { left, bottom } = last.getBoundingClientRect();
  const menuOnTop = document.elementFromPoint(left + 5, bottom - 5) === last;
  document.getElementById('record-mode-toggle').click();
  // The record button stays where it is when a recording starts and ends, and nothing moves up or down. Discard comes
  // between it and the timer, so the timer makes room to the right.
  const controls = () => ['#record-btn', '#timer', '#recording-tag-btn'].map(rect).map(({ left, top }, index) => [!index && Math.round(left), Math.round(top)].join());
  const idle = controls();
  const moved = [];
  for (const state of ['starting', 'recording', 'stopping', 'recording', 'cancelling', 'idle']) {
    setRecordingState(state);
    await pause(20);
    if (controls().join(' ') !== idle.join(' ')) moved.push([state, ...controls()]);
    if (rect('#discard-recording-btn').right > rect('#timer').left) moved.push([state, 'Discard is not left of the timer']);
  }
  await closeRecording();
  window.__recordingView.library.clear();
  await loadMeetingHistory();
  await until(() => document.getElementById('activity-empty'), 'the sentence of an empty list');
  const [says, action, box] = ['#activity-empty p', '#activity-empty .home-import-link', '#activity-list'].map(rect);
  return { full, open, withLines, menuOnTop, moved, empty: look(), inside: says.top >= box.top && action.bottom <= box.bottom };
}
threeCards.size = [1180, 738];

/** While a recording runs its row stands first, and the record button says "Stop": the focus must not land there. */
async function focusDuringACapture() {
  recordingState = 'recording';
  renderActivityList();
  const where = () => document.activeElement.closest('.activity-row')?.dataset.meetingId || document.activeElement.id;
  const seenFocus = [];
  await openOnHome('r2');
  document.getElementById('delete-meeting').click();
  const ask = await until(() => document.querySelector('.question-dialog'), 'the question');
  [...ask.querySelectorAll('button')].at(-1).click();
  await until(() => currentMeetingId === null, 'the delete');
  await pause(60);
  seenFocus.push(where());
  await goTo('history');
  await openRecording('r25');
  await goTo('record');
  document.activeElement.blur();
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await until(() => currentMeetingId === null, 'the end of the recording');
  await pause(60);
  return [...seenFocus, where()];
}

/** The key that starts a transcription repeats, and must not press the Cancel that takes the place of the button. */
async function pressingTwice() {
  document.querySelector('.activity-row[data-meeting-id="r3"] .activity-row-open').click();
  const button = document.getElementById('retry-transcription-btn');
  await until(() => String(currentMeetingId) === 'r3' && button.checkVisibility() && !button.disabled, 'the button');
  button.focus();
  button.click();
  await until(() => !button.checkVisibility(), 'the start');
  await pause(60);
  return { focus: document.activeElement.id, cancel: [...document.querySelectorAll('.transcript-state button')].map((item) => item.textContent) };
}

/** A waiting recording that the queue does not hold: nothing runs, so it can be started here. */
async function waitingWithoutAJob() {
  window.__recordingView.library.get('r3').transcriptionStatus = 'pending';
  await loadMeetingHistory();
  document.querySelector('.activity-row[data-meeting-id="r3"] .activity-row-open').click();
  const button = document.getElementById('retry-transcription-btn');
  await until(() => String(currentMeetingId) === 'r3' && !document.getElementById('meeting-transcript').dataset.loading, 'r3');
  await pause(100);
  return { offered: button.checkVisibility() && !button.disabled, says: document.getElementById('meeting-transcript').textContent };
}

async function escapeInTheUpdatePopover() {
  await openOnHome('r2');
  updatePopoverOpen = true;
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await pause(60);
  return currentMeetingId;
}

/** "Retry transcription" of a row becomes Cancel while the key is still held. */
async function holdingEnterInARow() {
  await change('r3', { transcriptionStatus: 'failed', transcriptionError: 'boom' });
  await goTo('record');
  const action = document.querySelector('.activity-row[data-meeting-id="r3"] .activity-row-action');
  const name = action.textContent;
  action.focus();
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'queued' }]);
  return { name, focus: document.activeElement.classList.contains('activity-row-open'), row: document.activeElement.closest('.activity-row')?.dataset.meetingId };
}

async function holdingEnterInTheMenu() {
  await openOnHome('r2');
  menuButton().focus();
  for (let n = 0; n < 4; n += 1) repeatEnter();
  await pause(60);
  return { open: recordingMenu.open, renaming: isHistoryTitleEditorOpen() };
}

/** The job ends while the recording is still being read, so that read has the old state. */
async function finishingWhileItIsRead() {
  const stored = window.__recordingView.library.get('r3');
  const { transcript } = window.__recordingView.library.get('r2');
  Object.assign(stored, { transcriptionStatus: 'pending', transcriptionError: undefined, transcript: '' });
  await loadMeetingHistory();
  await goTo('record');
  setRecordingState('recording');
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  let slow = true;
  const usual = answerWith({
    getMeeting: async (id) => { const answer = structuredClone(await usual.getMeeting(id)); if (slow) await pause(200); return answer; },
  });
  document.querySelector('.activity-row[data-meeting-id="r3"] .activity-row-open').click();
  await pause(60);
  slow = false;
  Object.assign(stored, { transcriptionStatus: 'completed', transcript });
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await until(() => !document.getElementById('meeting-transcript').dataset.loading, 'the read');
  await pause(60);
  const held = says();
  setRecordingState('stopping');
  setRecordingState('idle');
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text after the capture');
  return { held, after: says() };
}

/** The queue says that a retry of the pane is ready, the text is shown on request, and then the retry answers. */
async function answerAfterTheText() {
  const stored = window.__recordingView.library.get('r3');
  let answer;
  answerWith({ retryTranscription: () => new Promise((resolve) => { answer = resolve; }) });
  setRecordingState('recording');
  await openWithoutSegments('r3');
  pressNamed('Retry transcription');
  await until(() => answer, 'the retry');
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'active' }]);
  const summary = document.getElementById('meeting-summary').textContent.trim();
  Object.assign(stored, {
    transcriptionStatus: 'completed', transcriptionError: undefined, transcript: window.__recordingView.library.get('r2').transcript,
    transcriptionResult: { attemptId: 'the-new-one' },
  });
  queue([{ meetingId: 'r3', title: 'Recording 3', status: 'ready' }]);
  await until(() => says().includes('[Show transcript]'), 'the held text');
  pressNamed('Show transcript');
  await until(() => document.querySelector('.history-transcript-segment'), 'the text');
  const first = document.querySelector('.history-transcript-segment');
  answer({ success: true });
  await until(() => !says().includes('[Cancel]'), 'the end of the retry');
  await pause(150);
  return { summary, says: says(), sameText: first === document.querySelector('.history-transcript-segment') };
}

async function losingANameByClosing() {
  return closingAfterAFailedName(async () => { document.activeElement.blur(); await closeRecording(); });
}
async function losingANameByOpeningAnother() {
  return closingAfterAFailedName(async () => { document.activeElement.blur(); await selectMeeting('r1'); });
}

async function closingAfterAFailedTitle() {
  await openOnHome('r2');
  answerWith({ updateMeeting: async () => { throw new Error('EACCES'); } });
  document.getElementById('meeting-title-edit').click();
  const input = document.getElementById('meeting-title-input');
  await until(() => document.activeElement === input, 'the field');
  input.value = 'New name';
  document.getElementById('meeting-title-edit-form').requestSubmit();
  await pause(100);
  // The message about it has buttons, and the editor stays open for whoever comes back from them.
  document.querySelector('#app-toast button').focus();
  await closeRecording();
  return { open: currentMeetingId, editor: isHistoryTitleEditorOpen() };
}

/** Where the parts of the Record card stand and what is seen of them, from before a recording to one with everything in it. */
async function recordCard() {
  const box = (id) => {
    const { left, right, top, bottom } = document.getElementById(id).getBoundingClientRect();
    return { left, right, top, bottom, middle: (top + bottom) / 2 };
  };
  const look = () => {
    const card = document.querySelector('.recording-section').getBoundingClientRect();
    const [state, tag, start, timer, mic, desktop] = ['status-text', 'recording-tag-btn', 'record-btn', 'timer', 'mic-visualizer-track', 'desktop-visualizer-track'].map(box);
    const presence = document.getElementById('recording-presence');
    return {
      stateAbove: state.bottom <= start.top && tag.middle < start.top, sameLine: Math.abs(state.middle - tag.middle) <= 1,
      places: [state, tag, start].map(({ middle }) => Math.round(middle - card.top)).concat(Math.round(card.height)),
      stacked: mic.bottom <= desktop.top && Math.abs(mic.left - desktop.left) < 1,
      besideTheTimer: mic.left >= timer.right && mic.top >= state.bottom && desktop.bottom <= card.bottom && desktop.right <= card.right,
      window: window.innerWidth, barWidth: Math.round(document.getElementById('mic-waveform').getBoundingClientRect().width),
      inside: document.querySelector('.recording-section').scrollWidth <= Math.ceil(card.width),
      presence: { shown: !presence.hidden, width: Math.round(presence.getBoundingClientRect().width), label: document.getElementById('recording-presence-label').textContent },
    };
  };
  const button = (id) => {
    const node = document.getElementById(id);
    const icon = (name) => getComputedStyle(node.querySelector(name)).display !== 'none';
    return [node.textContent.trim(), node.getAttribute('aria-label'), node.getAttribute('aria-pressed'), icon('.icon-unmuted'), icon('.icon-muted')];
  };
  const ready = look();
  setRecordingState('initializing');
  activeRecordingSessionId = 1;
  activeCaptureMode = 'mic-and-desktop';
  showRecordingStarted({ startedAt: Date.now() - 3725000 }, 'mic-and-desktop');
  await pause(100);
  const recording = look();
  applyAuthoritativeMuteState({ mic: true, desktop: false });
  await pause(60);
  const muted = { mic: button('mic-mute-btn'), desktop: button('desktop-mute-btn'), state: document.getElementById('status-text').textContent, card: look() };
  applyAuthoritativeMuteState({ mic: true, desktop: true });
  muted.cutOff = [...document.querySelectorAll('#mic-mute-btn, #mic-mute-btn *, #desktop-mute-btn, #desktop-mute-btn *')]
    .filter((part) => part.scrollWidth > part.clientWidth && part.clientWidth).map((part) => part.textContent.trim());
  applyAuthoritativeMuteState({ mic: false, desktop: false });
  noteArrivingAudio({ mic: 0, desktop: 0.4, micOverdueMs: 6000 });
  takeDiskSpaceWarning({ sessionId: 1, secondsLeft: 240, isCritical: true, level: 'critical' });
  document.getElementById('dev-console-toggle').click();
  await pause(300);
  const lines = [...document.querySelectorAll('.record-card-line:not(:empty)')].map((line) => line.getBoundingClientRect());
  const bars = document.getElementById('desktop-visualizer-track').getBoundingClientRect();
  const list = document.getElementById('home-activity').getBoundingClientRect();
  const full = {
    card: look(), lines: lines.length,
    apart: lines.every((line, index) => line.top >= (index ? lines[index - 1].bottom : bars.bottom) && line.height > 0) && lines.at(-1).bottom <= list.top,
    timer: document.getElementById('timer').textContent.slice(0, 5),
  };
  await goTo('history');
  return { ready, recording, muted, full, elsewhere: look().presence };
}

async function recordCardNarrow() { return recordCard(); }
recordCardNarrow.size = [820, 860];

async function copyingWhileItIsRead() {
  const usual = answerWith({ getMeeting: async (id) => { await pause(150); return usual.getMeeting(id); } });
  document.querySelector('.activity-row[data-meeting-id="r2"] .activity-row-open').click();
  await pause(60);
  const button = document.getElementById('copy-transcript-btn');
  const during = button.disabled;
  await until(() => document.querySelector('.history-transcript-segment'), 'the text');
  return { during, after: button.disabled };
}

/** Where the parts of the open recording stand, in a wide window. */
async function oneColumn() {
  const look = async (where) => {
    const pane = document.querySelector(where === 'home' ? '.home-recording' : '.history-content');
    const box = () => pane.getBoundingClientRect();
    // Where the content starts: a tab's underline reaches past its word on both sides.
    const left = (selector) => {
      const element = pane.querySelector(selector);
      return Math.round(element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft) - box().left);
    };
    const edges = () => ['#meeting-title', '#custom-audio-player', '#history-transcript-tab-btn'].map(left);
    /** How far the middle of the sentences and their button is from the middle of the pane, across and down. */
    const offCentre = (panel) => {
      const parts = [...document.querySelectorAll(`#history-${panel}-panel :is(.placeholder, button)`)]
        .filter((element) => element.checkVisibility()).map((element) => element.getBoundingClientRect());
      const middle = (from, to) => (Math.min(...parts.map((part) => part[from])) + Math.max(...parts.map((part) => part[to]))) / 2;
      return [Math.round(middle('left', 'right') - box().left - box().width / 2), Math.round(middle('top', 'bottom') - box().top - box().height / 2)];
    };
    const open = async (id) => {
      if (where === 'home') {
        document.querySelector(`.activity-row[data-meeting-id="${id}"] .activity-row-open`).click();
      } else {
        document.querySelector(`.meeting-item[data-id="${id}"] .meeting-info`).click();
      }
      await until(() => String(currentMeetingId) === id && !document.getElementById('meeting-transcript').textContent.includes('Loading'), `${id} ${where}`);
      await pause(100);
    };
    const tab = async (name) => { document.getElementById(`history-${name}-tab-btn`).click(); await nextPictures(); };
    const seen = { width: Math.round(box().width) };
    await open('r1');
    await tab('transcript');
    seen.width = Math.round(box().width);
    seen.transcript = [...edges(), left('.history-transcript-segment')];
    await tab('summary');
    seen.summary = [...edges(), left('#meeting-summary p')];
    await open('r2');
    await tab('summary');
    seen.noSummary = offCentre('summary');
    await open('r3');
    await tab('transcript');
    seen.noTranscript = offCentre('transcript');
    return seen;
  };
  const home = await look('home');
  await goTo('history');
  return { home, library: await look('library') };
}
oneColumn.size = [1920, 900];

module.exports = {
  oneColumn, holdingEnterInARow, holdingEnterInTheMenu, finishingWhileItIsRead, answerAfterTheText, losingANameByClosing,
  losingANameByOpeningAnother, closingAfterAFailedTitle, copyingWhileItIsRead,
  focusDuringACapture, pressingTwice, waitingWithoutAJob, escapeInTheUpdatePopover,
  whatItOffers, menuByKeyboard, renameAndTagFromTheMenu, closedQuestions, copyingTheOpenTab, openingTheNames, typingWhileATranscriptionEnds, retryingAKeptTranscript, regeneratingFromTheMenu,
  openingOnHome, leavingBeforeThePlaceStands, readingBetweenTwoSegments, linkToHistory, deletingOnHome, deletingInHistory, behindRecentlyDeleted, summaryAfterClosing, playing, readingWithoutAnEdit, renaming, namingSpeakers, makingASummary,
  noTranscriptYet, waitingForItsText, transcribingAgain, unreadableRecording, summaryPlaces, finishingWhileOpen, finishingDuringACapture,
  newRecordingOpens, newRecordingWhileOneIsOpen, newRecordingDuringACapture, newRecordingAsACaptureStarts, newRecordingAsAnotherIsOpened,
  newRecordingInANarrowWindow, newRecordingOnAnotherPage, newRecordingWhileATagIsChosen, emptySummaryInANarrowWindow, tagNamesInTheMenu, tagNamesInANarrowWindow, newRecordingThatFails, oldRecordingIsTranscribed,
  importedFilesOpen, importedFileBehindItsWindow, importedFileWhileOneIsOpen, importedFileDuringACapture, importedFileInANarrowWindow, importedFileOnAnotherPage,
  captureLeavesItAlone, progressCostsNothing, outcomesAreSaid, lowAndNarrow, menuInANarrowWindow, changingTheTab, threeCards, recordCard, recordCardNarrow,
};
Object.defineProperty(module.exports, 'tools', { value: { ...tools, finishingANewRecording, importFile, recordCard }, enumerable: false });
