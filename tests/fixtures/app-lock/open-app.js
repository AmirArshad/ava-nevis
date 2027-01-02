'use strict';

/**
 * Stands for one start of AvaNevis. Says "ready", waits for a line on its input, takes the lock and says "open" or
 * "refused". An open one stays until it is killed or its input ends.
 *
 * Usage: node open-app.js <userData> [wait in ms]. Lines: "take", "child" (starts a process that outlives this one).
 */

const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { takeAppLock } = require('../../../src/main/app-lock');

const [, , userDataPath, waitMs] = process.argv;
const say = (text) => process.stdout.write(`${text}\n`);
const lines = readline.createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
  if (line === 'take') {
    const isOpen = takeAppLock({ userDataPath, ...(waitMs ? { waitMs: Number(waitMs) } : {}) });
    // What nobody keeps is thrown away here, and the lock with it.
    for (let i = 0; i < 5; i += 1) globalThis.gc?.();
    say(isOpen ? 'open' : 'refused');
  }
  if (line === 'child') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: 'ignore' });
    child.unref();
    say(`child ${child.pid}`);
  }
});
say('ready');
