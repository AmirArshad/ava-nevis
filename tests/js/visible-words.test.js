'use strict';

/**
 * The page of the recordings is called "Library". This reads what a person can read or hear: the text and the spoken
 * attributes of the page, and every sentence in a string of the app, menus included. Names in the code are not read.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseJs, walk } = require('../../scripts/lib/js-source');
const { pythonCommand } = require('./python-command');

const ROOT = path.resolve(__dirname, '../..');

/** Words that stay, wherever they stand. */
const ALLOWED_WORDS = [
  /AvaNevis History/g, // Written in saved notes, and two apps match it word for word.
  /keep this recording in history/g, // Also in a saved note.
  /chat history/gi, // The ordinary sense: what was said in a chat.
];

/** Strings that nobody reads on the screen, by file and by how they begin. */
const ALLOWED = [
  // The text of saved notes and the patterns that find them. Older versions and the phone know these words only.
  ['src/main/recorder-service.js', 'Open History to continue with this recording.'],
  ['src/renderer/transcript-header-helpers.js', 'Open (?:AvaNevis again|History)'],
  ['backend/meetings/scan_import.py', '# Recording (?:Saved Before Quit|'],
  // What a scan writes to its log.
  ['backend/meetings/scan_sync.py', ': its recording is in History already'],
  ['backend/meetings/scan_sync.py', ', which is in History already'],
  // The line by which search/cli.py tells main that the index is busy. Main writes its own sentence.
  ['backend/search/cli.py', 'History index is busy: '],
  ['backend/search/history_index.py', 'History index '],
  ['backend/search/history_index.py', 'Warning: The history index '],
  // What the model is given, and a refusal of a request that the page never makes.
  ['backend/history_qa/qa_runner.py', 'Evidence passages from local recording history:'],
  ['backend/history_qa/query_parsing.py', 'Invalid history scope'],
  ['backend/history_qa/query_parsing.py', 'Missing history scope'],
];

/** A sentence that says it, or the bare name of the page. An ID such as "history-tab" is no sentence. */
function saysHistory(text) {
  const rest = ALLOWED_WORDS.reduce((left, words) => left.replace(words, ''), text).trim();
  return rest === 'History' || (/\s/.test(rest) && /(?<![\w.#/-])history(?![\w./-])/i.test(rest));
}

function files(folder, extension) {
  return fs.readdirSync(path.join(ROOT, folder), { recursive: true })
    .filter((name) => name.endsWith(extension))
    .map((name) => `${folder}/${name.split(path.sep).join('/')}`);
}

function pageWords() {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '');
  const spoken = [...html.matchAll(/\s(?:aria-label|aria-description|title|placeholder|alt)="([^"]*)"/g)];
  const shown = html.replace(/<[^>]*>/g, '\n').split('\n');
  return [...spoken.map((match) => match[1]), ...shown].map((text) => ['src/renderer/index.html', text.trim()]);
}

/** What goes to the console is read by nobody. */
function isConsoleCall(node) {
  return node.type === 'CallExpression' && node.callee.object?.name === 'console';
}

function scriptWords() {
  return files('src', '.js').flatMap((file) => {
    const tree = parseJs(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    const unread = [];
    walk(tree, (node) => { if (isConsoleCall(node)) unread.push(node); });
    const words = [];
    walk(tree, (node) => {
      const text = node.type === 'TemplateElement' ? node.value.cooked : node.type === 'Literal' && node.value;
      if (typeof text !== 'string' || unread.some((call) => node.start >= call.start && node.end <= call.end)) return;
      words.push([file, text]);
    });
    return words;
  });
}

/** Every string of the Python side except docstrings and the help of the command lines. */
const PYTHON_STRINGS = `
import ast, json, pathlib, sys
words = []
for name in sys.argv[1:]:
    tree = ast.parse(pathlib.Path(name).read_text(encoding='utf-8'))
    unread = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            unread.add(id(node.value))
        if isinstance(node, ast.keyword) and node.arg in ('help', 'description'):
            unread.update(id(child) for child in ast.walk(node.value))
    words += [[name, node.value] for node in ast.walk(tree)
              if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in unread]
print(json.dumps(words))
`;

function pythonWords() {
  const [python, ...args] = pythonCommand();
  const run = spawnSync(python, [...args, '-c', PYTHON_STRINGS, ...files('backend', '.py')],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('nothing a person reads or hears calls the Library "History"', () => {
  const seen = [...pageWords(), ...scriptWords(), ...pythonWords()]
    .filter(([file, text]) => saysHistory(text) && !ALLOWED.some(([name, start]) => file === name && text.startsWith(start)));
  assert.deepEqual(seen.map(([file, text]) => `${file}: ${text.trim()}`), []);
});
