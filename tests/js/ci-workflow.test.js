const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
  'test-frontend',
  'test-packaging-linux',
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
  'test-frontend',
  'test-packaging-linux',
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
  const build = release.jobs['build-installer'];
  for (const matrix of build.strategy.matrix.include) {
    const text = build['runs-on'];
    assert.equal(runner(text, push, offer, matrix), matrix.os === 'macOS' ? offer : matrix.runner);
    assert.equal(runner(text, push, 'none', matrix), matrix.runner);
    assert.equal(runner(text, { ...push, run_attempt: 2 }, offer, matrix), matrix.runner);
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
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  const changesJob = ci.jobs.changes;
  assert.ok(changesJob, 'expected changes job in ci.yml');
  assert.equal(changesJob['runs-on'], 'ubuntu-latest');
  assert.equal(changesJob.outputs.docs_only, '${{ steps.filter.outputs.docs_only }}');
  assert.equal(changesJob.outputs.macos_packaging, '${{ steps.filter.outputs.macos_packaging }}');
  assert.equal(changesJob.outputs.windows_packaging, '${{ steps.filter.outputs.windows_packaging }}');
  assert.equal(changesJob.outputs.linux_packaging, '${{ steps.filter.outputs.linux_packaging }}');
  const filterStep = getStep(changesJob, 'Classify changed files');
  assert.match(filterStep.run, /docs\/\.\*\\\.md\|README\\\.md\|todo\\\.md\|\\\.github\/markdown-link-config\\\.json/);
  assert.match(filterStep.run, /docs\/development\/LOCAL_AI_MODEL_CATALOG\.md/);
  assert.doesNotMatch(filterStep.run, /FUNDING\.yml|AGENTS\.md/);
  assert.match(filterStep.run, /build\/\|native\/\|legal\//);
  assert.match(filterStep.run, /src\/main\/parakeet-runtime\\\.js/);
  assert.match(filterStep.run, /src\/main\/transcription-engine-catalog\\\.js/);
  assert.match(filterStep.run, /src\/ai-addon-archive-helpers\\\.js/);
  assert.match(filterStep.run, /src\/ai-addon\/download-helpers\\\.js/);
  assert.match(filterStep.run, /src\/ai-addon\/download-request-failure\\\.js/);
  assert.match(filterStep.run, /swift\/\|requirements-macos/);
  assert.match(filterStep.run, /requirements-windows/);
  assert.match(filterStep.run, /requirements-linux/);
  assert.match(filterStep.run, /PUSH_FORCED/);
  assert.match(filterStep.run, /git cat-file -e/);
  assert.match(filterStep.run, /core\.quotepath=false diff -z/);
  assert.doesNotMatch(filterStep.run, /stage-test-ffmpeg/);

  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Verify bundled Windows Parakeet base runtime').if,
    "needs.changes.outputs.windows_packaging == 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Verify bundled Windows Parakeet base runtime').run,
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
  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Build packaged app smoke test').if,
    "needs.changes.outputs.windows_packaging == 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Stage ffmpeg for JS regression tests').if,
    "needs.changes.outputs.windows_packaging != 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Build Linux unpacked, AppImage, pacman, and deb packages').if,
    "needs.changes.outputs.linux_packaging == 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Stage ffmpeg for test suite').if,
    "needs.changes.outputs.linux_packaging != 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Cache verified build downloads').if,
    "needs.changes.outputs.windows_packaging == 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Restore verified build downloads').uses,
    CACHE_RESTORE_ACTION,
  );
  assert.equal(
    getStep(ci.jobs['test-frontend'], 'Restore verified build downloads').if,
    "needs.changes.outputs.windows_packaging != 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Cache verified build downloads').if,
    "needs.changes.outputs.linux_packaging == 'true'",
  );
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Restore verified build downloads').uses,
    CACHE_RESTORE_ACTION,
  );
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Restore verified build downloads').if,
    "needs.changes.outputs.linux_packaging != 'true'",
  );
  assert.equal('needs' in ci.jobs['validate-docs'], false);
  assert.equal(ci.jobs['validate-docs'].if.includes('docs_only'), false);
});

test('release workflow does not trigger on pull_request events', () => {
  assert.ok(release && release.on && typeof release.on === 'object');
  assert.equal('pull_request' in release.on, false);
  assert.equal('pull_request_target' in release.on, false);
});

