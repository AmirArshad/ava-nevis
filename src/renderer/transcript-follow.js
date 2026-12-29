// The transcript follows the recording: it marks what is being spoken and was played, keeps it in sight, and steps from segment to segment.
// In a narrow window the whole page scrolls. It is never moved by itself there, only by "Follow playback".

const FOLLOW_SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

function buildSegmentStepButton(action, label, path) {
  const platform = getRendererPlatform();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cap-step-btn';
  button.title = `${label} (${getKeyboardShortcutDisplay(action, { platform })})`;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria(action, { platform }));
  button.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  return button;
}

let transcriptJump = 0;

/**
 * Jumps with `move`, and again after each of the next five frames: segments out of sight are not laid out, so their
 * heights are guesses until the page has been there for about three. A newer jump, or a person who scrolls, ends it.
 * `transcriptJump` stays the same while it runs.
 */
function jumpInTranscript(move) {
  const jump = transcriptJump += 1;
  const again = (left) => {
    move();
    if (left) requestAnimationFrame(() => { if (jump === transcriptJump) again(left - 1); });
    else transcriptJump += 1;
  };
  again(5);
}

/** Centres a segment that was asked for, or shows a long one from its start. This one moves the page as well. */
function centreTranscriptSegment(node) {
  const { top, height } = node.getBoundingClientRect();
  const far = Math.abs(top) > window.innerHeight * 2;
  const block = height > window.innerHeight / 2 ? 'start' : 'center';
  const move = (behavior) => node.scrollIntoView({ behavior, block });
  if (far) jumpInTranscript(() => move('auto'));
  else move(getPreferredScrollBehavior());
}

/**
 * Moves the transcript's own box, never the page, so that `node` is a third down. Does nothing when all of it is in
 * sight. `mayMove` gets the distance and can refuse. A long way is a jump, so that it is not travelled past the eyes.
 */
function scrollTranscriptTo(box, node, mayMove) {
  if (!box.clientHeight || box.scrollHeight <= box.clientHeight) return;
  const frame = box.getBoundingClientRect();
  const place = node.getBoundingClientRect();
  if (place.top >= frame.top && place.bottom <= frame.bottom) return;
  const distance = place.top - frame.top - box.clientHeight / 3;
  if (!mayMove(distance, frame)) return;
  if (Math.abs(distance) <= box.clientHeight * 2) {
    transcriptJump += 1;
    box.scrollTo({ top: box.scrollTop + distance, behavior: getPreferredScrollBehavior() });
    return;
  }
  jumpInTranscript(() => {
    const off = node.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
    const top = Math.min(Math.max(box.scrollTop + off, 0), box.scrollHeight - box.clientHeight);
    if (Math.abs(top - box.scrollTop) > 1) box.scrollTo({ top, behavior: 'auto' });
  });
}

function hasSelectionIn(box) {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && (box.contains(selection.anchorNode) || box.contains(selection.focusNode)));
}

/** Where the selected text begins and ends. The page keeps one selection and changes it, so its parts are compared. */
function describeSelection() {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = window.getSelection();
  return [anchorNode, anchorOffset, focusNode, focusOffset];
}

/**
 * The person is busy in the transcript: text is selected, a name is edited, or the keyboard is on something that would
 * leave. `overruled` is a selection that no longer counts.
 */
function holdsTranscriptStill(box, distance, frame, overruled) {
  if (hasSelectionIn(box) && !(overruled && describeSelection().every((part, index) => part === overruled[index]))) return true;
  const focused = document.activeElement;
  if (!focused) return false;
  if (document.getElementById('history-speaker-rows').contains(focused)) return true;
  // Only the keyboard: a time that was clicked keeps the focus too, and playing on from it must not hold the page.
  if (focused === box || !box.contains(focused) || !focused.matches(':focus-visible')) return false;
  const { top, bottom } = focused.getBoundingClientRect();
  return top - distance < frame.top || bottom - distance > frame.bottom;
}

/**
 * `window.__transcriptFollow` is told what happens to the recording: `progress` with every frame, `moved` when the
 * person seeks, `played`, `ended`, and `reset` with another file. A voice sample plays through the same element and
 * is none of these. `draw` and `drop` say which segments are on the page.
 */
