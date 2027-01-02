'use strict';

/**
 * Runs `src/main.js` under plain Node for the window of v0.6.0, which starts this file and talks to it over standard
 * input and output. Gone before v0.6.0 is released.
 *
 * Standard output carries messages only. Everything else, also of a library that prints, goes to the error stream.
 */

const { createSender, readMessages } = require('./messages');

const PROTOCOL = 1;

const output = { write: process.stdout.write.bind(process.stdout), on: process.stdout.on.bind(process.stdout) };
process.stdout.write = process.stderr.write.bind(process.stderr);
for (const name of ['log', 'info', 'debug']) console[name] = console.error;
process.stderr.on('error', () => {});

const { send, whenSent } = createSender(output);
const questions = new Map();
let lastQuestion = 0;
let isWindowGone = false;
let app = null;

const line = {
  whenSent,
  sendEvent: (channel, payload) => send({ event: channel, payload }),
  tell: (what, details = {}) => send({ tell: what, details }),
  /** Asks the window and waits. `otherwise` is the answer once it is gone; without one the question fails. */
  ask(what, details = {}, otherwise = undefined) {
    return new Promise((resolve, reject) => {
      const giveUp = () => (otherwise === undefined ? reject(new Error('The window is closed.')) : resolve(otherwise));
      if (isWindowGone) return giveUp();
      lastQuestion += 1;
      questions.set(lastQuestion, { resolve, reject, giveUp });
      return send({ ask: lastQuestion, what, details });
    });
  },
};

const describeError = (error) => ({
  message: String(error?.message ?? error),
  ...(typeof error?.code === 'string' && { code: error.code }),
});

/** `value` is missing when the handler gave nothing, and null when it gave null. */
async function answer({ id, call, args = [] }) {
  try {
    if (!Array.isArray(args)) throw new TypeError('"args" is no list.');
    const value = await app.call(call, args);
    send({ id, value });
  } catch (error) {
    send({ id, error: describeError(error) });
  }
}

function start({ protocol, userData, dataFolder, resources, isPackaged, version, languages }) {
  if (protocol !== PROTOCOL) throw new Error(`The window speaks version ${protocol} and this helper version ${PROTOCOL}.`);
  for (const [name, value] of Object.entries({ userData, dataFolder, resources, version })) {
    if (typeof value !== 'string' || value === '') throw new TypeError(`"${name}" is missing.`);
  }
  if (typeof isPackaged !== 'boolean' || !Array.isArray(languages)) throw new TypeError('"isPackaged" or "languages" is missing.');
  // The name under which the services look for what ships with the app.
  process.resourcesPath = resources;
  const { createDesktop } = require('./desktop');
  app = createDesktop({ userData, dataFolder, isPackaged, version, languages }, line);
  require('../main/desktop').useDesktop(app.desktop);
  require('../main');
  // main.js returns before it registers anything when another app has the library, and then ends by itself.
  if (!app.hasHandlers()) send({ tell: 'already-open', details: {} });
}

function take(message) {
  if (message.start) return start(message.start);
  if (!app) throw new Error('The first message has to be "start".');
  if (typeof message.call === 'string') return void answer(message);
  if (typeof message.window === 'string') {
    // Before the work: a window that hears nothing now knows that this process hangs.
    if (['close', 'quit'].includes(message.window)) send({ tell: 'alive', details: {} });
    return app.tellWindowEvent(message.window, message.details ?? {});
  }
  if (message.answer) {
    const question = questions.get(message.answer);
    questions.delete(message.answer);
    if (message.error) return question?.reject(new Error(String(message.error.message)));
    return question?.resolve(message.value);
  }
  throw new Error('Unknown message.');
}

// As in Electron, a fault in one job must not end a recording of another.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (error) => console.error(`${event}:`, error));
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => (app ? app.desktop.app.quit() : process.exit(1)));
// While a recording is saved after the window is gone, maybe nothing but a promise is left.
setInterval(() => {}, 60_000);

readMessages(process.stdin, {
  message(message) {
    try {
      take(message);
    } catch (error) {
      console.error('The message of the window was refused:', error);
      if (!app || message.start) {
        send({ tell: 'refused', details: describeError(error) });
        void whenSent().then(() => process.exit(1));
      }
    }
  },
  end(reason) {
    if (reason !== 'closed') console.error('The line to the window is broken:', reason);
    isWindowGone = true;
    for (const { giveUp } of questions.values()) giveUp();
    questions.clear();
    if (app) app.loseWindow();
    else process.exit(0);
  },
});
