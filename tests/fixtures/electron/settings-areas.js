'use strict';

/** Every way into Settings, in the real page. Started by tests/js/settings-areas-renderer.test.js. */

const { app } = require('electron');
const { DOWNLOAD, MODELS, PARAKEET_DOWNLOAD, openSettingsPage } = require('./settings-page');

const GENERAL = 'general-settings';
const TRANSCRIPTION = 'transcription-settings';
const ADDONS = 'ai-addons-settings';
const headingOf = (id) => `#${id} h3`;
const SUMMARY_HEADING = '#summary-addon-card h4';
const SPEAKER_HEADING = '#diarization-addon-card h4';
const REPAIR_MODEL = '#summary-model-attention .btn-primary';
const ENGLISH_LINE = '[data-focus-key="line:en"]';
const press = (selector) => `document.querySelector('${selector}').click();`;
/** "View in Settings" of an entry in the downloads list. */
const fromDownloads = (id) => `document.getElementById('downloads-indicator-trigger').click();
  document.querySelector('.downloads-item[data-download-id="${id}"] [data-download-action="settings"]').click();`;
const entry = (fields) => `upsertGlobalDownloadEntry(${JSON.stringify({ label: 'A download', status: 'active', ...fields })});`;
const openRecording = "activateTab('history'); await openMeetingAtTimestamp('meeting-1', null, 'transcript');";

