'use strict';

/*
 * Journeys for whoever uses the keyboard, a small window (820 x 520 at twice the size is 410 x 260), a touch screen or
 * forced colours. They run in the page beside those of recording-view-journeys.js, with the same tools.
 */

const tools = {
  /** Whether an element can be seen: inside the window, and nothing stands in front of its sides. */
  isInSight: function isInSight(element) {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return left >= 0 && top >= 0 && right <= window.innerWidth && bottom <= window.innerHeight
      && [[left + 3, (top + bottom) / 2], [right - 3, (top + bottom) / 2], [(left + right) / 2, top + 3], [(left + right) / 2, bottom - 3]].every(([x, y]) => {
        const front = document.elementFromPoint(x, y);
        return element === front || element.contains(front);
      });
  },
  /** Presses keys one after the other. Gives back the names of what had the focus and could not be seen whole. */
  hiddenOnTheWay: async function hiddenOnTheWay(keys) {
    const hidden = [];
    const look = () => {
      const { activeElement } = document;
      if (!isInSight(activeElement)) hidden.push(activeElement.textContent.trim() || activeElement.id || activeElement.tagName);
    };
    look();
    for (const key of keys) {
      await realKey(key);
      look();
    }
    return hidden;
  },
  /** Whether no edge of a panel is outside the window. */
  isWhole: function isWhole(box) {
    const { left, right, top, bottom } = box.getBoundingClientRect();
    return left >= 0 && top >= 0 && right <= window.innerWidth && bottom <= window.innerHeight;
  },
  /** Opens what belongs to a button, as the keyboard does it. */
  openByKey: async function openByKey(button) {
    button.focus();
    // The page scrolls to it first, and a scroll closes what is open.
    await nextPictures();
    await realKey('Enter');
    await pause(60);
  },
  hasOutline: function hasOutline(element, part) {
    const { outlineStyle, outlineWidth } = getComputedStyle(element, part);
    return outlineStyle !== 'none' && parseFloat(outlineWidth) >= 1;
  },
  /** The contrast of a text on what is painted behind it. */
  contrastOf: function contrastOf(element, part) {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const paint = (color) => { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); };
    const light = () => [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3)
      .map((value) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    const behind = [];
    for (let box = element; box; box = box.parentElement) behind.unshift(getComputedStyle(box).backgroundColor);
    behind.forEach(paint);
    const back = light();
    paint(getComputedStyle(element, part).color);
    const [low, high] = [back, light()].sort((a, b) => a - b);
    return (high + 0.05) / (low + 0.05);
  },
};

/** The engine and model stand beside every Retry, also when nothing changed since the recording was made. */
async function retryNamesItsEngine() {
  await change('r3', { transcriptionRequest: { engine: 'parakeet', adapterId: 'parakeet-onnx-windows-cpu-v1', language: 'en' } });
  const results = {};
  for (const tab of ['record', 'history']) {
    await goTo(tab);
    const row = rowOf('r3');
    await mouse('mouseMoved', middleOf(row));
    await pause(30);
    const hint = document.getElementById('recording-row-hint');
    results[tab] = [hint.matches(':popover-open') && hint.textContent.split('\n').at(-1), row.querySelector('.recording-row-actions button').getAttribute('aria-description')];
  }
  await touchScreen();
  rowOf('r3').querySelector('.recording-row-more').click();
  results.touch = document.querySelector('#recording-row-menu > button').innerText.split('\n');
  document.querySelector('#recording-row-menu > button').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await openWithoutSegments('r3');
  results.open = says().filter((text) => text.includes('Parakeet'));
  return results;
}

