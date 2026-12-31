// The facts under the title of the open recording: date, length and language, and which model wrote its transcript and its
// summary.

let recordingFactsView = null;
/** The recording whose summary the facts are about. */
let summaryFactsMeeting = null;

/** A button that opens and closes something, with its text and a caret that is only for the eye. */
function createFactsToggle(className, nameClassName) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  const name = document.createElement('span');
  name.className = nameClassName;
  const caret = document.createElement('span');
  caret.className = 'recording-engine-caret';
  caret.setAttribute('aria-hidden', 'true');
  button.append(name, caret);
  return { button, name };
}

/** A model button and the panel of facts that it opens: "Transcript Parakeet v3", "Summary Gemma 4 E4B". */
function createModelFacts({ kind, label, heading, onClose }) {
  const { button, name } = createFactsToggle(`recording-model-btn recording-${kind}-btn`, `recording-${kind}-name`);
  button.prepend(Object.assign(document.createElement('span'), { className: 'recording-model-kind', textContent: label }), ' ');
  button.hidden = true;
  const panel = document.createElement('div');
  panel.id = `recording-${kind}-facts`;
  panel.className = `recording-model-facts recording-${kind}-facts`;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-labelledby', `recording-${kind}-heading`);
  const title = document.createElement('h3');
  title.id = `recording-${kind}-heading`;
  title.textContent = heading;
  const list = document.createElement('dl');
  panel.append(title, list);
  const facts = createAnchoredPanel({ button, panel, align: 'start', within: () => document.getElementById('meeting-details'), onClose });
  return { button, name, panel, list, ...facts };
}

/** The row around the tag button of index.html, with a button for each model that worked on the recording. */
function getRecordingFactsView() {
  if (recordingFactsView) return recordingFactsView;
  const row = document.getElementById('meeting-facts');
  if (!row) return null;

  const text = document.createElement('p');
  text.className = 'recording-facts-text';

  const more = document.createElement('div');
  more.className = 'recording-more';
  const { button: moreButton, name: moreName } = createFactsToggle('recording-more-btn', 'recording-more-name');
  moreName.textContent = 'More details';
  const moreList = document.createElement('dl');
  moreList.id = 'recording-more-facts';
  moreList.className = 'recording-more-facts';
  more.append(moreButton, moreList);
  moreButton.setAttribute('aria-controls', moreList.id);
  const setMoreOpen = (open) => {
    moreButton.setAttribute('aria-expanded', String(open));
    moreList.hidden = !open;
  };
  setMoreOpen(false);

  const engine = createModelFacts({ kind: 'engine', label: 'Transcript', heading: 'Transcribed with', onClose: () => setMoreOpen(false) });
  const summary = createModelFacts({ kind: 'summary', label: 'Summary', heading: 'Summary made with' });
  engine.panel.append(more);
  moreButton.addEventListener('click', () => { setMoreOpen(moreList.hidden); engine.place(); });

  // On a short line both move down together. Each panel follows its button, so Tab goes into it.
  const models = document.createElement('div');
  models.className = 'recording-models';
  models.append(engine.button, engine.panel, summary.button, summary.panel);
  row.prepend(text);
  row.append(models);
  recordingFactsView = { text, engine, summary, more, moreList, setMoreOpen, meeting: null };
  return recordingFactsView;
}

/**
 * One label with its value. Only the identifier in the value takes the monospaced face. What a person
 * typed can be long, so it stands under its label; the browser lets the keyboard reach it when it scrolls.
 */
function createEngineFact({ label, value, code, isMissing, isTyped }) {
  const pair = document.createElement('div');
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  if (isMissing) description.className = 'recording-fact-missing';
  if (isTyped) {
    pair.className = 'recording-fact-typed';
    description.dir = 'auto';
  }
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

/** The sentence over a transcript for which only a part of the recording could be read. Main stores that with it. */
function drawMissingWords(meeting) {
  let note = document.getElementById('missing-words-note');
  if (!note) {
    note = document.createElement('p');
    note.id = 'missing-words-note';
    note.className = 'missing-words-note';
    note.textContent = 'AvaNevis couldn’t read part of the recording, so some words may be missing. Play the recording to check what was said.';
    document.querySelector('#history-transcript-panel > .history-panel-title').after(note);
  }
  note.hidden = meeting?.transcriptionResult?.partlyReadable !== true || !hasMeetingTranscript(meeting);
}

/** Draws the facts. The engine facts stay as they are when the same recording is only read again. */
function renderRecordingFacts(meeting) {
  drawLanguageDoubt(meeting);
  drawMissingWords(meeting);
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
    if (item.kind === 'length') fact.append(...createSeenAndHeard('span', item.text, window.formatters.formatSpokenLength(item.text)));
    else fact.textContent = item.text;
    view.text.appendChild(fact);
  });

  const { engine } = view;
  if (!facts.engine || !isSame) engine.close();
  view.meeting = meeting;
  engine.button.hidden = !facts.engine;
  if (!facts.engine) return;
  engine.name.textContent = facts.engine.text;
  engine.list.replaceChildren(...facts.engine.rows.map(createEngineFact));
  view.moreList.replaceChildren(...facts.engine.more.map(createEngineFact));
  view.more.hidden = facts.engine.more.length === 0;
  if (view.more.hidden) view.setMoreOpen(false);
  engine.place();
}

/** Draws the model of the summary and its facts. Also called when the names of the models are known or change. */
function updateSummaryFacts(meeting) {
  // The answer for a recording that is not the open one any more.
  if (currentMeetingId != null && currentMeetingId !== '' && !meetingIdsEqual(meeting?.id, currentMeetingId)) return;
  const view = getRecordingFactsView();
  if (!view) return;
  const { summary } = view;
  const facts = window.recordingFactsHelpers.buildSummaryFacts(meeting, { nameModel: (id) => summaryModelName(id) });
  if (!facts || !meetingIdsEqual(summaryFactsMeeting?.id, meeting?.id)) summary.close();
  summaryFactsMeeting = meeting || null;
  summary.button.hidden = !facts;
  if (!facts) return;
  summary.name.textContent = facts.text;
  summary.list.replaceChildren(...facts.rows.map(createEngineFact));
  summary.place();
}

/** For when the recording goes away, or moves to the other page. */
function closeRecordingFacts() {
  recordingFactsView?.engine.close();
  recordingFactsView?.summary.close();
}

/** The player now knows how long the audio is. That fills in a length the recording does not have. */
function showAudioLengthInFacts() {
  const meeting = recordingFactsView?.meeting;
  if (meeting && !window.formatters.formatRecordingLength(meeting.duration)) renderRecordingFacts(meeting);
}
