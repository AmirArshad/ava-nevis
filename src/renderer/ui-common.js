// Small helpers that every tab uses: placeholders, selects, icons, buttons and the log.

const { removePrivatePaths, stripIpcErrorPrefix } = window.errorMessageHelpers;
const SVG_NS = 'http://www.w3.org/2000/svg';
const progressLog = document.getElementById('progress-log');

function setPlaceholder(container, message, className = 'placeholder') {
  const node = document.createElement('p');
  node.className = className;
  node.textContent = message;
  container.replaceChildren(node);
}

function findMeetingById(meetingId) {
  if (meetingId == null) {
    return null;
  }
  const targetId = String(meetingId);
  return meetings.find((meeting) => String(meeting.id) === targetId) || null;
}

function findMeetingIndexById(meetingId) {
  if (meetingId == null) {
    return -1;
  }
  const targetId = String(meetingId);
  return meetings.findIndex((meeting) => String(meeting.id) === targetId);
}

let lastDefaultInputId = null;

function normalizeDefaultInputId(rawId) {
  if (rawId === null || rawId === undefined || rawId === '' || rawId === -1 || rawId === '-1') {
    return null;
  }
  return String(rawId);
}

function populateSelect(select, placeholder, devices, { defaultId = null } = {}) {
  clearElement(select);

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = placeholder;
  select.appendChild(defaultOption);

  const normalizedDefault = normalizeDefaultInputId(defaultId);
  const baseLabels = devices.map((device) => (
    device.sample_rate
      ? `${device.name} (${device.sample_rate} Hz)`
      : device.name
  ));
  const labelCounts = new Map();
  baseLabels.forEach((label) => {
    labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
  });

  devices.forEach((device, index) => {
    const option = document.createElement('option');
    option.value = device.id;
    const baseLabel = baseLabels[index];
    const isDefault = normalizedDefault !== null && String(device.id) === normalizedDefault;
    let displayLabel = baseLabel;
    if ((labelCounts.get(baseLabel) || 0) > 1) {
      const qualifiers = [];
      if (device.host_api) {
        qualifiers.push(String(device.host_api));
      }
      if (isDefault) {
        qualifiers.push('Default');
      }
      if (qualifiers.length > 0) {
        displayLabel = `${baseLabel} [${qualifiers.join(', ')}]`;
      }
    }
    // Synthetic entries (the Linux "None (microphone only)" desktop option)
    // carry no sample rate and must not render "(48000 Hz)".
    option.textContent = displayLabel;
    if (option.dataset) {
      option.dataset.deviceName = String(device.name || '');
      option.dataset.hostApi = String(device.host_api || '');
      option.dataset.isDefault = String(isDefault);
      option.dataset.sampleRate = String(device.sample_rate || '');
    }
    select.appendChild(option);
  });
}

function createSvgElement(tag, attributes = {}) {
  const element = document.createElementNS(SVG_NS, tag);

  Object.entries(attributes).forEach(([name, value]) => {
    element.setAttribute(name, value);
  });

  return element;
}

