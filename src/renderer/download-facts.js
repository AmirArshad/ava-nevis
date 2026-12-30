// The block of download facts beside a button that downloads: total, sources and, on demand, details.
// The words come from download-facts-helpers.js. A refresh that changes nothing touches nothing.

/** The downloads whose details the person opened; a block made again for one starts open. */
const openDownloadDetails = new Set();

function createDownloadFactsElement(tag, className, text = '') {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

async function openThirdPartyNotices() {
  try {
    const result = await window.electronAPI.openLegalNotices();
    if (!result || !result.success) {
      addLog(`Could not open third-party notices: ${result?.error || 'unknown error'}`);
    }
  } catch (error) {
    addLog(`Could not open third-party notices: ${error.message}`);
  }
}

function buildDownloadDetailLines(view, name) {
  const nodes = [];
  for (const part of view.parts) {
    nodes.push(createDownloadFactsElement('p', 'download-facts-part', part.heading));
    for (const line of part.lines) {
      const node = createDownloadFactsElement('p', 'download-facts-line', line.text);
      if (line.code) node.append(createDownloadFactsElement('code', 'download-facts-code', line.code));
      nodes.push(node);
    }
  }
  if (nodes.length && typeof window.electronAPI?.openLegalNotices === 'function') {
    const button = createDownloadFactsElement('button', 'download-facts-notices', view.noticesLabel);
    button.type = 'button';
    button.setAttribute('aria-label', `${view.noticesLabel}, ${name}`);
    button.addEventListener('click', () => {
      void openThirdPartyNotices();
    });
    nodes.push(button);
  }
  return nodes;
}

/** The detail lines of a download, for a place that already has a disclosure of its own. */
function buildDownloadDetailNodes(facts, { name }) {
  if (!facts) return [];
  return buildDownloadDetailLines(window.downloadFactsHelpers.describeDownloadFacts(facts), name);
}

function createDownloadDetailsDisclosure(view, { key, name }) {
  const details = createDownloadFactsElement('details', 'summary-library-details');
  details.open = openDownloadDetails.has(key);
  details.addEventListener('toggle', () => {
    if (details.open) openDownloadDetails.add(key);
    else openDownloadDetails.delete(key);
  });
  const summary = createDownloadFactsElement('summary', 'summary-library-details-summary');
  summary.setAttribute('aria-label', `${view.detailsLabel}, ${name}`);
  const chevron = typeof createDisclosureChevron === 'function' ? createDisclosureChevron() : null;
  if (chevron) summary.append(chevron);
  summary.append(createDownloadFactsElement('span', '', view.detailsLabel));
  const body = createDownloadFactsElement('div', 'summary-library-details-body');
  body.append(...buildDownloadDetailLines(view, name));
  details.append(summary, body);
  return details;
}

function fillDownloadFactsBlock(block, view, { key, name, disclosure }) {
  const total = createDownloadFactsElement('p', 'download-facts-total');
  total.id = `download-facts-${key}-total`;
  total.textContent = view.total.label;
  if (view.total.exact) {
    total.append(' ', createDownloadFactsElement('span', 'download-facts-exact', `(${view.total.exact})`));
  }
  const nodes = [total];
  if (view.breakdown) nodes.push(createDownloadFactsElement('p', 'download-facts-breakdown', view.breakdown));
  view.sources.forEach((line, index) => {
    const source = createDownloadFactsElement('p', 'download-facts-source', line);
    source.id = `download-facts-${key}-source-${index}`;
    nodes.push(source);
  });
  if (view.rulesUrl) {
    const link = createDownloadFactsElement('a', '', `Usage rules for ${name}`);
    link.href = view.rulesUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const rules = createDownloadFactsElement('p', 'download-facts-rules');
    rules.append(link);
    nodes.push(rules);
  }
  if (disclosure && view.parts.length) nodes.push(createDownloadDetailsDisclosure(view, { key, name }));
  block.replaceChildren(...nodes);
  block.dataset.describedBy = [total, ...nodes.filter((node) => node.className === 'download-facts-source')]
    .map((node) => node.id).join(' ');
}

/** Ties `button` to the block, or unties it from the block that is gone. */
function describeDownloadButton(button, block) {
  if (!button) return;
  if (block) {
    button.setAttribute('aria-describedby', block.dataset.describedBy);
  } else if ((button.getAttribute('aria-describedby') || '').startsWith('download-facts-')) {
    button.removeAttribute('aria-describedby');
  }
}

/**
 * Makes, updates or removes the one block of a download inside `container`.
 *
 * @param {HTMLElement} container Where the block lives.
 * @param {object} options
 * @param {string} options.key Names the download on this screen; used in ids.
 * @param {string} options.name The model or add-on, for accessible names.
 * @param {object|null|undefined} options.facts Its `downloadFacts`.
 * @param {boolean} [options.offered] Whether this state offers the download. Without that there is no block.
 * @param {HTMLElement} [options.button] The button that starts it.
 * @param {HTMLElement} [options.before] A new block goes before this child, else at the end.
 * @param {boolean} [options.disclosure] False where the details go elsewhere.
 * @returns {HTMLElement|null} The block.
 */
function syncDownloadFacts(container, {
  key, name, facts, offered = true, button = null, before = null, disclosure = true,
}) {
  if (!container) return null;
  let block = Array.from(container.children).find((child) => child.dataset.downloadFacts === key) || null;
  if (!offered) {
    block?.remove();
    describeDownloadButton(button, null);
    return null;
  }
  if (!block) {
    block = createDownloadFactsElement('div', 'download-facts');
    block.dataset.downloadFacts = key;
    block.setAttribute('role', 'group');
    if (before && before.parentElement === container) container.insertBefore(block, before);
    else container.append(block);
  }
  block.setAttribute('aria-label', `${name} download`);
  const view = window.downloadFactsHelpers.describeDownloadFacts(facts);
  const signature = JSON.stringify([view, name, disclosure]);
  if (block.dataset.signature !== signature) {
    const focused = block.contains(document.activeElement) ? document.activeElement.tagName : '';
    fillDownloadFactsBlock(block, view, { key, name, disclosure });
    block.dataset.signature = signature;
    if (focused) block.querySelector(focused.toLowerCase())?.focus();
  }
  describeDownloadButton(button, block);
  return block;
}

/** Parakeet's block in Settings, where the card had a sentence with a size. */
function renderParakeetDownloadFacts(sentence, view) {
  sentence.hidden = true;
  sentence.textContent = '';
  const setup = document.getElementById('parakeet-setup-btn');
  const repair = document.getElementById('parakeet-repair-btn');
  const [button, other] = view.actions.includes('setup') ? [setup, repair] : [repair, setup];
  describeDownloadButton(other, null);
  syncDownloadFacts(sentence.parentElement, {
    key: 'parakeet', name: 'Parakeet v3', facts: view.downloadFacts, offered: view.downloadOffered, button, before: sentence,
  });
}

/** Speaker Identification's block in Settings, above the footprint rows: those are a live region. */
function renderDiarizationDownloadFacts(footprint, feature, { active = false } = {}) {
  const facts = feature?.storage?.downloadFacts || null;
  const busy = active || ['downloading', 'validating'].includes(feature?.status);
  const canSetUp = ['notConfigured', 'error'].includes(feature?.status) && feature.cliPresent !== false;
  syncDownloadFacts(footprint?.parentElement, {
    key: 'diarization',
    name: 'Speaker Identification',
    facts,
    offered: !busy && Boolean(facts || canSetUp),
    button: document.getElementById('setup-diarization-btn'),
    before: footprint,
  });
}

/**
 * The block of a row in the Summaries & Chat library, under its size line, when a button of the row
 * downloads. Returns the detail lines for the row's own Details.
 */
function syncSummaryDownloadFacts(row, actions, model, { after, downloading }) {
  const button = Array.from(actions.children).find((child) => child.dataset?.startsDownload);
  if (!button || downloading) return [];
  const facts = model.downloadFacts || null;
  const rowChildren = Array.from(row.children);
  const block = syncDownloadFacts(row, {
    key: `summary-${model.modelId}`,
    name: model.modelName,
    facts,
    button,
    before: rowChildren[rowChildren.indexOf(after) + 1],
    disclosure: false,
  });
  // On a card the host and the license stand only inside Details, so these lines move there.
  return [...block.querySelectorAll('.download-facts-source'), ...block.querySelectorAll('.download-facts-rules'), ...buildDownloadDetailNodes(facts, { name: model.modelName })];
}

/** The block of a wizard step: before `before`, which stands in the same box, and tied to the step's button. */
function syncWizardDownloadFacts(before, buttonId, { key, name, facts, offered }) {
  syncDownloadFacts(before?.parentElement, { key, name, facts, offered, before, button: document.getElementById(buttonId) });
}