test('backend Python caches use only their platform and shared development requirements', () => {
  for (const [job, platform] of [
    ['test-backend-windows', 'windows'],
    ['test-backend-macos', 'macos'],
    ['test-packaging-linux', 'linux'],
  ]) {
    const setup = getStep(ci.jobs[job], 'Set up Python 3.14');
    assert.equal(setup.with.cache, 'pip');
    assert.deepEqual(lines(setup.with['cache-dependency-path']), [
      `requirements-${platform}.txt`,
      `requirements-${platform}-build.txt`,
      'requirements-dev.txt',
    ]);
  }
  const macPackageSetup = getStep(ci.jobs['package-macos'], 'Set up Python 3.14');
  assert.equal(macPackageSetup.with.cache, 'pip');
  assert.equal(macPackageSetup.with['cache-dependency-path'], 'requirements-macos-build.txt');

  const releaseBuild = release.jobs['build-installer'];
  const releasePythonSetup = getStep(releaseBuild, 'Set up Python 3.14');
  assert.equal(releasePythonSetup.with.cache, 'pip');
  assert.equal(releasePythonSetup.with['cache-dependency-path'], '${{ matrix.pip-cache-dependency-path }}');
  assert.deepEqual(
    releaseBuild.strategy.matrix.include.map((entry) => entry['pip-cache-dependency-path']),
    [
      'requirements-windows-build.txt',
      'requirements-macos-build.txt',
      'requirements-linux-build.txt',
    ],
  );

  assert.doesNotMatch(ciSource, /\bflake8\b/i);
  assert.doesNotMatch(ciSource, /pip install --upgrade pip/);
});

test('Rust toolchains omit unused components and share the speakrs cargo cache across CI and release', () => {
  for (const source of [ciSource, releaseSource]) {
    assert.doesNotMatch(source, /\brustfmt\b|\bclippy\b/);
  }
  for (const job of [
    ci.jobs['package-macos'],
    ci.jobs['test-frontend'],
    ci.jobs['test-packaging-linux'],
    release.jobs['build-installer'],
  ]) {
    const cache = getStep(job, 'Cache cargo');
    assert.equal(cache.with['shared-key'], 'speakrs');
    assert.equal(cache.with['cache-on-failure'], true);
  }
});

test('build download caches are scoped by runner and pinned download manifest', () => {
  for (const [job, expectedUses] of [
    [ci.jobs['test-frontend'], CACHE_ACTION],
    [ci.jobs['test-backend-windows'], CACHE_RESTORE_ACTION],
    [ci.jobs['test-backend-macos'], CACHE_RESTORE_ACTION],
    [ci.jobs['package-macos'], CACHE_ACTION],
    [ci.jobs['test-packaging-linux'], CACHE_ACTION],
    [release.jobs['build-installer'], CACHE_ACTION],
  ]) {
    const cache = getStep(job, 'Cache verified build downloads');
    assert.equal(cache.uses, expectedUses);
    assert.equal(cache.with.path, '.cache/build-downloads');
    assert.equal(job.env.AVANEVIS_DOWNLOAD_CACHE_DIR, cache.with.path);
    assert.equal(
      cache.with.key,
      "build-downloads-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('build/download-manifest.js', 'build/parakeet/*.lock.json') }}",
    );
    assert.equal('restore-keys' in cache.with, false);
  }
});

const PARALLEL_PYTEST = '-m pytest tests/python -n 4 --dist worksteal --max-worker-restart=0';

