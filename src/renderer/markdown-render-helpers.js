(function initMarkdownRenderHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.markdownRenderHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildMarkdownRenderHelpers() {
  const STRICT_DOMPURIFY_CONFIG = Object.freeze({
    ALLOWED_TAGS: [
      'p',
      'br',
      'strong',
      'em',
      'code',
      'pre',
      'ul',
      'ol',
      'li',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'h4',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'hr',
      'del',
    ],
    ALLOWED_ATTR: [],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    FORBID_TAGS: [
      'script',
      'style',
      'iframe',
      'object',
      'embed',
      'svg',
      'math',
      'a',
      'img',
      'button',
      'input',
      'textarea',
      'select',
      'form',
      'link',
      'meta',
      'base',
    ],
    FORBID_ATTR: [
      'style',
      'onerror',
      'onload',
      'onclick',
      'onmouseover',
      'onfocus',
      'href',
      'src',
      'class',
      'id',
    ],
  });

  const CITATION_TOKEN_RE = /\[(E\d+)\]/g;
  const CITATION_INLINE_TAGS = new Set(['STRONG', 'EM', 'DEL']);

  function formatCitationSeconds(startSec) {
    if (startSec === null || startSec === undefined || startSec === '' || typeof startSec === 'boolean') {
      return '';
    }
    const num = Number(startSec);
    if (!Number.isFinite(num) || num < 0) {
      return '';
    }
    const total = Math.floor(num);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function formatCitationPillLabel(citation) {
    const title = String(citation && citation.meetingTitle ? citation.meetingTitle : 'Recording').trim() || 'Recording';
    const compactTitle = title.length > 34 ? `${title.slice(0, 33).trimEnd()}…` : title;
    const ts = formatCitationSeconds(citation ? citation.startSec : null);
    if (ts) {
      return `${compactTitle} · ${ts}`;
    }
    if (isUntimedSummaryCitation(citation)) {
      return `${compactTitle} · Summary`;
    }
    return compactTitle;
  }

  /** Writes the words of a source chip. A time at their end stands in an element of its own: it has its own face. */
  function setCitationPillText(pill, label, time, documentObj) {
    pill.textContent = time ? label.slice(0, -time.length) : label;
    if (!time) return;
    const stamp = documentObj.createElement('span');
    stamp.className = 'chat-citation-time';
    stamp.textContent = time;
    pill.appendChild(stamp);
  }

  function isUntimedSummaryCitation(citation) {
    return String(citation?.kind || '').trim().toLowerCase() === 'summary'
      && !formatCitationSeconds(citation.startSec);
  }

  function getCitationPillKey(citation) {
    const meetingId = String(citation.meetingId).trim();
    const kind = String(citation.kind || '').trim().toLowerCase();
    const formattedTs = formatCitationSeconds(citation.startSec) || null;
    return JSON.stringify([meetingId, kind, formattedTs]);
  }

  function buildCitationMap(verifiedCitations) {
    const map = new Map();
    if (!Array.isArray(verifiedCitations)) {
      return map;
    }
    for (const item of verifiedCitations) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const evidenceId = String(item.evidenceId || '').trim();
      const meetingId = String(item.meetingId || '').trim();
      if (!evidenceId || !meetingId) {
        continue;
      }
      map.set(evidenceId, item);
    }
    return map;
  }

  // Tags that only shape text go on to DOMPurify, which drops their attributes and the ones it does not allow.
  const NO_TEXT_TAG_RE = /<(?!\/?(?:b|blockquote|br|code|del|div|em|h[1-6]|hr|i|li|mark|ol|p|pre|s|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|u|ul)(?:[\s/>]|$))/gi;

  // DOMPurify removes a tick box and an unknown tag such as the end of `vector<int>`. Written as text, they stay.
  const TEXT_KEEPING_RENDERER = Object.freeze({
    checkbox: ({ checked }) => (checked ? '☑ ' : '☐ '),
    html({ text, block }) {
      const kept = text.replace(NO_TEXT_TAG_RE, '&lt;');
      return block && kept !== text ? `<p>${kept.trim().replace(/\n/g, '<br>')}</p>\n` : kept;
    },
  });

  function sanitizeMarkdownHtml(markdownText, { markedLib, domPurifyLib } = {}) {
    const raw = String(markdownText == null ? '' : markdownText);
    const markedImpl = markedLib || (typeof globalThis !== 'undefined' ? globalThis.marked : null);
    const purifyImpl = domPurifyLib || (typeof globalThis !== 'undefined' ? globalThis.DOMPurify : null);

    if (!markedImpl || !purifyImpl || typeof purifyImpl.sanitize !== 'function') {
      return null;
    }

    let html = '';
    if (typeof markedImpl.Marked === 'function') {
      const instance = new markedImpl.Marked({
        gfm: true,
        breaks: true,
        async: false,
        renderer: TEXT_KEEPING_RENDERER,
      });
      html = String(instance.parse(raw) || '');
    } else if (typeof markedImpl.parse === 'function') {
      html = String(markedImpl.parse(raw, { gfm: true, breaks: true, async: false }) || '');
    } else {
      return null;
    }

    return String(purifyImpl.sanitize(html, STRICT_DOMPURIFY_CONFIG) || '');
  }

  // The same as in answer_language.py. A mark next to a letter or digit is an apostrophe or a measure (5").
  const QUOTED_TEXT_RE = new RegExp([
    /(?<!\w)"[^"\n]+"(?!\w)|“[^“”\n]+”|„[^„“”\n]+[“”]|«[^«»\n]+»|「[^「」\n]+」|『[^『』\n]+』/,
    /(?<!\w)”(?=\S)[^“”\n]+(?<=\S)”(?!\w)|(?<!\w)»(?=\S)[^«»\n]+(?<=\S)[«»](?!\w)/,
    /(?<!\w)‘(?!\s|\d\ds?(?!\w))[^‘\n]+?(?<=\S)’(?!\w)/,
  ].map((part) => part.source).join('|').replaceAll('\\w', '[\\p{L}\\p{N}_]'), 'gu');
  const TRANSLATION_RE = /\s*\(([^()\n]+)\)/y;

  /**
   * Cuts a text at its quotes and at the translation in brackets after one. Each of them can have
   * another direction than the text around it, and `isolate` marks them. The marks stay outside.
   */
  function splitQuotedText(value) {
    const text = String(value || '');
    const parts = [];
    let cursor = 0;
    const isolate = (start, end) => {
      if (start > cursor) parts.push({ text: text.slice(cursor, start), isolate: false });
      parts.push({ text: text.slice(start, end), isolate: true });
      cursor = end;
    };
    for (const quote of text.matchAll(QUOTED_TEXT_RE)) {
      const end = quote.index + quote[0].length;
      isolate(quote.index + 1, end - 1);
      TRANSLATION_RE.lastIndex = end;
      const translation = TRANSLATION_RE.exec(text);
      if (translation) isolate(TRANSLATION_RE.lastIndex - 1 - translation[1].length, TRANSLATION_RE.lastIndex - 1);
    }
    if (cursor < text.length) parts.push({ text: text.slice(cursor), isolate: false });
    return parts;
  }

  /**
   * A quote or its translation can be written the other way round than the text around it. In a
   * <bdi> it keeps its own order, and it does not decide the direction of its block.
   */
  function isolateQuotes(node, doc) {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === 1 && !['CODE', 'PRE', 'BUTTON'].includes(child.tagName)) isolateQuotes(child, doc);
      if (child.nodeType !== 3) continue;
      const parts = splitQuotedText(child.nodeValue);
      if (!parts.some((part) => part.isolate)) continue;
      child.replaceWith(...parts.map((part) => {
        if (!part.isolate) return doc.createTextNode(part.text);
        const quote = doc.createElement('bdi');
        quote.textContent = part.text;
        return quote;
      }));
    }
  }

  const RTL_LETTER_RE = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;

  /** The text of nodes without code, source marks and the elements in `skipped`. */
  function readText(nodes, skipped) {
    return nodes.map((node) => {
      if (node.nodeType === 3) return node.nodeValue;
      if (node.nodeType !== 1 || skipped.includes(node.tagName)) return ' ';
      return readText([...node.childNodes], skipped);
    }).join('');
  }

  /** The value that most of the list has. The first one decides when both are as frequent. */
  function pickDirection(directions) {
    const rtl = directions.filter((direction) => direction === 'rtl').length;
    if (rtl * 2 === directions.length) return directions[0] || '';
    return rtl * 2 > directions.length ? 'rtl' : 'ltr';
  }

  /**
   * 'rtl' or 'ltr', after the script of most letters, or '' without letters. "Speaker 3" is never
   * translated, so it does not count. Quotes only count when there is nothing else.
   */
  function getTextDirection(nodes) {
    const skipped = ['CODE', 'PRE', 'BUTTON'];
    for (const text of [readText(nodes, [...skipped, 'BDI']), readText(nodes, skipped)]) {
      const letters = text.replace(/\[E\d+\]|\bSpeaker \d+/g, ' ').match(/\p{L}/gu) || [];
      if (letters.length) return pickDirection(letters.map((letter) => (RTL_LETTER_RE.test(letter) ? 'rtl' : 'ltr')));
    }
    return '';
  }

  const TEXT_BLOCKS = 'h1, h2, h3, h4, h5, h6, p, li, th, td';

  /** The nodes of a list item before a block inside it, such as a nested list, or all of a text block. */
  function getOwnNodes(block) {
    const nodes = [...block.childNodes];
    const end = nodes.findIndex((node) => node.nodeType === 1 && node.matches(`${TEXT_BLOCKS}, ul, ol, pre, blockquote, table`));
    return end === -1 ? nodes : nodes.slice(0, end);
  }

  /**
   * Isolates the quotes of a rendered text, and gives every block the direction of most of its letters.
   * A list, quote or table follows most of the texts in it, which decides the side of its markers, line
   * and columns. Code is always left to right, and does not decide the direction of the text around it.
   */
  function applyTextDirections(rootNode, doc) {
    isolateQuotes(rootNode, doc);
    for (const outer of rootNode.childNodes) {
      if (outer.nodeType !== 1) continue;
      const texts = (outer.matches(TEXT_BLOCKS) ? [outer] : [...outer.querySelectorAll(TEXT_BLOCKS)])
        .map((block) => ({ block, own: getOwnNodes(block) }))
        .map(({ block, own }) => ({ block, own, direction: getTextDirection(own) }))
        .filter(({ direction }) => direction);
      const side = pickDirection(texts.map(({ direction }) => direction));
      outer.setAttribute('dir', side || 'auto');
      for (const { block, own, direction } of texts) {
        if (block.tagName !== 'LI') {
          block.setAttribute('dir', direction);
        } else if (direction !== side) {
          // The marker stays on the side of the list, so only the text of the item gets the direction.
          const text = doc.createElement('div');
          text.setAttribute('dir', direction);
          own[0].before(text);
          text.append(...own);
        }
      }
    }
    for (const element of rootNode.querySelectorAll('pre, code')) element.setAttribute('dir', 'ltr');
  }

  /**
   * The place of the `_` that closes the emphasis opened at `start`, or -1. An underscore
   * between letters or digits is part of a name, as in some_file_name.
   */
  function findUnderscoreEmphasisEnd(text, start) {
    const joins = (character) => /[\p{L}\p{M}\p{N}_]/u.test(character || '');
    if (joins(text[start - 1]) || !/[^\s_]/.test(text[start + 1] || '')) return -1;
    for (let end = start + 2; end < text.length; end += 1) {
      if (text[end] === '`') {
        const codeEnd = text.indexOf('`', end + 1);
        if (codeEnd !== -1) end = codeEnd;
      } else if (text[end] === '_' && /[^\s_]/.test(text[end - 1]) && !joins(text[end + 1])) {
        return end;
      }
    }
    return -1;
  }

  function upgradeCitationTextNodes(rootNode, citationMap, doc, onCitationClick) {
    let lastPillKey = null;

    function upgradeTextNode(textNode) {
      const value = String(textNode.nodeValue || '');
      const matches = [...value.matchAll(CITATION_TOKEN_RE)];
      if (!matches.length) {
        if (/\S/.test(value)) lastPillKey = null;
        return;
      }

      const fragment = doc.createDocumentFragment();
      let cursor = 0;
      for (const match of matches) {
        const between = value.slice(cursor, match.index);
        if (/\S/.test(between)) lastPillKey = null;

        const evidenceId = match[1];
        const citation = citationMap.get(evidenceId);
        const pillKey = citation ? getCitationPillKey(citation) : null;
        const duplicate = pillKey !== null && pillKey === lastPillKey;
        if (between && !duplicate) fragment.appendChild(doc.createTextNode(between));
        if (citation && !duplicate) {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'chat-citation-pill';
          btn.setAttribute('dir', 'auto');
          btn.dataset.evidenceId = evidenceId;
          btn.dataset.meetingId = String(citation.meetingId);
          const formattedTs = formatCitationSeconds(citation.startSec);
          const isSummary = isUntimedSummaryCitation(citation);
          if (formattedTs) {
            btn.dataset.startSec = String(citation.startSec);
          } else if (isSummary) {
            btn.dataset.kind = 'summary';
          }
          setCitationPillText(btn, formatCitationPillLabel(citation), formattedTs, doc);
          btn.title = formattedTs
            ? `Open ${citation.meetingTitle || 'recording'} at ${formattedTs}`
            : (isSummary
              ? `Open ${citation.meetingTitle || 'recording'} summary`
              : `Open ${citation.meetingTitle || 'recording'}`);
          btn.setAttribute('aria-label', btn.title);
          if (typeof onCitationClick === 'function') {
            btn.addEventListener('click', () => onCitationClick(citation, btn));
          }
          fragment.appendChild(btn);
          lastPillKey = pillKey;
        }
        cursor = match.index + match[0].length;
      }

      const trailing = value.slice(cursor);
      if (trailing) fragment.appendChild(doc.createTextNode(trailing));
      if (/\S/.test(trailing)) lastPillKey = null;
      textNode.parentNode.replaceChild(fragment, textNode);
    }

    function visit(node) {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === 3) {
          upgradeTextNode(child);
        } else if (child.nodeType === 1) {
          const tag = child.tagName;
          const inline = CITATION_INLINE_TAGS.has(tag);
          if (!inline) lastPillKey = null;
          if (tag !== 'CODE' && tag !== 'PRE') visit(child);
          if (!inline) lastPillKey = null;
        }
      }
    }

    visit(rootNode);
  }

  function enhanceCodeBlocks(rootNode, doc, onCopyCode) {
    const pres = [...rootNode.querySelectorAll('pre')];
    for (const pre of pres) {
      if (!pre.parentNode || pre.parentNode.classList?.contains('chat-code-block')) {
        continue;
      }
      const wrapper = doc.createElement('div');
      wrapper.className = 'chat-code-block';

      const header = doc.createElement('div');
      header.className = 'chat-code-header';

      const langLabel = doc.createElement('span');
      langLabel.className = 'chat-code-lang';
      langLabel.textContent = 'Snippet';

      const copyBtn = doc.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'chat-code-copy-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.setAttribute('aria-label', 'Copy snippet');
      copyBtn.addEventListener('click', async () => {
        const codeText = String(pre.textContent || '');
        try {
          if (typeof onCopyCode === 'function') {
            await onCopyCode(codeText, copyBtn);
          } else if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(codeText);
          }
          copyBtn.textContent = 'Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1600);
        } catch (_error) {
          copyBtn.textContent = 'Copy failed';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1600);
        }
      });

      header.append(langLabel, copyBtn);
      pre.parentNode.insertBefore(wrapper, pre);
      wrapper.append(header, pre);
    }
  }

  function renderGroundedMarkdown(
    container,
    markdownText,
    verifiedCitations = [],
    {
      markedLib = null,
      domPurifyLib = null,
      documentObj = null,
      onCitationClick = null,
      onCopyCode = null,
    } = {},
  ) {
    const doc = documentObj || (typeof document !== 'undefined' ? document : null);
    if (!container || !doc) {
      return container;
    }
    container.replaceChildren();

    const sanitizedHtml = sanitizeMarkdownHtml(markdownText, { markedLib, domPurifyLib });
    if (sanitizedHtml === null) {
      // Fail-closed plain text fallback if libraries are unavailable.
      const fallback = doc.createElement('p');
      fallback.textContent = String(markdownText == null ? '' : markdownText);
      container.appendChild(fallback);
      return container;
    }

    const template = doc.createElement('template');
    template.innerHTML = sanitizedHtml;

    const citationMap = buildCitationMap(verifiedCitations);
    applyTextDirections(template.content, doc);
    upgradeCitationTextNodes(template.content, citationMap, doc, onCitationClick);
    enhanceCodeBlocks(template.content, doc, onCopyCode);

    container.appendChild(template.content);
    return container;
  }

  return {
    STRICT_DOMPURIFY_CONFIG,
    applyTextDirections,
    buildCitationMap,
    findUnderscoreEmphasisEnd,
    formatCitationPillLabel,
    formatCitationSeconds,
    isUntimedSummaryCitation,
    renderGroundedMarkdown,
    sanitizeMarkdownHtml,
    setCitationPillText,
    splitQuotedText,
  };
}));
