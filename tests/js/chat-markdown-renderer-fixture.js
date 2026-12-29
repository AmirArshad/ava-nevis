'use strict';

const { app, BrowserWindow } = require('electron');
const path = require('path');

const indexHtml = path.join(__dirname, '../../src/renderer/index.html');

const HOSTILE_MARKDOWN = [
  '# Launch Decisions',
  '',
  '| Topic | Owner |',
  '| --- | --- |',
  '| Beta | Alice [E1] |',
  '',
  '> Quoted note `[E1]` inside code must stay plain [E99].',
  '',
  '```js',
  'const marker = "[E1]";',
  '```',
  '',
  '<script>window.__xss = 1;</script>',
  '<img src=x onerror="window.__xss = 2">',
  '<a href="javascript:window.__xss = 3">Evil Link</a>',
  '<svg onload="window.__xss = 4"></svg>',
  '<button class="chat-citation-pill" data-meeting-id="forged">Forged Pill</button>',
].join('\n');

const ATTACKS = [
  '<script>window.__xss = 1</script>x',
  '<img src=x onerror="window.__xss = 1">',
  '![a](https://evil.example/p.png)',
  '[x](javascript:window.__xss=1)',
  '[x](https://evil.example)',
  '<svg onload="window.__xss = 1"><style>*{}</style></svg>',
  '<p style="background:url(https://evil.example)" onclick=x id=meeting-title class=y>t</p>',
  '<form action=//evil.example><input name=attributes><button>b</button></form>',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=window.__xss=1&gt;">',
  '<iframe srcdoc="<script>parent.__xss = 1</script>"></iframe>',
  '<template><img src=x onerror="window.__xss = 1"></template>',
  '```\n</code><img src=x onerror="window.__xss = 1">\n```',
  '[1] <a href="//evil.example">[1]</a>',
  '&lt;img src=x onerror=window.__xss=1&gt;',
  '| a |\n|--|\n| <b onmouseover="window.__xss = 1">z</b> |',
];

const VERIFIED_CITATIONS = [
  {
    evidenceId: 'E1',
    meetingId: 'meeting_real_1',
    meetingTitle: 'Q4 Planning',
    startSec: 862,
    speaker: 'Alice',
    excerpt: 'Beta launches Dec 4.',
  },
];

const PERSIAN_LIST = 'این یک فهرست است';
const PERSIAN_ANSWER = [
  '## تصمیم‌ها',
  '',
  'بودجه ۲۵ درصد بیشتر شد [E1].',
  '',
  '1. نخستین کار',
  '2. Second task in English.',
  '',
  '> یک نقل قول',
  '',
  '| موضوع | مسئول |',
  '| --- | --- |',
  '| `some_file_name` | سارا |',
  '',
  '```js',
  'const some_file_name = 1;',
  '```',
  '',
  'An English paragraph with some_file_name.',
].join('\n');
const PERSIAN_SUMMARY = [
  '## خلاصه', '', 'این جلسه درباره بودجه بود.', '', `- ${PERSIAN_LIST}`, '- English item.', '',
  '1. نخست', '2. دوم', '', '> یک نقل قول', '', '`some_file_name` را بخوانید.', '', 'An English paragraph.',
].join('\n');

// The same words and quotes, in a Persian and in an English answer.
const PERSIAN_WITH_QUOTES = [
  'مارکو گفت "The price is fixed." (قیمت ثابت است.) [E1]', '',
  '“Il prezzo è fisso!” (قیمت ثابت است) را مارکو گفت [E1]', '',
  '- «Fixed.» را گفت [E1]',
].join('\n');
const ENGLISH_WITH_QUOTES = [
  'Marco said “قیمت ثابت است.” (The price is fixed.) and left [E1]', '',
  '“قیمت ثابت است.” is what Marco said [E1]',
].join('\n');

