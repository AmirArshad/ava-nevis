const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '../..');
const CI_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'ci.yml');
const RELEASE_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'build-release.yml');
const ciSource = fs.readFileSync(CI_WORKFLOW_PATH, 'utf8');
const releaseSource = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
const ci = yaml.load(ciSource);
const release = yaml.load(releaseSource);
const CACHE_ACTION = 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
const CACHE_RESTORE_ACTION = 'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9';

const DEPENDABOT_SKIP_CONDITION =
  "github.event_name != 'pull_request' || github.event.pull_request.user.login != 'dependabot[bot]'";

const NON_SCHEDULE_JOBS = [
  'test-backend-windows',
  'test-backend-macos',
  'package-macos',
  'package-windows',
  'test-frontend',
  'package-linux',
  'test-app',
  'test-frontend-linux',
  'test-backend-linux',
  'validate-docs',
];

const SCHEDULED_SECURITY_JOBS = [
  'changes',
  'security-audit',
  'optional-runtime-audit',
  'cargo-audit',
];

const DOCS_FILTERED_JOBS = [
  'test-backend-windows',
  'test-backend-macos',
  'package-macos',
  'package-windows',
  'test-frontend',
  'package-linux',
  'test-app',
  'test-frontend-linux',
  'test-backend-linux',
  'security-audit',
  'optional-runtime-audit',
  'cargo-audit',
];

function getStep(job, name) {
  const step = job.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `expected step ${name} in ${job.name}`);
  return step;
}

function lines(value) {
  return value.trim().split(/\r?\n/);
}

/** The value of a workflow text with `${{ }}` parts, for the few operators and names that ci.yml uses there. */
function evaluateWorkflowText(text, context) {
  return text.replace(/\$\{\{(.*?)\}\}/g, (_match, expression) => (
    String(new Function(...Object.keys(context), `return (${expression});`)(...Object.values(context)))
  ));
}

test('no push replaces another one that waits, and a newer push to a pull request does replace the older', () => {
  const run = (event_name, ref, sha) => {
    const github = { workflow: ci.name, event_name, ref, sha };
    return {
      group: evaluateWorkflowText(ci.concurrency.group, { github }),
      cancels: evaluateWorkflowText(ci.concurrency['cancel-in-progress'], { github }),
    };
  };
  const branch = 'refs/heads/release/1.0';
  // GitHub keeps one waiting run in a group: a third push would drop the second before it starts.
  const pushes = ['a1', 'b2', 'c3'].map((sha) => run('push', branch, sha));
  assert.equal(new Set(pushes.map((entry) => entry.group)).size, 3);
  assert.notEqual(run('workflow_dispatch', branch, 'a1').group, pushes[0].group, 'a manual run is no push');
  assert.notEqual(run('push', 'refs/heads/master', 'a1').group, pushes[0].group, 'the same commit on two branches');
  assert.equal(pushes[0].cancels, 'false');

  const older = run('pull_request', 'refs/pull/7/merge', 'd4');
  assert.deepEqual(run('pull_request', 'refs/pull/7/merge', 'e5'), older);
  assert.equal(older.cancels, 'true');
  assert.notEqual(run('pull_request', 'refs/pull/8/merge', 'd4').group, older.group);
});

test('only jobs that had no runner or lost it are started again', { skip: spawnSync('jq', ['--version']).status !== 0 && 'needs jq' }, () => {
  const workflow = yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'rerun-without-runner.yml'), 'utf8'));
  const [, filter] = workflow.jobs.rerun.steps[0].run.match(/jq -rs '([^']+)'/);
  const count = (...jobs) => {
    const result = spawnSync('jq', ['-rs', filter], { input: JSON.stringify({ jobs }), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const step = (status, conclusion = null) => ({ status, conclusion });
  const passed = { conclusion: 'success', steps: [step('completed', 'success')] };
  const noRunner = { conclusion: 'cancelled', steps: [] };
  // What GitHub reported for a job whose runner was killed.
  const lostRunner = { conclusion: 'failure', steps: [step('completed', 'success'), step('in_progress'), step('pending')] };
  const testFailure = { conclusion: 'failure', steps: [step('completed', 'failure'), step('completed', 'skipped')] };
  const failedThenLost = { conclusion: 'failure', steps: [step('completed', 'failure'), step('in_progress')] };
  const stopped = { conclusion: 'cancelled', steps: [step('completed', 'cancelled')] };
  assert.equal(count(passed, noRunner, lostRunner), '2 0');
  assert.equal(count(passed, testFailure, failedThenLost, stopped), '0 3');
  assert.equal(count(lostRunner, testFailure), '1 1');
});

test("macOS jobs use the owner's Mac only for the commit it is offered for, and never for a fork or a rerun", () => {
  const sha = 'a1'.repeat(20);
  const offer = `${sha}-0123456789abcdef`;
  const push = { run_attempt: 1, sha, event: {} };
  const pullRequest = (fork, head = sha) => (
    { run_attempt: 1, sha: 'f0'.repeat(20), event: { pull_request: { head: { sha: head, repo: { fork } } } } }
  );
  const runner = (text, github, MAC_RUNNER_OFFER, matrix = {}) => evaluateWorkflowText(
    // GitHub reads a missing property of a missing object as empty, and an empty value as ''.
    text.replaceAll('.pull_request.head', '.pull_request?.head'),
    { github, matrix, vars: { MAC_RUNNER_OFFER }, startsWith: (value, start) => (value ?? '').startsWith(start) },
  );
  for (const [id, hosted] of [['test-backend-macos', 'macos-15'], ['package-macos', 'macos-26']]) {
    const text = ci.jobs[id]['runs-on'];
    assert.equal(runner(text, push, offer), offer);
    assert.equal(runner(text, pullRequest(false), offer), offer);
    for (const [github, value] of [
      [push, undefined],
      [push, 'none'],
      [{ ...push, run_attempt: 2 }, offer],
      [{ ...push, sha: 'b2'.repeat(20) }, offer],
      [pullRequest(true), offer],
      [pullRequest(false, 'b2'.repeat(20)), offer],
    ]) assert.equal(runner(text, github, value), hosted, `${id}: ${JSON.stringify([github, value])}`);
  }
  // On a Mac this action installs Python for the whole computer.
  for (const job of [ci.jobs['test-backend-macos'], ci.jobs['package-macos'], release.jobs['build-installer']]) {
    assert.equal(getStep(job, 'Set up Python 3.14').if, "runner.environment == 'github-hosted'");
  }
  for (const build of [release.jobs['build-installer'], ci.jobs['test-app']]) for (const matrix of build.strategy.matrix.include) {
    const text = build['runs-on'];
    assert.equal(runner(text, push, offer, matrix), matrix.os === 'macOS' ? offer : matrix.runner);
    assert.equal(runner(text, push, 'none', matrix), matrix.runner);
    assert.equal(runner(text, { ...push, run_attempt: 2 }, offer, matrix), matrix.runner);
  }
  const app = ci.jobs['test-app'];
  for (const matrix of app.strategy.matrix.include) assert.equal(runner(app['runs-on'], pullRequest(true), offer, matrix), matrix.runner);
});

test("on the owner's Mac the macOS jobs use no cache of GitHub that brings nothing, and GitHub's Macs use them all", () => {
  const [tests, packaging, signedBuild] = [ci.jobs['test-backend-macos'], ci.jobs['package-macos'], release.jobs['build-installer']];
  const app = ci.jobs['test-app'];
  const cachesOn = (job, environment) => job.steps.filter((step) => {
    const context = { runner: { environment }, matrix: { os: 'macOS' } };
    const { cache = '' } = step.with ?? {};
    return (/^(actions\/cache|Swatinem\/rust-cache)[@/]/.test(step.uses) || evaluateWorkflowText(cache, context))
      && (step.if === undefined || evaluateWorkflowText(`\${{ ${step.if} }}`, context) === 'true');
  }).map((step) => step.name);
  assert.deepEqual(cachesOn(tests, 'github-hosted'), ['Set up Python 3.14', 'Set up Node.js', 'Cache verified build downloads']);
  assert.deepEqual(cachesOn(packaging, 'github-hosted'), [
    'Set up Python 3.14', 'Cache Swift helper build', 'Cache cargo', 'Cache Speakrs CPU smoke artifacts', 'Set up Node.js', 'Cache verified build downloads',
  ]);
  assert.deepEqual(cachesOn(signedBuild, 'github-hosted'), [
    'Set up Python 3.14', 'Cache cargo', 'Cache Swift helper build', 'Set up Node.js', 'Cache verified build downloads',
  ]);
  assert.deepEqual(cachesOn(app, 'github-hosted'), ['Set up Node.js', 'Set up Python 3.14', 'Cache cargo']);
  assert.deepEqual(cachesOn(tests, 'self-hosted'), []);
  assert.deepEqual(cachesOn(app, 'self-hosted'), []);
  // Without its cache the Swift helper is also built new there.
  assert.deepEqual(cachesOn(signedBuild, 'self-hosted'), []);
  // Both kinds of Mac find this one, so it is saved once for all.
  assert.deepEqual(cachesOn(packaging, 'self-hosted'), ['Cache Speakrs CPU smoke artifacts']);
});

test("on the owner's Mac the build downloads come from the folder that it keeps", (t) => {
  if (process.platform === 'win32') {
    t.skip('the step is a bash script of the macOS jobs');
    return;
  }
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'avanevis-ci-downloads-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [job, user] of [
    [ci.jobs['test-backend-macos'], 'Stage ffmpeg for the Python and JS tests'],
    [ci.jobs['package-macos'], 'Build packaged macOS app smoke test'],
    [release.jobs['build-installer'], 'Build installer (macOS)'],
  ]) {
    const step = getStep(job, "Use the build downloads that the owner's Mac keeps");
    assert.equal(step.if, "runner.environment != 'github-hosted'");
    assert.ok(job.steps.indexOf(step) < job.steps.indexOf(getStep(job, user)));
    assert.equal(job.env.AVANEVIS_DOWNLOAD_CACHE_DIR, '.cache/build-downloads');
    const added = (env) => {
      const GITHUB_ENV = path.join(root, 'env');
      fs.writeFileSync(GITHUB_ENV, '');
      const result = spawnSync('bash', ['-e', '-c', step.run], { env: { PATH: process.env.PATH, GITHUB_ENV, ...env }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return fs.readFileSync(GITHUB_ENV, 'utf8');
    };
    assert.equal(added({ MAC_CI_DOWNLOADS: '/kept/downloads' }), 'AVANEVIS_DOWNLOAD_CACHE_DIR=/kept/downloads\n');
    assert.equal(added({}), '', 'a Mac that keeps none uses the folder of the job');
  }
});

test('every job has a timeout so a hang ends long before the six-hour default', () => {
  for (const [name, workflow] of Object.entries({ ci, release })) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (job.uses) continue; // Reusable workflow calls set limits in the called workflow.
      assert.ok(
        Number.isInteger(job['timeout-minutes']) && job['timeout-minutes'] <= 150,
        `${name} job ${id} needs a timeout-minutes of at most 150`,
      );
    }
  }
});

