'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

/** Runs one part of the journey through the first set-up and gives what it saw. The parts are in two test files, which run side by side. */
async function runOnboardingPage(t, part) {
  // A throwaway profile: never the default Electron user data folder.
  const launch = createElectronTestLaunch(path.join(__dirname, 'onboarding-renderer-fixture.js'), { prefix: 'avanevis-onboarding-', extraArgs: [`--part=${part}`] });
  t.after(() => launch.cleanup());
  const output = await new Promise((resolve) => {
    const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
    t.signal.addEventListener('abort', () => child.kill(), { once: true });
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.stderr.on('data', (chunk) => { text += chunk; });
    child.on('close', () => resolve(text));
  });
  const line = output.split(/\r?\n/).find((item) => item.startsWith('ONBOARDING_RESULT '));
  assert.ok(line, `the run gave no result:\n${output}`);
  return JSON.parse(line.slice('ONBOARDING_RESULT '.length));
}

module.exports = { runOnboardingPage };