// Lines that start in the other script than most of their letters are in.
const PERSIAN_WITH_SPEAKERS = [
  '## Modena یا میلان برای ویترین‌ها', '',
  '- Speaker 3 پیشنهاد کرد که می‌توان صرفه‌جویی کرد [E1].',
  '- Speaker 2 گفت: "Io preferisco il fornitore di Milano, perché consegna in tre settimane." (من میلان را ترجیح می‌دهم.)',
  '- Speaker 1: بله', '',
  'Speaker 1 تصمیم گرفت با میلان بماند\nSpeaker 3 قول داد تماس بگیرد', '',
  '1. نخست', '2. Second task in English, with many more letters.', '',
  'علی said that the price stays the same.', '',
  'Marco said "قیمت ثابت است" yesterday.',
].join('\n');

/** Runs in the page: the side on which the first character of each block's own text stands, line by line. */
function measureStarts(root) {
  const starts = [...root.querySelectorAll('h2, p, li')].map((block) => {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const sides = new Set();
    let isLineStart = true;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.previousSibling?.nodeName === 'BR') isLineStart = true;
      const at = node.data.search(/\S/);
      if (!isLineStart || at < 0) continue;
      isLineStart = false;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      const [mark, box] = [range.getBoundingClientRect(), block.getBoundingClientRect()];
      sides.add(box.right - mark.right < mark.left - box.left ? 'right' : 'left');
    }
    return `${block.tagName.toLowerCase()} ${[...sides].join('+')}`;
  });
  return {
    starts,
    isolated: [...root.querySelectorAll('bdi')].map((quote) => quote.textContent),
    lists: [...root.querySelectorAll('ul, ol')].map((list) => getComputedStyle(list).direction),
    pills: root.querySelectorAll('.chat-citation-pill').length,
  };
}

/** Runs in the page: the side of each block, and where the last mark of each quote stands in it. */
function measureQuotes(root) {
  const box = (node, start, end) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return range.getBoundingClientRect();
  };
  const quotes = [...root.querySelectorAll('bdi')];
  return {
    sides: [...root.querySelectorAll('p, li')].map((block) => {
      const range = document.createRange();
      range.selectNodeContents(block);
      const [text, outer] = [range.getBoundingClientRect(), block.getBoundingClientRect()];
      return `${block.tagName.toLowerCase()} ${outer.right - text.right < text.left - outer.left ? 'right' : 'left'}`;
    }),
    isolated: quotes.map((quote) => quote.textContent),
    stops: quotes.map(({ firstChild: node }) => {
      const { length } = node.data;
      if (!/[.!]$/.test(node.data)) return null;
      return box(node, length - 1, length).left > box(node, 0, 1).left ? 'right' : 'left';
    }),
    pills: root.querySelectorAll('.chat-citation-pill').length,
  };
}

