'use strict';

/**
 * Loaded with `node -r` before the helper: the real recorder records made-up devices (tests/python/recorder_process.py),
 * and one side can end at an exact moment of a recording. The window asks for that with an argument of the helper:
 *
 *   --at=<moment>:<end>:<file>
 *
 * moment: `recorder-ended` (it has its result, and nobody has read its end), `save-begins` (the library command is about
 *   to start) or `save-ended` (it has written the library, and nobody has read its answer).
 * end: `kill` (the helper dies) or `lose-window` (the line to the window ends).
 * file: made when it happens, so that it happens once and the helper that is started next goes on.
 */

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '../../..');
const RECORDER = path.join(ROOT, 'tests/python/recorder_process.py');
/** What recorder_process.py reads, with the values of its own helper. FAKE_BACKEND is the code that the helper would have run. */
const DEVICES = {
  FAKE_DESKTOP_DELAY: '0', FAKE_FAILING_WRITER: '', FAKE_HOLD_TIMEOUT: '600', FAKE_CLOCK_STEP: '0', FAKE_HELPER_PROCESS: '',
  FAKE_HELPER_READY_DELAY: '0', FAKE_MIC_SECONDS: '0', FAKE_DESKTOP_SECONDS: '0', FAKE_DESKTOP_END: 'lost', FAKE_MIC_NO_DATA: '10',
  FAKE_DESKTOP_PAUSE: '0,0', FAKE_OPEN_AFTER: '1.52', FAKE_DISCARD: 'works', FAKE_ENCODER: 'works', FAKE_UNOPENABLE: '',
  FAKE_DEVICES: JSON.stringify([['fake', false], ['fake', true]]),
};

const [, moment, end, file] = process.argv.find((arg) => arg.startsWith('--at='))?.match(/^--at=([^:]+):([^:]+):(.+)$/s) ?? [];

function reach(reached) {
  if (reached !== moment || fs.existsSync(file)) return;
  fs.writeFileSync(file, reached);
  if (end === 'kill') process.kill(process.pid, 'SIGKILL');
  else process.stdin.emit('end');
}

const { spawn } = childProcess;
childProcess.spawn = (command, args = [], options = {}) => {
  const platform = args.join(' ').match(/^-m audio\.(linux|macos|windows)_recorder /)?.[1];
  if (platform) {
    const env = { ...DEVICES, ...options.env, FAKE_BACKEND: options.cwd };
    const recorder = spawn(command, [RECORDER, platform, ...args.slice(2)], { ...options, env });
    recorder.once('close', () => reach('recorder-ended'));
    return recorder;
  }
  if (!(args.includes('meeting_manager') && args.includes('add'))) return spawn(command, args, options);
  reach('save-begins');
  const saving = spawn(command, args, options);
  saving.once('close', () => reach('save-ended'));
  return saving;
};