/** `press` runs in the page. `focus` has the focus afterwards. `options` and `push` are what main says before. */
const ROUTES = [
  { name: 'Chat, Set up', press: `activateTab('chat'); ${press('#chat-open-ai-settings-btn')}`, area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'Chat, Manage models', press: `activateTab('chat'); ${press('#chat-manage-models')}`, area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'Chat, a model that needs repair', options: { repair: ['summary'] }, press: press('#chat-open-ai-settings-btn'), area: ADDONS, focus: REPAIR_MODEL },
  { name: 'Record, the banner of Summaries & Chat', options: { summary: false }, press: press('#ai-addon-cta'), area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'Library, an empty summary', press: `${openRecording} document.getElementById('meeting-summary').classList.add('is-empty'); document.getElementById('meeting-summary').replaceChildren(); offerSummarySetupInSettings('meeting-1', 'Set up a model first.'); ${press('#meeting-summary .summary-setup-notice button')}`, area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'the summary window, Manage models', press: `${openRecording} ${press('#generate-summary-btn')} while (document.getElementById('summary-language-modal').classList.contains('hidden')) await new Promise((resolve) => setTimeout(resolve, 10)); ${press('#summary-manage-models')}`, area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'Library, speakers', options: { speakers: 'notConfigured' }, press: `${openRecording} openSettingsAtDiarizationAddon();`, area: ADDONS, focus: '#setup-diarization-btn', coldFocus: '#setup-diarization-btn' },
  { name: 'speakers that are ready', press: 'openSettingsAtDiarizationAddon();', area: ADDONS, focus: SPEAKER_HEADING },
  { name: 'Record, the banner of transcription', press: press('#parakeet-setup-banner-btn'), area: TRANSCRIPTION, focus: headingOf(TRANSCRIPTION) },
  { name: 'Record, a banner that names an engine', press: `document.getElementById('parakeet-setup-banner').dataset.engine = 'parakeet'; document.getElementById('parakeet-setup-banner').dataset.offers = 'false'; ${press('#parakeet-setup-banner-btn')}`, area: TRANSCRIPTION, focus: ENGLISH_LINE },
  { name: 'Record, a banner about a repair', options: { repair: ['parakeet'] }, press: `Object.assign(document.getElementById('parakeet-setup-banner').dataset, { engine: 'parakeet', focusRepair: 'true', offers: 'false' }); ${press('#parakeet-setup-banner-btn')}`, area: TRANSCRIPTION, focus: '#languages-lines [data-action="repair"]' },
  { name: 'a question before a recording, another engine', press: "openSettingsAtTranscription({ focusRepair: true, engine: 'qwen3-asr' });", area: TRANSCRIPTION, focus: '#languages-all-list [data-action="repair"]' },
  { name: 'a model under All models', press: "openSettingsAtTranscription({ engine: 'tinyasr' });", area: TRANSCRIPTION, focus: '#languages-all-list .language-card' },
  { name: 'Downloads, a model of Summaries & Chat', push: ['ai-addon-progress', { ...DOWNLOAD, modelId: MODELS.loading }], press: fromDownloads('summary'), area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'Downloads, Speaker Identification', options: { speakers: 'downloading' }, push: ['ai-addon-progress', { ...DOWNLOAD, feature: 'diarization' }], press: fromDownloads('diarization'), area: ADDONS, focus: SPEAKER_HEADING },
  { name: 'Downloads, Parakeet', push: ['transcription-engine-setup-progress', PARAKEET_DOWNLOAD], press: fromDownloads('parakeet'), area: TRANSCRIPTION, focus: ENGLISH_LINE },
  { name: 'Downloads, Qwen3-ASR', press: entry({ id: 'qwen3-asr:qwen3-asr-0.6b', source: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', settingsTarget: 'transcription' }) + fromDownloads('qwen3-asr:qwen3-asr-0.6b'), area: TRANSCRIPTION, focus: '#languages-all-list .language-card[data-model-id="qwen3-asr-0.6b"]' },
  { name: 'Downloads, the CUDA upgrade', press: entry({ id: 'cuda-migration', source: 'cuda-migration', settingsTarget: 'ai-addons' }) + fromDownloads('cuda-migration'), area: ADDONS, focus: headingOf(ADDONS) },
  { name: 'the CUDA card, Open GPU Acceleration', press: `activateTab('settings'); await initSettingsTab.promise; showSettingsArea(document.getElementById('${ADDONS}')); ${press('#cuda-migration-gpu-link-btn')}`, area: 'gpu-settings', focus: headingOf('gpu-settings'), isWarmOnly: true },
  { name: 'the first set-up, the CUDA step', press: press('#onboarding-cuda-open-settings-btn'), area: ADDONS, focus: headingOf(ADDONS) },
  { name: 'a message of the system about a summary model', push: ['work-notice-opened', { kind: 'download', id: 'summary' }], press: '', area: ADDONS, focus: SUMMARY_HEADING },
  { name: 'a message of the system about speakers', push: ['work-notice-opened', { kind: 'download', id: 'diarization' }], press: '', area: ADDONS, focus: SPEAKER_HEADING },
  { name: 'a message of the system about a transcription model', push: ['work-notice-opened', { kind: 'download', id: 'tinyasr:tinyasr-fa' }], press: '', area: TRANSCRIPTION, focus: headingOf(TRANSCRIPTION) },
  { name: 'Recently Deleted, Back to Settings', press: `activateTab('settings'); await refreshStorageUsage(); ${press('.recently-deleted-storage-link')} ${press('.rail-btn[data-tab="settings"]')} ${press('.settings-subnav a[href="#about-settings"]')} activateTab('history'); leaveRecentlyDeleted();`, area: 'storage-data-settings', focus: '.recently-deleted-storage-link' },
  ...['general', 'transcription', 'recording-export', 'gpu', 'ai-addons', 'storage-data', 'keyboard-shortcuts', 'updates', 'about'].map((name) => ({
    name: `the link ${name}`, press: `activateTab('settings'); ${press(`.settings-subnav a[href="#${name}-settings"]`)}`, area: `${name}-settings`, focus: headingOf(`${name}-settings`), isLink: true,
  })),
];

const READ_LANDING = `
  const active = document.activeElement;
  const box = active.getBoundingClientRect();
  const view = document.querySelector('.settings-content').getBoundingClientRect();
  const style = getComputedStyle(active);
  const folds = [];
  for (let fold = active.closest('details'); fold; fold = fold.parentElement.closest('details')) folds.push(fold.open);
  return {
    isSettings: document.getElementById('settings-tab').classList.contains('active'),
    areas: [...document.querySelectorAll('.settings-area')].filter((area) => area.getClientRects().length).map((area) => area.id),
    current: [...document.querySelectorAll('.settings-subnav a[aria-current]')].map((link) => link.hash.slice(1)),
    isFocused: active.matches(FOCUS),
    focused: active.id || active.textContent.trim().slice(0, 60),
    isInSight: box.height > 0 && box.top >= view.top - 1 && box.bottom <= view.bottom + 1,
    outline: style.outlineStyle === 'solid' ? parseFloat(style.outlineWidth) : 0,
    isUnfolded: folds.every(Boolean),
  };`;

const readLanding = (page, route) => page.run(READ_LANDING.replace('FOCUS', JSON.stringify(route.focus)));

async function followRoute(page, route, { isCold }) {
  await page.start({ ...route.options, hold: isCold });
  if (!isCold) {
    await page.run("activateTab('settings'); await initSettingsTab.promise; activateTab('record');");
  }
  if (route.push) await page.push(...route.push);
  await page.run(route.press);
  await page.frame();
  const first = isCold ? await readLanding(page, { focus: '*' }) : null;
  if (isCold) await page.release();
  const landing = await readLanding(page, route);
  // The next stop of the Tab key is in the same area, or after it.
  await page.key('Tab');
  landing.nextStop = await page.run("const area = document.activeElement.closest('.settings-area'); return area ? area.id : 'outside';");
  return { first, landing };
}

/** One of several runs beside each other takes its share of the table. */
async function checkRoutes(page, share, shares) {
  const found = {};
  for (const route of ROUTES.filter((_, index) => index % shares === share)) {
    const { name, area, isLink = false, isWarmOnly = false } = route;
    found[name] = { area, isLink };
    for (const way of isWarmOnly ? ['warm'] : ['warm', 'cold']) {
      try { found[name][way] = await followRoute(page, route, { isCold: way === 'cold' }); } catch (error) { found[name][way] = { error: error.message }; }
    }
  }
  return found;
}

const SHOWN = "[...document.querySelectorAll('.settings-area')].filter((area) => area.getClientRects().length).map((area) => area.id).join()";

async function checkSession(page) {
  const found = {};
  await page.start();
  await page.run(press('.rail-btn[data-tab="settings"]'));
  found.atStart = await page.run(`return ${SHOWN}`);
  await page.run(press('.settings-subnav a[href="#updates-settings"]'));
  await page.run(press('.rail-btn[data-tab="record"]'));
  await page.run("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '4', code: 'Digit4', ctrlKey: true, shiftKey: true, bubbles: true }));");
  found.again = await page.run(`return [${SHOWN}, document.activeElement.textContent.trim()]`);
  // Every stop of the Tab key from the first link on, until the focus leaves Settings.
  await page.run("document.querySelector('.settings-subnav a').focus();");
  found.stops = [];
  for (let index = 0; index < 60; index += 1) {
    const stop = await page.run("const at = document.activeElement; return at.closest('.settings-subnav') ? 'link' : at.closest('.settings-area')?.id || (at.closest('#settings-tab') ? 'settings' : '');");
    if (!stop) break;
    found.stops.push(stop);
    await page.key('Tab');
  }
  await page.run("document.querySelector('.settings-subnav a[href=\"#about-settings\"]').focus();");
  await page.key('Enter');
  found.byEnter = await page.run(`return [${SHOWN}, document.activeElement.textContent.trim()]`);
  found.single = await page.run("return ['appearance-settings', 'notification-settings', 'start-up-settings', 'settings-rerun-onboarding-btn', 'work-notices-toggle'].map((id) => [document.querySelectorAll('#' + id).length, document.getElementById(id).closest('.settings-area').id].join(' '));");
  found.links = await page.run("return [...document.querySelectorAll('.settings-subnav a')].map((link) => link.textContent);");
  found.scrolledAway = await (async () => {
    await page.start({ hold: true, repair: ['summary'] });
    await page.resize(1280, 420);
    await page.run('openSettingsAtSummaryAddon();');
    await page.run("const content = document.querySelector('.settings-content'); content.dispatchEvent(new WheelEvent('wheel')); content.scrollTop = 0;");
    await page.release();
    return page.run("return [document.querySelector('.settings-content').scrollTop, document.activeElement.textContent.trim()];");
  })();
  return found;
}

const SIGNS = "Object.fromEntries([...document.querySelectorAll('.settings-subnav a')].filter((link) => link.dataset.signs && link.dataset.signs !== '|').map((link) => [link.hash.slice(1), { shown: link.querySelector('.settings-link-signs').textContent, warns: Boolean(link.querySelector('.settings-link-signs svg')), spoken: link.textContent.replace(link.querySelector('.settings-link-signs').textContent, '') }]))";

async function checkSigns(page) {
  const found = {};
  await page.start({ repair: ['summary', 'parakeet'] });
  await page.run("activateTab('settings'); await initSettingsTab.promise;");
  found.repair = await page.run(`return ${SIGNS}`);
  await page.push('ai-addon-progress', { ...DOWNLOAD, modelId: MODELS.loading });
  found.both = await page.run(`return ${SIGNS}`);
  found.areaMeanwhile = await page.run(`return ${SHOWN}`);
  await page.push('ai-addon-progress', { ...DOWNLOAD, modelId: MODELS.loading, percent: 43, downloadedBytes: 3_440_000_000 });
  found.hiddenProgress = await page.run("return document.querySelector('#summary-model-attention .progress-bar').style.width;");
  found.attention = await page.run("return [...document.querySelectorAll('#summary-addon-card .summary-library-model')].slice(0, 2).map((card) => card.dataset.modelId);");
  found.cards = await page.run("const ids = [...document.querySelectorAll('#summary-addon-card .summary-library-model')].map((card) => card.dataset.modelId); return [ids.length, new Set(ids).size];");
  await page.push('update-state-changed', { seq: 2, status: 'downloading', mode: 'in-app', storeChannel: 'direct', allowsSelfUpdate: true, currentVersion: '0.0.0', availableVersion: '0.0.1', progress: { percent: 12 }, autoDownload: false });
  found.updates = (await page.run(`return ${SIGNS}`))['updates-settings'];
  return found;
}

const READ_LAYOUT = `
  const box = (selector) => { const { left, top, right, bottom } = document.querySelector(selector).getBoundingClientRect(); return { left, top, right, bottom }; };
  const links = document.querySelector('.settings-subnav');
  const content = document.querySelector('.settings-content');
  const current = links.querySelector('[aria-current]').getBoundingClientRect();
  return {
    links: box('.settings-subnav'), content: box('.settings-content'), linksScroll: links.scrollHeight > links.clientHeight,
    isCurrentInSight: current.top >= links.getBoundingClientRect().top - 1 && current.bottom <= links.getBoundingClientRect().bottom + 1,
    contentScrolls: content.scrollHeight > content.clientHeight && getComputedStyle(content).overflowY === 'auto',
    sideways: [document.documentElement, document.querySelector('.settings-section'), links, content].filter((item) => item.scrollWidth > item.clientWidth + 1).length,
    pageScrolls: document.documentElement.scrollHeight > window.innerHeight,
    height: window.innerHeight,
  };`;

async function checkLayout(page) {
  const found = {};
  await page.start({ repair: ['summary'] });
  await page.run("activateTab('settings'); await initSettingsTab.promise;");
  await page.push('ai-addon-progress', { ...DOWNLOAD, modelId: MODELS.loading });
  await page.run('openSettingsAtSummaryAddon();');
  for (const [name, width, height] of [['wide', 1280, 860], ['edge', 1000, 860], ['belowEdge', 999, 860], ['narrow', 800, 860], ['zoomed', 533, 573]]) {
    await page.resize(width, height);
    found[name] = await page.run(READ_LAYOUT);
  }
  await page.run("document.querySelector('.settings-subnav a[href=\"#about-settings\"]').click();");
  await page.resize(300, 560);
  await page.run("document.querySelector('.settings-subnav a[href=\"#about-settings\"]').click();");
  found.manyRows = await page.run(READ_LAYOUT);
  await page.resize(1280, 860);
  return found;
}

/** The contrast of each shown text in an area with the colour behind it, in the look that is set. */
const READ_CONTRAST = `
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const read = (color) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const light = (c) => [0.2126, 0.7152, 0.0722].reduce((sum, share, i) => { const v = c[i] / 255; return sum + share * (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); }, 0);
  const behind = (element) => element ? over(read(getComputedStyle(element).backgroundColor), behind(element.parentElement)) : read(getComputedStyle(document.body).backgroundColor);
  const low = [];
  let count = 0;
  for (const area of document.querySelectorAll('.settings-area')) {
    showSettingsArea(area);
    const walker = document.createTreeWalker(document.querySelector('.settings-section'), NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement;
      if (!walker.currentNode.data.trim() || !element.getClientRects().length || element.closest(':disabled, .sr-only, option')) continue;
      count += 1;
      const ground = behind(element);
      const text = over(read(getComputedStyle(element).color), ground);
      const [high, dark] = [light(text), light(ground)].sort((a, b) => b - a);
      const ratio = (high + 0.05) / (dark + 0.05);
      if (ratio < 4.5) low.push(area.id + ' "' + walker.currentNode.data.trim().slice(0, 40) + '" ' + ratio.toFixed(2));
    }
  }
  return { count, low: [...new Set(low)] };`;

async function checkContrast(page) {
  const found = {};
  await page.start({ repair: ['summary', 'parakeet'] });
  await page.run("activateTab('settings'); await initSettingsTab.promise; showEngineOnLanguagePage('parakeet');");
  await page.push('ai-addon-progress', { ...DOWNLOAD, modelId: MODELS.loading });
  for (const scheme of ['dark', 'light']) {
    await page.look(scheme);
    found[scheme] = await page.run(READ_CONTRAST);
  }
  await page.look('dark');
  return found;
}

async function main() {
  const page = await openSettingsPage();
  await page.resize(1280, 860);
  await page.look('dark');
  const [part, share, shares] = process.argv.find((arg) => arg.startsWith('--part=')).slice('--part='.length).split(',');
  if (part === 'routes') return checkRoutes(page, Number(share), Number(shares));
  return { session: checkSession, signs: checkSigns, layout: checkLayout, contrast: checkContrast }[part](page);
}

app.whenReady().then(main).catch((error) => ({ error: error.stack || String(error) })).then((result) => {
  process.stdout.write(`\nSETTINGS_AREAS ${JSON.stringify(result)}\n`, () => app.exit(0));
});
