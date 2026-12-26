/**
 * The lines of the Record card that index.html does not hold. Under the controls, in this order:
 * the sentence about a source that delivers no audio, the storage notice, the result of the last
 * recording, and what the next Stop leads to. In the head of the card: the recording time left.
 *
 * Each line has one owner that fills it with setRecordCardLine. An empty line holds no node and
 * takes no room. The lines that announce themselves are in the page from the start and are never
 * hidden, because a screen reader may miss the words of a region that has just appeared.
 */

/** The lines under the controls, in their order on the screen: class and role. */
const RECORD_CARD_LINES = {
  sourceLoss: { className: 'record-card-line record-source-loss', role: 'alert' },
  storage: { className: 'record-card-line record-storage-notice', role: 'alert' },
  result: { className: 'record-card-line record-result', role: 'status' },
  nextStop: { className: 'record-card-line record-next-stop', role: null },
};

/** The built lines by name, with `timeLeft`, or null before the first call. */
let recordCardLineNodes = null;
const recordingStateListeners = [];

/** Builds the lines once and returns them by name. */
function ensureRecordCardLines() {
  if (recordCardLineNodes) return recordCardLineNodes;
  const nodes = {};
  const container = document.createElement('div');
  container.className = 'record-card-lines';
  for (const [name, { className, role }] of Object.entries(RECORD_CARD_LINES)) {
    const line = document.createElement('div');
    line.className = className;
    if (role) line.setAttribute('role', role);
    container.append(line);
    nodes[name] = line;
  }
  const card = document.querySelector('.recording-section');
  const activity = document.getElementById('home-activity');
  if (card && activity && activity.parentElement === card) {
    card.insertBefore(container, activity);
  } else if (card) {
    card.append(container);
  }

  // The time left changes by itself, so it is not announced.
  nodes.timeLeft = document.createElement('span');
  nodes.timeLeft.className = 'recording-time-left';
  const headRight = document.querySelector('.recording-header-right');
  if (headRight) headRight.prepend(nodes.timeLeft);

  recordCardLineNodes = nodes;
  return nodes;
}

/**
 * Fills one line with words, a node or a list of nodes; null, '' or an empty list empties it.
 * The same words again change nothing, so that a screen reader says them once.
 */
function setRecordCardLine(name, content) {
  const line = ensureRecordCardLines()[name];
  if (!line) throw new Error(`Unknown Record card line: ${name}`);
  if (typeof content === 'string') {
    const hasOnlyText = line.childNodes.length === 1 && !line.childNodes[0].tagName;
    if (content === '' ? line.childNodes.length === 0 : (hasOnlyText && line.textContent === content)) return;
    line.textContent = content;
    return;
  }
  const nodes = content == null ? [] : [].concat(content);
  if (nodes.length === 0 && line.childNodes.length === 0) return;
  line.replaceChildren(...nodes);
}

/** `listener(state, previousState)` runs after every setRecordingState, also for the same state again. */
function onRecordingStateChange(listener) {
  recordingStateListeners.push(listener);
}

function notifyRecordingStateChange(state, previousState) {
  for (const listener of recordingStateListeners) {
    try {
      listener(state, previousState);
    } catch (error) {
      console.error('A listener of the recording state failed:', error);
    }
  }
}
