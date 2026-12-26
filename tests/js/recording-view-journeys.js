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
  startPage: async function startPage() {
    document.getElementById('loading-screen')?.remove();
    await until(() => document.querySelectorAll('.meeting-item').length > 0, 'the list');
    await until(() => !isInitializing, 'the end of the start');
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
  box.scrollTop = 300;
  await pause(60);
  const place = box.scrollTop;
  document.querySelector('.recording-engine-btn').click();
  document.querySelector('.recording-more-btn')?.click();
  const namesBefore = seen('history-speaker-rows');
  document.getElementById('history-speaker-toggle').click();
  await goTo('record');
  await goTo('history');
  const back = {
    place: Math.abs(box.scrollTop - place) < 2,
    engineOpen: seen('recording-engine-facts'), namesKept: seen('history-speaker-rows') === !namesBefore,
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
  return {
    saved: callsOf('updateMeeting').map(([, id, change]) => [id, change]),
    title: document.getElementById('meeting-title').textContent,
    row: document.querySelector('.meeting-item[data-id="r2"] .meeting-item-title').textContent,
  };
}

async function namingSpeakers() {
  await goTo('history');
  await openRecording('r2');
  const field = document.getElementById('history-speaker-name-Speaker-1');
  const toneBefore = document.querySelector('#meeting-transcript [data-speaker-key="Speaker 1"]').className;
  field.focus();
  field.value = 'Maya Chen';
  await goTo('record');
  await goTo('history');
  const badge = document.querySelector('#meeting-transcript [data-speaker-key="Speaker 1"]');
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
  await goTo('history');
  await openRecording('r1');
  const [always, transcript] = [offered(), []];
  transcript.push(...always.splice(always.indexOf('Summary') + 1));
  document.getElementById('history-summary-tab-btn').click();
  return { always, transcript, summary: offered().slice(always.length) };
}

module.exports = { whatItOffers, playing, readingWithoutAnEdit, renaming, namingSpeakers, makingASummary };
Object.defineProperty(module.exports, 'tools', { value: tools, enumerable: false });