test('the Windows Python tests run in four processes and with the pinned ffmpeg', () => {
  const job = ci.jobs['test-backend-windows'];
  assert.equal(getStep(job, 'Stage ffmpeg for the Python tests').run, 'node scripts/stage-test-ffmpeg.js');
  const commands = lines(getStep(job, 'Run Python unit tests').run);
  assert.ok(commands.includes("$staged = Join-Path $PWD 'build\\resources\\ffmpeg\\ffmpeg.exe'"));
  assert.ok(commands.includes('$env:PATH = "$(Split-Path $staged);$env:PATH"'));
  assert.match(commands.at(-2), /^if \(\$found -ne \$staged\) \{ throw /);
  assert.equal(commands.at(-1), `python ${PARALLEL_PYTEST} -rs`);
});

test('the Linux Python tests find the pinned ffmpeg on the PATH', () => {
  assert.deepEqual(lines(getStep(ci.jobs['test-packaging-linux'], 'Run the full automated suite').run).slice(-2), [
    'export PATH="$PWD/build/resources/ffmpeg:$PATH"',
    'xvfb-run -a npm run test:all',
  ]);
});

test('the macOS job stages the pinned ffmpeg, then runs the JavaScript tests, then the Python tests', () => {
  const names = ci.jobs['test-backend-macos'].steps.map((step) => step.name);
  const stage = 'Stage ffmpeg for the Python and JS tests';
  assert.equal(getStep(ci.jobs['test-backend-macos'], stage).run, 'node scripts/stage-test-ffmpeg.js');
  const order = ['Install Node dependencies', 'Cache verified build downloads', stage, 'Run frontend regression tests', 'Run Python unit tests'];
  assert.deepEqual(names.filter((name) => order.includes(name)), order);
  const javaScriptTests = getStep(ci.jobs['test-backend-macos'], 'Run frontend regression tests');
  assert.equal(javaScriptTests.run, 'npm run test:js');
  assert.equal(javaScriptTests.env.AVANEVIS_TEST_FFMPEG, 'build/resources/ffmpeg/ffmpeg');
});

test('every macOS step after the JavaScript tests also runs after failed tests, but not after a failed set-up or a cancel', () => {
  const job = ci.jobs['test-backend-macos'];
  const staging = getStep(job, 'Stage ffmpeg for the Python and JS tests');
  // GitHub skips the staging when a step before it failed.
  const runs = (step, outcome, cancelled = false) => evaluateWorkflowText(step.if, {
    cancelled: () => cancelled,
    steps: { [staging.id]: { outcome } },
  });
  assert.equal(staging.if, undefined);
  const later = job.steps.slice(job.steps.findIndex((step) => step.name === 'Run frontend regression tests') + 1);
  assert.equal(later.length, 4);
  for (const step of later) {
    assert.equal(runs(step, 'success'), 'true', step.name);
    assert.equal(runs(step, 'failure'), 'false', step.name);
    assert.equal(runs(step, 'skipped'), 'false', step.name);
    assert.equal(runs(step, 'success', true), 'false', step.name);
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
      env: { HOME: root, PATH: `${tools}:/usr/bin:/bin` },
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
    assert.ok(lines(pinned.stdout).includes(`tests started: ${PARALLEL_PYTEST} -rs`), pinned.stdout);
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
  assert.equal(releaseCache.if, "matrix.os == 'macOS'");
  const smoke = getStep(ciJob, 'Build Swift AudioCaptureHelper');
  assert.ok(ciJob.steps.indexOf(ciCache) < ciJob.steps.indexOf(smoke));
  assert.match(smoke.run, /swift build -c release --arch arm64/);
  assert.match(smoke.run, /strip -o "\$STRIPPED" "\$BINARY"/);
  const macAppBuild = getStep(ciJob, 'Build packaged macOS app smoke test');
  assert.equal(macAppBuild.env.AVANEVIS_SKIP_SWIFT_BUILD, '1');
  assert.equal(macAppBuild.env.AVANEVIS_SKIP_SPEAKRS_BUILD, '1');
  assert.equal(getStep(ci.jobs['test-frontend'], 'Build packaged app smoke test').env.AVANEVIS_SKIP_SPEAKRS_BUILD, '1');
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Build Linux unpacked, AppImage, pacman, and deb packages').env.AVANEVIS_SKIP_SPEAKRS_BUILD,
    '1',
  );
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
    getStep(ci.jobs['test-backend-windows'], 'Qualify Windows ONNX telemetry and CPU VAD').if,
    "github.event_name == 'workflow_dispatch' && inputs.qualify_installers",
  );
  assert.equal(
    getStep(ci.jobs['test-packaging-linux'], 'Qualify CPU ONNX VAD against the previous runtime').if,
    "github.event_name == 'workflow_dispatch' && inputs.qualify_installers",
  );
});

