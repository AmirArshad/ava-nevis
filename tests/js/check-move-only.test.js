'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { literalLines } = require('../../scripts/lib/move-manifest');

const SCRIPTS = path.resolve(__dirname, '..', '..', 'scripts');
const MANIFEST = 'scripts/move-manifests/r9-01-parts.json';
const execFileAsync = promisify(execFile);

const SERVICE = `'use strict';

const fs = require('node:fs');

function createService({ now }) {
  let count = 0;

  // Reads one file.
  function readOne(name) {
    const text = fs.readFileSync(name, 'utf8');
    count += 1;
    return text;
  }

  function describe(name) {
    return \`file
      \${name}
  end\`;
  }

  return { describe, readOne, now };
}

module.exports = { createService };
`;

/** A repository outside the source tree, with src/service.js on its first commit. */
async function makeRepo(t, files = { 'src/service.js': SERVICE }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-move-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // No user or system git configuration: hooks, signing or autocrlf would change the result.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = async (...args) => (await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, env, encoding: 'utf8' })).stdout.trim();
  const repo = {
    root,
    git,
    read: (file) => fs.readFileSync(path.join(root, file), 'utf8'),
    write(file, content) {
      const absolute = path.join(root, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
    },
    edit: (file, from, to) => {
      const text = repo.read(file);
      assert.ok(text.includes(from), `${file} holds ${from}`);
      repo.write(file, text.replace(from, () => to));
    },
    async commit(message) {
      await git('add', '-A');
      await git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    },
    async run(script, ...args) {
      try {
        const result = await execFileAsync(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd: root, env, encoding: 'utf8' });
        return { status: 0, text: result.stdout + result.stderr };
      } catch (error) {
        return { status: error.code, text: error.stdout + error.stderr };
      }
    },
    check: (...args) => repo.run('check-move-only.js', ...args),
    apply: (...args) => repo.run('apply-move.js', MANIFEST, ...args),
  };
  await git('init', '-q');
  for (const [file, text] of Object.entries(files)) repo.write(file, text);
  await repo.commit('base');
  return repo;
}

const manifest = (overrides = {}, range = {}) => ({
  targets: [{
    path: 'src/parts.js',
    header: ["'use strict';", ''],
    ranges: [{ source: 'src/service.js', lines: '8-13', indent: -2, ...range }],
    footer: ['', 'module.exports = { readOne };'],
    ...overrides,
  }],
});

async function appliedRepo(t, value = manifest(), files = undefined) {
  const repo = await makeRepo(t, files);
  repo.write(MANIFEST, value);
  const applied = await repo.apply();
  assert.equal(applied.status, 0, applied.text);
  return repo;
}

function assertFails(result, pattern) {
  assert.equal(result.status, 1, result.text);
  assert.match(result.text, pattern);
}

