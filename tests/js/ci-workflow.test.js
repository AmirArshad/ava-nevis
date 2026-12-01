const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '../..');
const CI_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'ci.yml');
const RELEASE_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'build-release.yml');

const DEPENDABOT_SKIP_CONDITION =
  "github.event_name != 'pull_request' || github.event.pull_request.user.login != 'dependabot[bot]'";

const NON_SCHEDULE_JOBS = [
  'test-backend-windows',
  'test-backend-macos',
  'test-frontend',
  'test-packaging-linux',
  'validate-docs',
];

const SCHEDULED_SECURITY_JOBS = [
  'security-audit',
  'optional-runtime-audit',
  'pyannote-closure-audit',
  'cargo-audit',
];

test('all CI workflow jobs skip Dependabot pull requests', () => {
  const ci = yaml.load(fs.readFileSync(CI_WORKFLOW_PATH, 'utf8'));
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

test('release workflow does not trigger on pull_request events', () => {
  const release = yaml.load(fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8'));
  assert.ok(release && release.on && typeof release.on === 'object');
  assert.equal('pull_request' in release.on, false);
  assert.equal('pull_request_target' in release.on, false);
});