/** Runs in the page: which side every block starts on, from the place of its text. */
function measureDirections(roots) {
  const side = (element) => {
    const range = document.createRange();
    range.selectNodeContents(element.querySelector(':scope > div[dir]') || element);
    const text = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return box.right - text.right < text.left - box.left ? 'right' : 'left';
  };
  return Object.fromEntries(Object.entries(roots).map(([name, root]) => [name, {
    blocks: [...root.querySelectorAll('h2, p, li, pre')].map((block) => `${block.tagName.toLowerCase()} ${side(block)}`),
    lists: [...root.querySelectorAll('ol, ul')].map((list) => {
      const style = getComputedStyle(list);
      return [style.direction, parseFloat(style.paddingLeft) > 0, parseFloat(style.paddingRight) > 0];
    }),
    quotes: [...root.querySelectorAll('blockquote')].map((quote) => {
      const style = getComputedStyle(quote);
      return [style.borderLeftWidth !== '0px', style.borderRightWidth !== '0px'];
    }),
    // The first column of a right-to-left table is the rightmost one.
    tables: [...root.querySelectorAll('table')].map((table) => {
      const [first, second] = [...table.querySelectorAll('th')].map((cell) => cell.getBoundingClientRect().left);
      return first > second ? 'right' : 'left';
    }),
    codes: [...root.querySelectorAll('code')].map((code) => [code.textContent, getComputedStyle(code).direction]),
    headingSpacing: getComputedStyle(root.querySelector('h2')).letterSpacing,
  }]));
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 960,
    height: 700,
    show: false,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: false,
    },
  });

  const pageErrors = [];
  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 3) {
      pageErrors.push(String(message));
    }
  });

  const result = { error: null, pageErrors };
  try {
    await win.loadFile(indexHtml);
    const mdArg = JSON.stringify(HOSTILE_MARKDOWN);
    const citArg = JSON.stringify(VERIFIED_CITATIONS);
    result.render = await win.webContents.executeJavaScript(`(() => {
      window.__xss = 0;
      window.__clickedCitations = [];
      window.__copiedCode = [];

      const container = document.createElement('div');
      document.body.appendChild(container);

      window.markdownRenderHelpers.renderGroundedMarkdown(container, ${mdArg}, ${citArg}, {
        markedLib: window.marked,
        domPurifyLib: window.DOMPurify,
        documentObj: document,
        onCitationClick: (cit) => window.__clickedCitations.push(cit),
        onCopyCode: async (text) => { window.__copiedCode.push(text); },
      });

      const pills = [...container.querySelectorAll('button.chat-citation-pill')];
      pills.forEach((btn) => btn.click());

      const copyBtn = container.querySelector('.chat-code-copy-btn');
      if (copyBtn) copyBtn.click();

      const chatNavBtn = document.querySelector('.rail-btn[data-tab="chat"]');
      chatNavBtn.click();

      return {
        hasMarked: typeof window.marked !== 'undefined',
        hasDOMPurify: typeof window.DOMPurify !== 'undefined',
        hasChatTabActive: document.getElementById('chat-tab').classList.contains('active'),
        modelPillText: document.getElementById('chat-model-pill-label').textContent,
        modelUnloadHidden: document.getElementById('chat-unload-model-btn').hidden,
        xssTriggered: window.__xss,
        scriptCount: container.querySelectorAll('script').length,
        imgCount: container.querySelectorAll('img').length,
        linkCount: container.querySelectorAll('a').length,
        svgCount: container.querySelectorAll('svg').length,
        tableCount: container.querySelectorAll('table').length,
        blockquoteCount: container.querySelectorAll('blockquote').length,
        pillCount: pills.length,
        pillDatasetIds: pills.map((p) => p.dataset.meetingId),
        pillTexts: pills.map((p) => p.textContent),
        clickedCount: window.__clickedCitations.length,
        clickedFirstMeetingId: window.__clickedCitations[0]?.meetingId || null,
        clickedFirstStartSec: window.__clickedCitations[0]?.startSec || null,
        copiedCode: window.__copiedCode,
        inlineCodeHasButton: Boolean(container.querySelector('blockquote code button')),
        preCodeHasButton: Boolean(container.querySelector('pre code button')),
        forgedPillExists: Boolean(container.querySelector('[data-meeting-id="forged"]')),
      };
    })()`, true);
    result.attacks = await win.webContents.executeJavaScript(`(async () => {
      window.__xss = 0;
      const left = [];
      const attacks = ${JSON.stringify(ATTACKS)};
      for (const text of attacks) {
        const root = document.createElement('div');
        document.body.appendChild(root);
        renderChatMarkdown(root, text);
        for (const element of root.querySelectorAll('*')) {
          const attributes = [...element.attributes].map((attribute) => attribute.name)
            .filter((name) => /^on|^(?:style|src|srcdoc|href|action|name|id)$/i.test(name));
          if (/^(?:script|img|a|svg|math|style|form|input|iframe|template)$/i.test(element.tagName) || attributes.length) {
            left.push([text, element.tagName, ...attributes]);
          }
        }
      }
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      return { count: attacks.length, left, ran: window.__xss };
    })()`, true);
    result.kept = await win.webContents.executeJavaScript(`(() => {
      const render = (text) => {
        const root = document.createElement('div');
        root.className = 'chat-markdown';
        document.body.appendChild(root);
        renderChatMarkdown(root, text);
        return root;
      };
      const texts = (root, selector) => [...root.querySelectorAll(selector)].map((element) => element.innerText.trim());
      return {
        ticks: texts(render('- [x] Done\\n- [ ] Open'), 'li'),
        loose: texts(render('- [x] Done\\n\\n- [ ] Open'), 'li'),
        generic: texts(render('Use vector<int> and List<String> here.'), 'p')[0],
        lines: texts(render('H<sub>2</sub>O\\n\\none<br>two'), 'p'),
        block: texts(render('<config>\\n<name>x</name>\\n</config>'), 'p')[0],
        cell: texts(render('| a |\\n|--|\\n| x<br>y |'), 'td')[0],
      };
    })()`, true);
    result.directions = await win.webContents.executeJavaScript(`(() => {
      const add = (className) => {
        const root = document.createElement('div');
        root.className = className;
        root.style.width = '600px';
        document.body.appendChild(root);
        return root;
      };
      const ground = (root, citations) => window.markdownRenderHelpers.renderGroundedMarkdown(
        root, ${JSON.stringify(PERSIAN_ANSWER)}, citations, { documentObj: document });
      const answer = add('chat-markdown');
      ground(answer, ${citArg});
      const streaming = add('chat-turn-assistant is-streaming');
      const draft = document.createElement('div');
      draft.className = 'chat-markdown';
      streaming.appendChild(draft);
      ground(draft, []);
      const summary = add('meeting-summary markdown-body');
      renderMarkdownInto(summary, ${JSON.stringify(PERSIAN_SUMMARY)}, { aiLinkPolicy: true });
      return (${measureDirections})({ answer, draft, summary });
    })()`, true);
    result.quotes = await win.webContents.executeJavaScript(`(() => {
      const render = (text, citations) => {
        const root = document.createElement('div');
        root.className = 'chat-markdown';
        root.style.width = '600px';
        document.body.appendChild(root);
        renderChatMarkdown(root, text, citations);
        return (${measureQuotes})(root);
      };
      return {
        persian: render(${JSON.stringify(PERSIAN_WITH_QUOTES)}, ${citArg}),
        english: render(${JSON.stringify(ENGLISH_WITH_QUOTES)}, ${citArg}),
        streamed: render(${JSON.stringify(PERSIAN_WITH_QUOTES)}),
      };
    })()`, true);
    result.summaryTable = await win.webContents.executeJavaScript(`(() => {
      const root = document.createElement('div');
      root.className = 'meeting-summary markdown-body';
      document.body.appendChild(root);
      const text = [
        'See [the plan](https://example.com/plan).', '',
        '## Action Items', 'Who does what:',
        '| Owner | Task |', '| :--- | ---: |', '| Alice | <img src=x onerror="window.__xss = 1"> Ship it |', '| Bo | **Call** |', '',
        'a | b',
      ].join('\\n');
      renderMarkdownInto(root, text, { aiLinkPolicy: true, tables: true });
      const plain = document.createElement('div');
      renderMarkdownInto(plain, text, {});
      return {
        blocks: [...root.children].map((element) => element.tagName.toLowerCase()),
        cells: [...root.querySelectorAll('th, td')].map((cell) => cell.textContent.trim()),
        links: root.querySelectorAll('p a').length,
        images: root.querySelectorAll('img').length,
        border: getComputedStyle(root.querySelector('td')).borderTopWidth,
        width: root.querySelector('table').offsetWidth === root.querySelector('p').offsetWidth,
        tablesWithoutOption: plain.querySelectorAll('table').length,
      };
    })()`, true);
    result.speakers = await win.webContents.executeJavaScript(`(() => {
      const add = (className) => {
        const root = document.createElement('div');
        root.className = className;
        root.style.width = '900px';
        document.body.appendChild(root);
        return root;
      };
      const answer = add('chat-markdown');
      renderChatMarkdown(answer, ${JSON.stringify(PERSIAN_WITH_SPEAKERS)}, ${citArg});
      const summary = add('meeting-summary markdown-body');
      renderMarkdownInto(summary, ${JSON.stringify(PERSIAN_WITH_SPEAKERS.replace(/\n(?=Speaker 3 قول)/, '  \n'))}, { aiLinkPolicy: true });
      return { answer: (${measureStarts})(answer), summary: (${measureStarts})(summary) };
    })()`, true);
  } catch (err) {
    result.error = err && err.stack ? err.stack : String(err);
  }

  process.stdout.write(`\nCHAT_RENDER_RESULT ${JSON.stringify(result)}\n`);
  app.exit(result.error ? 1 : 0);
}).catch((err) => {
  process.stdout.write(`\nCHAT_RENDER_RESULT ${JSON.stringify({ error: err && err.stack ? err.stack : String(err) })}\n`);
  app.exit(1);
});
