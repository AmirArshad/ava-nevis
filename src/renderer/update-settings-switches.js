// The two switches of the Updates card: whether AvaNevis checks by itself and whether it downloads by
// itself. Every text and state comes from buildUpdateViewModel; what is saved is what main says it is.

/** The row for automatic checks and its status region. index.html holds neither. */
let updateCheckSwitch = null;
let updateSwitchSaving = false;
/** The sentence about the last change of a switch, or null. */
let updateSwitchProblem = null;

/** A row of Settings with a switch. The caller fills in the title, the hint and the name of the switch. */
function createSettingsSwitchRow(name) {
  const make = (tag, className = '') => {
    const element = document.createElement(tag);
    element.className = className;
    return element;
  };

  const row = make('div', 'update-settings-toggle-row');
  const copy = make('div', 'update-settings-toggle-copy');
  const title = make('span', 'update-settings-toggle-title');
  const hint = make('p', 'setting-description update-settings-toggle-desc');
  hint.id = `${name}-hint`;
  copy.append(title, hint);

  const label = make('label', 'transcription-engine-toggle');
  label.setAttribute('for', `${name}-toggle`);
  const toggle = make('input');
  toggle.type = 'checkbox';
  toggle.id = `${name}-toggle`;
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-describedby', hint.id);
  const track = make('span', 'transcription-engine-toggle-track');
  track.setAttribute('aria-hidden', 'true');
  track.append(make('span'));
  label.append(toggle, track);
  row.append(copy, label);
  return { row, title, hint, toggle };
}

function setupUpdateCheckSwitch() {
  const downloadRow = document.getElementById('update-settings-auto-download-row');
  if (updateCheckSwitch || !downloadRow?.parentElement) {
    return;
  }
  const { row, title, hint, toggle } = createSettingsSwitchRow('auto-check-updates');
  row.id = 'update-settings-auto-check-row';

  // In the page before it has anything to say, so that a screen reader hears the change.
  const status = document.createElement('div');
  status.className = 'sr-only';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  toggle.addEventListener('change', (event) => {
    void saveUpdateSwitch(event, 'setAutoCheckUpdates');
  });
  downloadRow.parentElement.insertBefore(row, downloadRow);
  downloadRow.after(status);
  updateCheckSwitch = { row, title, hint, toggle, status };
}

/** @param {object} view The `autoCheck` part of the settings view model. */
function renderUpdateCheckSwitch(view) {
  if (!updateCheckSwitch) {
    return;
  }
  const { row, title, hint, toggle } = updateCheckSwitch;
  row.hidden = !view.visible;
  title.textContent = view.title;
  toggle.setAttribute('aria-label', view.title);
  hint.textContent = view.hint;
  toggle.checked = view.checked;
  toggle.disabled = view.disabled;
}

function clearUpdateSwitchProblem() {
  updateSwitchProblem = null;
}

function announceUpdateSwitch(text) {
  if (updateCheckSwitch) {
    updateCheckSwitch.status.textContent = text;
  }
}

/** Saves what one of the two switches was just set to. `method` is its channel in `window.electronAPI`. */
async function saveUpdateSwitch(event, method) {
  const toggle = event?.target;
  if (!toggle || typeof window.electronAPI?.[method] !== 'function') {
    return;
  }
  // The switch stays enabled so that it keeps the focus; a second change is taken back.
  if (updateSwitchSaving) {
    toggle.checked = !toggle.checked;
    return;
  }
  updateSwitchSaving = true;
  const texts = window.updateNotificationHelpers.UPDATE_SWITCH_TEXTS;
  const downloadWasOn = Boolean(updateUiState?.autoDownload);
  announceUpdateSwitch('');
  if (updateActionProblem) setUpdateActionProblem(null);
  if (updateSwitchProblem) {
    // Emptied so that the same sentence is read again if this save fails too.
    updateSwitchProblem = null;
    const shown = document.getElementById('update-settings-error');
    if (shown) {
      shown.hidden = true;
      shown.textContent = '';
    }
  }

  let problem = null;
  try {
    const result = await window.electronAPI[method](Boolean(toggle.checked));
    if (result?.state) {
      applyIncomingUpdateState(result.state, { isHydration: false });
    }
    if (result?.ok === false) {
      problem = result.code === 'UPDATE_AUTO_CHECK_OFF' ? texts.checksOff : texts.notSaved;
    } else if (downloadWasOn && updateUiState?.autoCheck === false && !updateUiState.autoDownload) {
      announceUpdateSwitch(texts.autoDownloadAlsoOff);
    }
  } catch (error) {
    console.error('Failed to save an update setting:', error);
    problem = window.errorMessageHelpers.describeError(error, { fallback: texts.notSaved }).message;
  } finally {
    updateSwitchSaving = false;
    updateSwitchProblem = problem;
    renderUpdateUi();
  }
}