function setupTranscriptFollow(audio, controls, playButton, timeLabel) {
  const { buildTimeline, segmentAt, stepFrom } = window.transcriptFollowHelpers;
  const box = document.getElementById('meeting-transcript');
  const NOTHING = buildTimeline([]);

  let timeline = NOTHING;
  let current = -1;
  let chosen = -1; // The segment that was stepped to, among those that start together.
  let seconds = null; // The recording's own position. A sample does not move it.
  let following = false;
  let offered = false; // The person scrolled away from the followed segment.
  let held = false; // The last scroll was not made, because the person is busy in the transcript.
  let overruled = null; // The text that was selected when the person chose to follow again. It stays selected.
  let away = false; // Hardly anything of the spoken segment is in sight.
  let due = ''; // Bring the segment into sight although it stays the same: after 'play', or 'asked' for by the person.

  const previous = buildSegmentStepButton('previous-segment', 'Previous segment', 'M18 6v12l-9-6zM6 6v12');
  const next = buildSegmentStepButton('next-segment', 'Next segment', 'M6 6v12l9-6zM18 6v12');
  controls.insertBefore(previous, playButton);
  controls.insertBefore(next, timeLabel);
  // In the line of the player. In a narrow pane only its arrow shows; the name stays.
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-small follow-playback-btn';
  button.textContent = 'Follow playback';
  button.title = 'Follow playback';
  controls.parentElement?.insertBefore(button, controls.nextElementSibling);

  const narrow = window.matchMedia('(max-width: 900px)');
  const showControls = () => {
    button.hidden = current === -1 || !(narrow.matches ? away : offered || (held && away));
    for (const step of [previous, next]) step.disabled = !timeline.segments.length || !audio.src || Boolean(audio.error);
    previous.setAttribute('aria-disabled', String(current === -1));
    next.setAttribute('aria-disabled', String(current === timeline.segments.length - 1));
  };

  narrow.addEventListener('change', showControls);

  const sight = new IntersectionObserver((entries) => {
    const { intersectionRatio, intersectionRect } = entries.at(-1);
    away = intersectionRatio < 0.3 && intersectionRect.height < 60;
    showControls();
  }, { threshold: [0, 0.3] });

  /** Changes only the segments between the old place and the new one. */
  const mark = (index) => {
    const { segments } = timeline;
    const [before, after] = [Math.max(current, 0), Math.max(index, 0)];
    segments[current]?.node.removeAttribute('aria-current');
    for (let at = Math.min(before, after); at < Math.max(before, after); at += 1) segments[at].node.classList.toggle('is-played', at < after);
    segments[index]?.node.setAttribute('aria-current', 'true');
    sight.disconnect();
    if (segments[index]) sight.observe(segments[index].node);
    if (current === -1) away = false; // Between two segments the button stays as it is until the new one is seen or not.
    current = index;
    showControls();
  };

  const place = (position, { scroll = true } = {}) => {
    seconds = position;
    const index = segmentAt(timeline.starts, position, chosen);
    if (index !== chosen) chosen = -1;
    if (index === current && !due) return;
    const asked = due === 'asked';
    due = '';
    held = false;
    // Measured before the marks change, so that no style has to be worked out twice.
    if (scroll && following && index !== -1) {
      scrollTranscriptTo(box, timeline.segments[index].node, (distance, frame) => {
        held = !asked && holdsTranscriptStill(box, distance, frame, overruled);
        return !held;
      });
    }
    if (index !== current) mark(index);
    else showControls();
  };

  const follow = (why) => {
    following = true;
    offered = false;
    due = why;
    showControls();
  };
  const leave = () => {
    transcriptJump += 1;
    if (!following || box.scrollHeight <= box.clientHeight) return;
    following = false;
    overruled = null;
    offered = true;
    showControls();
  };
  const reset = () => {
    following = false;
    overruled = null;
    offered = false;
    held = false;
    due = '';
    chosen = -1;
    seconds = null;
    mark(-1);
  };
  const step = (direction) => {
    const index = stepFrom(timeline.starts, current, seconds, direction);
    if (index === -1) return;
    chosen = index;
    follow('asked');
    seekMeetingAudio(timeline.starts[index]);
  };

  for (const type of ['error', 'loadedmetadata']) audio.addEventListener(type, showControls);
  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  button.addEventListener('click', () => {
    if (activeHistoryDetailTab !== 'transcript') activateHistoryDetailTab('transcript');
    const hadFocus = document.activeElement === button;
    if (narrow.matches) {
      centreTranscriptSegment(timeline.segments[current].node);
    } else {
      // Selected text would hold the page again with the next segment. The other two holds end with the click itself.
      overruled = hasSelectionIn(box) ? describeSelection() : null;
      follow('asked');
      place(seconds);
    }
    if (hadFocus) document.getElementById('history-transcript-tab-btn').focus({ preventScroll: true });
  });

  // Only what a person does counts as scrolling away. The scrolling of this script sets off "scroll" events too, but no
  // wheel, touch or key, and no scroll while the mouse is held on the box, which is how a scrollbar is dragged.
  let pressed = false;
  box.addEventListener('wheel', (event) => { if (event.deltaY && !event.ctrlKey) leave(); }, { passive: true });
  box.addEventListener('touchmove', leave, { passive: true });
  box.addEventListener('mousedown', (event) => {
    pressed = event.target === box;
    if (event.button === 1) leave();
  });
  box.addEventListener('scroll', () => { if (pressed) leave(); }, { passive: true });
  window.addEventListener('mouseup', () => { pressed = false; });
  // The release of a scrollbar is not reported.
  window.addEventListener('mousemove', (event) => { if (!event.buttons) pressed = false; });

  document.addEventListener('keydown', (event) => {
    const inTranscript = box.contains(event.target) || event.target === document.body;
    if (inTranscript && FOLLOW_SCROLL_KEYS.has(event.key) && !event.altKey && !event.defaultPrevented
      && !(event.key === ' ' && event.target.tagName === 'BUTTON')) leave();

    const direction = { 'previous-segment': -1, 'next-segment': 1 }[resolveKeyboardShortcutAction(event, { platform: getRendererPlatform() })];
    if (!direction || next.disabled || currentMeetingId === null || !isRecordingViewShown()) return;
    if (shouldSuppressKeyboardShortcut(event, { isDialogOpen: isKeyboardShortcutDialogOpen() })) return;
    event.preventDefault();
    step(direction);
  });

  showControls();
  window.__transcriptFollow = {
    button,
    /** Runs with every frame while something plays. Within one segment it only looks up the time. */
    progress() {
      const playback = window.__getRecordingPlayback();
      if (playback.playing) place(playback.seconds);
    },
    played() { if (window.__getRecordingPlayback().playing) follow('play'); },
    moved: (position) => place(position),
    ended: reset,
    reset,
    leave,
    drop() {
      timeline = NOTHING;
      current = -1;
      chosen = -1;
      showControls();
    },
    /** `segments` are `{ startSec, node }` in the order of the page. The marks of the same recording come back. */
    draw(segments) {
      timeline = buildTimeline(segments);
      current = -1;
      if (seconds !== null) place(seconds, { scroll: false });
      showControls();
    },
  };
}