test('audit caches keep tool versions pinned and preserve the bootstrap audit and canary', () => {
  const cargoJob = ci.jobs['cargo-audit'];
  const cargoCache = getStep(cargoJob, 'Cache pinned cargo-audit binary');
  assert.equal(cargoCache.uses, CACHE_ACTION);
  assert.deepEqual(cargoCache.with, {
    path: '~/.cargo/bin/cargo-audit',
    key: 'cargo-audit-${{ runner.os }}-${{ runner.arch }}-0.22.2',
  });
  const cargoInstall = getStep(cargoJob, 'Install pinned cargo-audit');
  assert.match(cargoInstall.run, /\[\[ -x "\$audit" \]\] && version=\$\("\$audit" --version\) && \[\[ "\$version" == 'cargo-audit 0\.22\.2' \]\]/);
  assert.match(cargoInstall.run, /cargo install cargo-audit --version 0\.22\.2 --locked/);
  assert.ok(cargoJob.steps.indexOf(cargoCache) < cargoJob.steps.indexOf(cargoInstall));

  for (const name of ['security-audit', 'optional-runtime-audit']) {
    const job = ci.jobs[name];
    const cache = getStep(job, 'Cache pip-audit downloads');
    assert.equal(cache.uses, CACHE_ACTION);
    assert.deepEqual(cache.with, {
      path: '${{ steps.pip-cache-dir.outputs.path }}',
      key: 'pip-audit-${{ runner.os }}-${{ runner.arch }}-${{ steps.audit-python.outputs.python-version }}-2.10.1',
    });
    assert.match(getStep(job, 'Find pip cache directory').run, /python -m pip cache dir/);
    const install = getStep(job, 'Install pinned audit tooling');
    assert.equal(install.run, 'python -m pip install pip-audit==2.10.1');
    assert.ok(job.steps.indexOf(cache) < job.steps.indexOf(install));
  }
  assert.equal(getStep(ci.jobs['security-audit'], 'Cache pip-audit downloads').if, "matrix.kind == 'pip'");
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
  const ciJob = ci.jobs['test-frontend'];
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
  const ciJob = ci.jobs['test-frontend'];
  const inRelease = "matrix.os == 'Windows'";
  for (const [job, step, condition, after, before] of [
    [releaseJob, appCode, inRelease, 'Build installer (Windows)', 'Upload installer artifacts'],
    [releaseJob, updateFile, inRelease, 'Build installer (Windows)', 'Upload installer artifacts'],
    [ciJob, appCode, "needs.changes.outputs.windows_packaging == 'true'", 'Build packaged app smoke test', 'Verify Windows NSIS install and uninstall'],
  ]) {
    // The whole step: a further key could skip it, or let the job go on after a failure.
    assert.deepEqual(getStep(job, step.name), { ...step, if: condition });
    const place = (name) => job.steps.indexOf(getStep(job, name));
    assert.ok(place(after) < place(step.name) && place(step.name) < place(before));
  }
});

test('installers of a manual run stay long enough to try them on several computers', () => {
  const days = getStep(release.jobs['build-installer'], 'Upload installer artifacts').with['retention-days'];
  assert.equal(evaluateWorkflowText(days, { github: { event_name: 'workflow_dispatch' } }), '14');
  assert.equal(evaluateWorkflowText(days, { github: { event_name: 'push' } }), '1');
});

test('a version tag does not build while its release notes are missing or still a draft', (t) => {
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
    });
    assert.deepEqual(runClassifier(['docs/development/LOCAL_AI_MODEL_CATALOG.md']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'false',
      linux_packaging: 'false',
    });
    // Editing scripts/stage-test-ffmpeg.js MUST keep windows/linux packaging false so CI exercises it!
    assert.deepEqual(runClassifier(['scripts/stage-test-ffmpeg.js']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'false',
      linux_packaging: 'false',
    });
    // Packaging-critical surfaces trigger all 3 OSes.
    for (const sharedFile of [
      'tests/fixtures/speakrs-two-speaker-16k.wav',
      'src/renderer/index.html',
      'src/main-process/posix-file-mode.js',
      'src/main/distribution-mode.js',
      'build/café-helper.js',
      'scripts/lib/model-download.js',
      'scripts/lib/packaged-app-code.js',
      'scripts/verify-packaged-app-code.js',
      'scripts/probe-packaged-backend.py',
    ]) {
      assert.deepEqual(runClassifier([sharedFile]), {
        docs_only: 'false',
        macos_packaging: 'true',
        windows_packaging: 'true',
        linux_packaging: 'true',
      }, `expected shared packaging for ${sharedFile}`);
    }
    // Windows-only Store dependency triggers Windows packaging only.
    assert.deepEqual(runClassifier(['src/main-process/store-llama-cuda.js']), {
      docs_only: 'false',
      macos_packaging: 'false',
      windows_packaging: 'true',
      linux_packaging: 'false',
    });
    // Fail-open cases: force-push, zero base SHA, empty diff, schedule.
    const allTrue = {
      docs_only: 'false',
      macos_packaging: 'true',
      windows_packaging: 'true',
      linux_packaging: 'true',
    };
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
  assert.doesNotMatch(notes, /managed CUDA 12/i);
  assert.match(notes, /Transcription uses Parakeet v3/);
  assert.doesNotMatch(notes, /Whisper downloads|faster-whisper/);
  assert.doesNotMatch(notes, /pyannote|qwen summaries/i);
});
