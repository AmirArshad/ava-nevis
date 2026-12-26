// The facts under the title of the open recording: date, length and language, and what transcribed it.

let recordingFactsView = null;

/** The row around the tag button of index.html, and the engine facts that open under it. */
function getRecordingFactsView() {
  if (recordingFactsView) return recordingFactsView;
  const row = document.getElementById('meeting-facts');
  if (!row) return null;

  const text = document.createElement('p');
  text.className = 'recording-facts-text';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'recording-engine-btn';
  const name = document.createElement('span');
  name.className = 'recording-engine-name';
  const caret = document.createElement('span');
  caret.className = 'recording-engine-caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.textContent = '▾';
  button.append(name, caret);

  const panel = document.createElement('div');
  panel.id = 'recording-engine-facts';
  panel.className = 'recording-engine-facts';
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-labelledby', 'recording-engine-heading');
  // A click on the text keeps the focus here, so that Escape still closes the facts.
  panel.tabIndex = -1;
  const heading = document.createElement('h3');
  heading.id = 'recording-engine-heading';
  heading.textContent = 'Transcribed with';
  const list = document.createElement('dl');
  panel.append(heading, list);
  button.setAttribute('aria-controls', panel.id);

  const setOpen = (open) => {
    button.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
  };
  setOpen(false);
  button.addEventListener('click', () => setOpen(panel.hidden));
  const closeOnEscape = (event) => {
    if (event.key !== 'Escape' || panel.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    button.focus();
  };
  button.addEventListener('keydown', closeOnEscape);
  panel.addEventListener('keydown', closeOnEscape);

  row.prepend(text);
  row.append(button, panel);
  recordingFactsView = { text, button, name, panel, list, setOpen, meeting: null };
  return recordingFactsView;
}

/** One label with its value. Only the identifier in the value takes the monospaced face. */
function createEngineFact({ label, value, code, isMissing }) {
  const pair = document.createElement('div');
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  if (isMissing) description.className = 'recording-fact-missing';
  if (code) {
    const [before, after] = value.split(code);
    const identifier = document.createElement('span');
    identifier.className = 'recording-fact-code';
    identifier.textContent = code;
    description.append(before, identifier, after);
  } else {
    description.textContent = value;
  }
  pair.append(term, description);
  return pair;
}

/** Draws the facts. The engine facts stay as they are when the same recording is only read again. */
function renderRecordingFacts(meeting) {
  const view = getRecordingFactsView();
  if (!view || !meeting) return;
  const isSame = view.meeting !== null && String(view.meeting.id) === String(meeting.id);
  // For another recording the player still holds the file of the one before.
  const audioLength = isSame ? window.audioPlayerHelpers.formatClock(document.getElementById('audio-player').duration) : '';
  const facts = window.recordingFactsHelpers.buildRecordingFacts(meeting, { hasTranscript: hasMeetingTranscript(meeting), audioLength });

  view.text.replaceChildren();
  facts.items.forEach((item, index) => {
    if (index) {
      const separator = document.createElement('span');
      separator.className = 'meta-separator';
      separator.setAttribute('aria-hidden', 'true');
      separator.textContent = '·';
      view.text.appendChild(separator);
    }
    const fact = document.createElement('span');
    fact.dataset.fact = item.kind;
    fact.textContent = item.text;
    if (item.title) fact.title = item.title;
    view.text.appendChild(fact);
  });

  if (!facts.engine || !isSame) view.setOpen(false);
  view.meeting = meeting;
  view.button.hidden = !facts.engine;
  if (!facts.engine) return;
  view.name.textContent = facts.engine.text;
  if (facts.engine.accessibleName) view.button.setAttribute('aria-label', facts.engine.accessibleName);
  else view.button.removeAttribute('aria-label');
  view.list.replaceChildren(...facts.engine.rows.map(createEngineFact));
}

/** The player now knows how long the audio is. That fills in a length the recording does not have. */
function showAudioLengthInFacts() {
  const meeting = recordingFactsView?.meeting;
  if (meeting && !window.formatters.formatRecordingLength(meeting.duration)) renderRecordingFacts(meeting);
}
