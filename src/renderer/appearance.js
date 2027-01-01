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
    console.warn('The appearance could not be saved:', error);
    paintAppearance(await window.electronAPI.getAppearance());
  }
}

async function setupAppearance() {
  document.querySelectorAll('#appearance-settings [data-appearance]').forEach((button) => {
    button.addEventListener('click', () => { void chooseAppearance(button.dataset.appearance); });
  });
  // The visualizer draws on a canvas, which does not follow the style sheets.
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => audioVisualizer?.readColors());
  const appearance = await window.electronAPI?.getAppearance?.();
  if (appearance) paintAppearance(appearance);
}