test('all external action and reusable workflow references have immutable SHAs', () => {
  for (const workflow of [ci, release]) {
    for (const job of Object.values(workflow.jobs)) {
      for (const entry of [job, ...(job.steps ?? [])]) {
        if (!entry.uses || entry.uses.startsWith('./')) continue;
        assert.match(entry.uses, /^[^@]+@[0-9a-f]{40}$/, `${workflow.name}: ${entry.uses}`);
      }
    }
  }
});

test('CI covers pushes and PRs targeting release branches', () => {
  for (const event of ['push', 'pull_request']) {
    assert.deepEqual(ci.on[event].branches, ['master', 'main', 'release/*']);
  }
  assert.equal(ci.on.workflow_dispatch.inputs.qualify_installers.default, false);
  assert.equal('pull_request_target' in ci.on, false);
});

test('all CI workflow jobs skip Dependabot pull requests', () => {
  assert.ok(ci && ci.jobs && typeof ci.jobs === 'object');

  const jobNames = Object.keys(ci.jobs);
  assert.ok(jobNames.length > 0, 'ci.yml must define at least one job');

  for (const jobName of jobNames) {
    const job = ci.jobs[jobName];
    assert.equal(typeof job.if, 'string', `${jobName} must define a string if condition`);
    assert.ok(
      job.if.includes(DEPENDABOT_SKIP_CONDITION),
      `${jobName} must skip Dependabot pull_request runs (${job.if})`,
    );
  }

  for (const jobName of NON_SCHEDULE_JOBS) {
    assert.ok(ci.jobs[jobName], `expected job ${jobName} in ci.yml`);
    assert.ok(
      ci.jobs[jobName].if.includes("github.event_name != 'schedule'"),
      `${jobName} must continue skipping scheduled runs`,
    );
  }

  for (const jobName of SCHEDULED_SECURITY_JOBS) {
    assert.ok(ci.jobs[jobName], `expected job ${jobName} in ci.yml`);
    assert.equal(
      ci.jobs[jobName].if.includes("github.event_name != 'schedule'"),
      false,
      `${jobName} must continue running on schedule`,
    );
  }
});

