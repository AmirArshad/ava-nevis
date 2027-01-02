// Appearance in Settings: System, Light or Dark. Main keeps the choice and changes the look
// (src/main/appearance.js); the style sheets follow it by themselves.

function paintAppearance(appearance) {
  document.querySelectorAll('#appearance-settings [data-appearance]').forEach((button) => {
    const isChosen = button.dataset.appearance === appearance;
    button.setAttribute('aria-pressed', String(isChosen));
    button.classList.toggle('btn-primary', isChosen);
    button.classList.toggle('btn-secondary', !isChosen);
  });
}

async function chooseAppearance(appearance) {
  try {
    paintAppearance(await window.electronAPI.setAppearance(appearance));
  } catch (error) {
    // Main has changed the look already. It holds until the app closes, so the page says what is missing.
    showAppToast('Appearance could not be saved. It will reset when you restart AvaNevis. Try again.', 'error', undefined, { details: String(error?.message || error) });
    paintAppearance(await window.electronAPI.getAppearance());
  }
}

/** The first section of Settings > General. index.html does not hold it. */
function createAppearanceSection() {
  const section = document.createElement('div');
  section.className = 'settings-group';
  section.id = 'appearance-settings';
  const header = document.createElement('div');
  header.className = 'setting-header';
  const heading = document.createElement('h3');
  heading.id = 'appearance-heading';
  heading.textContent = 'Appearance';
  header.append(heading);
  const choices = document.createElement('div');
  choices.className = 'language-actions';
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-labelledby', heading.id);
  for (const [value, label] of [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-small btn-secondary';
    button.dataset.appearance = value;
    button.textContent = label;
    button.addEventListener('click', () => { void chooseAppearance(value); });
    choices.append(button);
  }
  section.append(header, choices);
  document.getElementById('general-settings').prepend(section);
}

async function setupAppearance() {
  createAppearanceSection();
  paintAppearance('system');
  // The visualizer draws on a canvas, which does not follow the style sheets.
  for (const query of ['(prefers-color-scheme: light)', '(prefers-contrast: more)']) {
    window.matchMedia?.(query).addEventListener?.('change', () => audioVisualizer?.readColors());
  }
  // Started in a contrast theme of Windows, the window keeps a white ground when that theme ends. Only a new ground of the
  // page, set at that moment, paints it again; the same line in a style sheet does not.
  window.matchMedia?.('(forced-colors: active)').addEventListener?.('change', () => {
    document.documentElement.style.background = 'var(--surface-0)';
  });
  const appearance = await window.electronAPI?.getAppearance?.();
  if (appearance) paintAppearance(appearance);
}