/** All of the facts can be read without a mouse, and Escape gives the focus back. */
async function factsInASmallWindow() {
  const { ai } = window.__recordingView.library.get('r1');
  await change('r1', { ai: { ...ai, summary: {
    ...ai.summary, modelId: 'small', model: 'Small', modelProfile: 'balanced', tag: 'meeting', template: 'meeting', generatedAt: '2026-12-20T11:02:33.120Z',
  } } });
  await openOnHome('r1');
  await resize(410, 260);
  const button = document.querySelector('.recording-summary-btn');
  const panel = document.getElementById('recording-summary-facts');
  await openByKey(button);
  const atOnce = isInSight(panel.querySelector('dl > div:last-child'));
  await realKey('Escape');
  // Lower still, they scroll.
  await resize(410, 180);
  await openByKey(button);
  await realKey('Tab');
  const reached = document.activeElement === panel;
  const ring = hasOutline(panel);
  await realKey('End');
  await until(() => panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1, 'the end of the facts', 1000).catch(() => {});
  const last = isInSight(panel.querySelector('dl > div:last-child'));
  await realKey('Escape');
  const closed = [panel.matches(':popover-open'), document.activeElement === button];
  // Where all of it can be seen, there is nothing to stop at.
  await resize(1280);
  await openByKey(button);
  return { atOnce, reached, ring, last, closed, tabIndexWhenWhole: panel.tabIndex };
}

/** Both tag menus: the option with the focus is in sight, on the way through all of them and back. */
async function tagsInASmallWindow() {
  await change('r1', { tag: 'meeting' });
  const results = {};
  const look = async (button, popover) => {
    await openByKey(button);
    await until(() => popover.contains(document.activeElement), 'the focus in the tags');
    const inside = isWhole(popover);
    const hidden = await hiddenOnTheWay(['End', ...Array(6).fill('ArrowUp'), 'ArrowRight', 'End', 'Home', ...Array(6).fill('ArrowDown')]);
    const open = popover.checkVisibility();
    await realKey('Escape');
    return { inside, hidden, open, closed: [popover.checkVisibility(), document.activeElement === button] };
  };
  await resize(410, 260);
  results.record = await look(document.getElementById('recording-tag-btn'), document.getElementById('recording-tag-popover'));
  await openOnHome('r1');
  results.recording = await look(document.getElementById('meeting-tag-btn'), document.getElementById('meeting-tag-popover'));
  return results;
}

/** Everything else that opens over the page beside its button. */
async function menusInASmallWindow() {
  await touchScreen();
  await resize(410, 260);
  const results = {};
  const walk = async (name, button, box, keys) => {
    await openByKey(button);
    await until(() => box.contains(document.activeElement), `the focus in ${name}`);
    const hidden = await hiddenOnTheWay(keys);
    const inside = isWhole(box) && box.contains(document.activeElement);
    await realKey('Escape');
    results[name] = { hidden, inside, closed: !box.checkVisibility(), focus: document.activeElement === button };
  };
  const downs = (count) => Array(count).fill('ArrowDown');
  await walk('mode', document.getElementById('record-mode-toggle'), document.getElementById('record-mode-menu'), downs(2));
  await change('r1', { transcriptionRequest: { engine: 'parakeet', language: 'en', attemptId: 'attempt-1' } });
  await walk('row', rowOf('r5').querySelector('.recording-row-more'), document.getElementById('recording-row-menu'), downs(3));
  await openOnHome('r1');
  await walk('menu', menuButton(), document.getElementById('recording-menu'), [...downs(9), 'End', 'Home']);
  document.getElementById('history-transcript-tab-btn').click();
  // The speakers stand in the menu here, and their panel gives the focus back to it.
  const panel = document.getElementById('history-speaker-bar');
  await openByKey(menuButton());
  await realKey('Enter');
  await until(() => panel.contains(document.activeElement), 'the focus in the speakers');
  results.speakers = { hidden: await hiddenOnTheWay(['Tab', 'Tab']), inside: isWhole(panel) && panel.contains(document.activeElement) };
  await realKey('Escape');
  Object.assign(results.speakers, { closed: !panel.checkVisibility(), focus: document.activeElement === menuButton() });
  // "More details" is a button in the panel of the transcript, and what it opens is under it.
  const facts = document.getElementById('recording-engine-facts');
  const engine = document.querySelector('.recording-engine-btn');
  await openByKey(engine);
  while (document.activeElement !== facts.querySelector('.recording-more-btn') && facts.checkVisibility()) await realKey('Tab');
  results.engine = { hidden: await hiddenOnTheWay([]), inside: isWhole(facts) && facts.contains(document.activeElement) };
  await realKey('Escape');
  Object.assign(results.engine, { closed: !facts.checkVisibility(), focus: document.activeElement === engine });
  return results;
}

