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
    await pause(60);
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

module.exports = {
  retryNamesItsEngine,
};
Object.defineProperty(module.exports, 'tools', { value: tools, enumerable: false });