// ============================================================================
// Lightweight, safe markdown renderer for transcript .md files.
// Supports: # / ## / ### headings, ---/=== horizontal rules, blockquotes,
// - / * / 1. lists, **bold**, *italic*, _italic_, `code`, [text](url),
// and paragraphs separated by blank lines. Does NOT support raw HTML.
// All output goes through textContent so injection is impossible.
// `options.drawText(text)` gives the nodes for plain text outside code and links.
// ============================================================================
function renderMarkdownInto(container, markdown, options = {}) {
  clearElement(container);
  if (!markdown || typeof markdown !== 'string') return;

  const aiLinkPolicy = options.aiLinkPolicy === true;
  const tables = options.tables === true;
  const drawPlainText = (text) => [document.createTextNode(text)];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  // Inline parser: returns an array of DOM nodes for a line of text.
  function renderInline(text, drawText = options.drawText || drawPlainText) {
    const nodes = [];
    const len = text.length;
    let buf = '';
    const flushText = () => {
      if (buf) {
        nodes.push(...drawText(buf));
        buf = '';
      }
    };

    let j = 0;
    while (j < len) {
      const ch = text[j];

      // Inline code: `...`
      if (ch === '`') {
        const end = text.indexOf('`', j + 1);
        if (end > j) {
          flushText();
          const code = document.createElement('code');
          code.textContent = text.slice(j + 1, end);
          nodes.push(code);
          j = end + 1;
          continue;
        }
      }

      // Bold: **...**
      if (ch === '*' && text[j + 1] === '*') {
        const end = text.indexOf('**', j + 2);
        if (end > j + 1) {
          flushText();
          const strong = document.createElement('strong');
          strong.append(...renderInline(text.slice(j + 2, end), drawText));
          nodes.push(strong);
          j = end + 2;
          continue;
        }
      }

      // Italic: *...* or _..._  (must not consume bold)
      if ((ch === '*' || ch === '_') && text[j + 1] !== ch) {
        const end = ch === '_' ? findUnderscoreEmphasisEnd(text, j) : text.indexOf(ch, j + 1);
        if (end > j) {
          flushText();
          const em = document.createElement('em');
          em.append(...renderInline(text.slice(j + 1, end), drawText));
          nodes.push(em);
          j = end + 1;
          continue;
        }
      }

      // Link: [text](url)
      if (ch === '[') {
        const closeBracket = text.indexOf(']', j + 1);
        if (closeBracket > j && text[closeBracket + 1] === '(') {
          const closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen > closeBracket) {
            const linkText = text.slice(j + 1, closeBracket);
            const url = text.slice(closeBracket + 2, closeParen).trim();
            const linkAllowed = aiLinkPolicy
              ? /^(https:|mailto:)/i.test(url)
              : (/^(https?:|mailto:|#)/i.test(url) || url.startsWith('/') || url.startsWith('.'));
            if (linkAllowed) {
              flushText();
              const a = document.createElement('a');
              a.href = url;
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
              a.append(...renderInline(linkText, drawPlainText));
              nodes.push(a);
              j = closeParen + 1;
              continue;
            }
          }
        }
      }

      buf += ch;
      j++;
    }
    flushText();
    return nodes;
  }

  function isHr(line) {
    const t = line.trim();
    return t === '---' || t === '***' || t === '___';
  }

  // A GFM table starts with a row of cells above a row of dashes.
  function isTableStart(at) {
    const rule = (lines[at + 1] || '').trim();
    return tables && lines[at].includes('|') && rule.includes('|')
      && /^\|?(\s*:?-+:?\s*\|)*(\s*:?-+:?\s*)?$/.test(rule);
  }

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Blank line
    if (trimmed === '') { i++; continue; }

    // A table is drawn by Chat's renderer. Only the table goes there: it would drop the links of the rest.
    if (isTableStart(i)) {
      const rows = [];
      while (i < lines.length && lines[i].includes('|')) rows.push(lines[i++]);
      const holder = document.createElement('div');
      renderGroundedMarkdown(holder, rows.join('\n'));
      container.append(...holder.childNodes);
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(6, headingMatch[1].length);
      const h = document.createElement('h' + level);
      h.append(...renderInline(headingMatch[2]));
      container.appendChild(h);
      i++;
      continue;
    }

    // Horizontal rule
    if (isHr(line)) {
      container.appendChild(document.createElement('hr'));
      i++;
      continue;
    }

    // Blockquote (collapse consecutive lines)
    if (/^>\s?/.test(trimmed)) {
      const bq = document.createElement('blockquote');
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        buf.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const p = document.createElement('p');
      p.append(...renderInline(buf.join(' ')));
      bq.appendChild(p);
      container.appendChild(bq);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        li.append(...renderInline(lines[i].trim().replace(/^[-*+]\s+/, '')));
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        li.append(...renderInline(lines[i].trim().replace(/^\d+\.\s+/, '')));
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }

    // Paragraph: collapse consecutive non-blank lines, preserving "  \n" hard breaks
    const buf = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (curTrim === '' || isHr(cur) || /^(#{1,6})\s+/.test(curTrim) ||
          /^[-*+]\s+/.test(curTrim) || /^\d+\.\s+/.test(curTrim) ||
          /^>\s?/.test(curTrim) || isTableStart(i)) break;
      // Two trailing spaces = hard break
      const hardBreak = /  $/.test(cur);
      buf.push({ text: curTrim, hardBreak });
      i++;
    }
    if (buf.length) {
      const p = document.createElement('p');
      buf.forEach((item, idx) => {
        p.append(...renderInline(item.text));
        if (item.hardBreak && idx < buf.length - 1) {
          p.appendChild(document.createElement('br'));
        } else if (idx < buf.length - 1) {
          p.appendChild(document.createTextNode(' '));
        }
      });
      container.appendChild(p);
    }
  }
  applyTextDirections(container, document);
}

function setCopyButtonState(button, label, disabled) {
  clearElement(button);

  if (label === 'Copied') {
    const icon = document.createElement('span');
    icon.className = 'btn-icon';
    icon.textContent = '✓';
    button.appendChild(icon);
    button.append(label);
  } else {
    button.textContent = label;
  }

  button.disabled = disabled;
}

function setButtonBusy(button, busy, busyLabel = 'Working…') {
  if (!button) {
    return;
  }

  if (busy) {
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = button.textContent;
    }
    button.textContent = busyLabel;
    button.disabled = true;
    button.classList.add('is-loading');
    return;
  }

  button.textContent = button.dataset.originalLabel || button.textContent;
  delete button.dataset.originalLabel;
  button.disabled = false;
  button.classList.remove('is-loading');
}

function getPreferredScrollBehavior() {
  const prefersReducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return prefersReducedMotion ? 'auto' : 'smooth';
}

/** What a log on the page keeps of a text: all of it but the prefix of Electron and the home folder. */
const toLogText = (text) => removePrivatePaths(stripIpcErrorPrefix(text));

// Add log message
function addLog(message, type = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  const logEntry = document.createElement('div');
  logEntry.className = `log-entry ${type}`;
  logEntry.textContent = `[${timestamp}] ${toLogText(message)}`;
  progressLog.appendChild(logEntry);
  while (progressLog.children.length > MAX_PROGRESS_LOG_ENTRIES) {
    progressLog.removeChild(progressLog.firstChild);
  }
  progressLog.scrollTop = progressLog.scrollHeight;
}

function setStatusBadge(badge, status) {
  if (!badge) {
    return;
  }

  badge.textContent = formatStatusLabel(status);
  badge.className = 'setting-badge';
  if (status === 'ready') {
    badge.classList.add('enabled');
  } else if (status === 'downloading' || status === 'validating') {
    badge.classList.add('installing');
  } else {
    badge.classList.add('disabled');
  }
}