describe('check-move-only', { concurrency: true }, () => {
  test('an applied move passes as working tree, index, commit and range, and prints its wiring', async (t) => {
    const repo = await appliedRepo(t);
    assert.equal(repo.read('src/parts.js'), [
      "'use strict';", '', '// Reads one file.', 'function readOne(name) {', "  const text = fs.readFileSync(name, 'utf8');",
      '  count += 1;', '  return text;', '}', '', 'module.exports = { readOne };', '',
    ].join('\n'));
    assert.doesNotMatch(repo.read('src/service.js'), /readFileSync|\n\n\n/);
    repo.edit('src/service.js', "const fs = require('node:fs');", "const { readOne } = require('./parts');");
    repo.write('tests/js/parts.test.js', '// pointed at the new file\n');

    assert.equal((await repo.check('--worktree')).status, 0);
    await repo.git('add', '-A');
    assert.equal((await repo.check('--staged')).status, 0);
    await repo.commit('move readOne');
    const result = await repo.check();
    assert.equal(result.status, 0, result.text);
    assert.match(result.text, /src\/service\.js:8-13 -> src\/parts\.js:3-8 \(indent -2\)/);
    assert.match(result.text, /\+ +1 \| 'use strict';/);
    assert.match(result.text, /\+ +10 \| module\.exports = \{ readOne \};/);
    assert.match(result.text, /- +3 \| const fs = require\('node:fs'\);/);
    assert.match(result.text, /Also changed, not shown:\n  tests\/js\/parts\.test\.js/);
    assert.match(result.text, /OK: 6 lines moved, wiring \+3 -1/);

    repo.write('src/other.js', 'later();\n');
    await repo.commit('not a move');
    const range = await repo.check('--range', 'HEAD~2..HEAD', '--summary');
    assert.equal(range.status, 0, range.text);
    assert.match(range.text, /not moves:\n  \w+ not a move/);
    assert.match(range.text, /1 move commits, 0 failed\. 6 lines moved, wiring \+3 -1/);
    assertFails(await repo.check(), /no new manifest/);
  });

  test('one changed character inside the moved text fails, and names the line', async (t) => {
    const repo = await appliedRepo(t);
    repo.edit('src/parts.js', 'count += 1;', 'count += 2;');
    assertFails(await repo.check('--worktree'), /not in src\/parts\.js unchanged[\s\S]*src\/service\.js:11: " {2}count \+= 1;"[\s\S]*src\/parts\.js:6: " {2}count \+= 2;"/);
    await repo.commit('move and edit');
    assertFails(await repo.check('HEAD'), /PROBLEM/);
    assertFails(await repo.check('--range', 'HEAD~1..HEAD'), /1 failed/);
  });

  test('a target that lacks part of a range fails', async (t) => {
    const repo = await appliedRepo(t);
    repo.edit('src/parts.js', '  return text;\n', '');
    assertFails(await repo.check('--worktree'), /not in src\/parts\.js unchanged/);
  });

  test('indentation must be the one the manifest gives', async (t) => {
    const repo = await appliedRepo(t);
    repo.write(MANIFEST, manifest({}, { indent: 0 }));
    assertFails(await repo.check('--worktree'), /Only the indentation differs: set "indent"/);
  });

  test('a whole or partial copy left in the source fails, and so does a second copy in the target', async (t) => {
    const repo = await appliedRepo(t);
    const cut = repo.read('src/service.js');
    repo.write('src/service.js', SERVICE);
    assertFails(await repo.check('--worktree'), /was moved, but a copy of it is in src\/service\.js/);
    repo.write('src/service.js', cut.replace('  return {', () => `${SERVICE.split('\n').slice(8, 12).join('\n')}\n  return {`));
    assertFails(await repo.check('--worktree'), /4 of its lines are also in src\/service\.js/);
    repo.write('src/service.js', cut);
    const target = repo.read('src/parts.js');
    repo.write('src/parts.js', target + target);
    assertFails(await repo.check('--worktree'), /copy of it is in src\/parts\.js/);
    repo.write('src/parts.js', target);
    repo.write('src/third.js', target);
    assertFails(await repo.check('--worktree'), /copy of it is in src\/third\.js/);
  });

  test('every other changed line in the source is printed, removed ones too', async (t) => {
    const repo = await appliedRepo(t);
    repo.edit('src/service.js', '  let count = 0;\n', '');
    repo.edit('src/service.js', 'return { describe, readOne, now };', 'return { describe, now };');
    repo.write('src/renderer/index.html', '<script src="parts.js"></script>\n');
    const { status, text } = await repo.check('--worktree');
    assert.equal(status, 0, text);
    assert.match(text, /- +\d+ \| {3}let count = 0;/);
    assert.match(text, /\+ +\d+ \| {3}return \{ describe, now \};/);
    assert.match(text, /src\/renderer\/index\.html\n +\+ +1 \| <script src="parts\.js">/);
  });

  test('ranges from several sources land in manifest order in several targets, also inside an existing file', async (t) => {
    const letters = (prefix) => Array.from({ length: 9 }, (_, index) => `${prefix}${index + 1}();\n`).join('');
    const repo = await appliedRepo(t, {
      targets: [
        { path: 'src/c.js', insertAfterLine: 2, header: ['// moved'], ranges: [{ source: 'src/b.js', lines: '8-9' }, { source: 'src/a.js', lines: '5\u20136, 1-2', before: [] }] },
        { path: 'src/new/d.js', ranges: [{ source: 'src/a.js', lines: '8' }] },
      ],
    }, { 'src/a.js': letters('a'), 'src/b.js': letters('b'), 'src/c.js': letters('c') });
    assert.match(repo.read('src/c.js'), /^c1\(\);\nc2\(\);\n\/\/ moved\nb8\(\);\nb9\(\);\na5\(\);\na6\(\);\n\na1\(\);\na2\(\);\nc3\(\);/);
    assert.equal(repo.read('src/a.js'), 'a3();\na4();\na7();\na9();\n');
    assert.equal(repo.read('src/new/d.js'), 'a8();\n');
    assert.equal((await repo.check('--worktree')).status, 0);
    repo.edit('src/c.js', 'b8();\nb9();\na5();\na6();\n', 'a5();\na6();\nb8();\nb9();\n');
    assertFails(await repo.check('--worktree'), /not in the order of the manifest/);
  });

  test('overlapping, impossible and misspelled manifests fail', async (t) => {
    const cases = [
      [manifest({}, { lines: '8-13, 13-14' }), /overlap/],
      [manifest({}, { lines: '20-900' }), /after the last line/],
      [manifest({}, { lines: '13-8' }), /not a line range/],
      [manifest({}, { source: 'src/none.js' }), /does not exist/],
      [manifest({}, { indentation: 2 }), /unknown key "indentation"/],
      [manifest({}, { lines: '3-8' }), /indented by less than 2 columns/],
      ['{', /not valid JSON/],
    ];
    await Promise.all(cases.map(async ([value, pattern]) => {
      const repo = await makeRepo(t);
      repo.write(MANIFEST, value);
      const applied = await repo.apply();
      assert.equal(applied.status, 1, applied.text);
      assert.equal(repo.read('src/service.js'), SERVICE);
      assertFails(await repo.check('--worktree'), pattern);
    }));
  });

  test('a line inside a multi-line string keeps its text when the block is re-indented', async (t) => {
    const repo = await appliedRepo(t, manifest({ footer: [] }, { lines: '15-19' }));
    assert.equal(repo.read('src/parts.js'), "'use strict';\n\nfunction describe(name) {\n  return `file\n      ${name}\n  end`;\n}\n");
    assert.equal((await repo.check('--worktree')).status, 0);
    repo.edit('src/parts.js', '\n  end`', '\nend`');
    assertFails(await repo.check('--worktree'), /keep lines inside a multi-line string as they were/);
  });

  test('string lines are found in JavaScript, Python and CSS, and other files refuse indent', () => {
    const lines = (text, file) => [...literalLines(text, file)];
    assert.deepEqual(lines('x(`a\nb${\n c\n}\nd`, "e\\\nf"); /* `\n */', 'a.js'), [2, 5, 6]);
    assert.deepEqual(lines([
      'def f():',
      '    """Doc.', // the next line is inside
      '    more"""', // 3
      "    # it's a comment",
      "    a = rb'''x", // the next line is inside
      "    \\''' '''", // 6
      '    b = f"""{c["k"]:>{', // code in a replacement field
      '        w}} {{', // the rest of the string starts on the next line
      '    }} {d', // 9
      '    } \'""" + \'e\\',
      '    f\'', // 11
      '    return (a,',
      '        b)',
    ].join('\n'), 'a.py'), [3, 6, 9, 11]);
    assert.deepEqual(lines('/* "\n */ a::before { content: "x\\\n y"; }\n', 'a.css'), [3]);
    assert.throws(() => literalLines('', 'a.sh'), /only supported/);
  });

  test('CSS and Python move too, and a source that is removed is checked', async (t) => {
    const repo = await appliedRepo(t, {
      targets: [
        { path: 'src/styles/one.css', ranges: [{ source: 'src/styles.css', lines: '1-3' }] },
        { path: 'src/styles/two.css', ranges: [{ source: 'src/styles.css', lines: '4-6' }] },
        { path: 'backend/cli.py', header: ['"""Command line."""', ''], ranges: [{ source: 'backend/tool.py', lines: '4-5' }] },
      ],
    }, {
      'src/styles.css': 'a {\n  color: red;\n}\nb {\n  color: blue;\n}\n',
      'backend/tool.py': 'import sys\n\n\ndef main():\n    return sys.argv\n',
    });
    assert.equal(repo.read('src/styles.css'), '');
    fs.rmSync(path.join(repo.root, 'src/styles.css'));
    await repo.commit('split the styles');
    const result = await repo.check();
    assert.equal(result.status, 0, result.text);
    assert.match(result.text, /wiring \+1 -0/);
  });

  test('a move still checks after it is cherry-picked onto another parent', async (t) => {
    const repo = await appliedRepo(t);
    const move = await repo.commit('move readOne');
    await repo.git('checkout', '-q', '-b', 'integration', 'HEAD~1');
    repo.write('src/unrelated.js', 'other();\n');
    await repo.commit('another lane');
    await repo.git('cherry-pick', move);
    const result = await repo.check();
    assert.equal(result.status, 0, result.text);
    assert.doesNotMatch(result.text, /unrelated/);
  });

  test('a CRLF checkout applies and checks like an LF one', async (t) => {
    const repo = await makeRepo(t);
    await repo.git('config', 'core.autocrlf', 'true');
    repo.write('src/service.js', SERVICE.replace(/\n/g, '\r\n'));
    repo.write(MANIFEST, manifest());
    const applied = await repo.apply();
    assert.equal(applied.status, 0, applied.text);
    assert.match(repo.read('src/parts.js'), /^'use strict';\r\n\r\n\/\/ Reads one file\.\r\n/);
    assert.equal((await repo.check('--worktree')).status, 0);
    await repo.commit('move on Windows');
    assert.equal((await repo.check()).status, 0);
  });

  test('apply refuses a changed file, warns about a comment left behind, and can run dry', async (t) => {
    const repo = await makeRepo(t);
    repo.write(MANIFEST, manifest({}, { lines: '9-13' }));
    const dry = await repo.apply('--dry-run');
    assert.equal(dry.status, 0, dry.text);
    assert.match(dry.text, /src\/service\.js:8, directly above the range 9-13, is a comment and stays behind/);
    assert.equal(fs.existsSync(path.join(repo.root, 'src/parts.js')), false);
    repo.edit('src/service.js', 'count += 1', 'count += 2');
    assertFails(await repo.apply(), /differs from HEAD/);
  });

  test('a commit without a usable parent and wrong arguments are explained', async (t) => {
    const repo = await makeRepo(t);
    assertFails(await repo.check(), /checked against one parent, this commit has 0/);
    assertFails(await repo.check('nothing'), /is not a commit/);
    assert.equal((await repo.check('--range', 'HEAD')).status, 2);
    assert.equal((await repo.check('--wat')).status, 2);
  });
});