/** The speakers panel opens from a name in the text too, when its own button is scrolled out of the window. */
async function speakersFromTheText() {
  await openOnHome('r2');
  await resize(820, 420);
  const name = document.querySelectorAll('.history-transcript-speaker')[9];
  name.scrollIntoView({ block: 'center' });
  await openByKey(name);
  await until(() => isPanelOpen(), 'the panel of the speakers');
  const field = document.activeElement;
  const seenThere = [field.classList.contains('speaker-name-input'), isInSight(field)];
  await realKey('Escape');
  return { seenThere, back: document.activeElement === name };
}

/** The window of Chat in which the recordings are chosen. */
async function scopeInASmallWindow() {
  await goTo('chat');
  await until(() => !document.getElementById('chat-scope-btn').disabled, 'Chat');
  await resize(410, 260);
  const button = document.getElementById('chat-scope-btn');
  const box = document.getElementById('chat-scope-popover');
  await openByKey(button);
  await until(() => box.contains(document.activeElement), 'the focus in the scope');
  document.getElementById('chat-scope-selected-btn').focus();
  await realKey('Enter');
  const hidden = await hiddenOnTheWay(Array(12).fill('Tab'));
  const inside = isWhole(box) && box.contains(document.activeElement);
  const down = await hiddenOnTheWay(Array(12).fill('Tab'));
  document.getElementById('chat-scope-apply-btn').focus();
  const last = isInSight(document.activeElement);
  await realKey('Escape');
  return { hidden, inside, down, last, closed: !box.checkVisibility(), focus: document.activeElement === button };
}