test('docs-only and per-OS packaging path filters skip heavy builds safely while failing open', () => {
  const changesJob = ci.jobs.changes;
  assert.ok(changesJob, 'expected changes job in ci.yml');
  assert.equal(changesJob['runs-on'], 'ubuntu-latest');
  assert.equal(changesJob.outputs.docs_only, '${{ steps.filter.outputs.docs_only }}');
  assert.equal(changesJob.outputs.macos_packaging, '${{ steps.filter.outputs.macos_packaging }}');
  assert.equal(changesJob.outputs.windows_packaging, '${{ steps.filter.outputs.windows_packaging }}');
  assert.equal(changesJob.outputs.linux_packaging, '${{ steps.filter.outputs.linux_packaging }}');
  const filterStep = getStep(changesJob, 'Classify changed files');
  assert.equal(changesJob.outputs.rust_app, '${{ steps.filter.outputs.rust_app }}');
  assert.match(filterStep.run, /build\/\|native\/\(speakrs-cli\|speakrs-cpu-smoke\|tinyasr-cli\)\/\|legal\//);
  assert.match(filterStep.run, /swift\/\|requirements-macos/);
  assert.match(filterStep.run, /requirements-windows/);
  assert.match(filterStep.run, /requirements-linux/);

  assert.equal(
    getStep(ci.jobs['package-windows'], 'Verify bundled Windows Parakeet base runtime').run,
    'node scripts/verify-parakeet-base-runtime.js --platform win32 --arch x64 --resources dist/win-unpacked/resources',
  );

  for (const jobName of DOCS_FILTERED_JOBS) {
    const job = ci.jobs[jobName];
    const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
    assert.ok(needs.includes('changes'), `${jobName} must depend on changes`);
    assert.ok(
      job.if.includes("needs.changes.outputs.docs_only != 'true'"),
      `${jobName} must skip docs-only pushes/PRs`,
    );
  }

  assert.ok(
    ci.jobs['package-macos'].if.includes("needs.changes.outputs.macos_packaging == 'true'"),
    'package-macos must gate on macos_packaging output',
  );
  assert.ok(
    ci.jobs['package-windows'].if.includes("needs.changes.outputs.windows_packaging == 'true'"),
    'package-windows must gate on windows_packaging output',
  );
  assert.ok(
    ci.jobs['package-linux'].if.includes("needs.changes.outputs.linux_packaging == 'true'"),
    'package-linux must gate on linux_packaging output',
  );
  assert.ok(ci.jobs['test-app'].if.includes("needs.changes.outputs.rust_app == 'true'"), 'test-app must gate on rust_app output');
  for (const jobName of ['test-frontend', 'test-frontend-linux', 'test-backend-linux']) {
    assert.doesNotMatch(ci.jobs[jobName].if, /_packaging/, `${jobName} must run on every code push`);
  }
  // One job of each system saves the downloads. The others only read them.
  const usesOfDownloads = Object.entries(ci.jobs).flatMap(([id, job]) => (job.steps ?? [])
    .filter((step) => step.with?.key?.startsWith('build-downloads-'))
    .map((step) => [id, step.uses]));
  assert.deepEqual(Object.fromEntries(usesOfDownloads), {
    'test-backend-windows': CACHE_RESTORE_ACTION,
    'test-backend-macos': CACHE_RESTORE_ACTION,
    'package-macos': CACHE_ACTION,
    'package-windows': CACHE_ACTION,
    'test-frontend': CACHE_RESTORE_ACTION,
    'package-linux': CACHE_ACTION,
    'test-frontend-linux': CACHE_RESTORE_ACTION,
    'test-backend-linux': CACHE_RESTORE_ACTION,
  });
  assert.equal('needs' in ci.jobs['validate-docs'], false);
  assert.equal(ci.jobs['validate-docs'].if.includes('docs_only'), false);
});

test('release workflow does not trigger on pull_request events', () => {
  assert.ok(release && release.on && typeof release.on === 'object');
  assert.equal('pull_request' in release.on, false);
  assert.equal('pull_request_target' in release.on, false);
});

const PARALLEL = '-n 4 --dist worksteal --max-worker-restart=0 -rfEs';
const PARALLEL_PYTEST = `-m pytest tests/python ${PARALLEL}`;

test('the Windows Python tests run in four processes and with the pinned ffmpeg', () => {
  const job = ci.jobs['test-backend-windows'];
  assert.equal(getStep(job, 'Stage ffmpeg for the Python tests').run, 'node scripts/stage-test-ffmpeg.js');
  const commands = lines(getStep(job, 'Run Python unit tests').run);
  assert.ok(commands.includes("$staged = Join-Path $PWD 'build\\resources\\ffmpeg\\ffmpeg.exe'"));
  assert.ok(commands.includes('$env:PATH = "$(Split-Path $staged);$env:PATH"'));
  assert.match(commands.at(-4), /^if \(\$found -ne \$staged\) \{ throw /);
  assert.equal(commands.at(-1), `python -m pytest $files ${PARALLEL}`);
});

// tests/python/test_python_test_share.py shows that two halves leave no test file out.
test('the two Windows halves together run all Python tests, and the first one does the rest once', () => {
  const job = ci.jobs['test-backend-windows'];
  assert.deepEqual(job.strategy, { 'fail-fast': false, matrix: { half: [1, 2] } });
  assert.match(job.name, /\$\{\{ matrix\.half \}\}/);
  const commands = lines(getStep(job, 'Run Python unit tests').run);
  assert.equal(commands.at(-3), '$files = python scripts/python_test_share.py ${{ matrix.half }} 2');
  // Without files pytest would run all tests in both halves.
  assert.match(commands.at(-2), /^if \(\$LASTEXITCODE -ne 0\) \{ throw /);
  assert.deepEqual(job.steps.filter((step) => step.if).map((step) => [step.name, step.if]), [
    ['Verify native Windows build requirements closure', 'matrix.half == 1'],
    ['Qualify Windows ONNX telemetry and CPU VAD', "matrix.half == 1 && github.event_name == 'workflow_dispatch' && inputs.qualify_installers"],
    ['Validate Python syntax (recursive under backend/)', 'matrix.half == 1'],
    ['Smoke-check device manager', 'matrix.half == 1'],
  ]);
});

test('the Linux Python tests find the pinned ffmpeg on the PATH', () => {
  const job = ci.jobs['test-backend-linux'];
  assert.equal(getStep(job, 'Stage ffmpeg for the Python tests').run, 'node scripts/stage-test-ffmpeg.js');
  assert.deepEqual(lines(getStep(job, 'Run Python unit tests').run).slice(-2), [
    'export PATH="$PWD/build/resources/ffmpeg:$PATH"',
    'npm run test:python -- -rfEs',
  ]);
});

test('the two Windows halves together hold every JavaScript test file exactly once', (t) => {
  const os = require('node:os');
  const { DEFAULT_REPORTER_ARGS, buildNodeTestArgs, collectTestFiles, DEFAULT_TEST_DIR } = require('../../scripts/run-js-tests');
  const job = ci.jobs['test-frontend'];
  const { half: halves } = job.strategy.matrix;
  assert.equal(job.strategy['fail-fast'], false);
  assert.match(job.name, /\$\{\{ matrix\.half \}\}/);
  assert.deepEqual(job.steps.filter((step) => step.if).map((step) => [step.name, step.if]), [
    ['Validate JavaScript syntax under src/', 'matrix.half == 1'],
  ]);

  // Node itself chooses the files of a half: here from files with the same names that only say that they ran.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-ci-halves-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const files = collectTestFiles(DEFAULT_TEST_DIR);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), `require('node:fs').appendFileSync(process.env.SEEN, ${JSON.stringify(`${file}\n`)});`);
  }
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const ran = halves.map((half) => {
    const command = evaluateWorkflowText(getStep(job, 'Run frontend regression tests').run, { matrix: { half } });
    const [, options] = command.match(/^npm run test:js -- (.+)$/);
    const SEEN = path.join(root, `half-${half}.txt`);
    const args = ['--test', '--test-isolation=none', ...buildNodeTestArgs(options.split(' ')).slice(DEFAULT_REPORTER_ARGS.length)];
    const result = spawnSync(process.execPath, args, { cwd: root, env: { ...env, SEEN }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return lines(fs.readFileSync(SEEN, 'utf8'));
  });
  assert.ok(files.length > 300);
  assert.deepEqual(ran.flat().sort(), files);
  assert.ok(Math.abs(ran[0].length - ran[1].length) <= 1);
});

test('the Windows package job fails when a test that needs the prepared Python skips itself or is gone', () => {
  const job = ci.jobs['package-windows'];
  const step = getStep(job, 'Run the tests that need the prepared Windows Python');
  assert.ok(job.steps.indexOf(getStep(job, 'Build packaged app smoke test')) < job.steps.indexOf(step));
  // run-js-tests.test.js shows that this reporter ends the run with an error.
  const [, files] = step.run.match(
    /^npm run test:js -- --test-reporter=\.\/scripts\/required-tests-reporter\.js --test-reporter-destination=stdout (.+)$/,
  );
  assert.deepEqual(files.split(' '), ['tests/js/parakeet-runtime.test.js', 'tests/js/build-resource-manifest.test.js']);
  assert.deepEqual(Object.keys(step), ['name', 'shell', 'env', 'run']);
  const sources = files.split(' ').map((file) => fs.readFileSync(path.join(ROOT, file), 'utf8'));
  const required = lines(step.env.AVANEVIS_REQUIRED_TESTS);
  // Every test that needs build/resources/python is named.
  const needPrepared = sources.flatMap((source) => source.split(/^(?=test\()/m))
    .filter((block) => block.includes('../../build/resources/python')).map((block) => block.match(/^test\('([^']+)'/)[1]);
  assert.deepEqual(needPrepared, required);
});

test('the two Linux test jobs together run everything of test:all, each with the tools of its tests', () => {
  const { scripts } = require('../../package.json');
  const commands = ['test-frontend-linux', 'test-backend-linux']
    .flatMap((id) => ci.jobs[id].steps.flatMap((step) => (step.if ? [] : lines(step.run ?? ''))));
  // `npm test` is two steps here, because its JavaScript tests are split over two machines.
  for (const part of scripts['test:all'].replace('npm test', scripts.test).split(' && ')) {
    assert.ok(commands.some((command) => command.replace('xvfb-run -a ', '').startsWith(part)), part);
  }
  const frontend = ci.jobs['test-frontend-linux'];
  assert.equal(getStep(frontend, 'Stage ffmpeg for the JS tests').run, 'node scripts/stage-test-ffmpeg.js');
  assert.deepEqual(frontend.strategy.matrix, { half: [1, 2] });
  assert.equal(getStep(frontend, 'Run frontend regression tests').run, 'xvfb-run -a npm run test:js -- --test-shard=${{ matrix.half }}/2');
  assert.equal(getStep(frontend, 'Run frontend regression tests').env.AVANEVIS_TEST_FFMPEG, 'build/resources/ffmpeg/ffmpeg');
  // Tests of each language start programs of the other one, and some skip themselves without them.
  const python = (job) => lines(getStep(job, 'Install Python dependencies').run).at(-1);
  assert.match(python(frontend), /^pip install -r requirements-linux\.txt /);
  assert.equal(python(ci.jobs['test-backend-linux']), python(frontend));
  assert.equal(getStep(ci.jobs['test-backend-linux'], 'Set up Node.js').if, undefined);
});

test('the Linux jobs install the Ubuntu packages that the image lacks, and name the tools that they need', () => {
  const packageStep = getStep(ci.jobs['package-linux'], 'Install missing Ubuntu packages');
  const backend = ci.jobs['test-backend-linux'];
  assert.deepEqual(packageStep.env, {
    PACKAGES: 'libarchive-tools libpulse0 libfontconfig-dev libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev',
    TOOLS: 'bsdtar zstd fakeroot dpkg-deb',
  });
  assert.deepEqual(getStep(backend, 'Install missing Ubuntu packages'), { ...packageStep, env: { PACKAGES: 'libpulse0' } });
  const app = getStep(ci.jobs['test-app'], 'Install missing Ubuntu packages');
  assert.equal(app.run, packageStep.run);
  assert.equal(app.if, "matrix.os == 'Linux'");
  const qualification = getStep(backend, 'Qualify CPU ONNX VAD against the previous runtime');
  const strace = getStep(backend, 'Install strace');
  assert.deepEqual(strace, { name: 'Install strace', if: qualification.if, env: { PACKAGES: 'strace', TOOLS: 'strace' }, run: packageStep.run });
  assert.ok(backend.steps.indexOf(strace) < backend.steps.indexOf(qualification));
});

test('the package of the new app is made and records on each system', () => {
  const steps = ['package-macos', 'package-windows', 'package-linux'].map((id) => getStep(ci.jobs[id], 'Make the package of the new app and record with it'));
  assert.deepEqual(steps.map((step) => [step.env.PROGRAM, step.env.AVANEVIS_PACKAGE.replace('${{ github.workspace }}/dist/new-app/', '')]), [
    ['avanevis', 'AvaNevis.app/Contents/MacOS/AvaNevis'],
    ['avanevis.exe', 'AvaNevis/AvaNevis.exe'],
    ['avanevis', 'AvaNevis/avanevis'],
  ]);
  for (const step of steps) {
    assert.equal(step.run, steps[0].run);
    assert.doesNotMatch(step.run, /driver/, 'no package for people can be steered');
  }
});

test('the new app is checked on each system like before a commit, without a release build', () => {
  const job = ci.jobs['test-app'];
  assert.deepEqual(job.strategy.matrix.include.map((entry) => entry.os), ['Linux', 'Windows', 'macOS']);
  assert.equal(job.defaults.run['working-directory'], 'native/app');
  assert.deepEqual(job.steps.map((step) => step.run).filter((run) => run?.startsWith('cargo ')), [
    'cargo fmt --all --check',
    'cargo clippy --workspace --all-targets --locked -- -D warnings',
    'cargo test --workspace --locked',
  ]);
  // Without these the helper that the tests start ends at once.
  const helper = getStep(job, 'Install what the helper needs');
  assert.equal(helper['working-directory'], '.');
  assert.match(helper.run, /npm ci[^]*pip install \$\{\{ matrix\.python_packages \}\}/);
  assert.ok(job.steps.indexOf(helper) < job.steps.indexOf(getStep(job, 'Run the tests')));
  for (const { python_packages: packages } of job.strategy.matrix.include) {
    for (const [file] of packages.matchAll(/requirements-\S+/g)) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
  }
  const toolchain = fs.readFileSync(path.join(ROOT, 'native', 'app', 'rust-toolchain.toml'), 'utf8');
  assert.ok(toolchain.includes(`channel = "${getStep(job, 'Install Rust toolchain').with.toolchain}"`));
  // The check for leaks is a feature of GPUI, and not a variable that a job could forget.
  assert.match(fs.readFileSync(path.join(ROOT, 'native', 'app', 'crates', 'window', 'Cargo.toml'), 'utf8'), /^gpui = .*"leak-detection"/m);
});

test('each package job checks the format and the lints of all Rust tools that are packed, after fetching their source', () => {
  for (const id of ['package-macos', 'package-windows', 'package-linux']) {
    const { steps } = ci.jobs[id];
    const step = getStep(ci.jobs[id], 'Check the format and the lints of the two Rust tools');
    assert.equal(step.shell, 'bash');
    assert.match(step.run, /for tool in speakrs-cli speakrs-cpu-smoke tinyasr-cli; do/);
    assert.match(step.run, /cargo fmt --check && cargo clippy .* -- -D warnings/);
    assert.equal(steps.indexOf(step), steps.indexOf(getStep(ci.jobs[id], 'Test tinyasr-cli')) + 1);
    assert.equal(getStep(ci.jobs[id], 'Install Rust toolchain').with.components, 'rustfmt, clippy');
  }
});

test('Ubuntu packages come from the lists of the image, and a slow server gets one more try with new lists', (t) => {
  if (process.platform === 'win32') {
    t.skip('the step is a bash script of the Linux jobs');
    return;
  }
  const step = getStep(ci.jobs['package-linux'], 'Install missing Ubuntu packages');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'avanevis-ci-apt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Stands in for apt-get and its time limit: notes the call, and lets the first downloads fail.
  fs.writeFileSync(path.join(root, 'sudo'), `#!/bin/bash
[ "$1" = timeout ] && { limit="$4 s: "; shift 4; }
echo "$limit$*" >> "$CALLS"
[[ "$*" != *--download-only* ]] || [ "$(grep -c download-only "$CALLS")" -gt "$FAILING" ]
`, { mode: 0o755 });
  const run = (failing, tools) => {
    const CALLS = path.join(root, `calls-${failing}-${tools}`);
    const result = spawnSync('bash', ['--norc', '-e', '-c', step.run], {
      env: { HOME: root, PATH: `${root}:/usr/bin:/bin`, CALLS, FAILING: String(failing), PACKAGES: 'one two', TOOLS: tools }, encoding: 'utf8',
    });
    const calls = lines(fs.readFileSync(CALLS, 'utf8')).map((call) => call.replace('-y --no-install-recommends ', ''));
    return { status: result.status, output: result.stdout, calls };
  };
  const install = 'apt-get install --no-download one two';
  const first = ['60 s: apt-get install --download-only one two'];
  const second = [...first, '300 s: apt-get update', '300 s: apt-get install --download-only one two'];
  assert.deepEqual(run(0, 'bash').calls, [...first, install]);
  assert.equal(run(0, 'bash').status, 0);
  assert.deepEqual(run(1, 'bash').calls, [...second, install]);
  const failed = run(2, 'bash');
  assert.deepEqual(failed.calls, second);
  assert.notEqual(failed.status, 0);
  const withoutTool = run(0, 'bash no-such-tool');
  assert.equal(withoutTool.status, 1);
  assert.match(withoutTool.output, /^::error::no-such-tool is missing/m);
});

test('the Linux package job tests the Speakrs program that it built, and fails when it is missing', () => {
  const job = ci.jobs['package-linux'];
  const step = getStep(job, 'Test the built Speakrs CLI');
  const { env } = step;
  const { run } = getStep(job, 'Verify product Speakrs rejects CPU and fast modes');
  assert.equal(env.SPEAKRS_TEST_CLI_PATH, `\${{ github.workspace }}/${run.split(' ').at(-1)}`);
  assert.equal(lines(step.run).at(-1), 'python -m pytest tests/python/test_speakrs_cli_contract.py -rfEs');
  const build = getStep(job, 'Build speakrs-cli Linux x86_64 release (non-GPU structural check)');
  assert.ok(job.steps.indexOf(build) < job.steps.indexOf(step));
});

test('each hosted system runs the recorder of its own, and the three together run all of them', () => {
  for (const [job, step, runner] of [
    ['test-backend-windows', 'Run Python unit tests', /^windows/],
    ['test-backend-macos', 'Run Python unit tests', /'macos-\d+' \}\}$/],
    ['test-backend-linux', 'Run Python unit tests', /^ubuntu/],
  ]) {
    assert.match(ci.jobs[job]['runs-on'], runner);
    assert.equal(getStep(ci.jobs[job], step).env.AVANEVIS_OWN_RECORDER_ONLY, '1');
  }
});

/** The steps of the macOS test job that run on one kind of Mac after a good set-up, or after `failed` steps. */
function macosTestSteps(environment, { ffmpeg = 'success', cancelled = false, failed = false } = {}) {
  const job = ci.jobs['test-backend-macos'];
  const staging = getStep(job, 'Stage ffmpeg for the Python and JS tests');
  return job.steps.slice(job.steps.indexOf(staging) + 1).filter((step) => {
    if (step.wait) return true; // GitHub: a wait step always runs.
    const condition = (step.if ?? 'true').replace(/^\$\{\{|\}\}$/g, '');
    if (!condition.includes('cancelled()') && (failed || cancelled || ffmpeg !== 'success')) return false;
    return evaluateWorkflowText(`\${{${condition}}}`, {
      cancelled: () => cancelled,
      runner: { environment },
      steps: { [staging.id]: { outcome: ffmpeg } },
    }) === 'true';
  });
}

test('the macOS job stages the pinned ffmpeg, then runs both test suites', () => {
  const job = ci.jobs['test-backend-macos'];
  const names = job.steps.map((step) => step.name);
  const stage = 'Stage ffmpeg for the Python and JS tests';
  assert.equal(getStep(job, stage).run, 'node scripts/stage-test-ffmpeg.js');
  const order = ['Install Node dependencies', 'Cache verified build downloads', stage, 'Run frontend regression tests'];
  assert.deepEqual(names.filter((name) => order.includes(name)), order);
  const javaScriptTests = getStep(job, 'Run frontend regression tests');
  const command = (environment) => evaluateWorkflowText(javaScriptTests.run, { runner: { environment } });
  assert.equal(command('github-hosted'), 'npm run test:js -- --test-concurrency=3');
  assert.equal(command('self-hosted'), 'npm run test:js -- --test-concurrency=4');
  assert.equal(javaScriptTests.env.AVANEVIS_TEST_FFMPEG, 'build/resources/ffmpeg/ffmpeg');
});

test("each kind of Mac runs the Python tests once, and the owner's Mac runs them beside the JavaScript tests", () => {
  const isPython = (step) => step.run?.includes('-m pytest tests/python ');
  const hosted = macosTestSteps('github-hosted');
  const own = macosTestSteps('self-hosted');
  for (const steps of [hosted, own]) {
    assert.equal(steps.filter(isPython).length, 1);
    assert.equal(steps.filter((step) => step.name === 'Run frontend regression tests').length, 1);
  }
  const [inTurn, beside] = [hosted.find(isPython), own.find(isPython)];
  assert.equal(inTurn.background, undefined);
  assert.equal(beside.background, true);
  assert.equal(beside['continue-on-error'], undefined);
  assert.equal(beside.run, inTurn.run);
  assert.deepEqual([inTurn.env.PROCESSES, beside.env.PROCESSES], [4, 8]);
  // The job counts their result before the steps that follow.
  const order = own.map((step) => step.wait ?? step.id ?? step.name);
  assert.deepEqual(order.slice(order.indexOf(beside.id), order.indexOf(beside.id) + 3), [beside.id, 'Run frontend regression tests', beside.id]);
});

test('every macOS step after the test suites also runs after failed tests, but not after a failed set-up or a cancel', () => {
  for (const environment of ['github-hosted', 'self-hosted']) {
    const names = (options) => macosTestSteps(environment, options).filter((step) => !step.wait).map((step) => step.name);
    const all = names();
    const later = all.slice(all.indexOf('Run frontend regression tests') + 1);
    assert.equal(later.length, environment === 'github-hosted' ? 4 : 3);
    assert.deepEqual(names({ failed: true }), later);
    assert.deepEqual(names({ ffmpeg: 'failure' }), []);
    assert.deepEqual(names({ ffmpeg: 'skipped' }), []);
    assert.deepEqual(names({ cancelled: true }), []);
  }
});

test('the macOS Python test step fails instead of skipping when it would not use the staged ffmpeg', (t) => {
  if (process.platform === 'win32') {
    t.skip('the step is a bash script of the macOS job');
    return;
  }
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const step = getStep(ci.jobs['test-backend-macos'], 'Run Python unit tests');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-ci-ffmpeg-')));
  const script = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  };
  try {
    const tools = path.join(root, 'tools');
    const staged = path.join(root, 'build', 'resources', 'ffmpeg', 'ffmpeg');
    // Stands in for Python: answers the ffmpeg lookup from the PATH, and says when the tests start.
    script(path.join(tools, 'python'), 'if [ "$1" = -c ]; then command -v ffmpeg || echo None; else echo "tests started: $*"; fi');
    // GitHub runs a step without a named shell as "bash -e". With -c, bash takes the stdin that Node
    // gives it for a remote login and reads ~/.bashrc, which can change the PATH. --norc stops that.
    fs.writeFileSync(path.join(root, '.bashrc'), 'echo "read .bashrc"; exit 9\n');
    const run = () => spawnSync('bash', ['--norc', '-e', '-c', step.run], {
      cwd: root,
      env: { HOME: root, PATH: `${tools}:/usr/bin:/bin`, PROCESSES: '4' },
      encoding: 'utf8',
    });

    script(path.join(tools, 'ffmpeg'), 'exit 0');
    const other = run();
    assert.equal(other.status, 1, other.stdout);
    assert.match(other.stdout, /^::error::.*would use: .*tools\/ffmpeg$/m);
    assert.doesNotMatch(other.stdout, /tests started/);

    script(staged, 'exit 0');
    const pinned = run();
    assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
    assert.ok(lines(pinned.stdout).includes(`tests started: ${PARALLEL_PYTEST}`), pinned.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Swift helper caches use the same source and toolchain inputs in CI and release', () => {
  const ciJob = ci.jobs['package-macos'];
  const releaseJob = release.jobs['build-installer'];
  const ciCache = getStep(ciJob, 'Cache Swift helper build');
  const releaseCache = getStep(releaseJob, 'Cache Swift helper build');
  for (const [job, cache] of [[ciJob, ciCache], [releaseJob, releaseCache]]) {
    assert.equal(cache.id, 'swift-cache');
    assert.equal(cache.uses, CACHE_ACTION);
    assert.equal(cache.with.path, 'swift/AudioCaptureHelper/.build');
    assert.match(cache.with.key, /^swift-helper-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-/);
    assert.ok(cache.with.key.includes("hashFiles('swift/AudioCaptureHelper/**', '!swift/AudioCaptureHelper/.build/**')"));
    assert.ok(cache.with.key.includes('steps.swift-toolchain.outputs.fingerprint'));
    assert.equal('restore-keys' in cache.with, false);
    const fingerprint = getStep(job, 'Identify Swift toolchain');
    assert.equal(fingerprint.id, 'swift-toolchain');
    assert.match(fingerprint.run, /swift --version/);
    assert.match(fingerprint.run, /xcodebuild -version/);
    assert.match(fingerprint.run, /xcrun --sdk macosx --show-sdk-build-version/);
    assert.ok(job.steps.indexOf(fingerprint) < job.steps.indexOf(cache));
  }
  assert.equal(releaseCache.with.key, ciCache.with.key);
  assert.equal(releaseCache.if, "matrix.os == 'macOS' && runner.environment == 'github-hosted'");
  const smoke = getStep(ciJob, 'Build Swift AudioCaptureHelper');
  assert.ok(ciJob.steps.indexOf(ciCache) < ciJob.steps.indexOf(smoke));
  assert.match(smoke.run, /swift build -c release --arch arm64/);
  assert.match(smoke.run, /strip -o "\$STRIPPED" "\$BINARY"/);
  const macAppBuild = getStep(ciJob, 'Build packaged macOS app smoke test');
  assert.equal(macAppBuild.env.AVANEVIS_SKIP_SWIFT_BUILD, '1');
  assert.equal(macAppBuild.env.AVANEVIS_SKIP_SPEAKRS_BUILD, '1');
  assert.equal(getStep(ci.jobs['package-windows'], 'Build packaged app smoke test').env.AVANEVIS_SKIP_SPEAKRS_BUILD, '1');
  assert.deepEqual(getStep(ci.jobs['package-linux'], 'Build Linux unpacked, AppImage, pacman, and deb packages').env, {
    AVANEVIS_SKIP_SPEAKRS_BUILD: '1',
    XZ_DEFAULTS: '-T0',
  });
  const macReleaseBuild = getStep(releaseJob, 'Build installer (macOS)');
  assert.match(macReleaseBuild.run, /AVANEVIS_SKIP_SWIFT_BUILD=1/);
  assert.match(macReleaseBuild.run, /AVANEVIS_SKIP_SWIFT_BUILD=0/);
});

test('security-audit consolidates Python build pin audits on ubuntu-latest while keeping native host closure checks', () => {
  const secJob = ci.jobs['security-audit'];
  assert.deepEqual(
    secJob.strategy.matrix.include.map((entry) => ({ label: entry.label, runner: entry.runner, kind: entry.kind })),
    [
      { label: 'npm', runner: 'ubuntu-latest', kind: 'npm' },
      { label: 'python-build-pins', runner: 'ubuntu-latest', kind: 'pip' },
    ],
  );
  assert.equal(
    getStep(secJob, 'Check the build pins are the complete resolved closure').run,
    'python scripts/check-build-requirements-closure.py windows macos linux',
  );
  const auditStep = getStep(secJob, 'Audit pinned Python build dependencies');
  assert.match(auditStep.run, /for target in windows macos linux; do/);
  assert.match(auditStep.run, /python scripts\/pip_audit_inventory\.py "requirements-\$\{target\}-build\.txt"/);

  assert.equal(
    getStep(ci.jobs['test-backend-windows'], 'Verify native Windows build requirements closure').run,
    'python scripts/check-build-requirements-closure.py windows',
  );
  assert.equal(
    getStep(ci.jobs['test-backend-macos'], 'Verify native macOS build requirements closure').run,
    'python scripts/check-build-requirements-closure.py macos',
  );

  // One-off ONNX 1.31.1 vs 1.32.0 qualification stays runnable via workflow_dispatch qualify_installers.
  assert.equal(
    getStep(ci.jobs['test-backend-linux'], 'Qualify CPU ONNX VAD against the previous runtime').if,
    "github.event_name == 'workflow_dispatch' && inputs.qualify_installers",
  );
});

test('audit caches keep tool versions pinned and preserve the bootstrap audit and canary', () => {
  const cargoJob = ci.jobs['cargo-audit'];
  const cargoInstall = getStep(cargoJob, 'Install pinned cargo-audit');
  assert.match(cargoInstall.run, /\[\[ -x "\$audit" \]\] && version=\$\("\$audit" --version\) && \[\[ "\$version" == 'cargo-audit 0\.22\.2' \]\]/);
  assert.match(cargoInstall.run, /cargo install cargo-audit --version 0\.22\.2 --locked/);

  for (const name of ['security-audit', 'optional-runtime-audit']) {
    const job = ci.jobs[name];
    const install = getStep(job, 'Install pinned audit tooling');
    assert.equal(install.run, 'python -m pip install pip-audit==2.10.1');
  }
  const runtimeAudit = ci.jobs['optional-runtime-audit'];
  const auditParakeetStep = getStep(runtimeAudit, 'Audit Parakeet wheel locks and the bootstrap pip wheel');
  for (const id of [
    'parakeet-linux-cpu',
    'parakeet-linux-cuda',
    'parakeet-macos-metal',
    'parakeet-windows-cpu',
    'parakeet-windows-cuda',
    'bootstrap',
  ]) {
    assert.ok(auditParakeetStep.run.includes(id), `optional-runtime-audit must audit ${id}`);
  }
  assert.match(auditParakeetStep.run, /Inventory list drifted from audited set/);
  assert.match(getStep(runtimeAudit, 'Canary - an intentionally vulnerable lock must produce findings').run, /--expect-findings/);
});

test('Windows workflows verify checked-in Store artwork offline before packaging', () => {
  const ciJob = ci.jobs['package-windows'];
  const releaseJob = release.jobs['build-installer'];
  for (const [job, buildStep] of [
    [ciJob, 'Build packaged app smoke test'],
    [releaseJob, 'Build installer (Windows)'],
  ]) {
    const verifier = getStep(job, 'Verify offline MSIX assets');
    assert.equal(verifier.run, 'node scripts/verify-msix-packaging.js --assets');
    assert.ok(job.steps.indexOf(verifier) < job.steps.indexOf(getStep(job, buildStep)));
  }
  assert.equal(getStep(releaseJob, 'Verify offline MSIX assets').if, "matrix.os == 'Windows'");
  const icon = getStep(releaseJob, 'Verify committed Windows installer icon');
  assert.equal(icon.if, "matrix.os == 'Windows'");
  assert.match(icon.run, /Get-Item -LiteralPath 'build\/icon\.ico' -ErrorAction Stop/);
  assert.match(icon.run, /\$icon\.PSIsContainer -or \$icon\.Length -le 0/);
  assert.match(icon.run, /throw /);
  assert.doesNotMatch(releaseSource, /icons8|placeholder icon/i);
});

test('release keeps the installer and updater inventory, verified legal assets, and signing gates', () => {
  const build = release.jobs['build-installer'];
  const patterns = build.strategy.matrix.include.flatMap((item) => lines(item['artifact-path']));
  assert.deepEqual(patterns, [
    'dist/AvaNevis-Setup-*.exe',
    'dist/AvaNevis-Setup-*.exe.blockmap',
    'dist/latest.yml',
    'dist/AvaNevis-Setup-*.dmg',
    'dist/AvaNevis-Setup-*.dmg.blockmap',
    'dist/AvaNevis-Setup-*.zip',
    'dist/AvaNevis-Setup-*.zip.blockmap',
    'dist/latest-mac.yml',
    'dist/AvaNevis-Setup-*.AppImage',
    'dist/AvaNevis-Setup-*.pkg.tar.zst',
    'dist/AvaNevis-Setup-*.deb',
    'dist/latest-linux.yml',
  ]);
  assert.equal(getStep(build, 'Upload installer artifacts').with.path, '${{ matrix.artifact-path }}');
  assert.match(build.env.AVANEVIS_REQUIRE_SIGNED_RELEASE, /inputs\.require_signed_release.*vars\.REQUIRE_SIGNED_RELEASE/);
  assert.equal(getStep(build, 'Notarize and staple macOS DMG').run, 'bash scripts/notarize-macos-dmg.sh');
  const legal = release.jobs['stage-release-legal'];
  assert.equal(getStep(legal, 'Stage release legal assets').run, 'node scripts/stage-release-legal-assets.js');
  const publish = release.jobs['publish-release'];
  assert.ok(publish.needs.includes('build-installer'));
  assert.ok(publish.needs.includes('verify-speakrs-release-artifacts'));
  assert.ok(publish.needs.includes('stage-release-legal'));
  const collect = getStep(publish, 'Collect release assets');
  for (const artifact of patterns) {
    const collectedName = path.posix.basename(artifact).replace('AvaNevis-Setup-*', '${installer}');
    assert.ok(collect.run.includes(`/${collectedName}"`), `release must collect ${artifact}`);
  }
  assert.equal([...collect.run.matchAll(/^cp "\$\w+" release-upload\/$/gm)].length, patterns.length);
  assert.deepEqual(lines(getStep(publish, 'Create or update GitHub Release').with.files), [
    'release-upload/*',
    'release-legal/legal/ffmpeg-8.1.2.tar.xz',
    'release-legal/legal/THIRD_PARTY_NOTICES.md',
    'release-legal/avanevis-legal-${{ steps.collect_assets.outputs.version }}.zip',
  ]);
  assert.equal(getStep(publish, 'Create or update GitHub Release').with.draft, true);
  assert.equal(release.env.ORT_DISABLE_TELEMETRY, '1');
  const winParakeetStep = getStep(build, 'Verify bundled Windows Parakeet base runtime');
  assert.equal(winParakeetStep.if, "matrix.os == 'Windows'");
  assert.equal(
    winParakeetStep.run,
    'node scripts/verify-parakeet-base-runtime.js --platform win32 --arch x64 --resources dist/win-unpacked/resources',
  );
  const tagPreflight = getStep(release.jobs['verify-speakrs-release-artifacts'], 'Verify tag version parity and release notes');
  assert.equal(tagPreflight.if, "startsWith(github.ref, 'refs/tags/')");
  assert.match(tagPreflight.run, /package-lock\.json/);
  assert.match(tagPreflight.run, /docs\/releases\/v\$\{tag_version\}\.md/);
});

test('the Windows package is checked after the build and before anything uses it, signed or not', () => {
  const appCode = {
    name: "Verify the app's own code in the Windows package",
    run: 'node scripts/verify-packaged-app-code.js --resources dist/win-unpacked/resources',
  };
  const updateFile = {
    name: 'Verify the Windows update file against the installer',
    run: 'node scripts/verify-windows-update-metadata.js',
  };
  const releaseJob = release.jobs['build-installer'];
  const ciJob = ci.jobs['package-windows'];
  const inRelease = "matrix.os == 'Windows'";
  for (const [job, step, condition, after, before] of [
    [releaseJob, appCode, inRelease, 'Build installer (Windows)', 'Wait for the upload of the installer artifacts'],
    [releaseJob, updateFile, inRelease, 'Build installer (Windows)', 'Wait for the upload of the installer artifacts'],
    [ciJob, appCode, undefined, 'Build packaged app smoke test', 'Verify Windows NSIS install and uninstall'],
  ]) {
    // The whole step: a further key could skip it, or let the job go on after a failure.
    assert.deepEqual(getStep(job, step.name), condition ? { ...step, if: condition } : step);
    const place = (name) => job.steps.indexOf(getStep(job, name));
    assert.ok(place(after) < place(step.name) && place(step.name) < place(before));
  }
});

test('every installer build tests tinyasr-cli first and starts the packaged one at the end', () => {
  for (const [job, resources] of [
    [ci.jobs['package-windows'], 'dist/win-unpacked/resources'],
    [ci.jobs['package-linux'], 'dist/linux-unpacked/resources'],
    [ci.jobs['package-macos'], null],
    [release.jobs['build-installer'], "dist/${{ matrix.os == 'Windows' && 'win' || 'linux' }}-unpacked/resources"],
  ]) {
    const place = (part) => job.steps.findIndex((step) => step.run?.includes(part));
    assert.ok(place('npm ci') < place('node build/tinyasr-cli.js test'));
    if (resources) assert.ok(place('node build/tinyasr-cli.js test') < place(`node scripts/verify-tinyasr-packaging.js --resources ${resources}`));
  }
  const mac = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'verify-macos-packaged-app.sh'), 'utf8');
  assert.match(mac, /^node scripts\/verify-tinyasr-packaging\.js --resources "\$APP_PATH\/Contents\/Resources"$/m);
});

test('the installers are uploaded beside the checks, after everything that changes them', () => {
  const { steps } = release.jobs['build-installer'];
  const upload = steps.find((step) => step.name === 'Upload installer artifacts');
  assert.equal(upload.background, true);
  assert.equal(upload.if, undefined);
  assert.equal(steps.filter((step) => step.background).length, 1);
  const wait = steps.findIndex((step) => step.wait === upload.id);
  const start = steps.indexOf(upload);
  const before = steps.slice(0, start).map((step) => step.name);
  // The notarize step moves the macOS files to dist/ only after Apple has answered.
  for (const name of ['Build installer (Windows)', 'Build installer (macOS)', 'Notarize and staple macOS DMG', 'Build installers (Linux)']) {
    assert.ok(before.includes(name), name);
  }
  // Every check has its place between the two, so that its result counts before the job ends.
  assert.deepEqual(steps.slice(start + 1, wait).map((step) => step.name), [
    'Verify packaged Speakrs CLI and fixture',
    'Verify the packaged TinyASR program',
    'Verify Windows packaged Python trims',
    "Verify the app's own code in the Windows package",
    'Verify bundled Windows Parakeet base runtime',
    'Verify the Windows update file against the installer',
    'Verify Windows Authenticode signatures',
    'Verify packaged macOS app smoke checks',
    'Clean up macOS notarization API key',
    'Verify packaged macOS installer',
    'Verify packaged Linux artifacts',
    'Verify package version matches tag',
  ]);
  // It could let the job go on after a failure.
  for (const step of steps) assert.equal('continue-on-error' in step, false, step.name);
  for (const [name, os] of [['Notarize and staple macOS DMG', 'macOS'], ['Verify packaged macOS app smoke checks', 'macOS'],
    ['Verify packaged macOS installer', 'macOS'], ['Verify packaged Linux artifacts', 'Linux']]) {
    assert.equal(getStep(release.jobs['build-installer'], name).if, `matrix.os == '${os}'`);
  }
});

test('a build that fails or is cancelled leaves a note instead of its installers, under a name that warns', () => {
  const { steps, strategy } = release.jobs['build-installer'];
  const upload = getStep(release.jobs['build-installer'], 'Upload installer artifacts');
  const [note, replace] = steps.slice(steps.findIndex((step) => step.wait === upload.id) + 1);
  assert.equal(steps.at(-1), replace);
  assert.equal(note.if, replace.if);
  const runs = (passed, outcome) => evaluateWorkflowText(note.if.replaceAll('installer-upload', 'upload'), {
    success: () => passed, contains: (list, value) => list.includes(value), fromJSON: JSON.parse, steps: { upload: { outcome } },
  });
  assert.equal(runs(true, 'success'), 'false');
  // success() is also false in a cancelled job.
  for (const outcome of ['success', 'failure', 'cancelled']) assert.equal(runs(false, outcome), 'true', outcome);
  for (const outcome of ['skipped', undefined]) assert.equal(runs(false, outcome), 'false', 'a build that failed before the upload has nothing to replace');

  assert.equal(replace.uses, upload.uses);
  assert.ok(note.run.endsWith(`> ${replace.with.path}`));
  assert.equal(replace.with.name, upload.with.name);
  assert.equal(replace.with.overwrite, true);
  assert.equal(upload.with.overwrite, true, 'a second attempt meets what the first one left');
  assert.equal(replace.with['retention-days'], upload.with['retention-days']);

  // When the computer of the job is gone, nothing can replace the files, and only the name warns.
  const download = getStep(release.jobs['publish-release'], 'Download installer artifacts').with;
  const collect = getStep(release.jobs['publish-release'], 'Collect release assets').run;
  const names = strategy.matrix.include.map((item) => item['artifact-name']);
  for (const name of names) {
    assert.match(name, /^avanevis-installer-(windows|macos|linux)-unchecked-unless-job-passed$/);
    assert.ok(name.startsWith(download.pattern.replace(/\*$/, '')));
  }
  const folders = [...collect.matchAll(/="release-artifacts\/([^/]+)\//g)].map((match) => match[1]);
  assert.deepEqual([...new Set(folders)].toSorted(), names.toSorted());
});

test('installers of a manual run stay long enough to try them on several computers', () => {
  const days = getStep(release.jobs['build-installer'], 'Upload installer artifacts').with['retention-days'];
  assert.equal(evaluateWorkflowText(days, { github: { event_name: 'workflow_dispatch' } }), '14');
  assert.equal(evaluateWorkflowText(days, { github: { event_name: 'push' } }), '1');
});

test('the installers do not wait for the checksum job, and nothing is published unless it and every installer passed', () => {
  assert.equal(release.jobs['build-installer'].needs, undefined);
  const publish = release.jobs['publish-release'];
  assert.deepEqual(publish.needs.toSorted(), ['build-installer', 'stage-release-legal', 'verify-speakrs-release-artifacts']);
  // Exactly this: a condition with always() or cancelled() would also run after a failed job.
  assert.equal(publish.if, "startsWith(github.ref, 'refs/tags/')");
  for (const id of publish.needs) {
    for (const part of [release.jobs[id], ...release.jobs[id].steps]) assert.equal('continue-on-error' in part, false, id);
  }
});

test('a version tag is not published while its release notes are missing or still a draft', (t) => {
  if (process.platform === 'win32') {
    t.skip('the step is a bash script of a Linux job');
    return;
  }
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const step = getStep(release.jobs['verify-speakrs-release-artifacts'], 'Verify tag version parity and release notes');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tag-check-'));
  try {
    const packageInfo = { version: '1.2.3' };
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(packageInfo));
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ ...packageInfo, packages: { '': packageInfo } }));
    fs.mkdirSync(path.join(root, 'docs', 'releases'), { recursive: true });
    const run = (notes) => {
      if (notes) fs.writeFileSync(path.join(root, 'docs', 'releases', 'v1.2.3.md'), notes);
      return spawnSync('bash', ['--norc', '-c', step.run], {
        cwd: root,
        env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, HOME: root, GITHUB_REF: 'refs/tags/v1.2.3' },
        encoding: 'utf8',
      });
    };
    assert.match(run(null).stderr, /Missing release notes file/);
    for (const left of ['> **DRAFT — v1.2.3 is not released yet.**', '- **Checks: pending.** Not tried yet.', '- **Checks:** pending']) {
      const result = run(`# AvaNevis v1.2.3\n\n${left}\n`);
      assert.equal(result.status, 1, left);
      assert.match(result.stderr, /still a draft/);
    }
    const ready = run('# AvaNevis v1.2.3\n\n- **Checks:** tried on three computers. Drafts of a pending export stay.\n');
    assert.equal(ready.status, 0, ready.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a broken link to a file of the repo fails the documentation job', () => {
  const step = getStep(ci.jobs['validate-docs'], 'Check links to files of the repo');
  assert.equal(step.run, 'node scripts/check-doc-links.js');
  assert.equal('continue-on-error' in step, false);
});

test('ci.yml Classify changed files executes accurately on real git diffs and fail-open cases', (t) => {
  if (process.platform === 'win32') {
    t.skip('bash git-diff execution test runs on POSIX hosts');
    return;
  }
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const filterStep = getStep(ci.jobs.changes, 'Classify changed files');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-ci-classifier-'));
  try {
    const repo = path.join(tempRoot, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.email', 'ci-test@example.invalid');
    git('config', 'user.name', 'CI Test');
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
    git('add', '.');
    git('commit', '-m', 'init');
    const baseSha = git('rev-parse', 'HEAD');

    const runClassifier = (files, envOverrides = {}) => {
      git('reset', '--hard', baseSha);
      git('clean', '-fd');
      for (const rel of files) {
        const full = path.join(repo, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, `changed ${rel}\n`);
      }
      if (files.length > 0) {
        git('add', '-A');
        git('commit', '-m', 'change');
      }
      const outFile = path.join(tempRoot, `out-${Math.random()}.txt`);
      fs.writeFileSync(outFile, '');
      execFileSync('bash', ['--norc', '-c', filterStep.run], {
        cwd: repo,
        env: {
          ...process.env,
          GITHUB_OUTPUT: outFile,
          EVENT_NAME: 'push',
          PUSH_BEFORE: baseSha,
          PUSH_FORCED: 'false',
          PR_BASE_SHA: '',
          ...envOverrides,
        },
        encoding: 'utf8',
      });
      return Object.fromEntries(
        fs.readFileSync(outFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => line.split('=')),
      );
    };

    assert.deepEqual(runClassifier(['README.md', 'docs/guides/TROUBLESHOOTING.md']), {
      docs_only: 'true',
      macos_packaging: 'false',
      windows_packaging: 'false',
      linux_packaging: 'false',
      rust_app: 'false',
    });
    assert.deepEqual(runClassifier(['docs/development/LOCAL_AI_MODEL_CATALOG.md']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'false',
      linux_packaging: 'false',
      rust_app: 'false',
    });
    // Editing scripts/stage-test-ffmpeg.js MUST keep windows/linux packaging false so CI exercises it!
    assert.deepEqual(runClassifier(['scripts/stage-test-ffmpeg.js']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'false',
      linux_packaging: 'false',
      rust_app: 'false',
    });
    // Packaging-critical surfaces trigger all 3 OSes.
    for (const sharedFile of [
      'tests/fixtures/speakrs-two-speaker-16k.wav',
      'src/renderer/index.html',
      // build/shared/ still loads these two.
      'src/renderer/app-repair-helpers.js',
      'src/renderer/language-model-helpers.js',
      'build/shared/distribution-mode.js',
      'build/café-helper.js',
      'native/speakrs-cli/src/main.rs',
      'scripts/lib/model-download.js',
      'scripts/lib/packaged-app-code.js',
      'scripts/verify-packaged-app-code.js',
      'scripts/probe-packaged-backend.py',
      'scripts/verify-tinyasr-packaging.js',
    ]) {
      assert.deepEqual(runClassifier([sharedFile]), {
        docs_only: 'false',
        macos_packaging: 'true',
        windows_packaging: 'true',
        linux_packaging: 'true',
        rust_app: 'false',
      }, `expected shared packaging for ${sharedFile}`);
    }
    // The Store package exists for Windows only.
    assert.deepEqual(runClassifier(['scripts/build-msix.js']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'true',
      linux_packaging: 'false',
      rust_app: 'false',
    });
    const allTrue = {
      docs_only: 'false',
      macos_packaging: 'true',
      windows_packaging: 'true',
      linux_packaging: 'true',
      rust_app: 'true',
    };
    // Of the new app only what finds the parts of the package makes packages again.
    assert.deepEqual(runClassifier(['native/app/crates/app/src/files.rs']), allTrue);
    assert.deepEqual(runClassifier(['native/app/crates/core/src/lib.rs']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'false',
      linux_packaging: 'false',
      rust_app: 'true',
    });
    // Its tests start the real helper.
    for (const file of ['src/helper/start.js', 'tests/fixtures/helper/with-python.js']) assert.equal(runClassifier([file]).rust_app, 'true');
    assert.deepEqual(runClassifier(['.github/workflows/ci.yml']), allTrue);
    // Fail-open cases: force-push, zero base SHA, empty diff, schedule.
    assert.deepEqual(runClassifier(['README.md'], { PUSH_FORCED: 'true' }), allTrue);
    assert.deepEqual(runClassifier(['README.md'], { PUSH_BEFORE: '0000000000000000000000000000000000000000' }), allTrue);
    assert.deepEqual(runClassifier([]), allTrue);
    assert.deepEqual(runClassifier(['README.md'], { EVENT_NAME: 'schedule' }), allTrue);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('fallback direct release notes describe Speakrs-only speaker ID and Summaries & Chat', () => {
  const notes = getStep(release.jobs['publish-release'], 'Build release notes').run;
  assert.match(notes, /Speakrs is the only speaker identification engine on all platforms/);
  assert.match(notes, /Set up Speakrs and Summaries & Chat in Settings/);
  assert.match(notes, /Speakrs runs directly on the NVIDIA driver/);
  assert.match(notes, /Summaries & Chat downloads its pinned CUDA 13\.5 runtime/);
  assert.match(notes, /Transcription uses Parakeet v3/);
});
