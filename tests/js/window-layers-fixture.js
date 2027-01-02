'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 800, useContentSize: true, webPreferences: { contextIsolation: false, preload: path.join(__dirname, 'import-renderer-preload.js') } });
  const result = {};
  const wait = (ms = 30) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const key = async (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await wait();
  };
  const pressAt = async ({ x, y }) => {
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
    await wait(60);
  };
  const press = async (selector) => pressAt(await js(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`));
  const state = () => js('pageState()');
  const tabStops = async (count, modifiers) => {
    const stops = [];
    for (let i = 0; i < count; i += 1) { await key('Tab', modifiers); stops.push((await state()).focus); }
    return stops;
  };
  try {
    await win.loadFile(path.join(__dirname, '../../src/renderer/index.html'));
    await js(`
      document.getElementById('loading-screen')?.remove();
      window.electronAPI.getSystemInfo = async () => ({});
      document.getElementById('onboarding-wizard-modal').classList.add('hidden');
      window.regions = [...document.querySelectorAll('#app-toast .app-toast-text')];
      window.pageState = () => {
        const open = (id) => !document.getElementById(id).classList.contains('hidden');
        const at = document.activeElement;
        const name = (el) => el.id || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 30);
        return {
          focus: at === document.body ? 'body' : name(at),
          focusIn: ['import-audio-modal', 'onboarding-wizard-modal', 'app-toast', 'downloads-indicator-popover'].find((id) => document.getElementById(id).contains(at))
            || (at.closest('.question-dialog') ? 'question' : 'page'),
          importOpen: open('import-audio-modal'), wizardOpen: open('onboarding-wizard-modal'),
          questionOpen: Boolean(document.querySelector('.question-dialog')),
          list: !document.getElementById('downloads-indicator-popover').hidden,
          message: getOpenErrorText(),
        };
      };
      window.showError = () => showAppToast('The model could not be downloaded.', 'error', undefined, { details: 'raw text' });
      upsertGlobalDownloadEntry({ id: 'x', label: 'Example model', status: 'downloading', percent: 40 });
      0`);
    await wait(200);

    // No window: the list stands by its button, and Tab goes through it as if it stood there.
    const place = () => js(`(() => { const list = document.getElementById('downloads-indicator-popover').getBoundingClientRect();
      const button = document.getElementById('downloads-indicator-trigger').getBoundingClientRect();
      return { rightOfList: list.right, rightOfButton: button.right, gap: list.top - button.bottom, width: innerWidth }; })()`);
    await js(`document.getElementById('downloads-indicator-trigger').focus()`);
    await key('Tab');
    const afterButton = (await state()).focus;
    await js(`document.getElementById('downloads-indicator-trigger').focus(); openDownloadsPopover()`);
    result.wide = await place();
    win.setContentSize(800, 700);
    await wait(150);
    result.resized = await place();
    await js(`document.getElementById('downloads-indicator-trigger').focus()`);
    const intoList = await tabStops(1);
    const backOut = await tabStops(1, ['shift']);
    const through = await tabStops(4);
    result.keyboardWithoutWindow = { afterButton, intoList, backOut, through };
    await js(`closeDownloadsPopover()`);
    win.setContentSize(1100, 800);
    await wait(150);

    // Import, with a message and the list over it.
    await js(`triggerAudioImportFromUi(document.getElementById('import-audio-button'))`);
    await wait(200);
    await js(`showError(); openDownloadsPopover(); document.getElementById('import-audio-title').focus()`);
    await wait(250);
    result.hit = await js(`[...document.querySelectorAll('#app-toast .app-toast-dismiss, #downloads-popover-close')].map((el) => {
      const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })`);
    result.importStops = await tabStops(14);
    const accessibility = async () => {
      const { nodes } = await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
      const shown = nodes.filter((node) => !node.ignored);
      return {
        alert: shown.some((node) => node.role?.value === 'alert'),
        behind: shown.some((node) => node.name?.value === 'Start recording'),
      };
    };
    win.webContents.debugger.attach();
    await wait(100);
    result.accessibility = await accessibility();
    win.webContents.debugger.detach();

    await js(`document.getElementById('import-audio-cancel').focus()`);
    await key('Escape');
    result.escapeWithList = await state();
    await js(`document.querySelector('#app-toast .app-toast-dismiss').focus()`);
    await key('Escape');
    result.escapeInMessage = await state();
    await js(`showError(); document.getElementById('import-audio-cancel').focus()`);
    await key('Escape');
    result.escapeInWindow = await state();

    // Presses with the mouse.
    await js(`triggerAudioImportFromUi(document.getElementById('import-audio-button'))`);
    await wait(200);
    await js(`showError(); openDownloadsPopover()`);
    await wait(250);
    await press('#downloads-popover-close');
    result.closedList = await state();
    await press('#app-toast .app-toast-dismiss');
    result.dismissed = await state();

    // A question over the window.
    await js(`showError(); document.getElementById('import-audio-title').focus();
      window.answer = showQuestionDialog({ title: 'Replace?', message: 'Text', actions: [{ id: 'keep', label: 'Keep' }, { id: 'go', label: 'Replace' }], cancelId: 'keep' }); 0`);
    result.questionStops = await tabStops(8);
    await js(`document.querySelector('.question-dialog button').focus()`);
    await key('Escape');
    result.afterQuestion = await state();
    result.windowUsable = await js(`!document.getElementById('import-audio-modal').inert && document.querySelector('.app-pane').closest('body > *').inert`);
    await js(`document.getElementById('import-audio-cancel').click()`);
    result.unlocked = await js(`[...document.body.children].every((el) => !el.inert)`);

    // The question about an interrupted recording comes by itself, and waits until nothing holds the page.
    await js(`triggerAudioImportFromUi(document.getElementById('import-audio-button'))`);
    await wait(200);
    result.settingsLink = await js(`document.querySelector('.downloads-item-link-btn').getClientRects().length + ' ' + getComputedStyle(document.querySelector('.downloads-item-link-btn')).display`);
    const recoveryShown = () => js(`!document.getElementById('recording-recovery-modal').classList.contains('hidden')`);
    await js(`applyRecoveryState({ status: 'available', promptEligible: true, failed: [],
      candidates: [{ captureName: 'recording_2026-05-04T09-59-58.capture', startedAtIso: '2026-05-04T09:59:58.000Z', approxBytes: 900 }], totals: { count: 1, approxBytes: 900 } })`);
    result.recoveryOverImport = await recoveryShown();
    await js(`document.getElementById('import-audio-cancel').click()`);
    await wait(100);
    result.recoveryAfterImport = await recoveryShown();
    await js(`closeRecoveryPrompt(); applyRecoveryState({ status: 'idle', candidates: [], failed: [] }); 0`);

    // Windows that open over one another, in any order: the newest can be used, then the one that is left.
    const usable = () => js(`(() => { const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.modal-overlay');
      return { top: top?.id || (top ? 'question' : 'page'), pageLocked: document.querySelector('.app-pane').closest('body > *').inert,
        free: [...document.querySelectorAll('.modal-overlay:not(.hidden)')].filter((el) => !el.inert).map((el) => el.id || 'question') }; })()`);
    const RECOVERY = `{ status: 'available', promptEligible: true, failed: [], candidates: [{ captureName: 'recording_2026-05-04T09-59-58.capture', startedAtIso: '2026-05-04T09:59:58.000Z', approxBytes: 900 }], totals: { count: 1, approxBytes: 900 } }`;
    const openImport = async () => { await js(`triggerAudioImportFromUi(document.getElementById('import-audio-button'))`); await wait(200); };
    const orders = result.orders = {};
    await js(`window.setUpAnswer = promptParakeetBeforeRecording({ status: 'setup-required' }); 0`);
    await openImport();
    orders.importOverSetUpQuestion = [await usable()];
    await js(`document.getElementById('import-audio-cancel').focus()`);
    await key('Escape');
    orders.importOverSetUpQuestion.push(await usable());
    orders.focusStays = await js(`document.getElementById('parakeet-pre-record-modal').contains(document.activeElement)`);
    await js(`openOnboardingWizard({ mode: 'rerun' }); 0`);
    await wait(200);
    orders.setUpOverSetUpQuestion = [await usable()];
    await key('Escape');
    orders.setUpOverSetUpQuestion.push(await usable());
    await js(`document.getElementById('parakeet-pre-record-cancel-btn').click()`);
    orders.setUpOverSetUpQuestion.push(await usable());
    // The lower one closes first.
    await openImport();
    await js(`showQuestionDialog({ title: 'Gone?', message: 'Text', actions: [{ id: 'later', label: 'Later' }], cancelId: 'later' }); 0`);
    await js(`document.getElementById('import-audio-cancel').click()`);
    orders.lowerFirst = [await usable()];
    await js(`document.querySelector('.question-dialog button').click()`);
    orders.lowerFirst.push(await usable());
    // The question of a recovery is open first.
    await js(`applyRecoveryState(${RECOVERY})`);
    orders.importOverRecovery = [await usable()];
    await openImport();
    orders.importOverRecovery.push(await usable());
    await js(`document.getElementById('import-audio-cancel').click()`);
    orders.importOverRecovery.push(await usable());
    await js(`closeRecoveryPrompt(); applyRecoveryState({ status: 'idle', candidates: [], failed: [] })`);
    orders.importOverRecovery.push(await usable());

    // Retranscribe, with the message, the list and a question over it.
    await js(`document.getElementById('downloads-indicator-trigger').focus();
      openRetranscribeWindow({ id: '7', title: 'Lantern workshop', duration: '18:42', transcriptionStatus: 'completed', language: 'en' }); 0`);
    await wait(200);
    orders.retranscribe = [await usable()];
    // The models by the arrow keys alone, and what a screen reader calls the parts.
    await key('Tab');
    const chosenModel = () => js(`document.querySelector('#retranscribe-window input:checked').value + ' ' + (document.activeElement.type || document.activeElement.id)`);
    result.retranscribeKeys = [await chosenModel()];
    await key('Down');
    result.retranscribeKeys.push(await chosenModel());
    win.webContents.debugger.attach();
    await wait(100);
    const { nodes } = await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
    win.webContents.debugger.detach();
    result.retranscribeNames = nodes.filter((node) => !node.ignored && ['dialog', 'combobox', 'radiogroup', 'radio'].includes(node.role?.value))
      .map((node) => `${node.role.value}: ${node.name?.value} | ${node.description?.value || ''}`);
    await js(`showError(); openDownloadsPopover(); document.getElementById('retranscribe-language').focus()`);
    result.retranscribeStops = await tabStops(14);
    await js(`document.getElementById('retranscribe-close').focus()`);
    await key('Escape');
    await js(`showQuestionDialog({ title: 'Replace?', message: 'Text', actions: [{ id: 'keep', label: 'Keep' }], cancelId: 'keep' }); 0`);
    orders.retranscribe.push(await usable());
    await key('Escape');
    orders.retranscribe.push(await usable());
    result.retranscribeFocus = [await js('document.activeElement.id')];
    await key('Escape');
    orders.retranscribe.push(await usable());
    result.retranscribeFocus.push(await js('document.activeElement.id'));

    // A long message leaves the button that goes on free.
    await js(`openOnboardingWizard({ mode: 'rerun' }); showAppToast('${'The model could not be downloaded, because the connection ended. '.repeat(3)}', 'error', undefined, { details: 'raw' }); 0`);
    result.nextIsFree = [];
    for (const [width, height] of [[1100, 800], [900, 640], [560, 640]]) {
      win.setContentSize(width, height);
      await wait(300);
      result.nextIsFree.push(await js(`(() => { const next = document.getElementById('onboarding-wizard-next-btn').getBoundingClientRect(); const message = document.getElementById('app-toast').getBoundingClientRect();
        return message.height > 0 && (message.right <= next.left || message.left >= next.right || message.bottom <= next.top || message.top >= next.bottom); })()`));
    }
    win.setContentSize(1100, 800);
    await wait(150);
    await js(`closeOnboardingWizard(); document.querySelector('#app-toast .app-toast-dismiss')?.click(); showError(); 0`);

    // Setup closes by a press beside it. Such a press on an open list closes the list alone.
    await js(`openOnboardingWizard({ mode: 'rerun' }); openDownloadsPopover(); 0`);
    await wait(300);
    await pressAt({ x: 8, y: 400 });
    result.pressBeside = await state();
    result.wizardStops = await tabStops(6, ['shift']);
    await pressAt({ x: 8, y: 400 });
    // A slow computer handles the press later than after the fixed wait.
    for (let i = 0; i < 60 && (await state()).wizardOpen; i += 1) await wait(50);
    result.pressBesideAgain = await state();

    // The release of the press on the open list never comes, as outside the window: the next press counts all the same.
    await js(`openOnboardingWizard({ mode: 'rerun' }); openDownloadsPopover(); 0`);
    await wait(300);
    await js(`document.getElementById('onboarding-wizard-modal').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })); 0`);
    const afterLostRelease = await state();
    await pressAt({ x: 8, y: 400 });
    for (let i = 0; i < 60 && (await state()).wizardOpen; i += 1) await wait(50);
    result.lostRelease = [afterLostRelease.list, afterLostRelease.wizardOpen, (await state()).wizardOpen];
    result.sameRegions = await js(`[...document.querySelectorAll('#app-toast .app-toast-text')].every((el, i) => el === window.regions[i] && el.hasAttribute('role')) && window.regions.length === 2`);
  } catch (error) { result.error = error.stack || String(error); }
  process.stdout.write('WINDOW_LAYERS_RESULT ' + JSON.stringify(result) + '\n');
  app.exit(result.error ? 1 : 0);
});
