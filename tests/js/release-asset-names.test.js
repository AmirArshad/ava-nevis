const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '../..');
const release = yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build-release.yml'), 'utf8'));
const VERSION = '1.2.3';

const step = (name) => release.jobs['publish-release'].steps.find((candidate) => candidate.name === name);
const lines = (text) => text.trim().split(/\r?\n/).map((line) => line.trim());
const nameOnRelease = (file) => path.posix.basename(file).replace(/[ ()]/g, '.');

function assertNoNameTwice(files, where) {
  const names = files.map(nameOnRelease);
  const repeated = names.filter((name, index) => (
    names.findIndex((other) => other.toLowerCase() === name.toLowerCase()) !== index
  ));
  assert.deepEqual(repeated, [], `${where} has two files with one name`);
}

/** The files the collect step copies side by side into release-upload/. */
function collectedFiles() {
  const variables = { version: VERSION };
  const copied = [];
  const fill = (text) => text.replace(/\$\{?(\w+)\}?/g, (_match, name) => {
    assert.ok(name in variables, `unknown variable ${name}`);
    return variables[name];
  });
  for (const line of lines(step('Collect release assets').run)) {
    const assignment = line.match(/^(\w+)="([^"]*)"$/);
    if (assignment && !line.includes('GITHUB_REF')) variables[assignment[1]] = fill(assignment[2]);
    const copy = line.match(/^cp "(\$\w+)" release-upload\/$/);
    if (copy) copied.push(fill(copy[1]));
  }
  return copied;
}

test('no two files of a release share a name', () => {
  const collected = collectedFiles();
  assert.equal(collected.length, 12);
  // One folder holds the files of all three build jobs, so a repeated name would replace a file.
  assertNoNameTwice(collected, 'release-upload/');

  const uploads = lines(step('Create or update GitHub Release').with.files)
    .map((file) => file.replace('${{ steps.collect_assets.outputs.version }}', VERSION))
    .flatMap((file) => (file === 'release-upload/*' ? collected : [file]));
  assert.equal(uploads.length, 15);
  // Each entry names one file, so that this list is the whole release.
  for (const file of uploads) assert.doesNotMatch(file, /[*?[\]{}$]/, file);
  assertNoNameTwice(uploads, 'the release');
});

test('no two build jobs make a file with the same name', () => {
  const jobs = release.jobs['build-installer'].strategy.matrix.include;
  assert.equal(jobs.length, 3);
  assertNoNameTwice(jobs.flatMap((job) => lines(job['artifact-path'])), 'the set of installers');
});