/** Forced colours take every shadow away, so what has the focus needs an outline. */
async function ringsInForcedColors() {
  await input('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  await until(() => matchMedia('(forced-colors: active)').matches, 'forced colours');
  const results = {};
  for (const tab of ['record', 'history']) {
    await goTo(tab);
    const row = rowOf('r5');
    const title = row.querySelector('.recording-row-open');
    title.focus({ focusVisible: true });
    results[tab] = [title.matches(':focus-visible'), hasOutline(title, '::after')];
  }
  // A long custom vocabulary scrolls by itself, and the browser lets the keyboard stop there.
  const words = Array.from({ length: 90 }, (_, index) => `Word${index}`).join(', ');
  const result = { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', attemptId: 'q' };
  await change('r2', { transcriptionResult: result, transcriptionRequest: { ...result, contextTerms: words } });
  await openRecording('r2');
  document.querySelector('.recording-engine-btn').click();
  document.querySelector('.recording-more-btn').click();
  const typed = document.querySelector('.recording-fact-typed dd');
  typed.focus({ focusVisible: true });
  results.vocabulary = [document.activeElement === typed, hasOutline(typed)];
  // Everything on the page that takes the focus: a ring on itself, on what is drawn over it, or on what stands for it.
  const bare = new Set();
  for (const tab of ['record', 'history', 'chat', 'settings']) {
    await goTo(tab);
    for (const element of document.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]')) {
      element.focus({ focusVisible: true, preventScroll: true });
      if (document.activeElement !== element || !element.checkVisibility()) continue;
      const shown = [[element], [element, '::after'], [element.nextElementSibling || element]];
      if (!shown.some(([which, part]) => hasOutline(which, part))) bare.add(element.id || element.className || element.tagName);
    }
  }
  return { ...results, bare: [...bare] };
}

/** The menu of the open recording follows the buttons that it stands for while it is open. */
async function menuFollowsItsButtons() {
  let read;
  const usual = answerWith({ getMeeting: async (id) => { await new Promise((resolve) => { read = resolve; }); return usual.getMeeting(id); } });
  document.querySelector('.activity-row[data-meeting-id="r2"] .activity-row-open').click();
  await until(() => read && menuButton().checkVisibility(), 'the recording without its text');
  await openByKey(menuButton());
  const early = menuItems();
  await realKey('ArrowDown');
  const focused = document.activeElement.textContent;
  read();
  await until(() => document.querySelectorAll('.history-transcript-segment').length > 0, 'the text');
  await pause(60);
  const list = document.getElementById('recording-menu');
  const { bottom } = list.getBoundingClientRect();
  const late = { items: menuItems(), focus: document.activeElement.textContent === focused, whole: bottom <= window.innerHeight };
  document.getElementById('meeting-tag-btn').dataset.tag = 'call';
  await pause(30);
  const tagged = menuItems().includes('Change tag');
  // The speakers go, and the focus that was on them does not go with them.
  await realKey('Home');
  const onSpeakers = document.activeElement.textContent;
  document.getElementById('history-summary-tab-btn').click();
  await pause(30);
  const summary = { items: menuItems().slice(0, 2), open: list.matches(':popover-open'), inside: list.contains(document.activeElement) };
  return { early, late, tagged, onSpeakers, summary };
}
menuFollowsItsButtons.size = [820, 900];

/** A running or waiting recording offers Cancel, and nothing else, whatever it is used with. */
async function runningRowOffersOnlyCancel() {
  await touchScreen();
  const answer = {};
  answerWith({ cancelPendingTranscription: () => new Promise((resolve) => { answer.cancel = resolve; }) });
  const menu = document.getElementById('recording-row-menu');
  const items = () => [...menu.querySelectorAll('button')].map((item) => item.innerText.split('\n')[0]);
  const results = {};
  for (const tab of ['record', 'history']) {
    await goTo(tab);
    for (const status of ['queued', 'active']) {
      queue([{ meetingId: 'r5', title: 'Recording 5', status, phase: 'transcribing', percent: 42 }]);
      await pause(30);
      await openByKey(rowOf('r5').querySelector('.recording-row-more'));
      results[`${tab} ${status}`] = [items(), [...rowOf('r5').querySelectorAll('.recording-row-actions button')].map((button) => button.textContent)];
      await realKey('Escape');
    }
  }
  await openByKey(rowOf('r5').querySelector('.recording-row-more'));
  await realKey('Enter');
  await until(() => answer.cancel, 'the cancel');
  // Now the only entry is disabled, and the keyboard still finds the way out.
  await openByKey(rowOf('r5').querySelector('.recording-row-more'));
  results.cancelling = [items(), menu.contains(document.activeElement)];
  await realKey('Escape');
  results.closed = [menu.matches(':popover-open'), document.activeElement === rowOf('r5').querySelector('.recording-row-more')];
  return results;
}

/** Small grey text, on the ground that it stands on. */
async function contrastOfGreyText() {
  const results = {};
  const look = (name, selector, part) => { results[name] = Math.floor(contrastOf(document.querySelector(selector), part) * 100) / 100; };
  look('foot', 'footer');
  await goTo('history');
  look('search', '#meeting-search', '::placeholder');
  await openRecording('r2');
  look('speaker name', '#history-speaker-name-Speaker-1', '::placeholder');
  document.getElementById('meeting-tag-btn').click();
  look('hint on a card', '.recording-tag-popover:not([hidden]) .recording-tag-option');
  closeActiveTagPopover();
  await goTo('chat');
  look('chats', '#chat-thread-search', '::placeholder');
  look('question', '#chat-input', '::placeholder');
  look('hint of Chat', '#chat-composer-hint');
  const open = document.createElement('div');
  open.className = 'chat-thread-item is-active';
  open.innerHTML = '<span class="chat-thread-item-scope">2 recordings</span>';
  document.querySelector('.chat-thread-list').append(open);
  look('open chat', '.chat-thread-item.is-active .chat-thread-item-scope');
  await goTo('settings');
  look('settings', '#summary-setup-clarity');
  look('engine', '.transcription-engine-evidence p');
  look('badge', '#onboarding-cuda-badge');
  await goTo('record');
  await touchScreen();
  await openByKey(rowOf('r3').querySelector('.recording-row-more'));
  look('note under Retry', '.recording-row-menu-note');
  return results;
}

module.exports = {
  retryNamesItsEngine, factsInASmallWindow, tagsInASmallWindow, menusInASmallWindow, speakersFromTheText, scopeInASmallWindow,
  ringsInForcedColors, menuFollowsItsButtons, runningRowOffersOnlyCancel, contrastOfGreyText,
};
Object.defineProperty(module.exports, 'tools', { value: tools, enumerable: false });
